import type { PropertySchema, ScalarProperty } from '@axium-lab/http-tools';

import { uniqueName, sanitizePropertyName } from './names.js';
import { isRecord } from './util.js';
import { issue, type ImportIssue, type OperationRef } from './types.js';

/** A JSON Schema object as it appears after `$ref`s are resolved. Fields are read, never written. */
interface Schema {
  type?: string | string[];
  properties?: Record<string, unknown>;
  required?: unknown;
  items?: unknown;
  enum?: unknown;
  const?: unknown;
  minimum?: unknown;
  maximum?: unknown;
  exclusiveMinimum?: unknown;
  exclusiveMaximum?: unknown;
  minLength?: unknown;
  maxLength?: unknown;
  minItems?: unknown;
  maxItems?: unknown;
  format?: unknown;
  description?: unknown;
  title?: unknown;
  default?: unknown;
  allOf?: unknown;
  oneOf?: unknown;
  anyOf?: unknown;
  nullable?: unknown;
  readOnly?: unknown;
  deprecated?: unknown;
  additionalProperties?: unknown;
  $ref?: unknown;
  pattern?: unknown;
  multipleOf?: unknown;
}

interface Walk {
  stack: Set<object>;
  warnings: ImportIssue[];
  at: OperationRef;
  circular: boolean;
}

export interface QueryEncoding {
  /** Swagger 2 `collectionFormat`. Absent on OpenAPI 3. */
  collectionFormat?: string;
  style?: string;
  explode?: boolean;
  /** 2 uses csv unless `collectionFormat` says otherwise; 3 explodes form queries. */
  version: 2 | 3;
}

export interface BuiltBody {
  template?: unknown;
  /** Set when a required part of the body cannot be represented. The operation is skipped. */
  blocked?: string;
}

interface Bag {
  used: Set<string>;
  properties: Record<string, PropertySchema>;
  required: string[];
  warnings: ImportIssue[];
  at: OperationRef;
  bodyRequired: boolean;
  walk: Walk;
}

const MAX_DEPTH = 4;
const SCALAR = new Set(['string', 'number', 'integer', 'boolean']);

/**
 * Turns a request-body schema into a JSON template of `{{placeholders}}` and the arguments
 * that fill them. Nested objects are flattened (`category.id` → `category_id`) because an
 * argument cannot be an object. An optional nested object is still present in the template:
 * when every field is omitted the request sends `{}` for it.
 */
export function buildBody(schema: unknown, bag: Omit<Bag, 'walk'>): BuiltBody {
  const walk = walkFor(bag);
  const full: Bag = { ...bag, walk };
  const root = unwrap(schema, walk);
  if (root === undefined) return { blocked: 'request body schema could not be read' };

  if (isObjectSchema(root)) {
    const walked = walkObject(root, [], full.bodyRequired, 0, full, new Set());
    if (walked.blocked) return { blocked: walked.blocked };
    if (!walked.template || Object.keys(walked.template).length === 0) {
      if (full.bodyRequired) return { blocked: 'request body has no fields this tool format can send' };
      return {};
    }
    return { template: walked.template };
  }

  if (singleType(root) === 'array') {
    const items = unwrap(root.items, walk);
    const itemType = items ? singleType(items) : undefined;
    if (items === undefined || itemType === undefined || !SCALAR.has(itemType)) {
      return { blocked: 'request body is an array of objects, which cannot be an argument' };
    }
  }

  const mapped = toProperty(root, 'body', walk);
  if (mapped === undefined) return { blocked: 'request body is not a JSON value this tool format can send' };
  const name = uniqueName('body', full.used);
  full.properties[name] = mapped;
  // A placeholder that is the whole body cannot be left out, so the argument is required.
  full.required.push(name);
  if (!full.bodyRequired) {
    full.warnings.push(
      issue('warning', 'body.optional_made_required', 'The body is optional in the spec, but this tool format cannot omit it', full.at),
    );
  }
  return { template: `{{${name}}}` };
}

export interface MappedParameter {
  property: PropertySchema;
  /** `repeated` is `ids=1&ids=2`. `text` is one string the model formats (`a,b`). */
  query: 'scalar' | 'repeated' | 'text';
}

/**
 * A path, query or header parameter. Arrays in a query are either repeated keys or, when the
 * spec joins them (csv, pipes, …), a single string — the library cannot join an array itself.
 */
