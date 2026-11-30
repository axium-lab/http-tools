import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { importOpenApi } from '../src/index.js';
import { createHttpToolsServer } from '../src/serve.js';
import { fixture } from './helpers.js';

let base = '';
const seen: { method?: string; url?: string; headers: Record<string, string | string[] | undefined> }[] = [];

const stub = createServer((request, response) => {
  seen.push({
    ...(request.method !== undefined ? { method: request.method } : {}),
    ...(request.url !== undefined ? { url: request.url } : {}),
    headers: request.headers,
  });
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ id: 7, name: 'Rex' }));
});

beforeAll(async () => {
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => stub.close(() => resolve()));
});

async function connect(env: Record<string, string>) {
  const imported = await importOpenApi({
    source: fixture('petstore-v3.json'),
    baseUrl: base,
    include: { operationIds: ['getPetById'] },
  });
  const server = createHttpToolsServer({ imported, env });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

function text(result: unknown): string {
  if (typeof result !== 'object' || result === null || !('content' in result) || !Array.isArray(result.content)) return '';
  return result.content
    .map((block) => (typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

describe('MCP server', () => {
  it('lists the pet tool without a credential argument and calls it with an injected api key', async () => {
    seen.length = 0;
    const client = await connect({ HTTP_TOOLS_AUTH_API_KEY: 'test-key' });
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(['getPetById']);
      const schema = listed.tools[0]?.inputSchema;
      expect(schema && 'properties' in schema ? Object.keys(schema.properties ?? {}) : []).toEqual(['petId']);

      const result = await client.callTool({ name: 'getPetById', arguments: { petId: 7 } });
      expect(result.isError).toBeFalsy();
      expect(text(result)).toContain('"name":"Rex"');
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toBe('/api/v3/pet/7');
      expect(seen[0]?.headers.api_key).toBe('test-key');
      expect(seen[0]?.headers.authorization).toBeUndefined();
    } finally {
      await client.close();
    }
  });

  it('uses the bearer alternative when the api key is unset, and refuses to call with neither', async () => {
    seen.length = 0;
    const bearer = await connect({ HTTP_TOOLS_AUTH_PETSTORE_AUTH: 'oauth-token' });
    try {
      await bearer.callTool({ name: 'getPetById', arguments: { petId: 7 } });
      expect(seen.at(-1)?.headers.authorization).toBe('Bearer oauth-token');
    } finally {
      await bearer.close();
    }

    const before = seen.length;
    const none = await connect({});
    try {
      const result = await none.callTool({ name: 'getPetById', arguments: { petId: 7 } });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('HTTP_TOOLS_AUTH_API_KEY');
      expect(seen).toHaveLength(before);
    } finally {
      await none.close();
    }
  });
});
