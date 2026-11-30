import { renderRequest } from '@axium-lab/http-tools';
import { describe, expect, it } from 'vitest';

import { importOpenApi, modelInputSchema, resolveCredentials } from '../src/index.js';
import { fixture, skipped, toolNamed } from './helpers.js';

describe('OpenAPI 3 edge cases', () => {
  it('resolves $refs, server variables, renamed parameters and allOf', async () => {
    const result = await importOpenApi({ source: fixture('edge-oas3.yaml') });
    expect(result.ok).toBe(true);
    expect(result.baseUrl).toBe('https://api.example.com/v1');

    const getItem = toolNamed(result, 'get-item');
    expect(getItem.tool.config.url).toBe('https://api.example.com/v1/items/{{item_id}}');
    expect(getItem.tool.inputSchema.properties.item_id).toMatchObject({ type: 'string', minLength: 1 });
    expect(getItem.tool.inputSchema.required).toContain('item_id');
    expect(getItem.tool.config.headers['x-request-id']).toBe('{{X_Request_Id}}');
    expect(getItem.tool.inputSchema.properties.limit).toMatchObject({ type: 'integer', minimum: 1, maximum: 100, default: 20 });
    expect(getItem.tool.inputSchema.properties.status).toMatchObject({ type: 'string' });
    expect(getItem.tool.inputSchema.properties.status?.description).toMatch(/Comma-separated/);
    expect(getItem.tool.inputSchema.properties._2fa).toMatchObject({ type: 'string' });
    expect(getItem.warnings.map((warning) => warning.code)).toContain('parameter.array_as_string');
    expect(getItem.warnings.map((warning) => warning.code)).toContain('schema.constraint_dropped');

    const created = toolNamed(result, 'createItem');
    expect(created.tool.inputSchema.required).toEqual(expect.arrayContaining(['name', 'extra']));
    expect(created.tool.inputSchema.properties.nested_city).toMatchObject({ type: 'string' });
    expect(created.tool.inputSchema.properties.labels).toMatchObject({ type: 'array', maxItems: 5 });
    const rendered = renderRequest(created.tool, { item_id: 'abc', name: 'widget', extra: true, nested_city: 'Madrid', labels: ['a'] });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(rendered.value.url).toBe('https://api.example.com/v1/items/abc');
      expect(JSON.parse(rendered.value.body ?? '{}')).toEqual({
        name: 'widget',
        nested: { city: 'Madrid' },
        labels: ['a'],
        extra: true,
      });
    }
    expect(JSON.stringify(result.tools)).not.toContain('super-secret-value');
  });

  it('hides query credentials from the model and injects them beside bearer, basic and cookie auth', async () => {
    const result = await importOpenApi({ source: fixture('edge-oas3.yaml') });
    const secret = toolNamed(result, 'getSecret');
    expect(secret.tool.config.query.api_key).toMatch(/^\{\{credential_queryKey/);
    expect(modelInputSchema(secret).properties).not.toHaveProperty('credential_queryKey');
    expect(JSON.stringify(secret.tool)).not.toContain('super-secret-value');

    const fromQuery = resolveCredentials(secret, { HTTP_TOOLS_AUTH_QUERYKEY: 'query-secret' });
    expect(fromQuery.missing).toEqual([]);
    expect(fromQuery.arguments).toEqual({ credential_queryKey: 'query-secret' });
    expect(fromQuery.headers).toEqual({});

    const fromBearer = resolveCredentials(secret, { HTTP_TOOLS_AUTH_BEARERAUTH: 'token-1' });
    expect(fromBearer.headers).toEqual({ authorization: 'Bearer token-1' });
    expect(fromBearer.arguments).toEqual({});

    const missing = resolveCredentials(secret, {});
    expect(missing.missing.join(' ')).toContain('HTTP_TOOLS_AUTH_QUERYKEY');
    expect(missing.headers).toEqual({});

    const basic = toolNamed(result, 'getBasic');
    const resolved = resolveCredentials(basic, {
      HTTP_TOOLS_AUTH_BASICAUTH_USERNAME: 'ada',
      HTTP_TOOLS_AUTH_BASICAUTH_PASSWORD: 'páss',
    });
    expect(resolved.headers.authorization).toBe(`Basic ${btoa(unescape(encodeURIComponent('ada:páss')))}`);

    const cookie = toolNamed(result, 'getCookie');
    expect(resolveCredentials(cookie, { HTTP_TOOLS_AUTH_COOKIEAUTH: 'abc' }).headers).toEqual({ cookie: 'session=abc' });

    const anon = toolNamed(result, 'getPublic');
    expect(anon.auth).toEqual([{ credentials: [] }]);
    expect(resolveCredentials(anon, {}).missing).toEqual([]);

    expect(toolNamed(result, 'getDigest').warnings.map((warning) => warning.code)).toContain('auth.unsupported');
  });

  it('skips what the tool format cannot send and still imports a cycle', async () => {
    const result = await importOpenApi({ source: fixture('edge-oas3.yaml') });
    expect(skipped(result, 'upload')).toMatch(/not JSON/i);
    expect(skipped(result, 'needsObjectArray')).toMatch(/array of objects/i);
    expect(skipped(result, 'xmlOnly')).toMatch(/not JSON/i);

    const node = toolNamed(result, 'createNode');
    expect(node.tool.inputSchema.properties).toHaveProperty('name');
    expect(node.tool.inputSchema.properties).not.toHaveProperty('child_child_name');
    expect(node.warnings.map((warning) => warning.code)).toContain('schema.circular');

    const loose = toolNamed(result, 'loose');
    expect(loose.tool.inputSchema.required).toEqual(['id']);

    expect(result.tools.map((tool) => tool.name)).toContain('get_reports');
    expect(result.tools.filter((tool) => tool.operationId === 'dup').map((tool) => tool.name).sort()).toEqual(['dup', 'dup_2']);
  });

  it('rejects a document that is not a spec and an unknown file', async () => {
    const notSpec = await importOpenApi({ source: { info: { title: 'nope' } } });
    expect(notSpec.ok).toBe(false);
    const missing = await importOpenApi({ source: fixture('does-not-exist.yaml') });
    expect(missing.ok).toBe(false);
    expect(missing.issues[0]?.message).toBeTruthy();
  });
});

describe('Swagger 2 edge cases', () => {
  it('prefers https, maps basic auth and encodes exclusive bounds and joined arrays', async () => {
    const result = await importOpenApi({ source: fixture('edge-swagger2.yaml') });
    expect(result.baseUrl).toBe('https://old.example.com/v2');
    const widget = toolNamed(result, 'getWidget');
    expect(widget.tool.inputSchema.properties.widget_id).toMatchObject({ type: 'integer', exclusiveMinimum: 1 });
    expect(widget.tool.inputSchema.properties.widget_id).not.toHaveProperty('minimum');
    expect(widget.tool.inputSchema.properties.flavors).toMatchObject({ type: 'string' });
    expect(widget.tool.inputSchema.properties.ids).toMatchObject({ type: 'array', items: { type: 'integer' } });
    expect(widget.auth[0]?.credentials[0]?.kind).toBe('basic');

    const created = toolNamed(result, 'createWidget');
    expect(created.tool.inputSchema.required).toContain('sku');
    expect(skipped(result, 'postForm')).toMatch(/form/i);
    expect(JSON.stringify(result.tools)).not.toContain('special-key');
  });
});

describe('OpenAPI 3.1', () => {
  it('imports a nullable union and a const', async () => {
    const result = await importOpenApi({ source: fixture('edge-oas31.yaml') });
    expect(result.ok, JSON.stringify(result.issues)).toBe(true);
    const tool = toolNamed(result, 'getThing');
    expect(tool.tool.config.url).toBe('https://api.example.com/things/{{thingId}}');
    expect(tool.tool.inputSchema.properties.thingId).toMatchObject({ type: 'string' });
    expect(tool.tool.inputSchema.properties.thingId?.description).toMatch(/Null is not accepted/);
    expect(tool.tool.inputSchema.properties.mode).toMatchObject({ type: 'string', enum: ['fast'] });
  });
});
