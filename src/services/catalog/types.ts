/**
 * @fileoverview Shared types for the catalog service — CatalogRecord, CatalogTool,
 * CatalogToolEntry, FleetPayload (v2 with baked embeddings), InstallSnippet,
 * ClientId with its CLIENT_IDS list, and the service interface.
 * @module services/catalog/types
 */

/** Supported MCP client identifiers for install snippets — the one list the tool schemas enumerate. */
export const CLIENT_IDS = [
  'claude-code',
  'cline',
  'codex',
  'cursor',
  'curl',
  'gemini',
  'streamable-http',
] as const;

/** Supported MCP client identifier for install snippets. */
export type ClientId = (typeof CLIENT_IDS)[number];

/** Catalog category for a fleet server. */
export type CatalogCategory = 'research' | 'government' | 'public-data' | 'utility';

/** Single tool entry inside a CatalogRecord. */
export interface CatalogTool {
  /** Human-readable description. */
  description: string;
  /**
   * Matryoshka-truncated embedding vector, L2-normalized by the producer.
   * Length matches FleetPayload.embeddingDims. The service normalizes it in
   * float64 at load and rejects a payload whose vector is all zeros; schema
   * validation rejects a non-finite component.
   */
  embedding: number[];
  /** Fully-qualified name: snake_case (e.g. "earthquake_search_events"). */
  name: string;
}

/** One tool row with the server record that owns it. */
export type CatalogToolEntry = CatalogTool & { serverRecord: CatalogRecord };

/** Per-client install snippet for one transport. */
export interface InstallSnippet {
  /** MCP client identifier. */
  client: ClientId;
  /** Human-readable label for the install method. */
  label: string;
  /**
   * The install payload. Shape varies by client and transport:
   * - claude-code: CLI — stdio `claude mcp add --transport stdio <name> -- npx -y <pkg>`; http `claude mcp add --transport http <name> <url>`
   * - cline: `cline_mcp_settings.json` JSON — stdio `{ type: 'stdio', command, args }`; http `{ type: 'streamableHttp', url }`
   * - codex: CLI — stdio `codex mcp add <name> -- npx -y <pkg>`; http `codex mcp add <name> --url <url>`
   * - cursor: `mcpServers` JSON, no `type` field — stdio `{ command, args }`; http `{ url }`
   * - gemini: CLI — stdio `gemini mcp add <name> npx -y <pkg>`; http `gemini mcp add --transport http <name> <url>`
   * - streamable-http: generic `mcpServers` JSON with `type` — stdio `{ type: 'stdio', command, args }`; http `{ type: 'http', url }`
   * - curl: http only — legacy `initialize` connectivity probe against the endpoint
   */
  payload: string;
  /**
   * Transport this snippet installs.
   * - `stdio`: local install via `npx -y <pkg>` — available for every published server.
   * - `http`: remote connection to the hosted endpoint — present only when the record has an `endpoint`.
   */
  transport: 'stdio' | 'http';
}

/** One fleet server record, mirroring the fleet.json servers[] entry. */
export interface CatalogRecord {
  /**
   * Auth requirement for the hosted deployment.
   * Open string for forward-compatibility — currently always "none".
   */
  auth: string;
  /** Thematic grouping for filter facets. */
  category: CatalogCategory;
  /**
   * Maintainer-written names of servers that compose with this one (e.g. a
   * geocoder supplying the coordinates its tools take), in published order.
   * Entries pass through as published, so one may name no catalog server.
   * Optional — absent when the maintainer lists none.
   */
  composesWith?: string[];
  /** One-line description of what this server does. */
  description: string;
  /** Display label. The producer sets it to the server name (e.g. "arxiv-mcp-server"). */
  displayName: string;
  /**
   * Matryoshka-truncated embedding vector of `${displayName}\n${description}`,
   * L2-normalized by the producer. Length matches FleetPayload.embeddingDims.
   * Normalized in float64 at load, like each tool vector.
   */
  embedding: number[];
  /**
   * Streamable HTTP endpoint for the hosted deployment. Optional: present for hosted
   * servers (drives the remote/HTTP snippets), absent for local-only (stdio) servers.
   */
  endpoint?: string;
  /** GitHub repository URL. */
  github: string;
  /** Package name without scope (e.g. "arxiv-mcp-server"). */
  name: string;
  /** npm package name (scoped, e.g. "@cyanheads/arxiv-mcp-server"). Drives the local stdio snippets. */
  npm: string;
  /**
   * Env var names the local (stdio) install requires (e.g. ["MAILCHIMP_API_KEY"]).
   * Surfaced in the local-install snippets so the caller knows what to set. Optional —
   * absent or empty when the server needs no configuration.
   */
  requiredEnvVars?: string[];
  /** Tool entries for this server, each with its own embedding. */
  tools: CatalogTool[];
  /** Published version captured at fleet-generation time (e.g. "1.2.7"). */
  version: string;
}

