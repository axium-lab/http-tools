import { authEnvName, sanitizePropertyName, uniqueName } from './names.js';
import { isRecord } from './util.js';
import {
  issue,
  type AuthAlternative,
  type Credential,
  type ImportIssue,
  type ImportedTool,
  type OperationRef,
  type SecuritySchemeInfo,
} from './types.js';

interface RawScheme {
  type?: unknown;
  name?: unknown;
  in?: unknown;
  scheme?: unknown;
  flows?: unknown;
  flow?: unknown;
  scopes?: unknown;
}

export interface SchemeTable {
  info: SecuritySchemeInfo[];
  byName: Map<string, ParsedScheme>;
  issues: ImportIssue[];
}

interface ParsedScheme {
  credential: Credential;
  info: SecuritySchemeInfo;
}

type Env = Record<string, string | undefined>;

export interface ResolvedCredentials {
  headers: Record<string, string>;
  arguments: Record<string, string>;
  /** Empty when the call can be made. Each entry names an env var, never a secret. */
  missing: string[];
}

const HEADER_SAFE = /^[\t\x20-\x7E]*$/;

/** `securitySchemes` (OpenAPI 3) or `securityDefinitions` (Swagger 2). */
export function readSecuritySchemes(document: Record<string, unknown>, envNames: Record<string, string> | undefined): SchemeTable {
  const raw = schemesOf(document);
  const byName = new Map<string, ParsedScheme>();
  const info: SecuritySchemeInfo[] = [];
  const issues: ImportIssue[] = [];

  for (const [name, value] of Object.entries(raw)) {
    if (!isRecord(value)) {
      issues.push(issue('warning', 'auth.unsupported', `Security scheme "${name}" is not an object`));
      continue;
    }
    const parsed = parseScheme(name, value, envNames?.[name]);
    if ('issue' in parsed) {
      issues.push(parsed.issue);
      info.push(parsed.info);
      continue;
    }
    byName.set(name, parsed);
    info.push(parsed.info);
  }
  return { info, byName, issues };
}

function schemesOf(document: Record<string, unknown>): Record<string, unknown> {
  if (isRecord(document.securityDefinitions)) return document.securityDefinitions;
  const components = document.components;
  if (isRecord(components) && isRecord(components.securitySchemes)) return components.securitySchemes;
  return {};
}

function parseScheme(name: string, raw: RawScheme, envOverride: string | undefined): ParsedScheme | { issue: ImportIssue; info: SecuritySchemeInfo } {
  const type = typeof raw.type === 'string' ? raw.type : '';
  const env = envOverride ?? authEnvName(name);
  const unsupported = (message: string, note?: string) => {
    const info: SecuritySchemeInfo = {
      name,
      kind: 'unsupported',
      env: [],
      ...(note !== undefined ? { note } : {}),
    };
    return { issue: issue('warning', 'auth.unsupported', message), info };
  };

  if (type === 'apiKey') {
    const placement = typeof raw.name === 'string' && raw.name !== '' ? raw.name : '';
    const where = raw.in === 'header' || raw.in === 'query' || raw.in === 'cookie' ? raw.in : undefined;
    if (placement === '' || where === undefined) {
      return unsupported(`Security scheme "${name}" is an apiKey without a name and a location`);
    }
    return parsed(name, {
      scheme: name,
      kind: 'apiKey',
      in: where,
      name: placement,
      env,
    });
  }

  if (type === 'http') {
    const scheme = typeof raw.scheme === 'string' ? raw.scheme.toLowerCase() : '';
    if (scheme === 'bearer') return parsed(name, { scheme: name, kind: 'bearer', in: 'header', name: 'authorization', env });
    if (scheme === 'basic') return basic(name, env);
    return unsupported(`Security scheme "${name}" uses HTTP auth "${scheme || 'unknown'}", which is not mapped`);
  }

  if (type === 'basic') return basic(name, env);

  if (type === 'oauth2' || type === 'openIdConnect') {
    const note =
      type === 'oauth2'
        ? `OAuth is not performed; pass a ready bearer token${scopes(raw)}`
        : 'OpenID Connect is not performed; pass a ready bearer token';
    const credential: Credential = { scheme: name, kind: 'bearer', in: 'header', name: 'authorization', env };
    const info: SecuritySchemeInfo = { name, kind: 'bearer', in: 'header', placement: 'Authorization', env: [env], note };
    return { credential, info };
  }

  return unsupported(`Security scheme "${name}" has type "${type || 'unknown'}", which is not mapped`);
}

function basic(name: string, env: string): ParsedScheme {
  const usernameEnv = `${env}_USERNAME`;
  const passwordEnv = `${env}_PASSWORD`;
  return {
    credential: { scheme: name, kind: 'basic', in: 'header', name: 'authorization', usernameEnv, passwordEnv },
    info: { name, kind: 'basic', in: 'header', placement: 'Authorization', env: [usernameEnv, passwordEnv] },
  };
}

function parsed(name: string, credential: Credential): ParsedScheme {
  const env = credential.env ?? '';
  return {
    credential,
    info: {
      name,
      kind: credential.kind,
      in: credential.in,
      placement: credential.name,
      env: env === '' ? [] : [env],
    },
  };
}

function scopes(raw: RawScheme): string {
  const names = new Set<string>();
  if (isRecord(raw.scopes)) for (const key of Object.keys(raw.scopes)) names.add(key);
  if (isRecord(raw.flows)) {
    for (const flow of Object.values(raw.flows)) {
      if (isRecord(flow) && isRecord(flow.scopes)) for (const key of Object.keys(flow.scopes)) names.add(key);
    }
  }
  return names.size > 0 ? ` (scopes: ${[...names].join(', ')})` : '';
}

