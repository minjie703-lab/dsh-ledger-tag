/**
 * Convert JSON-Schema-shaped parameters (the shape used inside this package's
 * tool definitions and by the standalone MCP server) into the value-schema
 * property map that DSH's defineTool() compiles.
 *
 * DSH 0.2.x compiles parameters as `{ paramName: valueSchema }`:
 * - requiredness is declared per property via `required: true` (boolean),
 * - nested objects must declare `additionalProperties` explicitly,
 * - `{}` must become `{ type: 'json' }`.
 * Passing a raw `{ type: 'object', properties, required }` schema throws
 * "parameters.type must be a value schema object" at registration time.
 */

const ANNOTATION_KEYS = ['description', 'title', 'default', 'examples'];

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function convertValueSchema(node) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return { type: 'json' };
  }
  const out = {};
  for (const key of ANNOTATION_KEYS) {
    if (hasOwn(node, key)) out[key] = node[key];
  }

  const type = node.type;
  if (type === 'object' || (!type && node.properties && typeof node.properties === 'object')) {
    out.type = 'object';
    out.additionalProperties = typeof node.additionalProperties === 'boolean' ? node.additionalProperties : false;
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    const properties = {};
    if (node.properties && typeof node.properties === 'object') {
      for (const [name, prop] of Object.entries(node.properties)) {
        const converted = convertValueSchema(prop);
        if (required.has(name)) converted.required = true;
        properties[name] = converted;
      }
    }
    out.properties = properties;
    return out;
  }

  if (type === 'array') {
    out.type = 'array';
    if (node.items && typeof node.items === 'object') out.items = convertValueSchema(node.items);
    return out;
  }

  if (type === 'string' || type === 'number' || type === 'integer' || type === 'boolean' || type === 'null') {
    out.type = type;
    if (Array.isArray(node.enum)) out.enum = [...node.enum];
    if (hasOwn(node, 'const')) out.const = node.const;
    return out;
  }

  if (Array.isArray(node.oneOf) && node.oneOf.length >= 2) {
    out.oneOf = node.oneOf.map((branch) => convertValueSchema(branch));
    return out;
  }

  // `{}` (any JSON value) or shapes outside the DSH author subset.
  out.type = 'json';
  return out;
}

export function jsonSchemaToParameterSpec(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return {};
  if (schema.type !== 'object' || !schema.properties || typeof schema.properties !== 'object') {
    // Already a property map (or unknown shape): hand through untouched.
    return schema;
  }
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const spec = {};
  for (const [name, prop] of Object.entries(schema.properties)) {
    const converted = convertValueSchema(prop);
    if (required.has(name)) converted.required = true;
    spec[name] = converted;
  }
  return spec;
}
