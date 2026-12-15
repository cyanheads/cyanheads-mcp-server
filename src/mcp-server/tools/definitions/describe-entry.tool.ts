/**
 * @fileoverview cyanheads_describe_entry — return connection URL and per-client install snippets
 * for a named tool or server.
 * Uses z.discriminatedUnion on 'kind' so the linter walks each branch independently
 * and format() can dispatch cleanly.
 * @module mcp-server/tools/definitions/describe-entry
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { markdown } from '@cyanheads/mcp-ts-core/utils';
import { getCatalogService } from '@/services/catalog/service-instance.js';
import { buildAllSnippets } from '@/services/catalog/snippets.js';
import { CLIENT_IDS } from '@/services/catalog/types.js';

/** Includes the full repository URL and any whitespace supplied by the client. */
const NAME_MAX_LENGTH = 128;

/** Keep credentials, query strings and fragments out of diagnostics without rewriting lookup keys. */
function displayIdentifier(value: string): string {
  if (!value.includes('@') && !value.includes('?') && !value.includes('#')) return value;
  return value.includes('//') || URL.canParse(value) ? '[redacted URL]' : value;
}

/** Form clients submit an untouched optional field as '': read it as unset before the length check. */
const blankAsUnset = (value: unknown) => (value === '' ? undefined : value);

const hostedAuth = z
  .string()
  .optional()
  .describe('Authentication required by the hosted HTTP endpoint. Absent for local-only servers.');

