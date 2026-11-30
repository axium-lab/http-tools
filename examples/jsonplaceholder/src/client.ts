/**
 * Lists the example server's tools and calls them against a local stub, so this check
 * does not need the network. Omit the stub (run the server yourself) to hit JSONPlaceholder.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.ts');

async function readBody(request: IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body;
}

async function main(): Promise<void> {
  const stub = createServer(async (request, response) => {
    await handle(request, response);
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  const failures: string[] = [];

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  env.JSONPLACEHOLDER_URL = base;
  env.DEMO_ECHO_URL = `${base}/echo`;
  env.DEMO_API_KEY = 'demo-key';

  const runtime = process.execPath;
  const args = process.versions.bun !== undefined ? [serverFile] : ['--experimental-strip-types', serverFile];
  const transport = new StdioClientTransport({ command: runtime, args, env, stderr: 'inherit' });
  const client = new Client({ name: 'jsonplaceholder-verify', version: '0.0.0' });

  try {
    await client.connect(transport);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    expectEqual(names, ['createPost', 'getPost', 'getWithApiKey', 'listPosts'], 'tool names', failures);

    const keyArg = listed.tools.find((tool) => tool.name === 'getWithApiKey');
    const properties = keyArg && 'properties' in keyArg.inputSchema ? keyArg.inputSchema.properties : undefined;
    if (properties && Object.keys(properties).length > 0) failures.push('getWithApiKey should take no arguments');

    const post = await client.callTool({ name: 'getPost', arguments: { id: 1 } });
    const postText = textOf(post);
    if (!postText.includes('"title":"hello"')) failures.push(`getPost returned ${postText}`);

    const list = await client.callTool({ name: 'listPosts', arguments: { userId: 1 } });
    if (!textOf(list).includes('"userId":1')) failures.push(`listPosts returned ${textOf(list)}`);

    const authed = await client.callTool({ name: 'getWithApiKey', arguments: {} });
    if (!textOf(authed).includes('demo-key')) failures.push(`getWithApiKey did not send the key: ${textOf(authed)}`);
  } finally {
    await client.close().catch(() => undefined);
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  }

  if (failures.length > 0) {
    console.error(failures.join('\n'));
    process.exit(1);
  }
  console.log('verified: 4 tools, getPost, listPosts, and X-Api-Key injection');
}

function expectEqual(actual: string[], expected: string[], label: string, failures: string[]): void {
  if (actual.join() !== expected.join()) failures.push(`${label}: ${actual.join(', ')}`);
}

function textOf(result: unknown): string {
  if (typeof result !== 'object' || result === null || !('content' in result) || !Array.isArray(result.content)) return '';
  return result.content
    .map((block) => (typeof block === 'object' && block !== null && 'text' in block && typeof block.text === 'string' ? block.text : ''))
    .join('\n');
}

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  response.setHeader('content-type', 'application/json');
  if (request.method === 'GET' && url.pathname === '/posts/1') {
    response.end(JSON.stringify({ id: 1, title: 'hello' }));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/posts') {
    response.end(JSON.stringify([{ id: 1, userId: Number(url.searchParams.get('userId')) }]));
    return;
  }
  if (request.method === 'GET' && url.pathname === '/echo') {
    response.end(JSON.stringify({ headers: request.headers }));
    return;
  }
  if (request.method === 'POST' && url.pathname === '/posts') {
    response.end(await readBody(request));
    return;
  }
  response.writeHead(404).end('{}');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
