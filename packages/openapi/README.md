# @axium-lab/http-tools-openapi

Import an **OpenAPI 3.x** or **Swagger 2.0** document and serve one MCP tool per operation, built on [`@axium-lab/http-tools`](../../README.md).

This package exists so the core library stays free of runtime dependencies. Install it only when you want the importer or the CLI. `zod` is a peer dependency, the same one the core library already asks for.

```bash
npm install @axium-lab/http-tools-openapi
```

## CLI

```bash
npx @axium-lab/http-tools-openapi serve --spec <file|url> [--base-url <url>] [--include <kind:value>]...
```

| Option | |
|---|---|
| `--spec` | Path or URL of a JSON or YAML document. `$ref`s are resolved, including references to other files when you loaded a path or URL. |
| `--base-url` | Absolute `http(s)` URL. Replaces an absolute server URL from the document. A relative one, such as OpenAPI `servers: [{ url: /api/v3 }]`, is resolved against it. |
| `--include` / `--exclude` | Repeatable. `tag:pet`, `operationId:getPetById`, or `path:/pet` (that path and its subpaths). An operation is kept when it matches any `--include`, then dropped when it matches any `--exclude`. |
| `--auth scheme=ENV_VAR` | Read that scheme from `ENV_VAR` instead of the default name. Basic auth reads `ENV_VAR_USERNAME` and `ENV_VAR_PASSWORD`. |
| `--name` | MCP server name. Defaults to the document title. |
| `--no-external-refs` | Refuse `$ref`s that leave the document. |

The process speaks MCP on stdin/stdout. Progress and the list of skipped operations go to stderr.

```bash
export HTTP_TOOLS_AUTH_API_KEY=...
export HTTP_TOOLS_AUTH_PETSTORE_AUTH=...   # a bearer token; the OAuth flow is not run
npx @axium-lab/http-tools-openapi serve \
  --spec https://petstore3.swagger.io/api/v3/openapi.json \
  --base-url https://petstore3.swagger.io \
  --include tag:pet
```

Petstore's OpenAPI 3 document publishes a relative server (`/api/v3`), so `--base-url` is required. The Swagger 2 document publishes `https://petstore.swagger.io/v2` and does not need one.

### Credentials

The document is never treated as a source of secrets. Example values, descriptions and default URLs are not copied into headers.

| Scheme | What the server sends | Env var |
|---|---|---|
| apiKey in a header | that header | `HTTP_TOOLS_AUTH_<SCHEME>` |
| apiKey in a query | that query parameter, hidden from the model | `HTTP_TOOLS_AUTH_<SCHEME>` |
| apiKey in a cookie | `Cookie` | `HTTP_TOOLS_AUTH_<SCHEME>` |
| HTTP bearer, OAuth2, OpenID Connect | `Authorization: Bearer …` | `HTTP_TOOLS_AUTH_<SCHEME>` |
| HTTP basic, Swagger 2 `basic` | `Authorization: Basic …` | `HTTP_TOOLS_AUTH_<SCHEME>_USERNAME` and `_PASSWORD` |

`<SCHEME>` is the security scheme name, upper-cased, with anything else turned into `_`. `api_key` becomes `HTTP_TOOLS_AUTH_API_KEY`.

When an operation lists several requirements, the first one whose variables are all set is used. An empty requirement means the spec allows an anonymous call, and that is used only when no credentialed option is fully set. If none is set, the tool returns an error naming the variables and does not send the request.

## Library

```ts
import { importOpenApi, modelInputSchema, resolveCredentials } from '@axium-lab/http-tools-openapi';
import { executeHttpTool, toCallToolResult } from '@axium-lab/http-tools';

const imported = await importOpenApi({
  source: './openapi.yaml',
  baseUrl: 'https://api.example.com',
  include: { tags: ['public'] },
});
if (!imported.ok) throw new Error(imported.issues.map((issue) => issue.message).join('\n'));

const tool = imported.tools[0];
if (!tool) throw new Error('no operations');

// Advertise `modelInputSchema(tool)` to the model — credential arguments are removed.
const credentials = resolveCredentials(tool, process.env);
const execution = await executeHttpTool(tool.tool, { ...args, ...credentials.arguments }, {
  headers: credentials.headers,
});
return toCallToolResult(execution);
```

`importOpenApi` returns tools that have already passed `parseHttpTool`. `createHttpToolsServer` from `@axium-lab/http-tools-openapi/serve` is what the CLI uses, if you want the MCP server without the binary.

Operations that cannot be represented (form or binary bodies, a required array of objects, a method other than GET, POST, PUT, PATCH, DELETE or QUERY) are listed in `issues` with severity `skipped` and are not tools.

## What is not copied 1:1

The core library's arguments are strings, numbers, booleans and arrays of those. A request body is JSON. The importer therefore:

- flattens nested objects (`category.id` becomes `category_id`, sent as `category: { id }`)
- leaves out arrays of objects, `readOnly` fields, and free-form maps
- sends a query array as repeated keys when the spec explodes it, and as one string the model joins (`a,b` or `a|b`) when the spec does not
- does not enforce `pattern` or `multipleOf` (the core library refuses `pattern`, to avoid ReDoS); the remote API still validates them
- does not run OAuth or OpenID Connect; you pass a token you already have
- cannot omit an optional object once it is in the JSON template: if every nested field is left out, that object is sent as `{}`

A required field that cannot be represented skips the whole operation, so a tool is never published that would call the API without something the spec marks required.
