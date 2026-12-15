/**
 * @fileoverview Input validation, edge-case, and security tests for cyanheads_describe_entry.
 * Mocks fetch and injects a deterministic embeddings runtime — no live network.
 * @module tests/tools/describe-entry-input-validation.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { describeEntryTool } from '@/mcp-server/tools/definitions/describe-entry.tool.js';
import { initCatalogService } from '@/services/catalog/catalog-service.js';
import type { IEmbeddingsRuntime } from '@/services/catalog/embeddings-runtime.js';
import {
  getCatalogService,
  resetCatalogServiceForTests,
} from '@/services/catalog/service-instance.js';
import type { FleetPayload } from '@/services/catalog/types.js';

const TEST_MODEL = 'test/mock-embed-v1';

const TEST_CONFIG = {
  catalogUrl: 'https://test.example.com/fleet.json',
  catalogFetchTimeoutMs: 5000,
  catalogRefreshSeconds: 0,
  embeddingModelId: TEST_MODEL,
  similarityFloor: 0.3,
};

/**
 * Two-server fixture for the handler, edge-case, and security suites.
 * Auto-detection reads a name with underscores as a tool and one with hyphens
 * as a server; a name with neither is looked up as both, the only path to
 * ambiguous_kind. Server names never contain underscores (the index rejects
 * them), but tool names need not contain one — the live fleet's `calculate`
 * has none — and a server also answers to its stem ("arxiv"), so a tool named
 * like a stem collides with that server.
 */
const FLEET_PAYLOAD: FleetPayload = {
  version: '2',
  generatedAt: '2026-05-28T00:00:00Z',
  embeddingModel: TEST_MODEL,
  embeddingDims: 4,
  embeddingQueryPrefix: 'Q: ',
  servers: [
    {
      name: 'earthquake-mcp-server',
      displayName: 'Earthquake',
      description: 'Search USGS seismic data.',
      category: 'public-data',
      endpoint: 'https://earthquake.caseyjhand.com/mcp',
      npm: '@cyanheads/earthquake-mcp-server',
      github: 'https://github.com/cyanheads/earthquake-mcp-server',
      version: '0.2.1',
      auth: 'none',
      embedding: [1, 0, 0, 0],
      tools: [
        {
          name: 'earthquake_search',
          description: 'Query seismic events.',
          embedding: [1, 0, 0, 0],
        },
        {
          name: 'earthquake_get_feed',
          description: 'Fetch real-time USGS feed.',
          embedding: [1, 0, 0, 0],
        },
      ],
    },
    {
      name: 'arxiv-mcp-server',
      displayName: 'arXiv',
      description: 'Search arXiv papers.',
      category: 'research',
      endpoint: 'https://arxiv.caseyjhand.com/mcp',
      npm: '@cyanheads/arxiv-mcp-server',
      github: 'https://github.com/cyanheads/arxiv-mcp-server',
      version: '1.2.7',
      auth: 'none',
      embedding: [0, 1, 0, 0],
      tools: [
        {
          name: 'arxiv_search',
          description: 'Search papers.',
          embedding: [0, 1, 0, 0],
        },
      ],
    },
  ],
};

function makeMockEmbeddings(): IEmbeddingsRuntime {
  return {
    modelId: TEST_MODEL,
    async embedQuery(_text: string, dims: number) {
      const out = new Float32Array(dims);
      out[0] = 1;
      return out;
    },
  };
}

