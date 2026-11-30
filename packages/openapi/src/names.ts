/** Same rule as a tool argument: letters, digits, underscores, not starting with a digit. */
const PROPERTY = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** MCP tool names. Hyphens stay, so an `operationId` like `get-item` is kept. */
const TOOL = /^[A-Za-z_][A-Za-z0-9_-]*$/;

export function sanitizePropertyName(raw: string): string {
  let name = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (name === '' || /^[0-9]/.test(name)) name = `_${name}`;
  if (!PROPERTY.test(name) || name === '__proto__' || name === 'constructor' || name === 'prototype') name = 'arg';
  return name;
}

export function sanitizeToolName(raw: string): string {
  let name = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^[_-]+|[_-]+$/g, '');
  if (!/^[A-Za-z_]/.test(name)) name = `op_${name}`;
  if (name.length > 64) name = name.slice(0, 64).replace(/[_-]+$/g, '');
  if (!TOOL.test(name)) name = 'tool';
  return name;
}

/** `GET /pet/{petId}` becomes `get_pet_petId` when the operation has no `operationId`. */
export function operationFallbackName(method: string, path: string): string {
  const parts = path
    .split('/')
    .filter((part) => part !== '')
    .map((part) => part.replace(/^\{|\}$/g, ''));
  return sanitizeToolName([method.toLowerCase(), ...parts].join('_'));
}

export function uniqueName(base: string, used: Set<string>): string {
  let name = base;
  let n = 2;
  while (used.has(name)) {
    const suffix = `_${n}`;
    const room = 64 - suffix.length;
    name = `${base.slice(0, Math.max(room, 1))}${suffix}`;
    n += 1;
  }
  used.add(name);
  return name;
}

/** `api_key` → `HTTP_TOOLS_AUTH_API_KEY`. The value is read at call time and never stored. */
export function authEnvName(scheme: string): string {
  const cleaned = scheme.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase();
  return `HTTP_TOOLS_AUTH_${cleaned || 'SCHEME'}`;
}
