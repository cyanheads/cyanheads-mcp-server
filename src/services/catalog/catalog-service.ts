/**
 * @fileoverview CatalogService — fleet catalog with semantic search.
 * Loads fleet.json (v2 with baked embeddings) at startup, normalizes each vector
 * and packs it into a Float32Array for cache locality, and serves
 * cosine-similarity search by embedding the query at runtime and
 * dot-producting against the in-memory index.
 * Polls the remote payload on a configurable interval; atomic swap on change.
 * @module services/catalog/catalog-service
 */

import { internalError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import { closestNames } from './closest-names.js';
import { type IEmbeddingsRuntime, TransformersEmbeddingsRuntime } from './embeddings-runtime.js';
import { RemoteJsonCatalogProvider } from './remote-catalog-provider.js';
import { getSelfCatalogRecord, getSelfCatalogTool, SELF_RECORD_NAME } from './self-record.js';
import { setCatalogService } from './service-instance.js';
import type {
  CatalogCategory,
  CatalogEntry,
  CatalogRanking,
  CatalogRecord,
  CatalogSearchResult,
  CatalogTool,
  CatalogToolEntry,
  FleetPayload,
  ICatalogService,
} from './types.js';

// ---------------------------------------------------------------------------
// Internal index shape
// ---------------------------------------------------------------------------

interface CatalogIndex {
  dims: number;
  initializedAt: string;
  payload: FleetPayload;
  serverByAlias: Map<string, CatalogRecord | null>;
  serverByFoldedName: Map<string, CatalogRecord | null>;
  serverByName: Map<string, CatalogRecord>;
  /** Packed [serverCount × dims] row-major. */
  serverVectors: Float32Array;
  /** Every row per lowercased name, in payload order. */
  toolsByFoldedName: Map<string, CatalogToolEntry[]>;
  /** Every row per exact name, in payload order — one per owning server. */
  toolsByName: Map<string, CatalogToolEntry[]>;
  /** Packed [toolCount × dims] row-major. */
  toolVectors: Float32Array;
}

/**
 * Norm deviation past which a load logs a warning. Producer vectors are unit
 * length up to six-decimal rounding (measured drift below 1e-6); a deviation
 * past this means the producer skipped or misordered normalization. The vector
 * is normalized either way.
 */
const NORM_TOLERANCE = 1e-4;

type CatalogServiceConfig = Pick<
  ServerConfig,
  | 'catalogUrl'
  | 'catalogFetchTimeoutMs'
  | 'catalogRefreshSeconds'
  | 'embeddingModelId'
  | 'similarityFloor'
>;

// ---------------------------------------------------------------------------
// CatalogService
// ---------------------------------------------------------------------------

export class CatalogService implements ICatalogService {
  private _index: CatalogIndex | null = null;
  private readonly _provider: RemoteJsonCatalogProvider;
  private readonly _embeddings: IEmbeddingsRuntime;
  private readonly _config: CatalogServiceConfig;
  private _refreshTimer: ReturnType<typeof setInterval> | null = null;

  constructor(config: CatalogServiceConfig, embeddings?: IEmbeddingsRuntime) {
    this._config = config;
    this._provider = new RemoteJsonCatalogProvider(config);
    this._embeddings = embeddings ?? new TransformersEmbeddingsRuntime(config.embeddingModelId);
  }

  async initialize(): Promise<void> {
    logger.info(`Loading fleet catalog from ${this._config.catalogUrl}`);
    const payload = await this._provider.load();

    this._assertModelMatch(payload);
    this._index = this._buildIndex(payload);

    logger.info(
      `Fleet catalog loaded: ${payload.servers.length} servers, ${this._index.toolVectors.length / this._index.dims} tools ` +
        `(model=${payload.embeddingModel}, dims=${payload.embeddingDims}, generatedAt=${payload.generatedAt})`,
    );

    /**
     * Eager warm-up: load the embedding model synchronously inside the setup
     * window. `pipeline()` must run before `@opentelemetry/instrumentation-http`
     * monkey-patches fetch — once the OTEL wrap is active, transformers.js
     * cannot complete the cold-cache model download from any later context
     * (verified against `Unable to get model file path or buffer` in 0.1.6 and
     * 0.1.7). `embedQuery` triggers the runtime's lazy `_ensureLoaded`, so the
     * model is fetched once here and stays warm for the process lifetime.
     */
    await this._embeddings.embedQuery(
      'warmup',
      this._index.dims,
      this._index.payload.embeddingQueryPrefix,
    );

    if (this._config.catalogRefreshSeconds > 0) {
      this._refreshTimer = setInterval(() => {
        void this._maybeRefresh();
      }, this._config.catalogRefreshSeconds * 1000);
    }
  }

  async search(params: {
    query: string;
    scope: 'tools' | 'servers';
    category?: CatalogCategory;
  }): Promise<CatalogRanking> {
    // Captured before the await: a refresh can swap `_index` while the query embeds.
    const index = this._assertInitialized();
    const queryVec = await this._embeddings.embedQuery(
      params.query,
      index.dims,
      index.payload.embeddingQueryPrefix,
    );

    const floor = this._config.similarityFloor;
    const matches: CatalogSearchResult[] = [];
    let excluded: CatalogSearchResult | undefined;

    function consider(score: number, server: CatalogRecord, tool?: CatalogTool) {
      if (score < floor) return;
      const row = { ...entryOf(server, tool), score, serverRecord: server };
      if (!params.category || server.category === params.category) matches.push(row);
      else if (!excluded || compareRank(row, excluded) < 0) excluded = row;
    }

    if (params.scope === 'servers') {
      for (const [i, server] of index.payload.servers.entries()) {
        consider(dotRow(queryVec, index.serverVectors, i, index.dims), server);
      }
    } else {
      let toolI = 0;
      for (const server of index.payload.servers) {
        for (const tool of server.tools) {
          consider(dotRow(queryVec, index.toolVectors, toolI, index.dims), server, tool);
          toolI++;
        }
      }
    }

    matches.sort(compareRank);
    // Name breaks ties within a ranking, but a tied score never merits a category hint.
    if (excluded && (!matches[0] || excluded.score > matches[0].score)) {
      return { matches, strongerMatch: excluded };
    }
    return { matches };
  }

  list(params: { scope: 'tools' | 'servers'; category?: CatalogCategory }): CatalogEntry[] {
    const index = this._assertInitialized();
    const entries: CatalogEntry[] = [];
    for (const server of index.payload.servers) {
      if (params.category && server.category !== params.category) continue;
      if (params.scope === 'servers') entries.push(entryOf(server));
      else for (const tool of server.tools) entries.push(entryOf(server, tool));
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name) || a.server.localeCompare(b.server));
  }

  /**
   * The remote catalog is generated outside this repo and does not include the
   * discovery front door itself, so both name lookups fall back to the
   * server-local self record. The remote index is always consulted first: if the
   * generator ever starts emitting an exact or unique case-folded entry, that
   * entry wins. The index includes self aliases for lookup only. Neither the
   * remote payload nor its vector stores contain the static record.
   *
   * Same-spelling tools under different servers are separate rows, so a name
   * can have several owners. Every candidate is returned in payload order and
   * the caller decides; `server` narrows to one owner's rows, resolved through
   * `getServer()`, stems included.
   */
  getTool(input: string, server?: string): CatalogToolEntry[] {
    const index = this._assertInitialized();
    const name = input.trim();
    if (!name) return [];
    const folded = name.toLowerCase();
    let exact = index.toolsByName.get(name) ?? [];
    let folds = index.toolsByFoldedName.get(folded) ?? [];
    if (server !== undefined) {
      const owner = this.getServer(server);
      if (!owner) return [];
      exact = exact.filter((t) => t.serverRecord === owner);
      folds = folds.filter((t) => t.serverRecord === owner);
      if (!exact.length && !folds.length && owner.name !== SELF_RECORD_NAME) return [];
    }
    if (exact.length) return exact;
    if (folds.length) return new Set(folds.map((t) => t.name)).size === 1 ? folds : [];
    const self = getSelfCatalogTool(folded);
    return self ? [self] : [];
  }

  /**
   * Exact remote name, then unique case-insensitive remote name, then the self
   * record. Every fleet server is named `<stem>-mcp-server`, so a name with no
   * candidate at all is retried once as `<name>-mcp-server` through the same
   * three steps: `pubmed` resolves to `pubmed-mcp-server`, `cyanheads` to the
   * self record. A full name wins over its stem, and a case-insensitive name
   * several servers share stays unresolved rather than falling through to the
   * retry. Only after both passes miss can a unique, exact package or URL
   * identify the server.
   */
  getServer(input: string): CatalogRecord | null {
    const index = this._assertInitialized();
    const name = input.trim();
    if (!name) return null;
    const full = this._lookupServer(index, name);
    if (full !== undefined) return full;
    const stem = this._lookupServer(index, `${name}-mcp-server`);
    if (stem !== undefined) return stem;
    return index.serverByAlias.get(name) ?? null;
  }

  closest(name: string, kind?: 'server' | 'tool', server?: string): string[] {
    const index = this._assertInitialized();
    const self = getSelfCatalogRecord();
    if (server !== undefined) {
      if (kind === 'server') return [];
      const owner = this.getServer(server);
      if (!owner) return [];
      const tools = owner.tools.map((tool) => tool.name);
      if (owner.name === SELF_RECORD_NAME && owner !== self) {
        for (const tool of self.tools) {
          if (!tools.some((name) => name.toLowerCase() === tool.name)) tools.push(tool.name);
        }
      }
      return closestNames(name.trim(), [], tools);
    }
    const servers = kind === 'tool' ? [] : [...index.serverByName.keys()];
    if (kind !== 'tool' && !index.serverByFoldedName.has(self.name)) servers.push(self.name);
    const tools = kind === 'server' ? [] : [...index.toolsByName.keys()];
    if (kind !== 'server') {
      for (const tool of self.tools) {
        if (!index.toolsByFoldedName.has(tool.name)) tools.push(tool.name);
      }
    }
    return closestNames(name.trim(), servers, tools);
  }

  listCategories(): CatalogCategory[] {
    const index = this._assertInitialized();
    const cats = new Set<CatalogCategory>();
    for (const server of index.payload.servers) cats.add(server.category);
    return Array.from(cats).sort();
  }

  stats(): {
    toolCount: number;
    serverCount: number;
    initializedAt: string;
    embeddingModel: string;
  } {
    const index = this._assertInitialized();
    return {
      toolCount: index.toolVectors.length / index.dims,
      serverCount: index.payload.servers.length,
      initializedAt: index.initializedAt,
      embeddingModel: index.payload.embeddingModel,
    };
  }

  /** Stop the background refresh timer (test-only / shutdown). */
  shutdown(): void {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private _assertModelMatch(payload: FleetPayload): void {
    if (payload.embeddingModel !== this._config.embeddingModelId) {
      throw internalError(
        `Catalog embedding model mismatch: payload declares "${payload.embeddingModel}" but server expects "${this._config.embeddingModelId}". ` +
          'Update EMBEDDING_MODEL_ID or regenerate the catalog with the matching model.',
        {
          payloadModel: payload.embeddingModel,
          expected: this._config.embeddingModelId,
        },
      );
    }
  }

  private _buildIndex(payload: FleetPayload): CatalogIndex {
    const dims = payload.embeddingDims;
    const serverCount = payload.servers.length;
    let toolCount = 0;
    for (const s of payload.servers) toolCount += s.tools.length;

    const serverVectors = new Float32Array(serverCount * dims);
    const toolVectors = new Float32Array(toolCount * dims);
    const toolEntries: CatalogToolEntry[] = [];
    const serverByName = new Map<string, CatalogRecord>();
    const serverByAlias = new Map<string, CatalogRecord | null>();
    const serverByFoldedName = new Map<string, CatalogRecord | null>();

    /**
     * Scores are dot products, so each row is packed at unit length. The norm
     * is taken in float64 from the payload values before packing: a non-unit
     * producer vector keeps its direction and scores as a true cosine, and no
     * normalized component can overflow float32. Components are divided by the
     * largest magnitude before squaring, since squaring raw values overflows
     * above ~1e154 and underflows below ~1e-154; any nonzero vector then has a
     * finite, nonzero norm, and only a zero vector cannot be normalized.
     */
    let drifted = 0;
    let maxDrift = 0;
    const driftIdentities: string[] = [];
    const pack = (
      embedding: number[],
      store: Float32Array,
      row: number,
      kind: 'Server' | 'Tool',
      identity: string,
    ) => {
      if (embedding.length !== dims) {
        throw internalError(
          `${kind} "${identity}" embedding has ${embedding.length} dims; expected ${dims}.`,
        );
      }
      let max = 0;
      for (const v of embedding) max = Math.max(max, Math.abs(v));
      if (max === 0) {
        throw internalError(`${kind} "${identity}" embedding cannot be normalized: its norm is 0.`);
      }
      let sumSq = 0;
      for (const v of embedding) sumSq += (v / max) ** 2;
      const scaledNorm = Math.sqrt(sumSq);
      const drift = Math.abs(max * scaledNorm - 1);
      if (drift > NORM_TOLERANCE) {
        drifted++;
        maxDrift = Math.max(maxDrift, drift);
        if (driftIdentities.length < 10) driftIdentities.push(identity.slice(0, 160));
      }
      const offset = row * dims;
      // biome-ignore lint/style/noNonNullAssertion: bounds enforced by the dims check above
      for (let i = 0; i < dims; i++) store[offset + i] = embedding[i]! / max / scaledNorm;
    };

    let toolI = 0;
    for (const [si, server] of payload.servers.entries()) {
      if (server.name.includes('_')) {
        throw internalError(
          `Server name "${server.name}" contains underscores. Fleet naming convention requires hyphenated server names.`,
        );
      }

      pack(server.embedding, serverVectors, si, 'Server', server.name);
      serverByName.set(server.name, server);
      for (const alias of aliases(server)) {
        serverByAlias.set(alias, serverByAlias.has(alias) ? null : server);
      }
      const serverFold = server.name.toLowerCase();
      serverByFoldedName.set(serverFold, serverByFoldedName.has(serverFold) ? null : server);

      for (const tool of server.tools) {
        pack(tool.embedding, toolVectors, toolI, 'Tool', `${server.name}/${tool.name}`);
        toolEntries.push({ ...tool, serverRecord: server });
        toolI++;
      }
    }

    if (drifted) {
      logger.warning(
        `Normalized ${drifted} catalog vectors whose norm deviates from 1 by more than ${NORM_TOLERANCE} ` +
          `(largest deviation ${maxDrift.toPrecision(4)}): ${JSON.stringify(driftIdentities)}`,
      );
    }

    const index: CatalogIndex = {
      payload,
      serverVectors,
      toolVectors,
      toolsByName: Map.groupBy(toolEntries, (t) => t.name),
      serverByAlias,
      serverByName,
      toolsByFoldedName: Map.groupBy(toolEntries, (t) => t.name.toLowerCase()),
      serverByFoldedName,
      dims,
      initializedAt: new Date().toISOString(),
    };
    // A static alias must never bypass newer remote metadata or an ambiguous name.
    const self = this._lookupServer(index, SELF_RECORD_NAME) ?? null;
    for (const alias of aliases(getSelfCatalogRecord())) {
      if (!serverByAlias.has(alias)) serverByAlias.set(alias, self);
    }
    return index;
  }

  private async _maybeRefresh(): Promise<void> {
    try {
      const current = this._index;
      if (!current) return;
      const payload = await this._provider.load();
      if (payload.generatedAt === current.payload.generatedAt) {
        logger.debug(`Catalog refresh: no change (generatedAt=${payload.generatedAt})`);
        return;
      }
      if (payload.embeddingModel !== this._config.embeddingModelId) {
        logger.warning(
          `Catalog refresh skipped: payload claims model "${payload.embeddingModel}" but server expects "${this._config.embeddingModelId}". Keeping last-known state.`,
        );
        return;
      }
      const next = this._buildIndex(payload);
      this._index = next;
      logger.info(
        `Catalog refreshed: ${payload.servers.length} servers, ${next.toolVectors.length / next.dims} tools (generatedAt=${payload.generatedAt})`,
      );
    } catch (err) {
      logger.warning(
        `Catalog refresh failed; keeping last-known state. ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private _assertInitialized(): CatalogIndex {
    if (!this._index) {
      /**
       * `retryable` rides the error data, not just the tools' declared
       * `errors[]` entry: the framework renders `data.retryable` into the
       * `content[]` trailer and clients branch on it there. Both tools
       * advertise this reason as retryable, so the throw has to say so.
       */
      throw serviceUnavailable('CatalogService not initialized — call initialize() in setup()', {
        reason: 'catalog_empty',
        retryable: true,
      });
    }
    return this._index;
  }

  /** One `getServer()` pass: `undefined` when nothing matches, `null` for an ambiguous fold. */
  private _lookupServer(index: CatalogIndex, name: string): CatalogRecord | null | undefined {
    const exact = index.serverByName.get(name);
    if (exact) return exact;
    const folded = name.toLowerCase();
    if (index.serverByFoldedName.has(folded)) return index.serverByFoldedName.get(folded) ?? null;
    return folded === SELF_RECORD_NAME ? getSelfCatalogRecord() : undefined;
  }
}

// ---------------------------------------------------------------------------
// Row helpers
// ---------------------------------------------------------------------------

/** One vote per record even when two fields publish the same identifier. */
function aliases(record: CatalogRecord): Set<string> {
  const ids = new Set([record.npm]);
  if (record.github) {
    ids.add(record.github).add(`${record.github}/`).add(`${record.github}.git`);
  }
  if (record.endpoint) ids.add(record.endpoint);
  return ids;
}

function compareRank(a: CatalogSearchResult, b: CatalogSearchResult): number {
  return b.score - a.score || a.name.localeCompare(b.name);
}

function dotRow(query: Float32Array, store: Float32Array, rowIdx: number, dims: number): number {
  const offset = rowIdx * dims;
  let sum = 0;
  for (let i = 0; i < dims; i++) {
    // biome-ignore lint/style/noNonNullAssertion: bounds enforced by loop + Float32Array sizing
    sum += query[i]! * store[offset + i]!;
  }
  return sum;
}

/** The catalog row for a server, or for one of its tools when `tool` is given. */
function entryOf(server: CatalogRecord, tool?: CatalogTool): CatalogEntry {
  return {
    name: tool?.name ?? server.name,
    server: server.name,
    brief: tool?.description ?? server.description,
    category: server.category,
  };
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

/**
 * Construct the service and install it as the process-wide instance. The
 * accessor itself lives in `service-instance.ts` — see that module for why.
 */
export function initCatalogService(
  config: CatalogServiceConfig,
  embeddings?: IEmbeddingsRuntime,
): void {
  setCatalogService(new CatalogService(config, embeddings));
}
