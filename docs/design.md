# cyanheads-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `cyanheads_search_catalog` | Semantic search across fleet tools and servers, or a name-ordered listing when the query is omitted. Returns matches with full catalog descriptions and the server each tool belongs to. | `query`, `scope`, `category`, `limit`, `offset`, `serversOffset` | `readOnlyHint: true`, `openWorldHint: false` |
| `cyanheads_describe_entry` | Description, tool list, connection URL, and per-client install snippets for a named tool or server. | `name`, `server`, `kind`, `client` | `readOnlyHint: true`, `openWorldHint: false` |
| `cyanheads_invoke` *(Phase 2)* | Passthrough dispatch to a fleet backend. Deferred. | — | — |

### Resources

None. See "Resources" section for rationale.

### Prompts

None.

---

## Overview

`cyanheads-mcp-server` is a discovery server for the cyanheads MCP fleet. An agent connecting to one endpoint (`https://cyanheads.caseyjhand.com/mcp`) sees two tools — `cyanheads_search_catalog` and `cyanheads_describe_entry` — and uses them to discover and install cataloged hosted and local-only servers in their own client.

**Primary use case.** A user adds `cyanheads.caseyjhand.com/mcp` to their MCP client. From then on, their agent can answer "what server handles X?" via semantic search, and "how do I add that server to my client?" via per-client install snippets — without the user maintaining a sprawling local MCP config.

**Audience.**

| Surface | Who it's for | What they need |
|:--|:--|:--|
| The hosted endpoint | Users of MCP clients (Claude Desktop, Claude Code, Cursor, Cline) | One URL to add. Marketing-style README, not a developer scaffolding guide. |
| The source repo | The operator (cyanheads) and the rare cloner | Architecture, model choice, deploy notes — kept at the bottom of the README, expanded in this doc. |

The repo is open source but the hosted endpoint is the product. README positioning reflects that.

---

## Requirements

- Two tools only in Phase 1: `cyanheads_search_catalog` (semantic), `cyanheads_describe_entry`.
- Semantic search is P0 — float cosine similarity, not token overlap.
- Catalog is fetched at startup from `https://caseyjhand.com/fleet.json`. The portfolio owns and produces this file; the server is a consumer.
- Document embeddings are baked into `fleet.json` at portfolio build time. The server never embeds documents — only queries.
- Document and query embeddings must use the same model. The fleet payload declares its model id; the server refuses to load if its runtime model id doesn't match.
- Each semantic search embeds the query once. Listings skip embedding.
- `cyanheads_describe_entry` returns available snippets for every client or just the selected `client`. Only hosted servers have HTTP snippets.
- Phase 1 runs on the VPS (stdio + HTTP). No Cloudflare Workers / Vectorize / KV / D1 dependencies.
- The catalog refreshes by polling `fleet.json` on a configurable interval (default 1 hour). Document embeddings come along for free since they live in the same file.

---

## Embedding Architecture

The single most important property: **document embeddings are produced once, at portfolio build time, and shipped inside `fleet.json`. The server only embeds the user's query at runtime.** No vector database, no separate embeddings file, no webhook between portfolio and server.

### Model

