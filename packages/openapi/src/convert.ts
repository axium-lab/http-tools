import { FORBIDDEN_HEADERS, parseHttpTool } from '@axium-lab/http-tools';

import { assignQueryArguments, authForOperation, headerCredentialNames, queryCredentialNames, readSecuritySchemes } from './auth.js';
import { operationIncluded } from './filter.js';
import { operationFallbackName, sanitizePropertyName, sanitizeToolName, uniqueName } from './names.js';
import { buildBody, mapParameter } from './schema.js';
import {
  failed,
  issue,
  selector,
  selectorEmpty,
  type ImportIssue,
  type ImportOptions,
  type ImportResult,
  type ImportedTool,
  type OperationRef,
} from './types.js';
import { isJsonMedia, isRecord, truncate } from './util.js';

const METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'query']);
const IGNORED_PATH_KEYS = new Set(['parameters', 'summary', 'description', 'servers', '$ref']);

const SWAGGER_SCHEMA_KEYS = [
  'type',
  'format',
  'items',
  'enum',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'default',
  'pattern',
  'multipleOf',
] as const;

interface OperationDraft {
  method: string;
  path: string;
  operation: Record<string, unknown>;
  pathItem: Record<string, unknown>;
}

/**
 * Builds one tool per operation. `$ref`s are already resolved. Every tool that comes back
 * has passed `parseHttpTool`, so a caller can store it and run it.
 */
export function convertDocument(document: unknown, options: ImportOptions): ImportResult {
  if (!isRecord(document)) return failed('The document is not an object');

  const specVersion = typeof document.openapi === 'string' ? document.openapi : typeof document.swagger === 'string' ? document.swagger : undefined;
  if (specVersion === undefined) return failed('The document is neither OpenAPI 3.x nor Swagger 2.0');
  const version: 2 | 3 = document.swagger !== undefined ? 2 : 3;
  if (version === 2 && !specVersion.startsWith('2.')) return failed(`Unsupported Swagger version "${specVersion}"`, 'spec.unsupported_version');
  if (version === 3 && !specVersion.startsWith('3.')) return failed(`Unsupported OpenAPI version "${specVersion}"`, 'spec.unsupported_version');

  const info = isRecord(document.info) ? document.info : {};
  const title = typeof info.title === 'string' ? info.title : undefined;
  const docVersion = typeof info.version === 'string' ? info.version : undefined;
  const schemes = readSecuritySchemes(document, options.credentialEnv);
  const include = selector(options.include);
  const exclude = selector(options.exclude);

  const drafts = listOperations(document).filter((draft) =>
    operationIncluded(
      { method: draft.method.toUpperCase(), path: draft.path, tags: tagsOf(draft.operation), ...operationIdOf(draft.operation) },
      include,
      exclude,
    ),
  );

  const base = drafts.length === 0 ? undefined : resolveBaseUrl(document, options.baseUrl);
  if (base && !base.ok) return failed(base.message, 'spec.base_url');

  const issues: ImportIssue[] = [...schemes.issues];
  if (drafts.length === 0 && !selectorEmpty(include)) {
    issues.push(issue('warning', 'filter.none', 'No operations matched the filter'));
  }

  const tools: ImportedTool[] = [];
  const usedToolNames = new Set<string>();
  for (const draft of drafts) {
    const converted = convertOperation(draft, {
      version,
      baseUrl: base?.ok ? base.value : '',
      document,
      schemes: schemes.byName,
      documentSecurity: document.security,
      usedToolNames,
    });
    issues.push(...converted.issues);
    if (converted.tool) tools.push(converted.tool);
  }

  return {
    ok: true,
    ...(title !== undefined ? { title } : {}),
    ...(docVersion !== undefined ? { version: docVersion } : {}),
    specVersion,
    ...(base?.ok ? { baseUrl: base.value } : {}),
    tools,
    securitySchemes: schemes.info,
    issues,
  };
}

