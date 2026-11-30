import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { importOpenApi } from './import-openapi.js';
import { serveStdio } from './serve.js';
import { selectorEmpty, type ImportResult, type OperationSelector } from './types.js';

interface ParsedArgs {
  help: boolean;
  command?: 'serve';
  spec?: string;
  baseUrl?: string;
  name?: string;
  include: OperationSelector;
  exclude: OperationSelector;
  credentialEnv: Record<string, string>;
  allowExternalRefs: boolean;
  errors: string[];
}

const HELP = `http-tools-openapi — serve an OpenAPI or Swagger document as MCP tools

Usage
  http-tools-openapi serve --spec <file|url> [options]

Options
  --spec <file|url>     OpenAPI 3.x or Swagger 2.0 document, JSON or YAML
  --base-url <url>      Absolute http(s) URL. Replaces an absolute server URL.
                        A relative server URL (for example /api/v3) is resolved against it.
  --include <kind:value>  Keep operations matching any include. Repeatable.
                          kind is tag, operationId or path. A path matches that path and its subpaths.
  --exclude <kind:value>  Drop matching operations after --include. Repeatable.
  --auth <scheme=ENV>   Read that security scheme from ENV instead of HTTP_TOOLS_AUTH_<SCHEME>.
                        Basic auth uses ENV_USERNAME and ENV_PASSWORD.
  --name <name>         MCP server name. Defaults to the document title.
  --no-external-refs    Refuse $refs that point outside the document.
  --help                Show this help.

Credentials
  Nothing in the document is treated as a secret. At call time the server reads:
    HTTP_TOOLS_AUTH_<SCHEME>                  api key, bearer token, or OAuth token
    HTTP_TOOLS_AUTH_<SCHEME>_USERNAME         basic auth
    HTTP_TOOLS_AUTH_<SCHEME>_PASSWORD         basic auth
  The model does not see these values. OAuth and OpenID Connect flows are not performed;
  pass a token you already have.

Examples
  http-tools-openapi serve --spec ./openapi.yaml
  http-tools-openapi serve --spec https://petstore3.swagger.io/api/v3/openapi.json \\
    --base-url https://petstore3.swagger.io --include tag:pet
`;

export function parseArgs(argv: string[]): ParsedArgs {
  const args: ParsedArgs = {
    help: false,
    include: { tags: [], operationIds: [], paths: [] },
    exclude: { tags: [], operationIds: [], paths: [] },
    credentialEnv: {},
    allowExternalRefs: true,
    errors: [],
  };

  const rest = [...argv];
  if (rest[0] === 'serve') {
    args.command = 'serve';
    rest.shift();
  } else if (rest[0] !== undefined && !rest[0].startsWith('-')) {
    args.errors.push(`Unknown command "${rest[0]}". Expected "serve".`);
    rest.shift();
  }

  while (rest.length > 0) {
    const token = rest.shift() as string;
    if (token === '--help' || token === '-h') {
      args.help = true;
      continue;
    }
    if (token === '--no-external-refs') {
      args.allowExternalRefs = false;
      continue;
    }
    const [flag, inline] = splitFlag(token);
    const value = inline ?? rest.shift();
    if (value === undefined || value.startsWith('-')) {
      args.errors.push(`${flag} needs a value`);
      if (value !== undefined) rest.unshift(value);
      continue;
    }
    switch (flag) {
      case '--spec':
        args.spec = value;
        break;
      case '--base-url':
        args.baseUrl = value;
        break;
      case '--name':
        args.name = value;
        break;
      case '--include':
        pushFilter(args.include, value, args.errors, '--include');
        break;
      case '--exclude':
        pushFilter(args.exclude, value, args.errors, '--exclude');
        break;
      case '--auth': {
        const eq = value.indexOf('=');
        if (eq <= 0) args.errors.push(`--auth must be scheme=ENV_VAR, got "${value}"`);
        else args.credentialEnv[value.slice(0, eq)] = value.slice(eq + 1);
        break;
      }
      default:
        args.errors.push(`Unknown option "${flag}"`);
    }
  }

  if (args.command === 'serve' && args.spec === undefined && !args.help) args.errors.push('--spec is required');
  return args;
}