describe('cyanheads_describe_entry — input validation', () => {
  it('rejects empty name (min 1)', () => {
    expect(() => describeEntryTool.input.parse({ name: '' })).toThrow();
  });

  it('rejects missing name', () => {
    expect(() => describeEntryTool.input.parse({})).toThrow();
  });

  it('accepts a name at the maximum boundary (128 chars)', () => {
    expect(() => describeEntryTool.input.parse({ name: 'a'.repeat(128) })).not.toThrow();
  });

  it('counts whitespace toward the raw 128-character limit', () => {
    expect(() => describeEntryTool.input.parse({ name: 'arxiv'.padEnd(129) })).toThrow();
  });

  it('rejects a megabyte-scale name', () => {
    expect(() => describeEntryTool.input.parse({ name: 'x'.repeat(1_000_000) })).toThrow();
  });

  it('accepts the longest identifiers the live fleet actually uses', () => {
    const realNames = [
      'https://github.com/cyanheads/pharmacogenomics-guidelines-mcp-server',
      'courtlistener_search_financial_disclosures',
      'openstates_get_legislators_by_location',
      'pharmacogenomics-guidelines-mcp-server',
      'faa-aircraft-registry-mcp-server',
      'nhtsa-vehicle-safety-mcp-server',
      'cyanheads-mcp-server',
      'cyanheads_search_catalog',
      'cyanheads_describe_entry',
    ];
    for (const name of realNames) {
      expect(name.length).toBeLessThanOrEqual(128);
      expect(() => describeEntryTool.input.parse({ name })).not.toThrow();
    }
  });

  it('rejects an unknown kind value', () => {
    expect(() => describeEntryTool.input.parse({ name: 'test-server', kind: 'unknown' })).toThrow();
  });

  it('rejects an unknown client value', () => {
    expect(() =>
      describeEntryTool.input.parse({ name: 'test-server', client: 'unknown-client' }),
    ).toThrow();
  });

  it('accepts all valid client values', () => {
    for (const client of [
      'claude-code',
      'cline',
      'codex',
      'cursor',
      'curl',
      'gemini',
      'streamable-http',
    ] as const) {
      expect(describeEntryTool.input.parse({ name: 'test-server', client }).client).toBe(client);
    }
  });

  it.each(['Cline', 'streamableHttp', 'http'])(
    'rejects the near-miss client value %j',
    (client) => {
      expect(() => describeEntryTool.input.parse({ name: 'test-server', client })).toThrow();
    },
  );

  it('accepts kind "tool"', () => {
    expect(() => describeEntryTool.input.parse({ name: 'test_tool', kind: 'tool' })).not.toThrow();
  });

  it('accepts kind "server"', () => {
    expect(() =>
      describeEntryTool.input.parse({ name: 'test-server', kind: 'server' }),
    ).not.toThrow();
  });

  it('keeps an owning server identifier of 1-128 characters', () => {
    for (const server of ['a', 'faa-aircraft-registry-mcp-server', 'a'.repeat(128)]) {
      expect(describeEntryTool.input.parse({ name: 'test_tool', server }).server).toBe(server);
    }
    expect(describeEntryTool.input.parse({ name: 'test_tool' }).server).toBeUndefined();
  });

  it('rejects a 129-character owning server identifier including whitespace', () => {
    expect(() =>
      describeEntryTool.input.parse({ name: 'test_tool', server: 'arxiv'.padStart(129) }),
    ).toThrow();
  });

  it('reads a blank owning server from a form client as omitted', () => {
    expect(describeEntryTool.input.parse({ name: 'test_tool', server: '' }).server).toBeUndefined();
  });

  it('advertises the same 1-128 character bounds for name and optional server', () => {
    const schema = z.toJSONSchema(describeEntryTool.input);
    for (const field of ['name', 'server']) {
      expect(schema.properties?.[field]).toMatchObject({
        type: 'string',
        minLength: 1,
        maxLength: 128,
      });
    }
    expect(schema.required).toEqual(['name']);
  });

  it('advertises optional kind and client enums without blank members', () => {
    const schema = z.toJSONSchema(describeEntryTool.input);
    expect(schema.required).toEqual(['name']);
    expect(schema.properties?.kind).toMatchObject({ type: 'string', enum: ['tool', 'server'] });
    expect(schema.properties?.client).toMatchObject({
      type: 'string',
      enum: ['claude-code', 'cline', 'codex', 'cursor', 'curl', 'gemini', 'streamable-http'],
    });
  });
});

