import { selectorEmpty, type OperationRef, type OperationSelector } from './types.js';

export function matchesSelector(operation: OperationRef & { tags: string[] }, selected: OperationSelector): boolean {
  if (selected.tags.some((tag) => operation.tags.includes(tag))) return true;
  if (operation.operationId !== undefined && selected.operationIds.includes(operation.operationId)) return true;
  if (operation.path !== undefined && selected.paths.some((filter) => pathMatches(filter, operation.path as string))) return true;
  return false;
}

/** `/pet` matches `/pet`, `/pet/{petId}` and `/pet/findByStatus`, and not `/pets`. */
function pathMatches(filter: string, path: string): boolean {
  if (path === filter) return true;
  const prefix = filter.endsWith('/') ? filter : `${filter}/`;
  return path.startsWith(prefix);
}

export function operationIncluded(
  operation: OperationRef & { tags: string[] },
  include: OperationSelector,
  exclude: OperationSelector,
): boolean {
  if (!selectorEmpty(include) && !matchesSelector(operation, include)) return false;
  if (!selectorEmpty(exclude) && matchesSelector(operation, exclude)) return false;
  return true;
}
