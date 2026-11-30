import { describe, expect, it } from 'vitest';

import { formatSummary, parseArgs } from '../src/cli.js';
import { importOpenApi } from '../src/index.js';
import { fixture } from './helpers.js';

describe('CLI arguments', () => {
  it('parses serve, repeated filters and auth overrides', () => {
    const args = parseArgs([
      'serve',
      '--spec',
      'openapi.yaml',
      '--base-url=https://api.example.com',
      '--include',
      'tag:pet',
      '--include',
      'operationId:getPetById',
      '--include',
      'path:/store',
      '--exclude',
      'path:/store/inventory',
      '--auth',
      'api_key=PETSTORE_KEY',
      '--name',
      'petstore',
      '--no-external-refs',
    ]);
    expect(args.errors).toEqual([]);
    expect(args).toMatchObject({
      command: 'serve',
      spec: 'openapi.yaml',
      baseUrl: 'https://api.example.com',
      name: 'petstore',
      allowExternalRefs: false,
      credentialEnv: { api_key: 'PETSTORE_KEY' },
      include: { tags: ['pet'], operationIds: ['getPetById'], paths: ['/store'] },
      exclude: { tags: [], operationIds: [], paths: ['/store/inventory'] },
    });
  });

  it('reports a missing spec and an unknown filter', () => {
    expect(parseArgs(['serve']).errors).toContain('--spec is required');
    expect(parseArgs(['serve', '--spec', 'a.yaml', '--include', 'method:get']).errors.join(' ')).toMatch(/unknown/);
    expect(parseArgs(['nope']).errors.join(' ')).toMatch(/Unknown command/);
  });
});

describe('CLI summary', () => {
  it('lists tools, auth env vars and skips without secrets', async () => {
    const result = await importOpenApi({ source: fixture('petstore-v2.json') });
    const summary = formatSummary(result);
    expect(summary).toMatch(/16 tools/);
    expect(summary).toContain('HTTP_TOOLS_AUTH_API_KEY');
    expect(summary).toContain('HTTP_TOOLS_AUTH_PETSTORE_AUTH');
    expect(summary).toContain('uploadFile');
    expect(summary).not.toContain('special-key');
  });
});
