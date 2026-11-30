import type { HttpTool, InputSchema } from '@axium-lab/http-tools';

export type IssueSeverity = 'warning' | 'skipped' | 'error';

/** Where an issue sits, when it belongs to one operation. */
export interface OperationRef {
  operationId?: string;
  method?: string;
  path?: string;
}

export interface ImportIssue extends OperationRef {
  severity: IssueSeverity;
  code: string;
  message: string;
}

export function issue(severity: IssueSeverity, code: string, message: string, at?: OperationRef): ImportIssue {
  return {
    severity,
    code,
    message,
    ...(at?.operationId !== undefined ? { operationId: at.operationId } : {}),
    ...(at?.method !== undefined ? { method: at.method } : {}),
    ...(at?.path !== undefined ? { path: at.path } : {}),
  };
}

/** A filter is a match on any of its tags, operationIds or paths. Paths match that path and its subpaths. */
export interface OperationSelector {
  tags: string[];
  operationIds: string[];
  paths: string[];
}

export function selector(partial?: Partial<OperationSelector>): OperationSelector {
  return {
    tags: partial?.tags ?? [],
    operationIds: partial?.operationIds ?? [],
    paths: partial?.paths ?? [],
  };
}

export function selectorEmpty(value: OperationSelector): boolean {
  return value.tags.length + value.operationIds.length + value.paths.length === 0;
}

/**
 * A secret the server inserts when the tool is called. It is never written into the
 * tool definition. Query keys are the exception the library forces: its only injection
 * point is headers, so a query key is a placeholder the server fills and then hides
 * from the model.
 */
export interface Credential {
  scheme: string;
  kind: 'apiKey' | 'bearer' | 'basic';
  in: 'header' | 'query' | 'cookie';
  /** Header name, query parameter, or cookie name. */
  name: string;
  /** Query api keys only: the inputSchema property the server fills. */
  argument?: string;
  env?: string;
  usernameEnv?: string;
  passwordEnv?: string;
}

/** One way to call the operation. An empty list means the spec allows an anonymous call. */
export interface AuthAlternative {
  credentials: Credential[];
}

export interface SecuritySchemeInfo {
  name: string;
  kind: 'apiKey' | 'bearer' | 'basic' | 'unsupported';
  in?: 'header' | 'query' | 'cookie';
  placement?: string;
  env: string[];
  note?: string;
}

export interface ImportedTool extends OperationRef {
  name: string;
  description: string;
  /** Canonical tool from `parseHttpTool`. */
  tool: HttpTool;
  method: string;
  path: string;
  tags: string[];
  auth: AuthAlternative[];
  warnings: ImportIssue[];
}

export interface ImportResult {
  /** False only when the document itself could not be read or has no usable server URL. */
  ok: boolean;
  title?: string;
  /** `info.version` from the document. */
  version?: string;
  /** `2.0`, `3.0.4`, `3.1.0`, … */
  specVersion?: string;
  baseUrl?: string;
  tools: ImportedTool[];
  securitySchemes: SecuritySchemeInfo[];
  issues: ImportIssue[];
}

export interface ImportOptions {
  /** File path, `file:` or `http(s):` URL, or a parsed document. */
  source: string | Record<string, unknown>;
  /**
   * Absolute `http(s)` URL. Replaces an absolute server URL from the document.
   * A relative server URL (OpenAPI `servers: [{ url: /api/v3 }]`) is resolved against it.
   */
  baseUrl?: string;
  /** Keep operations that match any of these. No criteria means keep all. */
  include?: Partial<OperationSelector>;
  /** Drop operations that match any of these, after `include`. */
  exclude?: Partial<OperationSelector>;
  /**
   * Env var to read for a scheme, instead of `HTTP_TOOLS_AUTH_<SCHEME>`.
   * For basic auth the value is a prefix: `${prefix}_USERNAME` and `${prefix}_PASSWORD`.
   */
  credentialEnv?: Record<string, string>;
  /**
   * Follow `$ref`s that point at other files or URLs. Off by default for documents
   * that arrive as objects; on for a path or URL, which is what the CLI loads.
   * Pass `false` for an untrusted document.
   */
  allowExternalRefs?: boolean;
}

/** What the model is shown: the tool's inputSchema without credential arguments. */
export function modelInputSchema(tool: ImportedTool): InputSchema {
  const hidden = credentialArguments(tool);
  const properties: InputSchema['properties'] = {};
  for (const [name, property] of Object.entries(tool.tool.inputSchema.properties)) {
    if (!hidden.has(name)) properties[name] = property;
  }
  const { title, description } = tool.tool.inputSchema;
  return {
    type: 'object',
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    properties,
    required: tool.tool.inputSchema.required.filter((name) => !hidden.has(name)),
    additionalProperties: false,
  };
}

export function credentialArguments(tool: ImportedTool): Set<string> {
  const names = new Set<string>();
  for (const alternative of tool.auth) {
    for (const credential of alternative.credentials) {
      if (credential.argument !== undefined) names.add(credential.argument);
    }
  }
  return names;
}

export function failed(message: string, code = 'spec.invalid'): ImportResult {
  return { ok: false, tools: [], securitySchemes: [], issues: [issue('error', code, message)] };
}
