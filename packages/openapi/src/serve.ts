import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { executeHttpTool, toCallToolResult } from '@axium-lab/http-tools';

import { resolveCredentials } from './auth.js';
import { modelInputSchema, type ImportResult, type ImportedTool } from './types.js';

export interface ServeOptions {
  /** Result of `importOpenApi`, including operations that were skipped. */
  imported: ImportResult;
  /** MCP server name. Defaults to a slug of the document title. */
  name?: string;
  /** MCP server version. Defaults to `info.version` or `0.0.0`. */
  version?: string;
  /** Defaults to `process.env`. Tests pass a copy. */
  env?: Record<string, string | undefined>;
}

/**
 * An MCP server whose tools are the imported operations.
 *
 * The low-level server is used on purpose: `inputSchema` is the JSON Schema from the
 * importer, not a zod schema the SDK would convert and possibly change. Arguments are
 * checked again by `executeHttpTool`.
 */
export function createHttpToolsServer(options: ServeOptions): Server {
  const name = options.name ?? slug(options.imported.title) ?? 'http-tools';
  const version = options.version ?? options.imported.version ?? '0.0.0';
  const server = new Server({ name, version }, { capabilities: { tools: {} } });
  const tools = new Map<string, ImportedTool>(options.imported.tools.map((tool) => [tool.name, tool]));

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: options.imported.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: modelInputSchema(tool),
      annotations: annotations(tool.method),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.get(request.params.name);
    if (tool === undefined) return mcpText(`Unknown tool "${request.params.name}".`, true);
    const credentials = resolveCredentials(tool, options.env ?? process.env);
    if (credentials.missing.length > 0) return mcpText(`Missing credentials: ${credentials.missing.join('; ')}.`, true);
    const args = { ...(request.params.arguments ?? {}), ...credentials.arguments };
    const execution = await executeHttpTool(tool.tool, args, { headers: credentials.headers });
    const mapped = toCallToolResult(execution);
    return mcpText(mapped.content[0]?.text ?? '', mapped.isError);
  });

  return server;
}

/** Speaks MCP on stdin/stdout. Logs must stay on stderr; stdout is the protocol. */
export async function serveStdio(options: ServeOptions): Promise<void> {
  const server = createHttpToolsServer(options);
  await server.connect(new StdioServerTransport());
}

/** The SDK's result, not the library's: same shape, checked against the protocol types. */
function mcpText(text: string, isError: boolean): CallToolResult {
  return { content: [{ type: 'text', text }], isError };
}

function annotations(method: string): {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
} {
  const read = method === 'GET' || method === 'QUERY';
  return {
    readOnlyHint: read,
    destructiveHint: method === 'DELETE',
    idempotentHint: read || method === 'PUT' || method === 'DELETE',
    openWorldHint: true,
  };
}

function slug(title: string | undefined): string | undefined {
  if (title === undefined || title.trim() === '') return undefined;
  const value = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return value === '' ? undefined : value;
}