export const describeEntryTool = tool('cyanheads_describe_entry', {
  title: 'Describe Fleet Tool or Server',
  description:
    'Return the description and install snippets for a named tool or server. For tools: the description, owning server, and connection metadata. For either kind: local (stdio, via npx) install snippets for every published server, plus remote (HTTP) connection snippets when a hosted endpoint exists — for every supported client, or one client via the client parameter.',
  annotations: { readOnlyHint: true, openWorldHint: false },
  auth: ['tool:cyanheads_describe_entry:read'],

  input: z.object({
    name: z
      .string()
      .min(1)
      .max(NAME_MAX_LENGTH)
      .describe(
        `Tool name (snake_case, e.g. "earthquake_search_events"), server name (kebab-case, e.g. "earthquake-mcp-server") or its stem before -mcp-server ("earthquake"). Exact names win. Unique case-insensitive matches resolve to canonical names. Also accepts an exact npm package, GitHub URL (optional trailing / or .git) or hosted endpoint identifying one server. 1-${NAME_MAX_LENGTH} characters before trimming. A tool with multiple owners also needs server. Use cyanheads_search_catalog to discover names.`,
      ),
    server: z
      .preprocess(blankAsUnset, z.string().min(1).max(NAME_MAX_LENGTH).optional())
      .describe(
        `Owning server, as returned in server by cyanheads_search_catalog. Accepts a server name, stem, npm package, GitHub URL or endpoint. Same lookup as name, 1-${NAME_MAX_LENGTH} characters before trimming. Required for a tool with multiple owners. For a server lookup, both identifiers must resolve to the same server.`,
      ),
    kind: z
      .preprocess(blankAsUnset, z.enum(['tool', 'server']).optional())
      .describe(
        'Whether name refers to a tool or server. Omit to infer a tool from underscores or a server from hyphens, otherwise try both. A matching server identifier can contain either character.',
      ),
    client: z
      .preprocess(blankAsUnset, z.enum(CLIENT_IDS).optional())
      .describe(
        'Return install snippets for this client only (both local and remote transports when available). "streamable-http" selects the generic mcpServers JSON; "curl" selects a connectivity probe for hosted servers. Omit to return snippets for all supported clients.',
      ),
  }),

  output: z.object({
    result: z
      .discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('tool').describe('Resolved as a tool entry.'),
            name: z.string().describe('Canonical resolved tool name.'),
            description: z.string().describe('Brief description of what the tool does.'),
            server: z.string().describe('Server package name that owns this tool.'),
            npm: z.string().describe('Owning server npm package for local installation.'),
            github: z.string().describe('Owning server GitHub repository URL.'),
            endpoint: z
              .string()
              .optional()
              .describe('Owning server hosted HTTP endpoint, when available.'),
            auth: hostedAuth,
            requiredEnvVars: z
              .array(z.string())
              .optional()
              .describe(
                "Environment variable names the owning server's manifest marks required for a local install; a key the manifest leaves optional is not listed.",
              ),
            composesWith: z
              .array(z.string())
              .optional()
              .describe(
                "Servers the owning server's maintainer lists as composing with it — e.g. a geocoder supplying the coordinates its tools take — in published order. Describe any of them with cyanheads_describe_entry. Absent when none are listed.",
              ),
            installNotice: z
              .string()
              .optional()
              .describe(
                'Actionable guidance when the requested client has no compatible installation snippet.',
              ),
            installSnippets: z
              .array(
                z
                  .object({
                    client: z.enum(CLIENT_IDS).describe('Target MCP client.'),
                    transport: z
                      .enum(['stdio', 'http'])
                      .describe('Local stdio or hosted HTTP transport.'),
                    label: z.string().describe('Install method label.'),
                    payload: z.string().describe('Install command or configuration.'),
                  })
                  .describe('An installation snippet for the owning server.'),
              )
              .describe('Owning server install snippets, filtered by client when supplied.'),
          })
          .describe('A resolved tool entry — its description and the server that owns it.'),
        z
          .object({
            kind: z.literal('server').describe('Resolved as a server entry.'),
            name: z.string().describe('Canonical resolved server name.'),
            displayName: z.string().describe('Human-readable server label.'),
            description: z.string().describe('Brief description of what the server does.'),
            version: z.string().describe('Published version captured at fleet-generation time.'),
            npm: z
              .string()
              .describe(
                'npm package name (e.g. "@cyanheads/arxiv-mcp-server"). Drives the local stdio snippets.',
              ),
            github: z.string().describe('GitHub repository URL.'),
            endpoint: z
              .string()
              .optional()
              .describe(
                'Streamable HTTP endpoint for the hosted deployment. Absent for local-only (stdio) servers.',
              ),
            auth: hostedAuth,
            requiredEnvVars: z
              .array(z.string())
              .optional()
              .describe(
                'Env var names the server\'s manifest marks required for a local (stdio) install (e.g. ["MAILCHIMP_API_KEY"]). Absent when none. A key the manifest leaves optional, such as one only some tools need, is not listed, so check the README before treating a local install as keyless.',
              ),
            composesWith: z
              .array(z.string())
              .optional()
              .describe(
                "Servers this server's maintainer lists as composing with it — e.g. a geocoder supplying the coordinates its tools take — in published order. Describe any of them with cyanheads_describe_entry. Absent when none are listed.",
              ),
            installNotice: z
              .string()
              .optional()
              .describe(
                'Actionable guidance when the requested client has no compatible installation snippet.',
              ),
            toolCount: z.number().describe('Number of tools exposed by this server.'),
            tools: z
              .array(
                z
                  .object({
                    name: z
                      .string()
                      .describe('Tool name (snake_case, e.g. "earthquake_search_events").'),
                    description: z.string().describe('Brief description of what the tool does.'),
                  })
                  .describe('A single tool exposed by this server.'),
              )
              .describe(
                'Every tool this server exposes, each with its name and a brief description — one describe call reveals the full surface without a second lookup.',
              ),
            installSnippets: z
              .array(
                z
                  .object({
                    client: z.enum(CLIENT_IDS).describe('MCP client this snippet targets.'),
                    transport: z
                      .enum(['stdio', 'http'])
                      .describe(
                        'Transport this snippet installs — stdio (local) or http (remote).',
                      ),
                    label: z.string().describe('Human-readable install method label.'),
                    payload: z.string().describe('Install payload (JSON fragment or CLI command).'),
                  })
                  .describe('A single install instruction entry.'),
              )
              .describe(
                'Install instructions: local (stdio) snippets for every server, plus remote (HTTP) snippets when an endpoint exists. Filtered to one client when input.client is set.',
              ),
          })
          .describe(
            'A resolved server entry — metadata, optional hosted endpoint, and per-client install snippets.',
          ),
      ])
      .describe(
        'The resolved entry — either a tool detail or a server detail depending on the resolved kind.',
      ),
  }),

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No entry matches the identifier, kind and owner. The error names an exact match of the other kind or suggests up to three nearby names in closest when available.',
      recovery:
        'Use cyanheads_search_catalog to find the correct name and owning server, then call cyanheads_describe_entry again.',
    },
    {
      reason: 'ambiguous_kind',
      code: JsonRpcErrorCode.ValidationError,
      when: 'With kind omitted, the name matches both a tool and a server, the server by full name or by stem.',
      recovery: 'Set the kind parameter to "tool" or "server" to disambiguate.',
    },
    {
      reason: 'ambiguous_owner',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The tool name has more than one owning server and server is not set.',
      recovery:
        'Set server to the owning server you want, one of the owners the error lists — the server value cyanheads_search_catalog returned with this tool.',
    },
    {
      reason: 'catalog_empty',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Catalog has not finished loading.',
      recovery: 'Retry in a few seconds; the catalog is still loading.',
      retryable: true,
      // Raised below the handler: getCatalogService() and CatalogService's own
      // _assertInitialized() both throw serviceUnavailable with this reason, so
      // no ctx.fail site here names it.
      thrownBy: 'service',
    },
  ],

  // biome-ignore lint/suspicious/useAwait: handler has no I/O but must return a Promise for the framework
  async handler(input, ctx) {
    const name = displayIdentifier(input.name);
    const server = input.server === undefined ? undefined : displayIdentifier(input.server);
    ctx.log.info('Describing catalog entry', { name, kind: input.kind, server });

    const catalog = getCatalogService();

    // Resolve kind: explicit > auto-detect from name format.
    let resolvedKind = input.kind;
    if (!resolvedKind) {
      /**
       * Fleet convention: tool names use underscores, server names use hyphens.
       * A name with neither — a tool such as "calculate", or a server stem — is
       * looked up as both.
       */
      if (input.name.includes('_')) {
        resolvedKind = 'tool';
      } else if (input.name.includes('-')) {
        resolvedKind = 'server';
      }
    }

    const findTools = () => catalog.getTool(input.name, input.server);
    // With server set, a server name must resolve to that same record.
    const findServer = () => {
      const record = catalog.getServer(input.name);
      return record && (input.server === undefined || catalog.getServer(input.server) === record)
        ? record
        : null;
    };
    const serverEntry = input.kind !== 'tool' ? findServer() : null;
    const folded = input.name.trim().toLowerCase();
    const canonical = serverEntry?.name.toLowerCase();
    /** An alias can contain either separator. Prefer any matching tool name over an alias. */
    const alias = canonical && canonical !== folded && canonical !== `${folded}-mcp-server`;
    const toolEntries = resolvedKind !== 'server' || (!input.kind && alias) ? findTools() : [];

    // Ambiguity check (can happen if resolvedKind is undefined and name has neither _ nor -).
    if (toolEntries.length && serverEntry && !alias) {
      throw ctx.fail('ambiguous_kind', `"${name}" matches both a tool and a server`, { name });
    }

    const [toolEntry, ...otherOwners] = toolEntries;
    if (toolEntry && otherOwners.length) {
      const owners = toolEntries.map((t) => t.serverRecord.name);
      throw ctx.fail(
        'ambiguous_owner',
        `Tool "${toolEntry.name}" has ${owners.length} owners: ${owners.join(', ')}`,
        { name, owners },
      );
    }

    const owner = toolEntry?.serverRecord ?? serverEntry;
    if (!owner) {
      const scope = server === undefined ? '' : ` under server "${server}"`;
      const miss = `No ${resolvedKind ?? 'tool or server'} named "${name}"${scope} in the catalog`;
      const data = { name, ...(server !== undefined ? { server } : {}) };
      // Inferred tools already checked server aliases. Only probe a kind we skipped.
      if (input.kind === 'tool' || resolvedKind === 'server') {
        const otherKind = resolvedKind === 'tool' ? 'server' : 'tool';
        const match = otherKind === 'server' ? findServer()?.name : findTools()[0]?.name;
        if (match) {
          throw ctx.fail('not_found', `${miss}; it matches ${otherKind} "${match}".`, {
            ...data,
            recovery: {
              hint: `Set kind to "${otherKind}" and call cyanheads_describe_entry again.`,
            },
          });
        }
      }
      const closest = catalog.closest(input.name, resolvedKind, input.server);
      if (closest.length) {
        throw ctx.fail('not_found', `${miss}. Closest: ${closest.join(', ')}`, {
          ...data,
          closest,
        });
      }
      throw ctx.fail('not_found', miss, data);
    }
    const allSnippets = buildAllSnippets(owner);
    const snippets = input.client
      ? allSnippets.filter((s) => s.client === input.client)
      : allSnippets;
    // Owning-server fields both result kinds carry.
    const ownerFields = {
      npm: owner.npm,
      github: owner.github,
      ...(owner.endpoint ? { endpoint: owner.endpoint, auth: owner.auth } : {}),
      ...(owner.requiredEnvVars?.length ? { requiredEnvVars: owner.requiredEnvVars } : {}),
      ...(owner.composesWith?.length ? { composesWith: owner.composesWith } : {}),
      installSnippets: snippets,
      ...(input.client && snippets.length === 0
        ? {
            installNotice:
              'curl requires a hosted HTTP endpoint. This server supports local stdio installation; call cyanheads_describe_entry again with client "codex" for an install command.',
          }
        : {}),
    };

    if (toolEntry) {
      return {
        result: {
          kind: 'tool' as const,
          name: toolEntry.name,
          description: toolEntry.description,
          server: toolEntry.serverRecord.name,
          ...ownerFields,
        },
      };
    }

    return {
      result: {
        kind: 'server' as const,
        name: owner.name,
        displayName: owner.displayName,
        description: owner.description,
        version: owner.version,
        ...ownerFields,
        toolCount: owner.tools.length,
        tools: owner.tools.map((t) => ({ name: t.name, description: t.description })),
      },
    };
  },

  format: ({ result }) => {
    const md = markdown();
    const label = (value: string) =>
      /[\r\n]/u.test(value)
        ? `\n\n${markdown().codeBlock(value).build()}`
        : markdown().inlineCode(value).build();
    md.h1(`${result.kind === 'tool' ? 'Tool' : 'Server'}: ${label(result.name)}`).keyValue(
      'Kind',
      result.kind,
    );
    if (result.kind === 'tool') md.keyValue('Server', label(result.server));
    else {
      md.keyValue('Display name', label(result.displayName))
        .keyValue('Version', label(result.version))
        .keyValue('Tool count', result.toolCount);
    }
    md.keyValue('npm', label(result.npm))
      .keyValue('GitHub', label(result.github))
      .h2('Description')
      .codeBlock(result.description);
    if (result.composesWith?.length) {
      md.h2('Composes with')
        .list(result.composesWith.map(label))
        .paragraph('Describe any of these with cyanheads_describe_entry.');
    }
    if (result.kind === 'server' && result.tools.length) {
      md.h2('Tools');
      for (const entry of result.tools) md.h3(label(entry.name)).codeBlock(entry.description);
    }
    if (result.requiredEnvVars?.length) {
      md.h2('Required env vars');
      for (const name of result.requiredEnvVars) md.codeBlock(name);
      md.paragraph('Set these environment variables before starting the local server.');
    }
    if (result.installNotice) md.paragraph(result.installNotice);
    const local = result.installSnippets.filter((s) => s.transport === 'stdio');
    const remote = result.installSnippets.filter((s) => s.transport === 'http');
    if (local.length) {
      md.h2('Local install (stdio)');
      for (const snippet of local)
        md.h3(label(snippet.label)).keyValue('Client', snippet.client).codeBlock(snippet.payload);
    }
    if (result.endpoint) {
      md.h2('Remote install (HTTP)').keyValue('Endpoint', label(result.endpoint));
      if (result.auth !== undefined) md.keyValue('Auth', label(result.auth));
      for (const snippet of remote)
        md.h3(label(snippet.label)).keyValue('Client', snippet.client).codeBlock(snippet.payload);
    }
    return [{ type: 'text', text: md.build() }];
  },
});