function listOperations(document: Record<string, unknown>): OperationDraft[] {
  if (!isRecord(document.paths)) return [];
  const drafts: OperationDraft[] = [];
  for (const [path, item] of Object.entries(document.paths)) {
    if (!isRecord(item)) continue;
    for (const [method, operation] of Object.entries(item)) {
      if (IGNORED_PATH_KEYS.has(method) || method.startsWith('x-')) continue;
      if (!isRecord(operation)) continue;
      drafts.push({ method, path, operation, pathItem: item });
    }
  }
  return drafts;
}

interface ConvertContext {
  version: 2 | 3;
  baseUrl: string;
  document: Record<string, unknown>;
  schemes: ReturnType<typeof readSecuritySchemes>['byName'];
  documentSecurity: unknown;
  usedToolNames: Set<string>;
}

function convertOperation(draft: OperationDraft, ctx: ConvertContext): { tool?: ImportedTool; issues: ImportIssue[] } {
  const method = draft.method.toUpperCase();
  const at: OperationRef = { method, path: draft.path, ...operationIdOf(draft.operation) };
  const issues: ImportIssue[] = [];
  const warn = (code: string, message: string) => issues.push(issue('warning', code, message, at));
  const skip = (message: string, code = 'operation.skipped') => ({ issues: [...issues, issue('skipped', code, message, at)] });

  if (!METHODS.has(draft.method)) return skip(`"${draft.method}" is not a method this tool format can call`, 'operation.unsupported_method');

  try {
    const parameters = collectParameters(draft.pathItem, draft.operation, ctx.version, at, issues);
    const form = parameters.filter((parameter) => parameter.in === 'formData' || parameter.schemaType === 'file');
    const body = readBody(draft.operation, parameters, ctx.version, ctx.document);
    if (form.length > 0 && body === undefined) return skip('The operation sends a form or a file, which this tool format cannot represent');
    if (typeof body === 'string') return skip(body);
    if (method === 'GET' && body !== undefined) return skip('A GET request cannot have a body');
    if (form.some((parameter) => parameter.required)) return skip('A required form field cannot be sent as JSON');

    const auth = authForOperation(draft.operation.security, ctx.documentSecurity, ctx.schemes, at);
    issues.push(...auth.issues);
    const used = new Set<string>();
    const queryCredentials = assignQueryArguments(auth.alternatives, used);
    const headerCredentials = headerCredentialNames(auth.alternatives);
    const queryNames = queryCredentialNames(auth.alternatives);

    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    const query: Record<string, string> = {};
    const headers: Record<string, string> = {};
    const pathNames = new Map<string, string>();

    for (const credential of queryCredentials.values()) {
      if (credential.argument === undefined) continue;
      properties[credential.argument] = {
        type: 'string',
        minLength: 1,
        description: 'Injected at call time from the environment. Do not ask the model for this value.',
      };
      query[credential.name] = `{{${credential.argument}}}`;
    }

    for (const parameter of parameters) {
      if (parameter.in === 'formData' || parameter.schemaType === 'file') {
        warn('parameter.unsupported', `"${parameter.name}" is form data and was left out`);
        continue;
      }
      if (parameter.in === 'body') continue;
      if (parameter.in === 'cookie') {
        if (parameter.required) return skip(`Cookie parameter "${parameter.name}" cannot be an argument`);
        warn('parameter.unsupported', `Cookie parameter "${parameter.name}" was left out`);
        continue;
      }
      if (parameter.in !== 'path' && parameter.in !== 'query' && parameter.in !== 'header') {
        warn('parameter.unsupported', `"${parameter.name}" is in "${parameter.in}", which is not supported`);
        continue;
      }
      if (parameter.in === 'query' && queryNames.has(parameter.name)) {
        warn('parameter.shadowed', `"${parameter.name}" is supplied by a security scheme`);
        continue;
      }
      if (parameter.in === 'header' && (headerCredentials.has(parameter.name.toLowerCase()) || forbiddenHeader(parameter.name))) {
        const why = forbiddenHeader(parameter.name) ? 'is managed by the HTTP client' : 'is supplied by a security scheme';
        if (parameter.required && forbiddenHeader(parameter.name)) return skip(`Required header "${parameter.name}" ${why}`);
        warn('parameter.shadowed', `Header "${parameter.name}" ${why}`);
        continue;
      }

      const propertyName = uniqueName(sanitizePropertyName(parameter.name), used);
      if (propertyName !== parameter.name) warn('parameter.renamed', `"${parameter.name}" is exposed as "${propertyName}"`);
      const mapped = mapParameter(
        parameter.schema,
        parameter.in,
        { version: ctx.version, ...parameter.encoding },
        parameter.description,
        parameter.name,
        issues,
        at,
      );
      if (mapped === undefined) {
        if (parameter.required || parameter.in === 'path') return skip(`Parameter "${parameter.name}" cannot be an argument`);
        continue;
      }
      properties[propertyName] = mapped.property;
      if (parameter.required || parameter.in === 'path') required.push(propertyName);
      if (parameter.in === 'path') pathNames.set(parameter.name, propertyName);
      else if (parameter.in === 'query') query[parameter.name] = `{{${propertyName}}}`;
      else headers[parameter.name] = `{{${propertyName}}}`;
    }

    const joined = joinUrl(ctx.baseUrl, draft.path);
    const url = fillPath(joined, pathNames);
    if (typeof url !== 'string') return skip(`Path parameter "{${url.missing}}" is not declared`);

    let bodyTemplate: unknown;
    if (body !== undefined) {
      const flat = buildBody(body.schema, { used, properties: properties as never, required, warnings: issues, at, bodyRequired: body.required });
      if (flat.blocked) return skip(flat.blocked);
      bodyTemplate = flat.template;
    }

    const headerNames = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    if (producesJson(draft.operation, draft.pathItem, ctx.document) && !headerNames.has('accept')) {
      headers.accept = 'application/json';
    }

    const definition = {
      inputSchema: { type: 'object', properties, required, additionalProperties: false },
      config: {
        method,
        url,
        ...(Object.keys(query).length > 0 ? { query } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        ...(bodyTemplate !== undefined ? { body: { type: 'json', value: bodyTemplate } } : {}),
      },
    };
    const parsed = parseHttpTool(definition);
    if (!parsed.ok) {
      const message = parsed.errors.map((error) => error.message).join('; ');
      return skip(message, 'tool.invalid');
    }
    for (const warning of parsed.warnings) warn(warning.code, warning.message);

    const rawName =
      typeof draft.operation.operationId === 'string' && draft.operation.operationId.trim() !== ''
        ? draft.operation.operationId.trim()
        : operationFallbackName(method, draft.path);
    const sanitized = sanitizeToolName(rawName);
    const name = uniqueName(sanitized, ctx.usedToolNames);
    if (name !== rawName) warn('operation.renamed', `Operation name "${rawName}" is exposed as "${name}"`);

    const warnings = issues.filter((found) => found.severity === 'warning');
    const tool: ImportedTool = {
      name,
      description: describeOperation(draft.operation, method, draft.path),
      tool: parsed.value,
      method,
      path: draft.path,
      tags: tagsOf(draft.operation),
      auth: auth.alternatives,
      warnings,
      ...operationIdOf(draft.operation),
    };
    return { tool, issues };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return skip(`Could not convert the operation: ${message}`);
  }
}

interface Parameter {
  name: string;
  in: string;
  required: boolean;
  description?: string;
  schema: unknown;
  schemaType?: string;
  encoding?: { collectionFormat?: string; style?: string; explode?: boolean };
}

function collectParameters(
  pathItem: Record<string, unknown>,
  operation: Record<string, unknown>,
  version: 2 | 3,
  at: OperationRef,
  issues: ImportIssue[],
): Parameter[] {
  const byKey = new Map<string, Parameter>();
  for (const raw of [...asParams(pathItem.parameters), ...asParams(operation.parameters)]) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || typeof raw.in !== 'string') {
      issues.push(issue('warning', 'parameter.unsupported', 'A parameter could not be read', at));
      continue;
    }
    const schema = parameterSchema(raw, version);
    const description = typeof raw.description === 'string' ? raw.description : undefined;
    const kind = schemaType(schema);
    const encoding: Parameter['encoding'] = {};
    if (typeof raw.collectionFormat === 'string') encoding.collectionFormat = raw.collectionFormat;
    if (typeof raw.style === 'string') encoding.style = raw.style;
    if (typeof raw.explode === 'boolean') encoding.explode = raw.explode;
    const hasEncoding = encoding.collectionFormat !== undefined || encoding.style !== undefined || encoding.explode !== undefined;
    byKey.set(`${raw.in}:${raw.name}`, {
      name: raw.name,
      in: raw.in,
      required: raw.in === 'path' ? true : raw.required === true,
      ...(description !== undefined ? { description } : {}),
      schema,
      ...(kind !== undefined ? { schemaType: kind } : {}),
      ...(hasEncoding ? { encoding } : {}),
    });
  }
  return [...byKey.values()];
}

