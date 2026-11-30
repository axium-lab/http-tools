/**
 * A minimal MCP server built on @axium-lab/http-tools, without the OpenAPI importer.
 * Credentials are read from the environment when the tool is called and are not part of
 * the definition the model sees.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { assertHttpTool, executeHttpTool, toCallToolResult, type HttpTool } from '@axium-lab/http-tools';

interface ExposedTool {
  name: string;
  description: string;
  tool: HttpTool;
  /** Headers added at call time. Return a message instead of headers when a credential is missing. */
  headers?: () => Record<string, string> | string;
}

const api = process.env.JSONPLACEHOLDER_URL ?? 'https://jsonplaceholder.typicode.com';
const echo = process.env.DEMO_ECHO_URL ?? 'https://httpbin.org/headers';

const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: 'object' as const,
  properties,
  required,
  additionalProperties: false as const,
});

const tools: ExposedTool[] = [
  {
    name: 'getPost',
    description: 'Fetch one post by id.',
    tool: assertHttpTool({
      inputSchema: schema({ id: { type: 'integer', minimum: 1, description: 'Post id' } }, ['id']),
      config: { method: 'GET', url: `${api}/posts/{{id}}`, headers: { accept: 'application/json' } },
    }),
  },
  {
    name: 'listPosts',
    description: 'List posts, optionally for one user.',
    tool: assertHttpTool({
      inputSchema: schema({ userId: { type: 'integer', minimum: 1, description: 'User id' } }, []),
      config: {
        method: 'GET',
        url: `${api}/posts`,
        query: { userId: '{{userId}}' },
        headers: { accept: 'application/json' },
      },
    }),
  },
  {
    name: 'createPost',
    description: 'Create a post.',
    tool: assertHttpTool({
      inputSchema: schema(
        {
          title: { type: 'string', minLength: 1 },
          body: { type: 'string', minLength: 1 },
          userId: { type: 'integer', minimum: 1 },
        },
        ['title', 'body', 'userId'],
      ),
      config: {
        method: 'POST',
        url: `${api}/posts`,
        headers: { accept: 'application/json' },
        body: { type: 'json', value: { title: '{{title}}', body: '{{body}}', userId: '{{userId}}' } },
      },
    }),
  },
  {
    name: 'getWithApiKey',
    description: 'Call an echo endpoint with X-Api-Key taken from DEMO_API_KEY. The key is not an argument.',
    tool: assertHttpTool({
      inputSchema: schema({}, []),
      config: { method: 'GET', url: echo, headers: { accept: 'application/json' } },
    }),
    headers: () => {
      const key = process.env.DEMO_API_KEY;
      if (key === undefined || key === '') return 'Set DEMO_API_KEY. It is sent as X-Api-Key and is not a tool argument.';
      return { 'x-api-key': key };
    },
  },
];

const byName = new Map(tools.map((tool) => [tool.name, tool]));

const server = new Server({ name: 'jsonplaceholder', version: '0.1.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.tool.inputSchema,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const tool = byName.get(request.params.name);
  if (tool === undefined) return mcpText(`Unknown tool "${request.params.name}".`, true);
  const headers = tool.headers?.();
  if (typeof headers === 'string') return mcpText(headers, true);
  const execution = await executeHttpTool(tool.tool, request.params.arguments ?? {}, headers ? { headers } : {});
  const mapped = toCallToolResult(execution);
  return mcpText(mapped.content[0]?.text ?? '', mapped.isError);
});

function mcpText(text: string, isError: boolean): CallToolResult {
  return { content: [{ type: 'text', text }], isError };
}

async function main(): Promise<void> {
  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