describe('cyanheads_describe_entry — handler behavior', () => {
  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: () => Promise.resolve(FLEET_PAYLOAD),
      }),
    );
    initCatalogService(TEST_CONFIG, makeMockEmbeddings());
    await getCatalogService().initialize();
  });

  afterEach(() => {
    resetCatalogServiceForTests();
    vi.restoreAllMocks();
  });

  it('returns toolCount matching the fixture tool count', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'earthquake-mcp-server', kind: 'server' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('server');
    if (result.kind === 'server') {
      expect(result.toolCount).toBe(2);
    }
  });

  it('describes a tool sent with a blank server exactly as one sent without it', async () => {
    const omitted = await runToolContract(describeEntryTool, { name: 'earthquake_search' });
    const blank = await runToolContract(describeEntryTool, {
      name: 'earthquake_search',
      server: '',
    });
    expect(blank.isError).not.toBe(true);
    expect(blank.structuredContent).toEqual(omitted.structuredContent);
    expect(blank.structuredContent).toMatchObject({
      result: { kind: 'tool', server: 'earthquake-mcp-server' },
    });
  });

  it.each([
    { kind: 'tool', client: 'codex' },
    { kind: null, client: null },
  ])('preserves canonical enum values and optional-null repair for %j', async (fields) => {
    const result = await runToolContract(describeEntryTool, {
      name: 'earthquake_search',
      ...fields,
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      result: { kind: 'tool', name: 'earthquake_search', server: 'earthquake-mcp-server' },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('earthquake_search'),
        }),
      ]),
    );
  });

  it.each([{ kind: '' }, { client: '' }, { kind: '', client: '', server: '' }])(
    'treats blank optional fields %j as omitted on both response surfaces',
    async (fields) => {
      const omitted = await runToolContract(describeEntryTool, { name: 'earthquake_search' });
      const blank = await runToolContract(describeEntryTool, {
        name: 'earthquake_search',
        ...fields,
      });
      expect(blank.isError).not.toBe(true);
      expect(blank.structuredContent).toMatchObject({
        result: { kind: 'tool', name: 'earthquake_search', server: 'earthquake-mcp-server' },
      });
      expect(blank.structuredContent).toEqual(omitted.structuredContent);
      expect(blank.content).toEqual(omitted.content);
    },
  );

  it.each([
    { kind: 'TOOL' },
    { kind: ' ' },
    { kind: 17 },
    { client: 'CODEX' },
    { client: ' ' },
    { client: 17 },
  ])('keeps invalid optional values %j rejected with recovery', async (fields) => {
    const result = await runToolContract(describeEntryTool, {
      name: 'earthquake_search',
      ...fields,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_arguments' } },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('Invalid option: expected one of'),
        }),
      ]),
    );
  });

  it('tool result includes owning-server install snippets', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'earthquake_search', kind: 'tool' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('tool');
    expect(result.installSnippets).toHaveLength(13);
  });

  it('server result does not include a tool-only server field', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'earthquake-mcp-server', kind: 'server' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('server');
    // discriminatedUnion: 'server' branch has no 'server' field (that is on 'tool')
    expect((result as Record<string, unknown>).server).toBeUndefined();
  });

  it('resolves second server in fixture', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'arxiv-mcp-server', kind: 'server' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('server');
    if (result.kind === 'server') {
      expect(result.name).toBe('arxiv-mcp-server');
      expect(result.npm).toBe('@cyanheads/arxiv-mcp-server');
    }
  });

  it('resolves a tool from the second server', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'arxiv_search', kind: 'tool' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('tool');
    if (result.kind === 'tool') {
      expect(result.server).toBe('arxiv-mcp-server');
    }
  });

  it('filtering by client returns that client across local and remote transports', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({
      name: 'arxiv-mcp-server',
      kind: 'server',
      client: 'cursor',
    });
    const { result } = await describeEntryTool.handler(input, ctx);
    if (result.kind === 'server') {
      expect(result.installSnippets).toHaveLength(2);
      expect(result.installSnippets.every((s) => s.client === 'cursor')).toBe(true);
      expect(result.installSnippets.map((s) => s.transport).sort()).toEqual(['http', 'stdio']);
    }
  });

  it('http snippet reflects the actual endpoint from the catalog', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({
      name: 'arxiv-mcp-server',
      kind: 'server',
      client: 'claude-code',
    });
    const { result } = await describeEntryTool.handler(input, ctx);
    if (result.kind === 'server') {
      const http = result.installSnippets.find((s) => s.transport === 'http');
      expect(http?.payload).toContain('arxiv.caseyjhand.com');
    }
  });
});

describe('cyanheads_describe_entry — edge cases', () => {
  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: () => Promise.resolve(FLEET_PAYLOAD),
      }),
    );
    initCatalogService(TEST_CONFIG, makeMockEmbeddings());
    await getCatalogService().initialize();
  });

  afterEach(() => {
    resetCatalogServiceForTests();
    vi.restoreAllMocks();
  });

  it('auto-detects server kind for a name with hyphens and no underscores', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    // No explicit kind — hyphens → server
    const input = describeEntryTool.input.parse({ name: 'earthquake-mcp-server' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('server');
  });

  it('auto-detects tool kind for a name with underscores and no hyphens', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    // No explicit kind — underscores → tool
    const input = describeEntryTool.input.parse({ name: 'arxiv_search' });
    const { result } = await describeEntryTool.handler(input, ctx);
    expect(result.kind).toBe('tool');
  });

  it('returns not_found for a name with no hyphens or underscores', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'plainname' });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found for a known server name when kind="tool", naming the server', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'earthquake-mcp-server', kind: 'tool' });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      message:
        'No tool named "earthquake-mcp-server" in the catalog; it matches server "earthquake-mcp-server".',
      data: {
        reason: 'not_found',
        recovery: { hint: 'Set kind to "server" and call cyanheads_describe_entry again.' },
      },
    });
  });

  it('throws not_found for a known tool name when kind="server", naming the tool', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'earthquake_search', kind: 'server' });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      message:
        'No server named "earthquake_search" in the catalog; it matches tool "earthquake_search".',
      data: {
        reason: 'not_found',
        recovery: { hint: 'Set kind to "tool" and call cyanheads_describe_entry again.' },
      },
    });
  });

  it('names the server a stem resolves to when kind="tool"', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'arXiv', kind: 'tool' });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      message: 'No tool named "arXiv" in the catalog; it matches server "arxiv-mcp-server".',
      data: { reason: 'not_found' },
    });
  });

  it('keeps the plain message when the other kind’s match is outside the named server', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({
      name: 'earthquake-mcp-server',
      kind: 'tool',
      server: 'arxiv',
    });
    const err = await Promise.resolve(describeEntryTool.handler(input, ctx)).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({
      message: 'No tool named "earthquake-mcp-server" under server "arxiv" in the catalog',
      data: { reason: 'not_found', name: 'earthquake-mcp-server', server: 'arxiv' },
    });
    // A direct handler call carries no recovery of its own; the framework fills the declared one.
    expect((err as { data: Record<string, unknown> }).data).not.toHaveProperty('recovery');
  });

  it('unicode name that does not match catalog returns not_found', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: '地震_search' });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });
});