function asParams(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function parameterSchema(param: Record<string, unknown>, version: 2 | 3): unknown {
  if (version === 3 || param.in === 'body' || param.schema !== undefined) return param.schema ?? {};
  if (param.type === 'file') return { type: 'file' };
  const schema: Record<string, unknown> = {};
  for (const key of SWAGGER_SCHEMA_KEYS) {
    if (param[key] !== undefined) schema[key] = param[key];
  }
  if (typeof param.description === 'string') schema.description = param.description;
  return schema;
}

function schemaType(schema: unknown): string | undefined {
  return isRecord(schema) && typeof schema.type === 'string' ? schema.type : undefined;
}

/** A schema, or a message explaining why the operation cannot be converted. */
function readBody(
  operation: Record<string, unknown>,
  parameters: Parameter[],
  version: 2 | 3,
  document: Record<string, unknown>,
): { schema: unknown; required: boolean } | string | undefined {
  if (version === 2) {
    const body = parameters.find((parameter) => parameter.in === 'body');
    const consumes = stringArray(operation.consumes ?? document.consumes);
    if (body === undefined) return undefined;
    if (consumes.length > 0 && !consumes.some((type) => isJsonMedia(type))) {
      return `Request body is ${consumes.join(', ')}, not JSON`;
    }
    return { schema: body.schema, required: body.required };
  }

  const requestBody = operation.requestBody;
  if (requestBody === undefined) return undefined;
  if (!isRecord(requestBody) || !isRecord(requestBody.content)) return 'Request body could not be read';
  const json = Object.entries(requestBody.content).find(([type]) => isJsonMedia(type));
  if (json === undefined) {
    const types = Object.keys(requestBody.content);
    return `Request body is ${types.join(', ') || 'empty'}, not JSON`;
  }
  const media = json[1];
  const schema = isRecord(media) ? media.schema : undefined;
  if (schema === undefined) return 'JSON request body has no schema';
  return { schema, required: requestBody.required === true };
}

function producesJson(operation: Record<string, unknown>, pathItem: Record<string, unknown>, document: Record<string, unknown>): boolean {
  const produces = operation.produces ?? pathItem.produces ?? document.produces;
  if (Array.isArray(produces)) return produces.some((type) => typeof type === 'string' && isJsonMedia(type));
  if (!isRecord(operation.responses)) return false;
  for (const response of Object.values(operation.responses)) {
    if (!isRecord(response) || !isRecord(response.content)) continue;
    if (Object.keys(response.content).some((type) => isJsonMedia(type))) return true;
  }
  return false;
}

function resolveBaseUrl(document: Record<string, unknown>, override: string | undefined): { ok: true; value: string } | { ok: false; message: string } {
  const fromSpec = serverUrl(document);
  if (override !== undefined) {
    const base = asHttpBase(override);
    if (base === undefined) return { ok: false, message: `baseUrl must be an absolute http(s) URL, got "${override}"` };
    if (fromSpec !== undefined && !isAbsoluteHttp(fromSpec)) {
      try {
        const resolved = asHttpBase(new URL(fromSpec, ensureSlash(base)).href);
        if (resolved === undefined) return { ok: false, message: `Could not resolve server URL "${fromSpec}" against ${base}` };
        return { ok: true, value: resolved };
      } catch {
        return { ok: false, message: `Could not resolve server URL "${fromSpec}" against ${base}` };
      }
    }
    return { ok: true, value: base };
  }
  if (fromSpec === undefined) return { ok: false, message: 'The document has no server URL; pass baseUrl' };
  if (!isAbsoluteHttp(fromSpec)) return { ok: false, message: `Server URL "${fromSpec}" is relative; pass baseUrl` };
  const absolute = asHttpBase(fromSpec);
  if (absolute === undefined) return { ok: false, message: `Server URL "${fromSpec}" is not a usable http(s) URL` };
  return { ok: true, value: absolute };
}

function serverUrl(document: Record<string, unknown>): string | undefined {
  if (Array.isArray(document.servers)) {
    const urls = document.servers
      .map((server) => (isRecord(server) && typeof server.url === 'string' ? substituteServer(server.url, server.variables) : undefined))
      .filter((url): url is string => url !== undefined && url !== '');
    return urls.find((url) => url.startsWith('https:')) ?? urls[0];
  }
  if (typeof document.host === 'string' && document.host !== '') {
    const schemes = stringArray(document.schemes);
    const scheme = schemes.includes('https') ? 'https' : (schemes[0] ?? 'https');
    const basePath = typeof document.basePath === 'string' ? document.basePath : '';
    const path = basePath === '' || basePath.startsWith('/') ? basePath : `/${basePath}`;
    return `${scheme}://${document.host}${path}`;
  }
  return undefined;
}

function substituteServer(url: string, variables: unknown): string {
  if (!isRecord(variables)) return url;
  return url.replace(/\{([^}]+)\}/g, (match, name: string) => {
    const variable = variables[name];
    if (!isRecord(variable)) return match;
    const value = typeof variable.default === 'string' ? variable.default : stringArray(variable.enum)[0];
    return value ?? match;
  });
}

