![http-tools: turn HTTP APIs into AI tools the model can't misuse](.github/assets/banner.png)

# @axium-lab/http-tools

[![npm version](https://img.shields.io/npm/v/@axium-lab/http-tools)](https://www.npmjs.com/package/@axium-lab/http-tools)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Bundle size](https://img.shields.io/bundlephobia/minzip/@axium-lab/http-tools)](https://bundlephobia.com/package/@axium-lab/http-tools)
[![Dependencies](https://img.shields.io/badge/dependencies-0-e5534b)](package.json)

**Define a tool as an HTTP call with `{{placeholders}}`, validate it, and run it safely when an AI calls it.**

The AI fills in a few arguments; everything else in the request (the host, the path, the headers, the
rest of the body) is fixed by whoever defined the tool. Each argument is encoded for where it lands, so
it can never change the host, add a header or break out of a JSON string.

> **🔑 The keys stay yours**: pass credentials at call time, so they live in your vault and not in the
> stored definition. The model never sees them: only its arguments and the answer.

Isomorphic (Node, Bun, Deno, edge, browser) with no runtime dependencies: `zod` is a `peerDependency`.
Executing calls is meant for servers; validating and previewing work anywhere.

## Contents

- [Quick start](#quick-start)
- [Why](#why)
- [Usage](#usage): [a tool](#a-tool) · [saving it](#saving-it) · [calling it](#calling-it) · [previewing](#previewing-without-sending)
- [Reference](#reference): [the config](#the-config) · [placeholders](#placeholders) · [`inputSchema`](#inputschema)
- [API](#api)
- [Security notes](#security-notes)
- [Development](#development) · [Releasing](#releasing)

## Quick start

### By hand

```bash
npm install @axium-lab/http-tools zod
```

```ts
import { parseHttpTool, executeHttpTool, toCallToolResult } from '@axium-lab/http-tools';

const parsed = parseHttpTool({
  inputSchema: {
    type: 'object',
    properties: { city: { type: 'string' } },
    required: ['city'],
  },
  config: { method: 'GET', url: 'https://api.weather.example/v1/current', query: { q: '{{city}}' } },
});
if (!parsed.ok) throw new Error(parsed.errors.map((e) => e.message).join('\n'));

const execution = await executeHttpTool(parsed.value, { city: 'Madrid' }, {
  headers: { authorization: `Bearer ${process.env.WEATHER_KEY}` },
});
return toCallToolResult(execution);
```

The model sends `city`. The host and the credential stay yours: the key is injected when the tool runs, so it is never stored in the definition. A small MCP server written this way, with a client that checks it, is in [`examples/jsonplaceholder`](examples/jsonplaceholder/README.md).

### From an OpenAPI document

[`@axium-lab/http-tools-openapi`](packages/openapi/README.md) reads OpenAPI 3.x or Swagger 2.0 and serves one MCP tool per operation. It is a separate package, so installing this one still adds no runtime dependency.

```bash
npx @axium-lab/http-tools-openapi serve --spec https://petstore3.swagger.io/api/v3/openapi.json \
  --base-url https://petstore3.swagger.io
```

Credentials come from environment variables named after the document's security schemes (`HTTP_TOOLS_AUTH_API_KEY`, and so on). The spec's example values are not copied into the tools.

## Why

Letting a model build HTTP requests is easy to get wrong. http-tools closes each gap by construction,
not by convention.

| The risk | What http-tools does |
|---|---|
| An argument changes the host or the path: `../admin`, `evil.com/` | Placeholders only in the path, each URL-encoded inside its segment; `.` and `..` refused |
| An argument injects a header: `"x\r\nAuthorization: …"` | Placeholders only in header values; CR, LF and non-ASCII refused |
| An argument breaks out of a JSON string | The body is built as data and serialized once |
| The model invents arguments or wrong types | Checked against the tool's `inputSchema` before anything is rendered; never coerced |
| A regular expression in the schema blocks the server (ReDoS) | `pattern` is refused when the tool is saved |
| A redirect sends the request to an internal address | Redirects followed by hand; `approveUrl` sees every hop |
| Your credentials follow a redirect to another site | Your headers are dropped for good once the origin changes |
| A huge or endless answer, or a zip bomb | Byte cap counted after decompression; the stream stops as soon as it crosses it |
| The model reads internal hostnames in an error | `toCallToolResult` gives it a fixed sentence; the detail stays in your logs |

The definition is validated twice: when it is saved, and the arguments again when the model calls it.

## Usage

### A tool

A tool is an `inputSchema` (what the model sends) and a `config` (the HTTP call). Here the model sends
two arguments; the project, the issue type and the labels are fixed.

```ts
const definition = {
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', maxLength: 255 },
      priority: { type: 'string', enum: ['High', 'Medium', 'Low'], default: 'Medium' },
    },
    required: ['summary'],
  },
  config: {
    method: 'POST',
    url: 'https://acme.atlassian.net/rest/api/3/issue',
    headers: { Accept: 'application/json' },
    body: {
      type: 'json',
      value: {
        fields: {
          project: { key: 'OPS' },
          issuetype: { name: 'Task' },
          summary: '{{summary}}',
          priority: { name: '{{priority}}' },
          labels: ['axium', 'ai-generated'],
        },
      },
    },
  },
};
```

### Saving it

```ts
import { parseHttpTool } from '@axium-lab/http-tools';

const result = parseHttpTool(definition); // never throws, never touches the network

if (!result.ok) {
  return res.status(422).json({ details: result.errors });
}

await store.save(result.value); // canonical: header names lower-cased, URL normalized…
```

Each issue has `path` (to highlight the field in a form), `field` (`config.body.value.fields.summary`),
a stable `code` (`placeholder.unknown`) and a `message`. `result.warnings` do not block: an
`inputSchema` property no placeholder uses, or a plain `http:` URL. See [issue codes](#issue-codes).

`assertHttpTool()` does the same and throws `HttpToolValidationError` (with `.issues`).

### Calling it

```ts
import { executeHttpTool, toCallToolResult } from '@axium-lab/http-tools';

const execution = await executeHttpTool(tool, args, {
  headers: { authorization: `Basic ${credentials}` }, // yours; they win over the config's
  approveUrl: (url) => egress.allows(url),            // first URL and every redirect
  timeoutMs: 30_000,                                  // default 30 s
  maxResponseBytes: 1_000_000,                        // default 10 MiB
  signal: request.signal,
});

log(execution);                     // full detail, for you
return toCallToolResult(execution); // what the model reads
```

`executeHttpTool` never throws for an expected failure:

```ts
{ ok: true,  response: { status, headers, body, bytes, durationMs, url } }
{ ok: false, error: { code, message, issues? } }
```

| `error.code` | When |
|---|---|
| `invalid_arguments` | The arguments do not match `inputSchema`; `issues` says why |
| `url_rejected` | `approveUrl` returned `false` or threw, or a redirect went to a non-HTTP scheme |
| `timeout` | `timeoutMs` passed, counting every redirect and the whole body |
| `aborted` | Your `signal` fired |
| `too_large` | The body crossed `maxResponseBytes` |
| `too_many_redirects` | More than 5 redirects |
| `network` | DNS, connection, TLS, or an invalid `Location` |

`error.message` is for your logs: it can name internal addresses.

A 4xx or 5xx is a response, not a failure: the call worked. `toCallToolResult` decides what the
model sees:

| Outcome | `isError` | Text |
|---|---|---|
| 2xx / 3xx | `false` | The body as sent, or `Request succeeded with status 204 and no content.` |
| 4xx / 5xx | `true` | `HTTP 400 Bad Request` and the body, cut to 2000 characters |
| Binary content | `true` | `The API returned binary content (application/pdf, 51 KB)…` |
| Invalid arguments | `true` | One line per issue, so the model can fix its call |
| Any other failure | `true` | A fixed sentence, e.g. `The API could not be reached.` |

### Previewing without sending

```ts
import { renderRequest } from '@axium-lab/http-tools';

renderRequest(tool, { summary: 'DB down' });
// { ok: true, value: {
//     method: 'POST',
//     url: 'https://acme.atlassian.net/rest/api/3/issue',
//     headers: { accept: 'application/json', 'content-type': 'application/json' },
//     body: '{"fields":{"project":{"key":"OPS"},…,"summary":"DB down","priority":{"name":"Medium"},…}}' } }
```

`validateArguments(tool, args)` runs only the argument check. For a console, `listPlaceholders(config)`
lists every placeholder while the admin types, `httpToolJsonSchema()` describes the config for a
form or a JSON editor, and `HTTP_METHODS` / `BODY_TYPES` fill the selects.

## Reference

### The config

| Field | |
|---|---|
| `method` | `GET` `POST` `PUT` `PATCH` `DELETE` `QUERY` |
| `url` | Absolute `http:`/`https:`. Placeholders only in the path; no query string, no fragment, no credentials |
| `query` | `{ name: value }`. Placeholders only in values |
| `headers` | `{ name: value }`. Placeholders only in values. `host`, `content-length`, `proxy-*` and the like are refused |
| `body` | `{ type: 'json', value }`: any JSON, placeholders anywhere but in keys. Not on `GET` |

### Placeholders

`{{name}}`, where `name` is an `inputSchema` property: letters, digits and underscores. Nothing
else: no spaces inside the braces, no dotted paths, no logic.

| Where | Rendering |
|---|---|
| URL path | URL-encoded inside its segment: `A/77` → `A%2F77`. Empty, `.` or `..` are refused |
| Query value | URL-encoded (`%20` for spaces). An array becomes a repeated key: `ids=1&ids=2` |
| Header value | As text; CR, LF and non-ASCII are refused |
| JSON, whole string `"{{x}}"` | The argument with its type: `19.9`, `true`, `["a","b"]` |
| JSON, inside text `"Order {{id}}"` | As text, then the whole body is serialized once |

An array argument can only be a whole query value or a whole JSON value.

An optional argument that was not sent takes its `default`; without one, the query parameter,
header or body property that holds it is left out. Optional arguments without a default are only
accepted where they can be left out, and that is checked when the tool is saved.

### `inputSchema`

A closed subset of JSON Schema, so every constraint the model is shown is one that is enforced:

| | Allowed |
|---|---|
| Root | `type: 'object'` with `properties`, `required` and `additionalProperties: false` |
| `string` | `enum`, `minLength`, `maxLength`, `format` |
| `number` / `integer` | `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum` |
| `boolean` | — |
| `array` | of any of the above; `minItems`, `maxItems` |
| Anywhere | `title`, `description`, `default` |

Anything else, such as `$ref`, `oneOf` or a nested object, is refused when the tool is saved.

`pattern` is refused on purpose: a regular expression written by the tool's author and run on
the model's input can backtrack for minutes and block the server (ReDoS). A wrong format is
still caught by the remote API, whose 400 the model reads and can act on.

Arguments are never coerced: `"5"` is not a number. `null` on an optional argument counts as not
sent.

## API

Everything is exported from `@axium-lab/http-tools`.

### Defining a tool

| Export | |
|---|---|
| `parseHttpTool(input)` | `{ ok: true, value, warnings }` or `{ ok: false, errors }`. Never throws |
| `assertHttpTool(input)` | The canonical `HttpTool`, or throws `HttpToolValidationError` |
| `httpToolSchema` | The Zod schema for a whole tool (`inputSchema` + `config`), without the cross-checks between them |
| `httpToolConfigSchema` | The Zod schema for `config` alone |
| `httpToolJsonSchema()` | `config` as JSON Schema, for a form or an editor |
| `listPlaceholders(config)` | `{ name, path }[]`. Accepts any input and skips what it cannot read |
| `HTTP_METHODS`, `BODY_TYPES` | The allowed values, as `const` arrays |
| `FORBIDDEN_HEADERS` | Header names a config cannot set (plus anything starting with `proxy-`) |

### Calling a tool

| Export | |
|---|---|
| `validateArguments(tool, args)` | `{ ok: true, value }` (with defaults applied) or `{ ok: false, errors }` |
| `renderRequest(tool, args)` | `{ ok: true, value: { method, url, headers, body? } }` or `{ ok: false, errors }` |
| `executeHttpTool(tool, args, options?)` | `Promise<ExecutionResult>`. See [calling it](#calling-it) |
| `toCallToolResult(execution)` | An MCP `CallToolResult`: `{ content: [{ type: 'text', text }], isError }` |
| `HttpToolValidationError` | `Error` with `.issues: HttpToolIssue[]` |

### Constants

| Export | Value |
|---|---|
| `DEFAULT_TIMEOUT_MS` | `30_000` |
| `DEFAULT_MAX_RESPONSE_BYTES` | `10 * 1024 * 1024` |
| `MAX_REDIRECTS` | `5` |
| `ERROR_BODY_MAX_CHARS` | `2_000` |

### Types

`HttpTool`, `HttpToolInput`, `HttpToolConfig`, `HttpToolConfigInput`, `HttpMethod`, `BodyType`,
`InputSchema`, `PropertySchema`, `ScalarProperty`, `StringProperty`, `NumberProperty`,
`BooleanProperty`, `ArrayProperty`, `PlaceholderRef`, `ParseResult`, `ArgumentsResult`,
`RenderedRequest`, `RenderResult`, `ExecuteOptions`, `ExecutionResult`, `ExecutionError`,
`ExecutionErrorCode`, `HttpToolResponse`, `HttpToolIssue`, `CallToolResult`, `TextContent`.

The `*Input` types are what you write; the others are the canonical form `parseHttpTool` returns.

### Issue codes

Every issue is `{ path, field, code, message }`. `code` is stable, for translations and tests.

| Prefix | Codes |
|---|---|
| `url.` | `invalid`, `has_query`, `has_fragment`, `has_credentials`, `placeholder_in_origin`, `dot_segment`, `insecure` (warning) |
| `header.` | `invalid_name`, `invalid_value`, `forbidden`, `duplicate` |
| `body.` | `not_allowed` |
| `placeholder.` | `malformed`, `not_allowed`, `unknown`, `not_scalar`, `optional_not_omittable`, `unused_property` (warning) |
| `input_schema.` | `unsupported`, `invalid_value`, `invalid_range`, `invalid_default`, `invalid_property_name`, `unknown_required` |
| `arguments.` | `not_an_object`, `unknown_property`, `required`, `invalid_type`, `not_in_enum`, `too_short`, `too_long`, `too_small`, `too_large`, `too_few_items`, `too_many_items`, `unsafe_path_segment`, `invalid_header_value` |

Other structural errors (a missing field, a wrong type in the definition) come from Zod and keep its code.

## Security notes

- `approveUrl` sees URLs, not resolved IP addresses. A public name that resolves to a private
  address has to be stopped by your egress (firewall, proxy) or, in Node, by a global dispatcher.
- Your `headers` are dropped for good once a redirect leaves the original origin.
- A 303, or a 301/302 after a `POST`, turns into a `GET` without a body, as `fetch` does.

## Development

```bash
bun install
bun run typecheck
bun run test          # Node: stubbed fetch, plus a local server for the real fetch
bun run test:bun      # the same suite on the Bun runtime
bun run test:manual   # end to end against https://api.llm-mock.dev (needs internet)
bun run build
```

`test`, `test:bun`, `typecheck` and `build` also cover `packages/openapi` (the OpenAPI importer and the `serve` CLI). The JSONPlaceholder example is checked by `bun run verify` in `examples/jsonplaceholder` and is not part of `bun run test`.

## Releasing

1. Bump `version` in `package.json`.
2. Move the `[Unreleased]` entries in `CHANGELOG.md` to a new `## [X.Y.Z] — YYYY-MM-DD` section.
3. Commit on `main` and leave the working tree clean.
4. Check you are logged in to npm (`npm whoami`).
5. Run `./scripts/release.sh` (`--dry-run` first to see what it would do).

The script checks the tree, tag and registry, runs typecheck, both test suites and a clean build,
then tags `vX.Y.Z`, pushes, and publishes last — a tag can be deleted, a published version cannot.

## License

[MIT](LICENSE)