describe('cyanheads_describe_entry — security', () => {
  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: () => Promise.resolve(FLEET_PAYLOAD),
      }),
    );
    initCatalogService(TEST_CONFIG, makeMockEmbeddings());
    await getCatalogService().initialize();
  });

  afterEach(() => {
    resetCatalogServiceForTests();
    vi.restoreAllMocks();
  });

  it('output contains no env var names from server config', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'earthquake-mcp-server', kind: 'server' });
    const { result } = await describeEntryTool.handler(input, ctx);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('CATALOG_URL');
    expect(serialized).not.toContain('EMBEDDING_MODEL_ID');
    expect(serialized).not.toContain('SIMILARITY_FLOOR');
  });

  it('error for not_found does not leak internal catalog path or config', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    const input = describeEntryTool.input.parse({ name: 'nonexistent-server', kind: 'server' });
    const err = await Promise.resolve(describeEntryTool.handler(input, ctx)).catch(
      (e: unknown) => e,
    );
    const msg = String(err instanceof Error ? err.message : err);
    expect(msg).not.toContain('CATALOG_URL');
    expect(msg).not.toContain('test.example.com');
  });

  it.each([
    { name: 'https://user:PUBLIC_TEST_MARKER@example.test/mcp' },
    { name: 'https://arxiv.caseyjhand.com/mcp?token=PUBLIC_TEST_MARKER' },
    { name: 'arxiv_search', server: 'https://arxiv.caseyjhand.com/mcp#PUBLIC_TEST_MARKER' },
    { name: 'arxiv_search', server: ' //example.test/mcp?key=PUBLIC_TEST_MARKER ' },
  ])('keeps private URL components out of errors and logs for %j', async (args) => {
    const input = describeEntryTool.input.parse(args);
    const result = await runToolContract(describeEntryTool, input);
    expect(result.structuredContent).toHaveProperty('error.data.reason', 'not_found');
    expect(JSON.stringify(result.structuredContent)).not.toContain('PUBLIC_TEST_MARKER');
    expect(JSON.stringify(result.content)).not.toContain('PUBLIC_TEST_MARKER');
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
    expect(JSON.stringify((ctx.log as MockContextLogger).calls)).not.toContain(
      'PUBLIC_TEST_MARKER',
    );
  });

  it('keeps ordinary URL and scoped package misses intact', async () => {
    const args = { name: '@other/arxiv-mcp-server', server: 'https://example.test/mcp' };
    const result = await runToolContract(describeEntryTool, args);
    expect(result.structuredContent).toMatchObject({
      error: { data: { ...args, reason: 'not_found' } },
    });
    for (const id of Object.values(args)) expect(JSON.stringify(result.content)).toContain(id);
  });

  it('injection string in name field does not cause unhandled throw', async () => {
    const ctx = createMockContext({ errors: describeEntryTool.errors });
    // Has hyphens so auto-detects as server; not in catalog → not_found
    const input = describeEntryTool.input.parse({
      name: "'; DROP TABLE servers; --injection-server",
    });
    await expect(describeEntryTool.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('format() output contains no env var names', () => {
    const output = {
      result: {
        kind: 'server' as const,
        name: 'earthquake-mcp-server',
        displayName: 'Earthquake',
        description: 'Seismic data.',
        version: '0.2.1',
        npm: '@cyanheads/earthquake-mcp-server',
        github: 'https://github.com/cyanheads/earthquake-mcp-server',
        endpoint: 'https://earthquake.caseyjhand.com/mcp',
        auth: 'none',
        toolCount: 2,
        tools: [
          { name: 'earthquake_search', description: 'Query seismic events by location.' },
          { name: 'earthquake_get_feed', description: 'Fetch real-time USGS earthquake feed.' },
        ],
        installSnippets: [],
      },
    };
    const blocks = describeEntryTool.format!(output);
    const text = blocks.map((b) => ('text' in b ? b.text : '')).join('');
    expect(text).not.toContain('CATALOG_URL');
    expect(text).not.toContain('API_KEY');
    expect(text).not.toContain('SECRET');
  });
});