/**
 * Operation `security` wins over the document's. An empty list means the call is anonymous
 * even when the document requires auth. Requirements are OR'd; schemes inside one are AND'd.
 */
export function authForOperation(
  operationSecurity: unknown,
  documentSecurity: unknown,
  schemes: Map<string, ParsedScheme>,
  at: OperationRef,
): { alternatives: AuthAlternative[]; issues: ImportIssue[] } {
  const declared = operationSecurity !== undefined ? operationSecurity : documentSecurity;
  if (declared === undefined) return { alternatives: [], issues: [] };
  if (!Array.isArray(declared)) {
    return {
      alternatives: [],
      issues: [issue('warning', 'auth.unsupported', 'security must be a list of requirements', at)],
    };
  }
  // `security: []` opts out of the document's requirements: the call is anonymous.
  if (declared.length === 0) return { alternatives: [{ credentials: [] }], issues: [] };

  const alternatives: AuthAlternative[] = [];
  const issues: ImportIssue[] = [];
  for (const requirement of declared) {
    if (!isRecord(requirement)) continue;
    const names = Object.keys(requirement);
    if (names.length === 0) {
      alternatives.push({ credentials: [] });
      continue;
    }
    const credentials: Credential[] = [];
    let broken = false;
    for (const name of names) {
      const scheme = schemes.get(name);
      if (scheme === undefined) {
        broken = true;
        issues.push(issue('warning', 'auth.unsupported', `Security scheme "${name}" is not mapped, so that option is skipped`, at));
        break;
      }
      // Copy: each operation owns its credential objects (query arguments are filled in later).
      credentials.push({ ...scheme.credential });
    }
    if (!broken) alternatives.push({ credentials });
  }
  return { alternatives, issues };
}

/** Gives every query credential a placeholder name. The same scheme shares one argument. */
export function assignQueryArguments(alternatives: AuthAlternative[], used: Set<string>): Map<string, Credential> {
  const byScheme = new Map<string, Credential>();
  for (const alternative of alternatives) {
    for (const credential of alternative.credentials) {
      if (credential.in !== 'query') continue;
      const existing = byScheme.get(credential.scheme);
      if (existing?.argument !== undefined) {
        credential.argument = existing.argument;
        continue;
      }
      credential.argument = uniqueName(`credential_${sanitizePropertyName(credential.scheme)}`, used);
      byScheme.set(credential.scheme, credential);
    }
  }
  return byScheme;
}

export function headerCredentialNames(alternatives: AuthAlternative[]): Set<string> {
  const names = new Set<string>();
  for (const alternative of alternatives) {
    for (const credential of alternative.credentials) {
      if (credential.in === 'header') names.add(credential.name.toLowerCase());
    }
  }
  return names;
}

export function queryCredentialNames(alternatives: AuthAlternative[]): Set<string> {
  const names = new Set<string>();
  for (const alternative of alternatives) {
    for (const credential of alternative.credentials) {
      if (credential.in === 'query') names.add(credential.name);
    }
  }
  return names;
}

/**
 * Picks the first requirement whose env vars are all set. An anonymous requirement is used
 * only when no credentialed one is fully set. Otherwise the call should not be sent.
 */
export function resolveCredentials(tool: ImportedTool, env: Env): ResolvedCredentials {
  const credentialed = tool.auth.filter((alternative) => alternative.credentials.length > 0);
  for (const alternative of credentialed) {
    const missing = missingOf(alternative, env);
    if (missing.length === 0) return materialize(alternative, env);
  }
  if (tool.auth.some((alternative) => alternative.credentials.length === 0) || tool.auth.length === 0) {
    return { headers: {}, arguments: {}, missing: [] };
  }
  const first = credentialed[0];
  return { headers: {}, arguments: {}, missing: first ? missingOf(first, env) : [] };
}

function missingOf(alternative: AuthAlternative, env: Env): string[] {
  const missing: string[] = [];
  for (const credential of alternative.credentials) {
    if (credential.kind === 'basic') {
      missing.push(...secretProblem(env, credential.usernameEnv), ...secretProblem(env, credential.passwordEnv));
      continue;
    }
    missing.push(...secretProblem(env, credential.env));
    const value = credential.env ? env[credential.env] : undefined;
    if (value && credential.in !== 'query' && !HEADER_SAFE.test(value)) missing.push(`${credential.env} is not a valid header value`);
  }
  return missing;
}

function secretProblem(env: Env, name: string | undefined): string[] {
  if (name === undefined) return ['a credential has no env var name'];
  const value = env[name];
  if (value === undefined || value === '') return [`set ${name}`];
  if (/[\r\n]/.test(value)) return [`${name} contains a newline`];
  return [];
}

function materialize(alternative: AuthAlternative, env: Env): ResolvedCredentials {
  const headers: Record<string, string> = {};
  const args: Record<string, string> = {};
  const cookies: string[] = [];

  for (const credential of alternative.credentials) {
    if (credential.kind === 'basic') {
      const username = env[credential.usernameEnv ?? ''] ?? '';
      const password = env[credential.passwordEnv ?? ''] ?? '';
      headers.authorization = `Basic ${encodeBasic(username, password)}`;
      continue;
    }
    const value = env[credential.env ?? ''] ?? '';
    if (credential.kind === 'bearer') {
      headers.authorization = `Bearer ${value}`;
      continue;
    }
    if (credential.in === 'query' && credential.argument !== undefined) args[credential.argument] = value;
    else if (credential.in === 'cookie') cookies.push(`${credential.name}=${value}`);
    else headers[credential.name] = value;
  }
  if (cookies.length > 0) headers.cookie = cookies.join('; ');
  return { headers, arguments: args, missing: [] };
}

/** UTF-8, so a non-ASCII password round-trips. `btoa` alone would throw on it. */
function encodeBasic(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}
