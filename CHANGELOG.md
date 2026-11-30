# Changelog

All notable changes to `@axium-lab/http-tools` are documented in this file.

The format is based on [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
with pre-1.0 conventions: minor bumps signal BREAKING changes; patch bumps are safe.

## [Unreleased]

### Added

- Companion package `@axium-lab/http-tools-openapi`: import an OpenAPI 3.x or Swagger 2.0 document (file or URL, JSON or YAML, `$ref`s resolved) into tool definitions, and serve them as an MCP server (`http-tools-openapi serve`). Security schemes are applied from environment variables at call time. The core package still has no runtime dependencies. See `packages/openapi/README.md` and `examples/jsonplaceholder`.

## [0.1.0] — 2026-11-28

First release.

### Added

- **Tool definition**: `parseHttpTool` / `assertHttpTool` validate `{ inputSchema, config }`
  together and return it canonical. `httpToolSchema`, `httpToolConfigSchema`,
  `httpToolJsonSchema()`, `HttpToolValidationError`.
- **Config**: `method` (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `QUERY`), absolute `url` with
  placeholders only in the path, `query`, `headers` (lower-cased, forbidden framing headers
  refused) and a JSON `body`. Exports `HTTP_METHODS`, `BODY_TYPES`, `FORBIDDEN_HEADERS`.
- **Placeholders**: `{{name}}` only, cross-checked against `inputSchema` (`placeholder.unknown`,
  `placeholder.optional_not_omittable`, `placeholder.not_scalar`); `listPlaceholders` for consoles.
- **`inputSchema`**: a closed JSON Schema subset; anything outside it is refused by name.
  Defaults must satisfy their own property. `pattern` is not supported, to rule out ReDoS.
- **Arguments**: `validateArguments`, no coercion, defaults filled, `null` on an optional
  argument counts as not sent.
- **Rendering**: `renderRequest`, encoding per context; whole-value placeholders keep their type;
  optional arguments without a value are left out.
- **Execution**: `executeHttpTool` with timeout (default 30 s), a byte cap counted after
  decompression (default 10 MiB), cancellation, manual redirects (max 5) checked by `approveUrl`,
  caller headers that win over the config's and are dropped when a redirect changes origin, and
  charset-aware decoding. Never throws for expected failures.
- **MCP**: `toCallToolResult` maps any outcome to a `CallToolResult`: errors as `isError`, error
  bodies cut to `ERROR_BODY_MAX_CHARS`, binary content refused, fixed messages that do not leak
  internal addresses.