/** Top-level payload returned from the remote fleet.json URL. */
export interface FleetPayload {
  /** Dimensionality of every embedding in the payload. */
  embeddingDims: number;
  /** Hugging Face model id used to produce the embeddings. */
  embeddingModel: string;
  /**
   * Prefix that must be prepended to query text before embedding at runtime.
   * Documents are embedded without this prefix; only queries get it.
   */
  embeddingQueryPrefix: string;
  /** ISO 8601 UTC timestamp when the payload was generated. */
  generatedAt: string;
  /** Fleet server records. */
  servers: CatalogRecord[];
  /** Schema version. Currently "2". */
  version: '2';
}

/** One catalog row: a tool, or a server in servers scope. Listing returns these unranked. */
export interface CatalogEntry {
  /** The tool's or server's full catalog description. */
  brief: string;
  /** Catalog category for the owning server. */
  category: CatalogCategory;
  /** Tool or server name, depending on scope. */
  name: string;
  /** Server that owns this result. */
  server: string;
}

/** Result row returned from catalog searches. */
export interface CatalogSearchResult extends CatalogEntry {
  /** Cosine similarity in [0, 1]. Higher is better. */
  score: number;
  /**
   * The owning server's record from the index snapshot that scored this row.
   * A background refresh can swap the index while the query is embedded, so
   * a later `getServer()` may answer from a catalog that no longer matches.
   */
  serverRecord: CatalogRecord;
}

/** Matches before pagination, with the best excluded row only if it beats every match. */
export interface CatalogRanking {
  matches: CatalogSearchResult[];
  strongerMatch?: CatalogSearchResult;
}

/** Service interface. */
export interface ICatalogService {
  /** Up to three canonical names for a miss. An owner restricts suggestions to its tools. */
  closest(name: string, kind?: 'server' | 'tool', server?: string): string[];

  /**
   * Exact remote name, then unique case-insensitive remote name, then self
   * fallback. A name with none of those is retried once as
   * `<name>-mcp-server` through the same steps, so a stem ("pubmed") resolves
   * to its server. An ambiguous case-insensitive name returns null and is not
   * retried. Only after both passes miss, try a unique exact npm, GitHub
   * or endpoint identifier, preferring remote records over self.
   */
  getServer(name: string): CatalogRecord | null;

  /**
   * Every tool row the name resolves to, in payload order. Without `server`:
   * every owner of the exact name, else every owner of a case-insensitive
   * match that has one spelling, else the self tool. Case-insensitive matches
   * with several spellings return none. With `server` (resolved like
   * `getServer`): that owner's exact name, else its unique case-insensitive
   * match, else the self tool when the owner is this server.
   */
  getTool(name: string, server?: string): CatalogToolEntry[];

  /**
   * Fetch fleet.json, validate, build the vector index, and load the embedding model.
   * Starts the background refresh timer if configured.
   */
  initialize(): Promise<void>;

  /**
   * Every entry in the scope that passes the category filter, unranked: no
   * embedding and no similarity floor. Ordered by name, then owning server.
   */
  list(params: { scope: 'tools' | 'servers'; category?: CatalogCategory }): CatalogEntry[];

  /** List all category strings present in the catalog. */
  listCategories(): CatalogCategory[];

  /**
   * Semantic search. Embeds the query, computes cosine similarity against
   * every catalog entry within the requested scope, filters by category and
   * by the configured similarity floor, and returns every match, best first.
   */
  search(params: {
    query: string;
    scope: 'tools' | 'servers';
    category?: CatalogCategory;
  }): Promise<CatalogRanking>;

  /** Stop the background refresh timer. */
  shutdown(): void;

  /** Catalog summary for diagnostics. */
  stats(): {
    toolCount: number;
    serverCount: number;
    initializedAt: string;
    embeddingModel: string;
  };
}