export function mapParameter(
  schema: unknown,
  location: 'path' | 'query' | 'header',
  encoding: QueryEncoding | undefined,
  description: string | undefined,
  where: string,
  warnings: ImportIssue[],
  at: OperationRef,
): MappedParameter | undefined {
  const walk = walkFor({ warnings, at });
  const unwrapped = unwrap(schema, walk);
  if (unwrapped === undefined) return undefined;
  // Copy: the dereferenced schema is shared, and a parameter description must not stick to it.
  const described: Schema =
    description !== undefined && typeof unwrapped.description !== 'string' ? { ...unwrapped, description } : unwrapped;

  if (location !== 'query' && singleType(described) === 'array') {
    warn(walk, 'parameter.unsupported', `"${where}" is an array in a ${location} parameter, which is not supported`);
    return undefined;
  }
  if (isObjectSchema(described)) {
    warn(walk, 'parameter.unsupported', `"${where}" is an object, and only the request body can carry nested fields`);
    return undefined;
  }

  if (location === 'query' && singleType(described) === 'array') {
    const mode = queryArrayMode(encoding);
    if (!mode.repeated) {
      const { items: _items, ...withoutItems } = described;
      const text = toProperty({ ...withoutItems, type: 'string' }, where, walk);
      if (text === undefined || text.type !== 'string') return undefined;
      const note = mode.note;
      const withNote: PropertySchema = { ...text, description: text.description ? `${note} ${text.description}` : note };
      warn(walk, 'parameter.array_as_string', `"${where}" is a joined array; the argument is a single ${note.replace(/\.$/, '').toLowerCase()} string`);
      return { property: withNote, query: 'text' };
    }
  }

  const property = toProperty(described, where, walk);
  if (property === undefined) return undefined;
  return { property, query: property.type === 'array' ? 'repeated' : 'scalar' };
}

function queryArrayMode(encoding: QueryEncoding | undefined): { repeated: boolean; note: string } {
  const version = encoding?.version ?? 3;
  if (version === 2 || encoding?.collectionFormat) {
    const format = encoding?.collectionFormat ?? 'csv';
    if (format === 'multi') return { repeated: true, note: '' };
    const note =
      format === 'ssv' ? 'Space-separated.' : format === 'tsv' ? 'Tab-separated.' : format === 'pipes' ? 'Pipe-separated.' : 'Comma-separated.';
    return { repeated: false, note };
  }
  const style = encoding?.style ?? 'form';
  const explode = encoding?.explode ?? style === 'form';
  if (explode) return { repeated: true, note: '' };
  const note = style === 'spaceDelimited' ? 'Space-separated.' : style === 'pipeDelimited' ? 'Pipe-separated.' : 'Comma-separated.';
  return { repeated: false, note };
}

function walkObject(
  schema: Schema,
  prefix: string[],
  ancestorsRequired: boolean,
  depth: number,
  bag: Bag,
  seen: Set<object>,
): { template?: Record<string, unknown>; blocked?: string } {
  // `$ref` keeps object identity, so a schema already on this path is a cycle, not a second field.
  if (seen.has(schema)) {
    if (!bag.walk.circular) {
      bag.walk.circular = true;
      warn(bag.walk, 'schema.circular', 'A circular $ref was left out');
    }
    return {};
  }
  seen.add(schema);
  try {
    return walkObjectFields(schema, prefix, ancestorsRequired, depth, bag, seen);
  } finally {
    seen.delete(schema);
  }
}

