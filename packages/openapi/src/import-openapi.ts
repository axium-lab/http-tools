import SwaggerParser from '@apidevtools/swagger-parser';

import { convertDocument } from './convert.js';
import { failed, type ImportOptions, type ImportResult } from './types.js';
import { isRecord } from './util.js';

/**
 * Loads an OpenAPI 3.x or Swagger 2.0 document (JSON or YAML, file or URL), resolves `$ref`s,
 * and returns one {@link "@axium-lab/http-tools".HttpTool} per operation.
 *
 * Secrets are not copied out of the document. Security schemes become {@link ImportResult}
 * metadata the caller applies at execution time — see `resolveCredentials`.
 */
export async function importOpenApi(options: ImportOptions): Promise<ImportResult> {
  const loaded = await loadDocument(options.source, options.allowExternalRefs !== false);
  if (!loaded.ok) return failed(loaded.message);
  return convertDocument(loaded.document, options);
}

async function loadDocument(
  source: string | Record<string, unknown>,
  allowExternalRefs: boolean,
): Promise<{ ok: true; document: Record<string, unknown> } | { ok: false; message: string }> {
  try {
    // The typings only mention `string | OpenAPI.Document`. A parsed object is accepted at runtime.
    const parserOptions = allowExternalRefs ? {} : { resolve: { external: false } };
    const document: unknown = await SwaggerParser.dereference(source as never, parserOptions);
    if (!isRecord(document)) return { ok: false, message: 'The document is empty' };
    return { ok: true, document };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, message };
  }
}
