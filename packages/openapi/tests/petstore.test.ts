import { pathToFileURL } from 'node:url';

import { renderRequest } from '@axium-lab/http-tools';
import { describe, expect, it } from 'vitest';

import { importOpenApi } from '../src/index.js';
import { fixture, skipped, toolNamed } from './helpers.js';

/**
 * The public Swagger Petstore examples, vendored from petstore.swagger.io and
 * petstore3.swagger.io so the suite does not touch the network. Their info text
 * mentions sample secrets (`special-key`, `doggie`); those must not become tool config.
 */

const dumped = (result: Awaited<ReturnType<typeof importOpenApi>>) => JSON.stringify(result.tools);

describe('Swagger 2.0 petstore', () => {
  it('imports one tool per JSON operation and leaves form and file uploads out', async () => {
    const result = await importOpenApi({ source: fixture('petstore-v2.json') });
    expect(result.ok).toBe(true);
    expect(result.specVersion).toBe('2.0');
    expect(result.baseUrl).toBe('https://petstore.swagger.io/v2');
    expect(result.tools.map((tool) => tool.name).sort()).toEqual(
      [
        'addPet',
        'createUser',
        'deleteOrder',
        'deletePet',
        'deleteUser',
        'findPetsByStatus',
        'findPetsByTags',
        'getInventory',
        'getOrderById',
        'getPetById',
        'getUserByName',
        'loginUser',
        'logoutUser',
        'placeOrder',
        'updatePet',
        'updateUser',
      ].sort(),
    );
    expect(skipped(result, 'uploadFile')).toMatch(/form|file/i);
    expect(skipped(result, 'updatePetWithForm')).toMatch(/form|file/i);
    expect(skipped(result, 'createUsersWithListInput')).toMatch(/array of objects/i);
    expect(skipped(result, 'createUsersWithArrayInput')).toMatch(/array of objects/i);
  });

  it('builds getPetById from the host, base path and path parameter', async () => {
    const result = await importOpenApi({ source: fixture('petstore-v2.json') });
    const tool = toolNamed(result, 'getPetById');
    expect(tool.method).toBe('GET');
    expect(tool.tags).toEqual(['pet']);
    expect(tool.tool.config.url).toBe('https://petstore.swagger.io/v2/pet/{{petId}}');
    expect(tool.tool.inputSchema.required).toEqual(['petId']);
    expect(tool.tool.inputSchema.properties.petId).toMatchObject({ type: 'integer' });
    expect(tool.tool.config.headers).not.toHaveProperty('api_key');
    expect(tool.tool.config.headers).not.toHaveProperty('authorization');
    expect(tool.auth.map((alternative) => alternative.credentials.map((credential) => credential.scheme))).toEqual([['api_key']]);

    const rendered = renderRequest(tool.tool, { petId: 7 });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(rendered.value.url).toBe('https://petstore.swagger.io/v2/pet/7');
  });

  it('repeats a multi collectionFormat array and flattens a JSON body', async () => {
    const result = await importOpenApi({ source: fixture('petstore-v2.json') });
    const list = toolNamed(result, 'findPetsByStatus');
    expect(list.tool.config.query).toEqual({ status: '{{status}}' });
    expect(list.tool.inputSchema.properties.status).toMatchObject({
      type: 'array',
      items: { type: 'string', enum: ['available', 'pending', 'sold'] },
    });
    expect(list.tool.inputSchema.required).toContain('status');

    const add = toolNamed(result, 'addPet');
    expect(add.tool.config.method).toBe('POST');
    expect(add.tool.inputSchema.required).toEqual(expect.arrayContaining(['name', 'photoUrls']));
    expect(add.tool.inputSchema.properties).not.toHaveProperty('tags');
    expect(add.tool.inputSchema.properties.category_name).toMatchObject({ type: 'string' });
    expect(add.warnings.map((warning) => warning.message).join('\n')).toMatch(/tags/);

    const rendered = renderRequest(add.tool, {
      name: 'Rex',
      photoUrls: ['https://example.com/rex.jpg'],
      category_name: 'dogs',
      status: 'available',
    });
    expect(rendered.ok).toBe(true);
    if (!rendered.ok) return;
    expect(JSON.parse(rendered.value.body ?? '{}')).toEqual({
      name: 'Rex',
      photoUrls: ['https://example.com/rex.jpg'],
      category: { name: 'dogs' },
      status: 'available',
    });
  });

  it('does not copy sample secrets out of the document', async () => {
    const result = await importOpenApi({ source: fixture('petstore-v2.json') });
    expect(dumped(result)).not.toContain('special-key');
    expect(dumped(result)).not.toContain('doggie');
  });

  it('filters by tag, operationId and path', async () => {
    const byTag = await importOpenApi({ source: fixture('petstore-v2.json'), include: { tags: ['store'] } });
    expect(byTag.tools.map((tool) => tool.name).sort()).toEqual(['deleteOrder', 'getInventory', 'getOrderById', 'placeOrder']);

    const byId = await importOpenApi({ source: fixture('petstore-v2.json'), include: { operationIds: ['logoutUser'] } });
    expect(byId.tools.map((tool) => tool.name)).toEqual(['logoutUser']);

    const byPath = await importOpenApi({ source: fixture('petstore-v2.json'), include: { paths: ['/user'] } });
    expect(byPath.tools.every((tool) => tool.path.startsWith('/user'))).toBe(true);
    expect(byPath.tools.map((tool) => tool.name)).not.toContain('getPetById');

    const excluded = await importOpenApi({
      source: fixture('petstore-v2.json'),
      include: { tags: ['pet', 'store'] },
      exclude: { operationIds: ['addPet'] },
    });
    expect(excluded.tools.map((tool) => tool.name)).not.toContain('addPet');
    expect(excluded.tools.map((tool) => tool.name)).toContain('getInventory');
  });
});