function walkObjectFields(
  schema: Schema,
  prefix: string[],
  ancestorsRequired: boolean,
  depth: number,
  bag: Bag,
  seen: Set<object>,
): { template?: Record<string, unknown>; blocked?: string } {
  const required = new Set(stringArray(schema.required));
  const properties = schema.properties ?? {};
  const extra = schema.additionalProperties;
  const names = Object.keys(properties);

  if (names.length === 0 && extra !== undefined && extra !== false) {
    const reason = 'a free-form object (additionalProperties) cannot be an argument';
    if (ancestorsRequired) return { blocked: reason };
    warn(bag.walk, 'schema.unsupported', reason);
    return {};
  }
  if (names.length > 0 && extra !== undefined && extra !== false) {
    warn(bag.walk, 'schema.additional_properties', 'Additional properties are not sent');
  }
  if (depth > MAX_DEPTH) {
    return ancestorsRequired ? { blocked: `${prefix.join('.') || 'body'} is nested too deeply` } : {};
  }

  const template: Record<string, unknown> = {};
  for (const key of names) {
    const raw = properties[key];
    const label = [...prefix, key].join('.');
    const child = unwrap(raw, bag.walk);
    if (child === undefined) {
      if (required.has(key) && ancestorsRequired) return { blocked: `required property "${label}" could not be read` };
      continue;
    }
    if (child.readOnly === true) {
      warn(bag.walk, 'schema.readonly', `"${label}" is readOnly and is not an argument`);
      continue;
    }
    if (key.includes('{{')) {
      if (required.has(key) && ancestorsRequired) return { blocked: `required property "${label}" has an unsupported name` };
      continue;
    }

    const childRequired = ancestorsRequired && required.has(key);
    if (isObjectSchema(child)) {
      const nested = walkObject(child, [...prefix, key], childRequired, depth + 1, bag, seen);
      if (nested.blocked) {
        if (childRequired) return { blocked: nested.blocked };
        warn(bag.walk, 'schema.unsupported', nested.blocked);
        continue;
      }
      if (nested.template && Object.keys(nested.template).length > 0) template[key] = nested.template;
      else if (childRequired) return { blocked: `required property "${label}" has no fields this tool format can send` };
      continue;
    }

    if (singleType(child) === 'array' && !arrayItemsAreScalar(child, bag.walk)) {
      const reason = `"${label}" is an array of objects, which cannot be an argument`;
      if (childRequired) return { blocked: reason };
      warn(bag.walk, 'schema.unsupported', reason);
      continue;
    }

    const mapped = toProperty(child, label, bag.walk);
    if (mapped === undefined) {
      if (childRequired) return { blocked: `required property "${label}" is not a supported type` };
      continue;
    }
    const rawName = [...prefix, key].join('_');
    const base = sanitizePropertyName(rawName);
    const name = uniqueName(base, bag.used);
    if (name !== rawName) {
      warn(bag.walk, 'parameter.renamed', `"${label}" is exposed as "${name}"`);
    }
    bag.properties[name] = mapped;
    if (childRequired) bag.required.push(name);
    template[key] = `{{${name}}}`;
  }
  return { template };
}

function arrayItemsAreScalar(schema: Schema, walk: Walk): boolean {
  const items = unwrap(schema.items, walk);
  if (items === undefined) return false;
  const type = singleType(items);
  return type !== undefined && SCALAR.has(type);
}

function toProperty(schema: Schema, where: string, walk: Walk): PropertySchema | undefined {
  // `const` and an all-string `enum` often omit `type` (OpenAPI 3.1). Infer it so the argument still exists.
  if (typeof schema.type !== 'string' && !Array.isArray(schema.type)) {
    const sample = schema.const !== undefined ? schema.const : Array.isArray(schema.enum) ? schema.enum.find((item) => item !== null) : undefined;
    if (typeof sample === 'string') schema = { ...schema, type: 'string' };
    else if (typeof sample === 'boolean') schema = { ...schema, type: 'boolean' };
    else if (typeof sample === 'number') schema = { ...schema, type: Number.isInteger(sample) ? 'integer' : 'number' };
  }
  if (typeof schema.pattern === 'string') {
    warn(walk, 'schema.constraint_dropped', `"${where}" has a pattern, which is not enforced here; the API still checks it`);
  }
  if (schema.multipleOf !== undefined) {
    warn(walk, 'schema.constraint_dropped', `"${where}" has multipleOf, which is not enforced here`);
  }

  const type = singleType(schema);
  if (type === 'array') {
    const items = unwrap(schema.items, walk);
    if (items === undefined) {
      warn(walk, 'schema.unsupported', `"${where}" is an array without a usable item schema`);
      return undefined;
    }
    const item = toProperty(items, `${where}[]`, walk);
    if (item === undefined || item.type === 'array') {
      warn(walk, 'schema.unsupported', `"${where}" is not an array of strings, numbers or booleans`);
      return undefined;
    }
    const [minItems, maxItems] = range(schema.minItems, schema.maxItems, where, walk);
    const property: PropertySchema = {
      type: 'array',
      items: stripDefault(item),
      ...annotation(schema),
      ...(minItems !== undefined ? { minItems } : {}),
      ...(maxItems !== undefined ? { maxItems } : {}),
    };
    return withDefault(property, schema, where, walk);
  }

  if (type === undefined || !SCALAR.has(type)) {
    warn(walk, 'schema.unsupported', `"${where}" has type ${JSON.stringify(schema.type ?? 'unknown')}, which is not supported`);
    return undefined;
  }

  const notes = annotation(schema);
  if (type === 'string') {
    const enums = stringEnum(schema, where, walk);
    const [minLength, maxLength] = range(schema.minLength, schema.maxLength, where, walk);
    const property: PropertySchema = {
      type: 'string',
      ...notes,
      ...(enums ? { enum: enums } : {}),
      ...(minLength !== undefined ? { minLength } : {}),
      ...(maxLength !== undefined ? { maxLength } : {}),
      ...(typeof schema.format === 'string' ? { format: schema.format } : {}),
    };
    return withDefault(property, schema, where, walk);
  }
  if (type === 'boolean') return withDefault({ type: 'boolean', ...notes }, schema, where, walk);

  if (type !== 'number' && type !== 'integer') return undefined;
  if (schema.enum !== undefined || schema.const !== undefined) {
    warn(walk, 'schema.enum_dropped', `"${where}" has a non-string enum, which is not enforced; the API still checks it`);
  }
  const bounds = numberBounds(schema);
  const property: PropertySchema = { type, ...notes, ...bounds };
  return withDefault(property, schema, where, walk);
}