function isAbsoluteHttp(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

function asHttpBase(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  const path = url.pathname.replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

function ensureSlash(base: string): string {
  return base.endsWith('/') ? base : `${base}/`;
}

function joinUrl(base: string, path: string): string {
  const left = base.replace(/\/+$/, '');
  const right = path.startsWith('/') ? path : `/${path}`;
  return `${left}${right}`;
}

function fillPath(url: string, names: Map<string, string>): string | { missing: string } {
  let missing: string | undefined;
  const filled = url.replace(/\{([^}/]+)\}/g, (_match, raw: string) => {
    const property = names.get(raw);
    if (property === undefined) {
      missing ??= raw;
      return _match;
    }
    return `{{${property}}}`;
  });
  return missing !== undefined ? { missing } : filled;
}

function forbiddenHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (FORBIDDEN_HEADERS as readonly string[]).includes(lower) || lower.startsWith('proxy-') || lower === 'content-type';
}

function tagsOf(operation: Record<string, unknown>): string[] {
  return stringArray(operation.tags);
}

function operationIdOf(operation: Record<string, unknown>): { operationId?: string } {
  return typeof operation.operationId === 'string' && operation.operationId !== '' ? { operationId: operation.operationId } : {};
}

function describeOperation(operation: Record<string, unknown>, method: string, path: string): string {
  const summary = typeof operation.summary === 'string' ? operation.summary.trim() : '';
  const description = typeof operation.description === 'string' ? operation.description.trim() : '';
  let text = summary !== '' && description !== '' && summary !== description ? `${summary}\n\n${description}` : summary || description || `${method} ${path}`;
  if (operation.deprecated === true) text = `Deprecated. ${text}`;
  return truncate(text, 4000);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