function splitFlag(token: string): [string, string | undefined] {
  const eq = token.indexOf('=');
  if (token.startsWith('--') && eq > 0) return [token.slice(0, eq), token.slice(eq + 1)];
  return [token, undefined];
}

function pushFilter(target: OperationSelector, value: string, errors: string[], flag: string): void {
  const colon = value.indexOf(':');
  if (colon <= 0) {
    errors.push(`${flag} must be tag:…, operationId:… or path:…, got "${value}"`);
    return;
  }
  const kind = value.slice(0, colon);
  const picked = value.slice(colon + 1);
  if (picked === '') {
    errors.push(`${flag} ${kind} is empty`);
    return;
  }
  if (kind === 'tag') target.tags.push(picked);
  else if (kind === 'operationId') target.operationIds.push(picked);
  else if (kind === 'path') target.paths.push(picked);
  else errors.push(`${flag} kind "${kind}" is unknown`);
}

/** Printed to stderr before the server starts speaking MCP on stdout. */
export function formatSummary(result: ImportResult): string {
  if (!result.ok) return result.issues.map((found) => found.message).join('\n');
  const skipped = result.issues.filter((found) => found.severity === 'skipped');
  const warnings = result.issues.filter((found) => found.severity === 'warning');
  const tools = `${result.tools.length} tool${result.tools.length === 1 ? '' : 's'}`;
  const warningCount = `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`;
  const lines = [`${result.title ?? 'API'} (${result.specVersion ?? 'unknown'}): ${tools}, ${skipped.length} skipped, ${warningCount}`];
  if (result.baseUrl !== undefined) lines.push(`  base URL ${result.baseUrl}`);
  for (const scheme of result.securitySchemes) {
    if (scheme.kind === 'unsupported') {
      lines.push(`  auth ${scheme.name}: not mapped${scheme.note ? ` (${scheme.note})` : ''}`);
      continue;
    }
    const where = scheme.placement ? `${scheme.kind} ${scheme.in ?? ''} ${scheme.placement}`.replace(/\s+/g, ' ') : scheme.kind;
    const note = scheme.note ? ` — ${scheme.note}` : '';
    lines.push(`  auth ${scheme.name}: ${where} from ${scheme.env.join(' and ')}${note}`);
  }
  for (const found of [...skipped, ...warnings]) {
    const where = [found.method, found.path, found.operationId].filter((part) => part !== undefined).join(' ');
    lines.push(`  ${found.severity}${where === '' ? '' : ` ${where}`}: ${found.message}`);
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (args.command === undefined && args.errors.length === 0)) {
    console.log(HELP);
    process.exit(args.errors.length > 0 ? 1 : 0);
  }
  if (args.errors.length > 0) {
    for (const error of args.errors) console.error(error);
    console.error('Run with --help for usage.');
    process.exit(1);
  }

  const imported = await importOpenApi({
    source: args.spec as string,
    ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl } : {}),
    ...(!selectorEmpty(args.include) ? { include: args.include } : {}),
    ...(!selectorEmpty(args.exclude) ? { exclude: args.exclude } : {}),
    ...(Object.keys(args.credentialEnv).length > 0 ? { credentialEnv: args.credentialEnv } : {}),
    allowExternalRefs: args.allowExternalRefs,
  });
  console.error(formatSummary(imported));
  if (!imported.ok || imported.tools.length === 0) process.exit(1);

  console.error('listening on stdio');
  await serveStdio({
    imported,
    ...(args.name !== undefined ? { name: args.name } : {}),
    env: process.env,
  });
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (invokedDirectly()) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
