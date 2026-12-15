---
name: cyanheads-guide
description: Find a cyanheads fleet MCP server for a task and hand the user a working install, using cyanheads_search_catalog and cyanheads_describe_entry. Use when the session lacks a capability, or the user asks which cyanheads server or tool does X, whether one is hosted, or how to add it to a client. Covers telling real matches from near misses, the category filter, hosted vs local installs, and env vars the snippets leave out.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.2"
---

## Scope

This server catalogs the cyanheads MCP fleet. It finds servers and tools and says how to connect them, but it does not run them: `tools/call` here reaches only `cyanheads_search_catalog` and `cyanheads_describe_entry`, and a fleet tool name sent to it fails as not found. A tool you find becomes callable only after the user adds its server to their client, so hand over the install instead of announcing the call.

Skip this server when the session already exposes tools with the target prefix (`openfda_*`, `orcid_*`). Call those directly.

The catalog lists hosted servers and local-only (stdio) servers, not every cyanheads repository. When a name doesn't resolve, report that the catalog lists no such server, not that none exists.

## Identifiers

| Identifier | Example | Comes from |
|:-----------|:--------|:-----------|
| Tool name | `openfda_get_drug_label` | `results[].name` (tools scope); `tools[].name` when describing a server |
| Server name | `openfda-mcp-server` | `results[].server`; `servers[].name` (roll-up); `results[].name` (servers scope) |
| npm package | `@cyanheads/openfda-mcp-server` | `npm` from `cyanheads_describe_entry` |
| GitHub repository | `https://github.com/cyanheads/openfda-mcp-server` | `github` from `cyanheads_describe_entry` |
| Hosted URL | `https://openfda.caseyjhand.com/mcp` | `endpoint` from `cyanheads_describe_entry` when hosted |

A server resolves by its full package basename (case-insensitive) or by its stem, the name before `-mcp-server`: `pubmed` resolves to `pubmed-mcp-server`. A full name wins over its stem. A prefix several servers share (`noaa`, for `noaa-climate-mcp-server` and its siblings) is not a stem and resolves to nothing, so search for the task and take the name from a result. With `kind` omitted, a bare stem is looked up as both a tool and a server, and `ambiguous_kind` means set `kind`.

If the user already has a package, repository URL or hosted endpoint, pass it directly as `name` to describe the server or as `server` to disambiguate a tool. Copy the exact value. GitHub URLs also accept a trailing `/` or `.git`. Guessing the npm scope can point at the wrong package because some servers, including `obsidian-mcp-server`, publish unscoped.

On `not_found`, check the recovery hint first. If `error.data.closest` lists possible spellings, confirm the intended entry before retrying with a suggested name. Keep the owner when correcting a tool name. If the owner itself is uncertain, search for the task to recover both identifiers.

## Gates

- **A result is not coverage.** Search returns everything above a low similarity floor, so an off-domain request still comes back with tools: a flight-booking query returns airport reference lookups, and a Slack query returns push-notification tools. Read each match's brief, or describe it, and claim coverage only when the description does the task. When nothing does, tell the user the fleet has no server for it instead of offering the nearest neighbor.
- **To browse, omit `query`.** The call lists tools or servers in name order without a `score`. Use `category` to narrow the list and `nextOffset` to continue. Each page holds at most 1000 results. If `tools/list` advertises a `maximum` of 1000 for `limit`, the server rejects larger values. Otherwise it caps larger requests at 1000 and a `notice` gives the next `offset` when more matches follow.
- **Leave `category` unset unless the user names one.** The openFDA, Census and NWS servers are `public-data`, while SEC EDGAR is `government`. If you guessed a category and the notice names a stronger match elsewhere, repeat the query without the filter or offsets. A lower-ranked relevant tool can still be excluded without a notice.
- **Prefer the hosted install when `endpoint` is present.** The `http` snippets connect to a running server without a local install or an `env` block to fill. Read `auth` as the requirement for that endpoint alone. Hand over a `stdio` snippet when the server has no `endpoint` or the user asks for a local install.
- **`composesWith` names servers that pair with the one described.** The maintainer's list can include a name the catalog doesn't carry; describing it then returns `not_found`, so report that the catalog lists no such server.
- **Supply the env vars a CLI snippet leaves out.** `requiredEnvVars` names the variables the server's manifest marks required; without them a local install fails to start or its tools fail. JSON snippets scaffold them as empty `env` keys for the user to fill, but the `claude-code`, `codex`, and `gemini` CLI snippets omit them. Tell the user to set those variables, or add them to the command.
- **An absent `requiredEnvVars` does not mean keyless.** Manifests don't mark every key required: `census-mcp-server` lists none, yet its data-query tools need `CENSUS_API_KEY`. Before handing over a local install, check the README at `github`, or use the hosted endpoint.

## Client snippets

| User's client | `client` value | Use |
|:--------------|:---------------|:----|
| Claude Code, Codex, Gemini CLI | `claude-code`, `codex`, `gemini` | A shell command |
| Cursor, Cline | `cursor`, `cline` | A JSON fragment for the client's MCP config file |
| Claude Desktop, local | `streamable-http` | The `stdio` snippet, labeled "Claude Desktop / generic", for Claude Desktop's config file |
| Claude Desktop, hosted | none | The user adds the `endpoint` URL under Settings → Connectors; no snippet targets it |
| Any other client | `streamable-http` | The generic `mcpServers` JSON, `stdio` or `http` |

`curl` returns a connectivity probe for a hosted endpoint, not an install. A local-only server returns no `curl` snippet.
