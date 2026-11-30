import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ImportResult, ImportedTool } from '../src/index.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

/** Vendored specs. Tests never fetch a host. */
export const fixture = (name: string): string => path.join(fixtures, name);

export function toolNamed(result: ImportResult, name: string): ImportedTool {
  const found = result.tools.find((tool) => tool.name === name);
  if (found === undefined) {
    const skipped = result.issues
      .filter((issue) => issue.severity === 'skipped')
      .map((issue) => `${issue.operationId ?? issue.path}: ${issue.message}`)
      .join('\n');
    throw new Error(`missing ${name}\ntools: ${result.tools.map((tool) => tool.name).join(', ')}\nskipped:\n${skipped}\nerrors: ${JSON.stringify(result.issues.filter((issue) => issue.severity === 'error'))}`);
  }
  return found;
}

export function skipped(result: ImportResult, operationId: string): string {
  const found = result.issues.find((issue) => issue.severity === 'skipped' && issue.operationId === operationId);
  if (found === undefined) throw new Error(`expected ${operationId} to be skipped`);
  return found.message;
}