| Field | Value |
|:--|:--|
| Model | `Snowflake/snowflake-arctic-embed-m-v1.5` |
| Params | 110M |
| Architecture | BERT (`feature-extraction` pipeline) |
| Native dims | 768 |
| Stored dims (Matryoshka truncated) | **256** |
| Query prefix | `"Represent this sentence for searching relevant passages: "` |
| License | Apache 2.0 |
| Runtime | `@huggingface/transformers` 4.3.1; native ONNX CPU for npm/Docker, ONNX WASM for MCPB |
| Source | [Snowflake/snowflake-arctic-embed-m-v1.5 on HF](https://huggingface.co/Snowflake/snowflake-arctic-embed-m-v1.5) |

Matryoshka truncation to 256 dims preserves ~99% of full-768 quality per Snowflake's published evaluation and stores one-third as many vector components per catalog entry.

### Build-time pipeline (portfolio)

```
caseyjhand-portfolio/scripts/build-fleet-json.ts
  1. Load MCP_SERVERS list from src/data/mcp-servers.ts
  2. For each server (concurrent pool of 8):
     - GET /mcp → server.{name, version, description}, auth.mode
     - POST tools/list → [{ name, description }, ...]
  3. Load embedding model (cached on subsequent builds)
  4. For each tool and server:
     - Embed `{name}: {description}` at 768 dims
     - Truncate to first 256 dims (Matryoshka)
     - Normalize to unit length (precomputed for cosine via dot product)
  5. Write public/fleet.json with:
     - Top-level: version "2", generatedAt, embeddingModel, embeddingDims, embeddingQueryPrefix
     - Per-server: existing metadata + embedding: number[256]
     - Per-tool: existing metadata + embedding: number[256]
```

Document embeddings are recomputed during portfolio deployment; cost grows with catalog size and depends on the model cache.

### Runtime pipeline (server)

```
cyanheads-mcp-server startup:
  1. Fetch fleet.json from CATALOG_URL
  2. Validate schema (Zod), including a nonempty servers array. Normalize identical exact-identity duplicates, then verify embeddingModel matches expected. Refuse to load on conflicts or mismatch.
  3. Normalize each server and tool vector in float64, then pack the rows as a single Float32Array of length (numDocs × 256) for cache locality. A vector with the wrong dimension or all zeros refuses the load (step 2 already refused non-finite components); norms more than 1e-4 from 1 log one bounded warning.
  4. Index exact and case-insensitive names, retaining all tool owners in payload order. Index exact server aliases separately.
  5. Load @huggingface/transformers with the same model id
  6. Start poll timer: every CATALOG_REFRESH_SECONDS, re-fetch; if generatedAt changed, swap in new vectors atomically

cyanheads_search_catalog handler:
  1. Validate the 500-character raw ceiling and non-whitespace content, trim → prepend query prefix → embed query → truncate to 256 → normalize
  2. Score the requested scope against one catalog snapshot and discard scores below SIMILARITY_FLOOR
  3. Rank matching rows by descending score, then name. Keep the best excluded row separately if it beats every included score or none qualify inside the category.
  4. Slice from offset by min(limit, 1000). For tools, page the full filtered server roll-up independently by serversOffset (cap 10).
  5. Return cosine scores and combine any category and paging guidance in one notice.

cyanheads_search_catalog handler, query omitted (list mode):
  1. Skip embedding and the similarity floor; take every entry in the scope that passes the category filter
  2. Sort by name, then owning server; slice from offset by min(limit, 1000)
  3. Return rows without score, with no effectiveQuery and no servers roll-up
```

### Refresh cadence

The catalog changes only when Casey edits `caseyjhand-portfolio/src/data/mcp-servers.ts` and pushes — at most weekly, often less. The server polls hourly by default (`CATALOG_REFRESH_SECONDS=3600`). The freshness floor is "fleet.json change → up to 1 hour later, served on VPS." If we ever need faster propagation, a manual restart pulls immediately or a Cloudflare Pages deploy hook → VPS endpoint can push.

No vector DB. No webhook required for v0. The fleet.json itself is the contract.

---

## Catalog Record Shape

```ts
/** Top-level fleet.json payload. Version "2" introduces baked embeddings. */
interface FleetPayload {
  version: '2';
  generatedAt: string;                  // ISO 8601 UTC
  embeddingModel: string;               // e.g. "Snowflake/snowflake-arctic-embed-m-v1.5"
  embeddingDims: number;                // e.g. 256
  embeddingQueryPrefix: string;         // applied to query at runtime, never to docs
  servers: CatalogRecord[];
}

/** A single tool entry, with its embedding inlined. */
interface CatalogTool {
  name: string;                         // snake_case (e.g. "earthquake_search_events")
  description: string;
  embedding: number[];                  // length === FleetPayload.embeddingDims, L2-normalized
}

/** A single fleet server record, with its embedding inlined. */
interface CatalogRecord {
  name: string;                         // github basename ("arxiv-mcp-server")
  displayName: string;                  // set by the producer to the server name ("arxiv-mcp-server")
  description: string;                  // from server.description on GET /mcp
  category: 'research' | 'government' | 'public-data' | 'utility';
  endpoint?: string;                    // hosted URL — drives remote/HTTP snippets; absent for local-only servers
  npm: string;                          // "@cyanheads/arxiv-mcp-server" — drives local/stdio snippets
  github: string;
  version: string;                      // captured at generation time
  auth: string;                         // required in fleet.json, exposed by describe only with endpoint
  requiredEnvVars?: string[];           // env vars the server's manifest marks isRequired; scaffolded into JSON snippets
  composesWith?: string[];              // maintainer-written names of servers that compose with this one, in published order; an entry may name no catalog server
  embedding: number[];                  // length === FleetPayload.embeddingDims, L2-normalized
  tools: CatalogTool[];
}

/** Install snippet — generated at describe-time from CatalogRecord, never stored in fleet.json. */
interface InstallSnippet {
  client: ClientId;
  transport: 'stdio' | 'http';          // stdio = local (npx); http = remote (hosted endpoint)
  label: string;
  payload: string;
}

type ClientId = 'claude-code' | 'cline' | 'codex' | 'cursor' | 'curl' | 'gemini' | 'streamable-http';
```

Embeddings are L2-normalized at build time so the runtime cosine similarity collapses to a dot product. The server normalizes them again at load, so a vector the producer left at another length still scores as a cosine.

---

## Per-Client Install Snippet Registry

Two transports per server, generated at describe time:

- **Local (stdio)** — built from `record.npm` as `npx -y <pkg>`. Available for **every** published server.
- **Remote (HTTP)** — built from `record.endpoint`. Emitted **only** when the record has an endpoint (hosted servers).

### Supported clients

| Client | stdio (local) | http (remote) | Format |
|:-------|:--------------|:--------------|:-------|
| `claude-code` | ✓ | ✓ | `claude mcp add` CLI command |
| `cline` | ✓ | ✓ | `cline_mcp_settings.json` JSON — `type: 'stdio'` locally, `type: 'streamableHttp'` remotely |
| `codex` | ✓ | ✓ | `codex mcp add` CLI command |
| `cursor` | ✓ | ✓ | `mcpServers` JSON, no `type` field |
| `gemini` | ✓ | ✓ | `gemini mcp add` CLI command |
| `streamable-http` | ✓ | ✓ | generic `mcpServers` JSON (with `type`) — the stdio form loads in Claude Desktop; the http form (`type: 'http'`) names no client |
| `curl` | — | ✓ | legacy `initialize` connectivity probe — no stdio analog |

Each label names only clients that load its payload. Claude Desktop's config file takes local stdio servers; it adds remote servers through Settings → Connectors, so no http snippet names it. Cline reads `type: 'streamableHttp'` for Streamable HTTP and treats an untyped URL entry as SSE, so it gets its own http snippet rather than the generic one.

A hosted server yields 13 snippets (6 stdio + 7 http); a local-only server yields 6 (stdio only). Required env vars (`record.requiredEnvVars`) are scaffolded as empty-valued `env` keys in the JSON configs so the caller knows what to set; CLI snippets stay bare. Each snippet carries a `transport` field, and `cyanheads_describe_entry` groups them into "Local install" and "Remote install" sections.

Tool descriptions carry the same owning-server connection metadata and client-filtered snippets as server descriptions. A requested `curl` client on a local-only entry still returns successful metadata, with `installSnippets: []` and an `installNotice` explaining the HTTP requirement and naming `codex` for the next describe call. Required environment variables render independently of snippet availability.

### Registry location

`src/services/catalog/snippets.ts` — two factory lists (`STDIO_FACTORIES`, `HTTP_FACTORIES`); `buildAllSnippets(record)` returns every stdio snippet plus the http snippets when `record.endpoint` is present.

### Snippet formats

All hosted servers run Streamable HTTP. The legacy `sse` transport tag is never emitted.

```ts
// Local (stdio) — from record.npm
claude-code:      claude mcp add --transport stdio ${name} -- npx -y ${npm}
cline:            { mcpServers: { [name]: { type: 'stdio', command: 'npx', args: ['-y', npm], env? } } }
codex:            codex mcp add ${name} -- npx -y ${npm}
cursor:           { mcpServers: { [name]: { command: 'npx', args: ['-y', npm], env? } } }
gemini:           gemini mcp add ${name} npx -y ${npm}
streamable-http:  { mcpServers: { [name]: { type: 'stdio', command: 'npx', args: ['-y', npm], env? } } }

// Remote (http) — from record.endpoint
claude-code:      claude mcp add --transport http ${name} ${endpoint}
cline:            { mcpServers: { [name]: { type: 'streamableHttp', url: endpoint } } }
codex:            codex mcp add ${name} --url ${endpoint}
cursor:           { mcpServers: { [name]: { url: endpoint } } }
gemini:           gemini mcp add --transport http ${name} ${endpoint}
streamable-http:  { mcpServers: { [name]: { type: 'http', url: endpoint } } }
curl:             curl -X POST ${endpoint} -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream'
                    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25",...}}'
                    (legacy initialize probe; no MCP-Protocol-Version header, which the spec requires only after initialization)
```

---

## Tool Specifications

### `cyanheads_search_catalog`

**Description:** Search fleet tools and servers by natural-language description. Returns ranked matches with the full catalog description of each entry and the server each tool belongs to. Omit query to list every tool or server in name order instead, optionally filtered by category. Use scope "servers" to find which server handles a workflow; use the default scope "tools" to find specific tools.

**Input schema:**

```ts
z.object({
  query: z.preprocess(blankAsUnset, z.string().min(1).max(500).regex(/\S/u).optional()).describe(
    'Natural language search query. Describe what you want to accomplish, a workflow, or a capability area. 1-500 raw characters; surrounding whitespace is trimmed. Must contain non-whitespace text. Omit to list every entry in the scope in name order instead.'
  ),
  scope: z.preprocess(blankAsUnset, z.enum(['tools', 'servers']).default('tools')).describe(
    'What to search or list. "tools" returns individual tool matches; "servers" returns server-level matches.'
  ),
  category: z.preprocess(blankAsUnset, z.enum(['research', 'government', 'public-data', 'utility']).optional()).describe(
    'Filter by catalog category. Omit to include all categories. Categories are catalog labels, not publisher types (a federal agency API can be public-data), so set this only when you know the label. For a query, the notice names a stronger match outside the category if one exists.'
  ),
  limit: z.number().min(1) /* whole numbers only; maximum 1000 only when CATALOG_CLAMP_LIMITS=false */.default(5).describe(
    'Maximum number of results to return. Default 5; one call returns at most 1000, with a notice naming the offset to continue from when more matches follow.'
  ),
  offset: z.number().int().min(0).default(0).describe('Result offset. Use nextOffset with the same query, scope, category, and limit; pages use the current catalog.'),
  serversOffset: z.number().int().min(0).default(0).describe('Independent server roll-up offset (10 per page). Use nextServersOffset; must be zero in servers scope and when query is omitted.'),
})
```

`blankAsUnset` reads `''` as unset, so a form client's untouched field neither fails validation nor sets a value. `tools/list` advertises `limit` as an integer with `minimum: 1` and no `maximum`; with `CATALOG_CLAMP_LIMITS=false` it advertises and enforces `maximum: 1000`.

**Output schema:**

```ts
z.object({
  offset: z.number().describe('Current result offset.'),
  nextOffset: z.number().nullable().describe('Next result offset or null when exhausted.'),
  serversOffset: z.number().optional().describe('Current roll-up offset; tools scope only.'),
  nextServersOffset: z.number().nullable().optional().describe('Next roll-up offset or null when exhausted; tools scope only.'),
  results: z.array(z.object({
    name: z.string().describe(
      'Tool name (snake_case) or server name (kebab-case) depending on scope.'
    ),
    server: z.string().describe(
      'Server package name that owns this tool. Same as name when scope is "servers". Pass name and server to cyanheads_describe_entry to describe exactly this row.'
    ),
    brief: z.string().describe("The tool's full catalog description, or the server's description in servers scope."),
    category: z.enum(['research', 'government', 'public-data', 'utility']).describe(
      'Catalog category for the owning server.'
    ),
    score: z.number().optional().describe(
      'Cosine similarity between query and entry, in [0, 1]. Higher is better. Compare only within a single response. Absent when query is omitted.'
    ),
  })).describe('Ranked matches, best first; with query omitted, every listed entry in name order.'),
  scope: z.enum(['tools', 'servers']).describe('Scope that was searched.'),
  servers: z.array(z.object({
    name: z.string().describe('Server package name.'),
    brief: z.string().describe('One-line description of what the server does.'),
    category: z.enum(['research', 'government', 'public-data', 'utility']).describe(
      'Catalog category.'
    ),
    matchedTools: z.number().describe("Count of this server's tools in the full match set."),
    topScore: z.number().describe("Best cosine similarity among this server's matched tools."),
  })).optional().describe(
    'Roll-up of distinct servers across the full match set, before the limit slice.'
  ),
  serversTotal: z.number().optional().describe(
    'Total distinct servers in the full match set, before the cap of 10.'
  ),
})
```

**Enrichment block** — reaches both `structuredContent` and the `content[]` trailer, never the domain return:

```ts
enrichment: {
  effectiveQuery: z.string().optional().describe('The query that was searched. Absent when query is omitted.'),
  totalCount: z.number().describe('Total relevant matches, or listed entries when query is omitted, before the limit was applied.'),
  truncated: z.boolean().optional().describe('True when limit exceeded the 1000-per-call cap and more matches follow this page.'),
  shown: z.number().optional().describe('Results returned on this capped page.'),
  cap: z.number().optional().describe('Per-call result cap that was applied.'),
  notice: z.string().optional().describe('Guidance for zero matches, an exhausted page, or more results beyond the 1000-per-call cap (includes the continuation offset). Also names the best match outside the category if it meets the similarity floor and beats every in-category match across all pages.'),
}
```

**Notes:**
- No `phase` field. Output shape is stable; score is always cosine similarity.
- `totalCount` reflects the post-threshold count. A configurable minimum similarity (default `SIMILARITY_FLOOR=0.3`) suppresses noise from cold queries; results below the floor don't appear in `results` or `totalCount`.
- List mode: `query` omitted, `null`, or exactly `""` lists every entry in the scope in name order, then owning server, optionally filtered by `category`. It embeds nothing and applies no similarity floor; rows carry no `score`, the response no `effectiveQuery` and no server roll-up, and `totalCount` counts the listed entries. A nonzero `serversOffset` fails with `invalid_servers_offset`. A whitespace-only query still fails validation.
- Only the exact empty string reads as unset on `scope` and `category`; `" "` or `"TOOLS"` still fail validation.
- The `servers` roll-up is present only for `scope: 'tools'` searches, ordered by `topScore` descending (name-tiebroken) and capped at 10 per page; `serversTotal` carries the true distinct count. `matchedTools` and `topScore` come from the full tool match set, independently of both offsets and the result limit. Each roll-up row's description and category come from the catalog snapshot that scored its tools, so a background refresh during the query cannot blank a row.
- `offset` and `serversOffset` default to zero and advance independently through nullable `nextOffset` and `nextServersOffset`. Continue with the same query, scope, category, and limit. Pages use the current catalog; a refresh can change ordering. Beyond-end offsets return empty pages with the full totals and null continuation. Servers scope omits every roll-up field and rejects a nonzero `serversOffset`.
- Zero matches return `results: []` and broadening guidance. With both `query` and `category`, the strongest excluded match replaces generic advice if it meets the floor and no included match qualifies. With included matches, it must strictly outscore the best across all pages. Ties, weaker matches and below-floor rows produce no category hint.
- The `notice` names that entry, its category and its score (three decimals) on both surfaces. It keeps any past-end or truncation guidance and advises removing `category` and restarting at offset 0 on later pages. The excluded row never enters the results, totals, roll-up or either pagination sequence.
- `limit` is a whole number of at least 1, and one call returns at most 1000 results. A larger `limit` is served at 1000, not rejected, since it has one reading: when more matches follow, `ctx.enrich.truncated` adds `truncated: true`, `shown`, `cap: 1000`, and a `notice` naming the requested limit, the remaining count, and `nextOffset` (`limit 5000 exceeds the per-call cap of 1000; 23 more results follow. Continue with offset 1000.`). A page that holds every remaining match carries no truncation fields. `nextOffset` and `totalCount` keep their formulas, so continuing with the same oversized `limit` pages through every match exactly once. The cap bounds response size, not work: the full match set is ranked before the slice. A clamped call increments the `mcp.input.count_clamped` counter, and the search log line records the served limit. `CATALOG_CLAMP_LIMITS=false` advertises and enforces `maximum: 1000`, so a larger `limit` is rejected.

**Error contract:**

```ts
errors: [
  { reason: 'invalid_servers_offset', code: JsonRpcErrorCode.ValidationError,
    when: 'A nonzero serversOffset is supplied in servers scope or with query omitted.',
    recovery: 'Set serversOffset to zero in servers scope and when query is omitted; use offset to page results.' },
  { reason: 'catalog_empty', code: JsonRpcErrorCode.ServiceUnavailable,
    when: 'Catalog has not finished loading.',
    recovery: 'Retry in a few seconds; the catalog is still loading.',
    retryable: true },
]
```

**`format()` parity:** renders `scope`, offsets and continuation, each result's `name`, `server`, `brief`, `category`, `score` (when present), and the `servers` roll-up. Both tool formatters preserve catalog descriptions as literal text in delimiter-sized framework code blocks. Single-line identifiers use delimiter-sized code spans; multiline metadata and snippet payloads use code blocks. Structured values remain verbatim.

**Auth:** none in v0. Scope `tool:cyanheads_search_catalog:read` if/when auth is enabled.

### `cyanheads_describe_entry`

**Description:** Return the description and install snippets for a named tool or server. For tools: the description, owning server, and connection metadata. For either kind: local (stdio, via npx) install snippets for every published server, plus remote (HTTP) connection snippets when a hosted endpoint exists — for every supported client, or one client via the client parameter.

Tool entries include the owning server. Server entries include the full tool inventory. Both kinds carry `npm`, `github`, `installSnippets`, and optional `requiredEnvVars`, `composesWith` and `installNotice`. Only hosted entries include `endpoint` and `auth`, rendered together under **Remote install (HTTP)**. Catalog entries contain descriptions. Tool schemas come from the connected server’s `tools/list`.

**Input schema:**

```ts
z.object({
  name: z.string().min(1).max(128).describe(
    'Tool name ("earthquake_search_events"), server name ("earthquake-mcp-server") or stem ("earthquake"). Exact names win, then unique case-insensitive matches. Also accepts an exact npm package, GitHub URL (optional trailing / or .git) or hosted endpoint identifying one server. 1-128 characters before trimming. Use cyanheads_search_catalog to discover names.'
  ),
  server: z.preprocess(blankAsUnset, z.string().min(1).max(128).optional()).describe(
    'Owning server name, stem, npm package, GitHub URL or endpoint. Same lookup as name, 1-128 characters before trimming. Required for a tool with multiple owners. For a server lookup, both identifiers must resolve to the same server.'
  ),
  kind: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['tool', 'server']).optional()).describe(
    'Whether name refers to a tool or server. Omit to infer a tool from underscores or a server from hyphens, otherwise try both. A matching server identifier can contain either character.'
  ),
  client: z.preprocess((v) => (v === '' ? undefined : v), z.enum(CLIENT_IDS).optional()).describe(   // 'claude-code' | 'cline' | 'codex' | 'cursor' | 'curl' | 'gemini' | 'streamable-http'
    'Return install snippets for this client only (both local and remote transports when available). "streamable-http" selects the generic mcpServers JSON; "curl" selects a connectivity probe for hosted servers. Omit for all supported clients.'
  ),
})
```

**Output schema** — `z.object({ result: z.discriminatedUnion('kind', [...]) })`. The framework's `tool()` requires a top-level `ZodObject`; the discriminated union is wrapped in `result` so `format()` can dispatch on `result.kind`. Branches as documented in `describe-entry.tool.ts`. Both branches carry the optional `composesWith: string[]`: the server maintainer's list of servers that compose with the described server (for a tool, its owning server's list), in published order and as published, so an entry may name no catalog server. It is omitted when the catalog lists none; the self record has none. `content[]` renders it as a `## Composes with` bullet list after the description, followed by "Describe any of these with cyanheads_describe_entry." The catalog payload `version` stays `"2"`.

**Server resolution:** exact name, then unique case-insensitive name, then the self record (`cyanheads-mcp-server`). A name matching none of those is retried once as `<name>-mcp-server` through the same three steps, so a stem (`pubmed`) resolves to `pubmed-mcp-server` and `cyanheads` to the self record. A full name wins over its stem. A case-insensitive name several servers share resolves to nothing and is not retried, and a prefix several servers share (`noaa`) is not a stem and resolves to nothing. The `server` input resolves the same way.

**Identifiers.** Validate the 1–128 character bounds before trimming `name` and `server`. Only `server: ""` counts as an omitted owner. Whitespace alone matches nothing. After both name passes miss, try an exact catalog `npm`, `github` (also with a trailing `/` or `.git`) or `endpoint`. Multiple fields on one record count once. A shared remote alias stays unresolved. Where no remote alias exists, a self alias follows the canonical `cyanheads-mcp-server` lookup, including a remote replacement or an ambiguous spelling.

**Kind detection.** Explicit `kind` wins. Otherwise `_` implies a tool, then `-` implies a server. A name with neither character can match both kinds and fails with `ambiguous_kind` if both match. A server alias can contain either character. When inferring the kind, a matching tool name takes precedence over an alias.

**`not_found`:** the message names the kind searched (the kind set or auto-detected, else "tool or server") and the `server` scope when `server` was given. When the other kind has the name, it names that match and the recovery hint reads `Set kind to "<other kind>" and call cyanheads_describe_entry again.`

**Spelling suggestions.** Only after that recovery check, `closest()` considers the searched kinds. With `server` set it considers only that owner’s tools, so an unknown owner or a server-only lookup yields none. `closest-names.ts` compares lowercase names by Levenshtein distance, taking the smaller distance to a server’s full name or stem. For a nonempty input of length `n`, accept distances up to `max(1, floor(n / 5))` or a prefix of at least four characters. Return up to three distinct canonical names ordered by distance, then name, in `error.data.closest` and the error message. No candidates means no `closest` field.

**Tool resolution:** without `server`, a tool name resolves to every row with that exact spelling, else to every row of a case-insensitive match that has one spelling; several spellings resolve to nothing. More than one owning row fails with `ambiguous_owner` (`ValidationError`), naming the owners in payload order in the message and `data.owners`. With `server`, the server resolves like a server name, then the tool name matches that owner's rows exactly, then by unique case-insensitive match; a server name must resolve to the same server. The self record answers only when no remote candidate exists, or when `server` names this server and its remote entry lacks the tool.

**Error contract:** `not_found`, `ambiguous_kind`, `ambiguous_owner`, `catalog_empty`. See `describe-entry.tool.ts` for full text.

---

## Resources

None. The catalog has no stable per-record URI worth bookmarking, and a `fleet://catalog` dump would be too large and unscoped to be useful injected context. All catalog data is reachable via the two tools above.

---

## Service Layer

### `CatalogService`

Owns the in-memory catalog and search.

The provider collapses identical exact-case tool duplicates within each server, then identical server records after tool normalization, keeping the first in payload order. Conflicting descriptions, metadata, or vectors reject the payload before index replacement. A bounded load-time warning reports collapsed identities. Distinct case variants and identical tool spellings under different owners remain distinct inventory rows. This keeps search, descriptions, counts, and packed vectors consistent while accepting catalogs with harmless repeated records. Empty server arrays fail validation; zero-tool servers remain valid.

The service computes each server and tool vector's norm in float64 from the payload values, scaled by the vector's largest component so squaring can neither overflow nor underflow, and packs the normalized row, so every score is a cosine and no packed component can overflow float32. A vector with the wrong dimension or all zeros rejects the payload, naming the server or `server/tool`; a non-finite component already failed schema validation in the provider, which names its payload path. A load whose input norms deviate from 1 by more than `1e-4` logs one warning with the count, the largest deviation, and up to ten identities. The index is built in full before it replaces the previous one, so a failed refresh retains the prior records, vectors, lookups, counts, and initialization timestamp, and logs why.

```ts
interface ICatalogService {
  /** Fetch fleet.json, validate, build vector index, load embedding model. */
  initialize(): Promise<void>;

  /** Rank in-scope matches at or above the floor before pagination. */
  search(params: {
    query: string;
    scope: 'tools' | 'servers';
    category?: CatalogCategory;
  }): Promise<CatalogRanking>;

  /** Every entry in the scope that passes the category filter, unranked: no embedding, no floor. Ordered by name, then owning server. */
  list(params: { scope: 'tools' | 'servers'; category?: CatalogCategory }): CatalogEntry[];

  /**
   * Every candidate row in payload order: all owners of the exact name, else
   * all owners of a single-spelling case-insensitive match, else this server's
   * own tool. `server` narrows to one owner (resolved by `getServer()`, including aliases)
   * and reaches the self tool when it names this server. The caller turns several
   * candidates into `ambiguous_owner`. Output is canonical.
   */
  getTool(name: string, server?: string): CatalogToolEntry[];

  /**
   * Exact remote lookup first, then a unique case-insensitive remote match,
   * then the static self record for `cyanheads-mcp-server`. A name with none of
   * those is retried once as `<name>-mcp-server`, so a stem resolves. Ambiguous
   * folds return null. Only after both passes miss, try a unique exact alias.
   */
  getServer(name: string): CatalogRecord | null;

  /** Up to three canonical names for a miss, scoped to the owner’s tools when supplied. */
  closest(name: string, kind?: 'server' | 'tool', server?: string): string[];

  /** List all categories present in the catalog. */
  listCategories(): CatalogCategory[];

  /** Stop the refresh timer. */
  shutdown(): void;

  /** Catalog metadata for diagnostics. */
  stats(): { toolCount: number; serverCount: number; initializedAt: string; embeddingModel: string };
}

type CatalogCategory = 'research' | 'government' | 'public-data' | 'utility';

type CatalogToolEntry = CatalogTool & { serverRecord: CatalogRecord };

/** One catalog row: a tool, or a server in servers scope. `list()` returns these. */
interface CatalogEntry {
  name: string;
  server: string;
  brief: string;      // the full catalog description
  category: CatalogCategory;
}

interface CatalogSearchResult extends CatalogEntry {
  score: number;      // cosine similarity 0-1
  serverRecord: CatalogRecord;   // the owning server from the index snapshot that scored this row
}

interface CatalogRanking {
  matches: CatalogSearchResult[];
  strongerMatch?: CatalogSearchResult;  // best qualifying excluded row, only when it beats all matches
}
```

### `EmbeddingsRuntime`

Wraps `@huggingface/transformers`'s `feature-extraction` pipeline. Single instance, loaded once at startup, kept warm.

```ts
interface IEmbeddingsRuntime {
  /** Model id this runtime is loaded with. Must match FleetPayload.embeddingModel. */
  readonly modelId: string;

  /** Embed a query string. Applies the query prefix and Matryoshka truncation. Returns an L2-normalized vector. */
  embedQuery(text: string, dims: number, queryPrefix: string): Promise<Float32Array>;
}
```

The runtime is shared between the catalog initialization sanity-check (verifies model loads) and the search hot path.

The MCPB packaging step stages a separate adapter and local ONNX WASM assets, then rewrites only the staged embedding import. The npm build retains its native backend. Both paths use fp32 inference, CLS pooling, the catalog's query prefix, and the same Matryoshka truncation and normalization. WASM runs with one thread and stores downloaded model files in a filesystem cache honoring `HF_HOME` / `TRANSFORMERS_CACHE`. Transformers stays pinned to 4.3.1 because the adapter uses its internal ONNX injection point; upgrades require verifying that integration and search parity again.

### `RemoteJsonCatalogProvider`

Fetches `CATALOG_URL`, validates the v2 payload with Zod, and requires a nonempty server array. Identical exact-name duplicates collapse after nested tool normalization; conflicting records fail before the service replaces its index. The service checks the model, normalizes and validates every vector, and owns the cached index.

---

## Config / Env Vars

| Env Var | Required | Default | Description |
|:--------|:---------|:--------|:------------|
| `CATALOG_URL` | No | `https://caseyjhand.com/fleet.json` | Remote fleet.json endpoint. Absolute URL; must return a valid `FleetPayload` (version "2"). |
| `CATALOG_FETCH_TIMEOUT_MS` | No | `10000` | HTTP fetch timeout in integer milliseconds, `1`–`2147483647`. |
| `CATALOG_REFRESH_SECONDS` | No | `3600` | Background poll interval. Server re-fetches and swaps if `generatedAt` changed. `0` disables; positive values up to `2147483.647` seconds use the runtime's millisecond timer resolution. |
| `EMBEDDING_MODEL_ID` | No | `Snowflake/snowflake-arctic-embed-m-v1.5` | Must match `FleetPayload.embeddingModel`; mismatch is a startup error. |
| `SIMILARITY_FLOOR` | No | `0.3` | Minimum cosine similarity for a result to appear in `cyanheads_search_catalog` output. Must be within `[0, 1]`. |
| `CATALOG_CLAMP_LIMITS` | No | `true` | Boolean string. `true` serves a `cyanheads_search_catalog` `limit` above 1000 at 1000 with a disclosure and advertises no `maximum`; `false` advertises and enforces `maximum: 1000`, rejecting a larger `limit`. |
| `MCP_AUTH_MODE` | No | `none` | Framework default for v0 public discovery. |

Framework env vars (`MCP_TRANSPORT_TYPE`, `MCP_HTTP_PORT`, …) are owned by `@cyanheads/mcp-ts-core`.

---

## Auth Model

v0 ships as `MCP_AUTH_MODE=none`. The hosted endpoint is a public discovery surface — no JWT, no scope checks, no per-tenant state. Tool definitions still carry `auth: ['tool:cyanheads_search_catalog:read']` etc. so a future gateway deployment can toggle JWT/oauth and have scope enforcement work without code changes.

---

## Storage and Infrastructure

| Layer | Tech | Notes |
|:------|:-----|:------|
| Catalog source | `https://caseyjhand.com/fleet.json` on Cloudflare Pages | Static asset, regenerated by `caseyjhand-portfolio/scripts/build-fleet-json.ts` on every portfolio deploy. |
| Embedding production | Portfolio build script, `@huggingface/transformers` | Document vectors baked into fleet.json. Build container is CPU; model weights cached between builds where possible. |
| Catalog in server | In-memory Float32Array (packed) + Maps for name lookup | One fetch at startup, polled every hour. Atomic swap on change. |
| Query embedding | `@huggingface/transformers` loaded once at startup | CPU inference, ~30-50ms per query on the VPS. |
| Search | In-memory dot product over normalized catalog vectors | Linear in catalog row count and embedding dimensions. |
| Persistence | None | No `ctx.state`. Stateless aside from the cached catalog. |

No Cloudflare Workers, Vectorize, KV, D1, or Durable Objects. The server runs on the same VPS as the rest of the cyanheads fleet.

---

## README Positioning

The README serves the hosted endpoint, not the source tree. Order from top to bottom:

1. **Headline:** what the endpoint does, the URL to add. Below the title before any other content.
2. **Add it to your client:** copy-paste install blocks for the clients that take a remote config (Claude Code, Cursor, Cline), plus a pointer to Claude Desktop's Settings → Connectors, where it adds remote servers.
3. **What's in the fleet:** category counts, sample queries, a visual or table.
4. **How it works (one paragraph):** semantic search over a hosted catalog of MCP servers; agents ask "what handles X?" and get an install snippet for their client.
5. **Self-hosting (collapsed or short):** for the rare cloner. Setup, env vars, build steps.

Tone: landing page, not developer scaffold. The audience is engineers evaluating whether to plug in the endpoint — they want to know what it does, how to add it, what they get. Not how to fork it.

---

## Phasing

### Phase 1 (this design)

- `cyanheads_search_catalog` (semantic, cosine similarity)
- `cyanheads_describe_entry`
- Remote fleet.json with baked embeddings, in-memory vector index
- `@huggingface/transformers` query runtime
- VPS deployment (stdio + HTTP)
- Marketing-style README
- Public, unauthenticated

### Phase 2 (deferred)

- `cyanheads_invoke` passthrough dispatch (gateway shape)
- `MCP_AUTH_MODE=jwt` or `oauth` with per-tenant scope enforcement
- Per-tenant quotas and optional billing integration
- MCP client pool for backend dispatch
- Recursion guard, per-(tenant, tool) rate limiting

Phase 2 is the only place `invoke` lands. Phase 1 does not register it.

---

## Implementation Order

1. Update `src/services/catalog/types.ts` — v2 schema with embeddings.
2. Update `src/services/catalog/remote-catalog-provider.ts` — new Zod schema, model-id check.
3. Replace token-overlap logic in `src/services/catalog/catalog-service.ts` with packed Float32Array + cosine search; add startup model load + background poll.
4. Add `src/services/catalog/embeddings-runtime.ts` — query embed pipeline.
5. Update `src/mcp-server/tools/definitions/search-catalog.tool.ts` — drop `phase`, drop fulltext path, score becomes float.
6. `src/mcp-server/tools/definitions/describe-entry.tool.ts` — resolve canonical names and return connection metadata and client-filtered install snippets for tools and servers.
7. Update `src/config/server-config.ts` — add `EMBEDDING_MODEL_ID`, `SIMILARITY_FLOOR`, `CATALOG_REFRESH_SECONDS`, `CATALOG_CLAMP_LIMITS`; drop unused vars.
8. Update tests in `tests/services/catalog.service.test.ts` and `tests/tools/search-catalog.tool.test.ts` to use embedding fixtures.
9. Rewrite README in marketing-style positioning.
10. `bun run devcheck`.

Portfolio side:

1. `bun add @huggingface/transformers` in caseyjhand-portfolio.
2. Update `scripts/build-fleet-json.ts` — model load, per-record embedding, Matryoshka truncation, L2 normalization, v2 payload.
3. Run a local build to validate the output.
4. Commit and push so the deployed fleet.json carries embeddings before the server attempts to load it.

---

## Decisions Log

- **Semantic search is P0, not Phase 2.** Token overlap was sufficient as a "honest stub" but the hosted endpoint is the product. Shipping with fulltext degrades the experience that justifies the endpoint existing. Semantic at v0 closes the gap.

- **Snowflake/snowflake-arctic-embed-m-v1.5 over bge-small.** Arctic-embed-m-v1.5 is the direct size successor to bge-small in the retrieval-tuned class — better MTEB retrieval (~55 NDCG@10 vs bge-small's ~52), Matryoshka-enabled, Apache 2.0, ONNX weights published, `@huggingface/transformers` compatible. The size jump (110M vs 33M) is moderate and the VPS handles it comfortably.

- **Matryoshka 256 dims, not 768.** Snowflake's v1.5 training was designed for compressible truncation; published evaluation shows ~99% of full-dim retrieval quality at 256. The storage win is ~3x on the fleet.json side. Upgrade to 768 is a single constant change in the build script if quality ever bottlenecks.

- **Embeddings live in fleet.json.** An in-memory dot product sweep avoids a separate vector service and its provisioning, refresh latency, and schema synchronization. Shipping vectors with the metadata lets the server replace them together.

- **Document embeddings produced at portfolio build time, query embeddings at runtime.** Documents change rarely (per portfolio deploy) and are known at build time. Queries change every request and must be live. The split puts each inference at the right layer.

- **Query prefix shipped in the payload, not hardcoded.** Snowflake's asymmetric pattern requires queries to be prefixed; documents don't. Shipping the prefix in `embeddingQueryPrefix` means swapping models (in the portfolio build) is a one-side change — the server reads whatever prefix the catalog declares.

- **L2 normalize at build time.** Pre-normalizing document vectors lets the runtime cosine similarity collapse to a dot product. Saves one division per row per query.

- **Normalize again at load; reject only vectors that can't be normalized.** The catalog is produced in another repo, and the defects a producer realistically ships (skipped normalization, normalizing before truncation, coarser rounding) change a vector's length but keep its direction. Normalizing at load keeps those scores true cosines at a cost paid once per load, never per query. Rejecting them instead would stall refreshes and fail startup at the next restart over a catalog that is still usable. A wrong dimension or an all-zero vector leaves no direction to keep, so it rejects the payload. The norm is scaled by the vector's largest component before squaring: naive squaring overflows above about `1e154` and underflows below about `1e-154`, which would reject or distort vectors that normalize cleanly. The `1e-4` tolerance gates only the warning: about 100× the drift that six-decimal rounding leaves in published vectors (under `1e-6`).

- **Background poll, not webhook.** Catalog changes maybe weekly. An hourly poll is good enough for v0, requires zero new infrastructure, and is restartable to force fresh state. A Cloudflare Pages deploy hook → VPS endpoint is a clean upgrade path if propagation latency ever matters.

- **`cyanheads_invoke` excluded from Phase 1.** The gateway shape is real Phase 2 work — auth, quotas, MCP client pool, recursion guard, dispatch validation. Shipping it half-finished or stubbed in v0 dilutes the surface. Phase 1 = discovery only.

- **README is marketing-shaped.** The hosted endpoint is the product. The README's job is to convince an evaluator the endpoint is worth one line in their client config. Self-hosting docs collapse to a bottom section.

- **Hosted and local credentials are independent.** `endpoint` controls HTTP snippets and hosted `auth`. A local stdio install uses the npm package and can require keys even when hosted `auth` is `"none"`. Local-only entries such as `mailchimp-mcp-server` retain `requiredEnvVars` even without an install snippet.

- **Self descriptions use a local fallback.** `src/services/catalog/self-record.ts` derives version and description from `package.json` and tools from the registered definitions. Exact remote names win, then unique case-insensitive remote matches; ambiguous folds return no match, and the `cyanheads` stem reaches self through the `-mcp-server` retry. Only the absence of a remote candidate (under the named owner, when `server` is set) reaches self, so remote metadata takes precedence after any refresh. The static record participates in identifier lookup and spelling suggestions but stays outside search and listings.

- **Shared tool names resolve by owner, and ambiguity is an error.** Same-spelling tools under different servers stay separate search rows, so `cyanheads_describe_entry` takes an optional `server` that pairs with a result's `name` to describe exactly that row. Without it, a name with several owners fails with `ambiguous_owner` rather than returning whichever owner came last in payload order. An error, like `ambiguous_kind`, rather than a success listing candidates: a candidates result would add a third `result.kind` with no install snippets. Rejecting catalogs with shared names was ruled out because shared spellings are a valid catalog state and rejecting a whole payload over one name would stall refreshes.

- **Server aliases use exact catalog values.** The index rejects underscores in canonical server names. Package names and URLs can contain underscores, so matching an alias overrides the punctuation heuristic. Looking up the full identifier preserves npm scopes and repository owners without fetching caller-supplied URLs.

- **A near miss stays unresolved.** Name distance suggests spellings without embedding descriptions or silently choosing an install target.

- **Compare category matches before pagination.** One query vector and one catalog snapshot keep both sides comparable. Comparing only the current page would flag weaker alternatives after the caller paged past the strongest match.

- **An omitted query lists the catalog.** A search with no query has one reading, "everything in this scope", and browsing a category was otherwise unreachable. List mode embeds nothing, applies no floor, and returns rows in name order without scores.

- **One call returns at most 1000 results, and a larger `limit` is served at the cap.** 1000 is sized so a page of the heaviest tool rows stays under about 1 MB per response surface. Serving the cap with a `truncated` disclosure and a continuation offset gives the oversized request its one sensible reading instead of a rejection. `CATALOG_CLAMP_LIMITS=false` restores the strict advertised and enforced maximum for deployments that prefer it.

- **A server stem resolves by retrying `<name>-mcp-server`.** Every fleet server is named `<stem>-mcp-server`, so a stem has one reading. The retry runs only when the name has no candidate at all: a full name wins over its stem, an ambiguous case-insensitive name is not retried, and a prefix several servers share is not a stem.

- **`composesWith` passes through as published.** The list is maintainer-written, so the server does not validate it against the catalog; a name with no catalog entry degrades to an accurate `not_found` when described. Adding it to the payload is additive, so the schema version stays `"2"`.

---

## Open Questions

1. **Cold-load latency on the VPS.** `initialize()` warms the model before transport startup, so model download and load time affect readiness rather than the first tool request. Measure cold-cache startup separately from warm search latency.

2. **Build cache for the embedding model on Cloudflare Pages.** First portfolio build after `bun install` downloads the ONNX weights (~140MB quantized, ~440MB full). Whether Pages caches `~/.cache/huggingface/` across builds determines whether this is a one-time cost or a per-build penalty. Worth a single test build to find out.

3. **Similarity floor calibration.** Default `0.3` is a guess. After a few real query patterns are observed, tune up or down based on the false-positive vs false-negative tradeoff.

4. **Local-only catalog coverage.** Endpoint-less records already appear in the catalog. Additional local-only servers depend on the producer supplying their metadata, tool inventories, and required environment variables.

5. **Retiring the self record.** If `build-fleet-json.ts` starts including `cyanheads-mcp-server`, verify the remote record covers the same tools and aliases before removing `src/services/catalog/self-record.ts`. The fallback can still supply missing tools or identifiers.

---

## Review Notes

This doc replaces the pre-pivot version. The earlier draft assumed Cloudflare Workers / Vectorize / KV / D1 for Phase 2 and token-overlap fulltext for Phase 1. Both assumptions were wrong: the server runs on the VPS like the rest of the fleet, and the hosted endpoint is the product so semantic must ship in v0.

`cyanheads_invoke`, gateway auth, quotas, and MCP client pooling remain in Phase 2 but with no Cloudflare-specific commitments — they will run on the same VPS architecture.