describe('OpenAPI 3.0 petstore', () => {
  it('requires a base URL when every server URL is relative', async () => {
    const missing = await importOpenApi({ source: fixture('petstore-v3.json') });
    expect(missing.ok).toBe(false);
    expect(missing.issues[0]?.message).toMatch(/baseUrl/);

    const result = await importOpenApi({ source: fixture('petstore-v3.json'), baseUrl: 'https://petstore3.swagger.io' });
    expect(result.ok).toBe(true);
    expect(result.specVersion).toBe('3.0.4');
    expect(result.baseUrl).toBe('https://petstore3.swagger.io/api/v3');
    expect(toolNamed(result, 'getPetById').tool.config.url).toBe('https://petstore3.swagger.io/api/v3/pet/{{petId}}');
  });

  it('follows the 3.0 schema, including a string status and a query-form update', async () => {
    const result = await importOpenApi({ source: fixture('petstore-v3.json'), baseUrl: 'https://petstore3.swagger.io' });
    const status = toolNamed(result, 'findPetsByStatus');
    expect(status.tool.inputSchema.properties.status).toMatchObject({
      type: 'string',
      enum: ['available', 'pending', 'sold'],
      default: 'available',
    });

    const tags = toolNamed(result, 'findPetsByTags');
    expect(tags.tool.inputSchema.properties.tags).toMatchObject({ type: 'array', items: { type: 'string' } });

    expect(result.tools.map((tool) => tool.name)).toContain('updatePetWithForm');
    expect(skipped(result, 'uploadFile')).toMatch(/not JSON/i);
    expect(skipped(result, 'createUsersWithListInput')).toMatch(/array of objects/i);

    const pet = toolNamed(result, 'getPetById');
    expect(pet.auth.map((alternative) => alternative.credentials.map((credential) => credential.kind))).toEqual([
      ['apiKey'],
      ['bearer'],
    ]);
    expect(pet.tool.config.headers.accept).toBe('application/json');
  });

  it('loads the same file through a file URL', async () => {
    const result = await importOpenApi({
      source: pathToFileURL(fixture('petstore-v3.json')).href,
      baseUrl: 'https://petstore3.swagger.io',
      include: { operationIds: ['logoutUser'] },
    });
    expect(result.tools.map((tool) => tool.name)).toEqual(['logoutUser']);
    expect(toolNamed(result, 'logoutUser').tool.inputSchema.properties).toEqual({});
  });
});