/** Item defaults are not the array's default, and the library would treat them as one. */
function stripDefault(property: ScalarProperty): ScalarProperty {
  if (property.default === undefined) return property;
  const { default: _ignored, ...rest } = property;
  return rest;
}

function withDefault(property: PropertySchema, schema: Schema, where: string, walk: Walk): PropertySchema {
  if (schema.default === undefined) return property;
  if (!defaultOk(property, schema.default)) {
    warn(walk, 'schema.default_dropped', `"${where}" has a default that does not match its schema, so it was dropped`);
    return property;
  }
  return { ...property, default: schema.default };
}

function defaultOk(property: PropertySchema, value: unknown): boolean {
  switch (property.type) {
    case 'string':
      return (
        typeof value === 'string' &&
        (property.enum === undefined || property.enum.includes(value)) &&
        (property.minLength === undefined || [...value].length >= property.minLength) &&
        (property.maxLength === undefined || [...value].length <= property.maxLength)
      );
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && boundsOk(property, value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && boundsOk(property, value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return (
        Array.isArray(value) &&
        (property.minItems === undefined || value.length >= property.minItems) &&
        (property.maxItems === undefined || value.length <= property.maxItems) &&
        value.every((item) => defaultOk(property.items, item))
      );
  }
}

function boundsOk(property: { minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number }, value: number): boolean {
  if (property.minimum !== undefined && value < property.minimum) return false;
  if (property.maximum !== undefined && value > property.maximum) return false;
  if (property.exclusiveMinimum !== undefined && value <= property.exclusiveMinimum) return false;
  if (property.exclusiveMaximum !== undefined && value >= property.exclusiveMaximum) return false;
  return true;
}

function numberBounds(schema: Schema): {
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
} {
  const minimum = finite(schema.minimum);
  const maximum = finite(schema.maximum);
  const exclusiveMin = finite(schema.exclusiveMinimum);
  const exclusiveMax = finite(schema.exclusiveMaximum);
  const out: { minimum?: number; maximum?: number; exclusiveMinimum?: number; exclusiveMaximum?: number } = {};
  if (schema.exclusiveMinimum === true && minimum !== undefined) out.exclusiveMinimum = minimum;
  else if (exclusiveMin !== undefined) out.exclusiveMinimum = exclusiveMin;
  else if (minimum !== undefined) out.minimum = minimum;
  if (schema.exclusiveMaximum === true && maximum !== undefined) out.exclusiveMaximum = maximum;
  else if (exclusiveMax !== undefined) out.exclusiveMaximum = exclusiveMax;
  else if (maximum !== undefined) out.maximum = maximum;
  return out;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function range(min: unknown, max: unknown, where: string, walk: Walk): [number | undefined, number | undefined] {
  const low = count(min);
  const high = count(max);
  if (low !== undefined && high !== undefined && low > high) {
    warn(walk, 'schema.invalid_range', `"${where}" has a minimum greater than its maximum; both were dropped`);
    return [undefined, undefined];
  }
  return [low, high];
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function stringEnum(schema: Schema, where: string, walk: Walk): string[] | undefined {
  const raw = schema.enum !== undefined ? schema.enum : schema.const !== undefined ? [schema.const] : undefined;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((item) => typeof item === 'string') || new Set(raw).size !== raw.length) {
    warn(walk, 'schema.enum_dropped', `"${where}" has an enum that is not a list of different strings, so it was dropped`);
    return undefined;
  }
  return raw;
}

function annotation(schema: Schema): { description?: string; title?: string } {
  const bits: string[] = [];
  if (schema.deprecated === true) bits.push('Deprecated.');
  if (typeof schema.description === 'string' && schema.description.trim() !== '') bits.push(schema.description.trim());
  if (schema.nullable === true) bits.push('Null is not accepted.');
  const type = singleType(schema);
  if (typeof schema.format === 'string' && type !== 'string' && type !== 'array') bits.push(`format: ${schema.format}`);
  const description = bits.join(' ');
  const title = typeof schema.title === 'string' && schema.title.trim() !== '' ? schema.title.trim() : undefined;
  return {
    ...(description !== '' ? { description: [...description].slice(0, 500).join('') } : {}),
    ...(title !== undefined ? { title: [...title].slice(0, 200).join('') } : {}),
  };
}

function isObjectSchema(schema: Schema): boolean {
  const type = singleType(schema);
  if (type === 'object') return true;
  return type === undefined && schema.properties !== undefined && !Array.isArray(schema.type);
}

function singleType(schema: Schema): string | undefined {
  return typeof schema.type === 'string' ? schema.type : undefined;
}

/**
 * Merges `allOf`, collapses a nullable `oneOf`/`anyOf` down to one schema, and copies
 * nothing back onto the document (dereferenced schemas are shared by identity).
 */
function unwrap(value: unknown, walk: Walk): Schema | undefined {
  if (!isRecord(value)) return undefined;
  if (walk.stack.has(value)) {
    if (!walk.circular) {
      walk.circular = true;
      warn(walk, 'schema.circular', 'A circular $ref was left out');
    }
    return undefined;
  }
  walk.stack.add(value);
  try {
    const schema = value as Schema;
    if (typeof schema.$ref === 'string') {
      warn(walk, 'schema.unresolved_ref', `Unresolved $ref ${schema.$ref}`);
      return undefined;
    }
    let current: Schema = schema;
    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
      const merged: Schema = {};
      for (const part of schema.allOf) {
        const piece = unwrap(part, walk);
        if (piece) overlay(merged, piece);
      }
      overlay(merged, schema);
      current = merged;
    }
    return collapseUnions(current, walk);
  } finally {
    walk.stack.delete(value);
  }
}

const OVERLAY_KEYS = [
  'description',
  'title',
  'format',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'enum',
  'const',
  'default',
  'nullable',
  'readOnly',
  'deprecated',
  'items',
  'additionalProperties',
  'pattern',
  'multipleOf',
  'oneOf',
  'anyOf',
] as const;

function overlay(target: Schema, source: Schema): void {
  if (source.type !== undefined) target.type = source.type;
  if (source.properties !== undefined && isRecord(source.properties)) {
    target.properties = { ...(target.properties ?? {}), ...source.properties };
  }
  const nextRequired = stringArray(source.required);
  if (nextRequired.length > 0 || Array.isArray(source.required)) {
    target.required = [...new Set([...stringArray(target.required), ...nextRequired])];
  }
  for (const key of OVERLAY_KEYS) {
    if (source[key] !== undefined) target[key] = source[key];
  }
}

function collapseUnions(schema: Schema, walk: Walk): Schema | undefined {
  let current: Schema = schema;
  if (Array.isArray(current.type)) {
    const types = current.type.filter((type) => type !== 'null');
    const nullable = current.type.includes('null') || current.nullable === true;
    const onlyType = types.length === 1 ? types[0] : undefined;
    if (onlyType === undefined) {
      warn(walk, 'schema.unsupported', `type ${JSON.stringify(current.type)} is not a single JSON type`);
      return undefined;
    }
    current = { ...current, type: onlyType, ...(nullable ? { nullable: true } : {}) };
  }

  const union = Array.isArray(current.oneOf) ? current.oneOf : Array.isArray(current.anyOf) ? current.anyOf : undefined;
  if (union === undefined) return current;

  const branches: Schema[] = [];
  let nullable = current.nullable === true;
  for (const branch of union) {
    const piece = unwrap(branch, walk);
    if (piece === undefined) continue;
    if (isNullSchema(piece)) {
      nullable = true;
      continue;
    }
    branches.push(piece);
  }
  const only = branches.length === 1 ? branches[0] : undefined;
  if (only === undefined) {
    warn(walk, 'schema.unsupported', 'oneOf/anyOf with more than one schema is not supported');
    return undefined;
  }
  return {
    ...only,
    ...(typeof current.description === 'string' ? { description: current.description } : {}),
    ...(nullable ? { nullable: true } : {}),
  };
}

function isNullSchema(schema: Schema): boolean {
  if (schema.type === 'null') return true;
  if (schema.const === null) return true;
  return Array.isArray(schema.enum) && schema.enum.length === 1 && schema.enum[0] === null;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function walkFor(bag: { warnings: ImportIssue[]; at: OperationRef }): Walk {
  return { stack: new Set(), warnings: bag.warnings, at: bag.at, circular: false };
}

function warn(walk: Walk, code: string, message: string): void {
  walk.warnings.push(issue('warning', code, message, walk.at));
}
