// A small JSON Schema (draft 7) check, enough for the schemas cosmwasm-schema
// writes into contracts/schema: types, `properties`, `required`,
// `additionalProperties`, `$ref` into `definitions`, `anyOf`, `oneOf`,
// `allOf`, `enum`, `const`, `items`, bounds and the integer formats. The
// upgrade tooling checks every migrate message with it before anything is
// queued, since a contract refuses an unknown or missing field only when the
// migration applies. Dependency-free.

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const INTEGER_FORMATS = {
  uint8: [0, 255],
  uint16: [0, 65_535],
  uint32: [0, 4_294_967_295],
  uint64: [0, Number.MAX_SAFE_INTEGER],
  int8: [-128, 127],
  int16: [-32_768, 32_767],
  int32: [-2_147_483_648, 2_147_483_647],
  int64: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
};

function hasType(value, type) {
  switch (type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isObject(value);
    default:
      return false;
  }
}

function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Every way `value` breaks `schema`, as `"<path>: <what>"` lines (none when
 * it fits). `root` holds the `definitions` a `$ref` names.
 */
export function schemaErrors(value, schema, root = schema, path = "") {
  const at = path || "/";
  if (schema === true || schema === undefined) return [];
  if (schema === false) return [`${at}: no value is allowed here`];
  const errors = [];
  if (schema.$ref !== undefined) {
    const name = /^#\/definitions\/(.+)$/.exec(schema.$ref)?.[1];
    const target = name === undefined ? undefined : root.definitions?.[name];
    if (target === undefined) return [`${at}: the schema names ${schema.$ref}, which it does not define`];
    errors.push(...schemaErrors(value, target, root, path));
  }
  for (const part of schema.allOf ?? []) errors.push(...schemaErrors(value, part, root, path));
  if (schema.anyOf && !schema.anyOf.some((part) => schemaErrors(value, part, root, path).length === 0)) {
    errors.push(`${at}: ${JSON.stringify(value)} matches none of the allowed shapes`);
  }
  if (schema.oneOf) {
    const fits = schema.oneOf.filter((part) => schemaErrors(value, part, root, path).length === 0).length;
    if (fits !== 1) errors.push(`${at}: ${JSON.stringify(value)} matches ${fits} of the allowed shapes, not exactly one`);
  }
  if (schema.enum && !schema.enum.some((option) => same(option, value))) errors.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (schema.const !== undefined && !same(schema.const, value)) errors.push(`${at}: ${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => hasType(value, t))) return [...errors, `${at}: ${JSON.stringify(value)} is not ${types.join(" or ")}`];
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: ${value} is below ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: ${value} is above ${schema.maximum}`);
    const bounds = INTEGER_FORMATS[schema.format];
    if (bounds && (!Number.isInteger(value) || value < bounds[0] || value > bounds[1])) errors.push(`${at}: ${value} is not a ${schema.format}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: more than ${schema.maxItems} items`);
    if (isObject(schema.items) || typeof schema.items === "boolean") value.forEach((item, i) => errors.push(...schemaErrors(item, schema.items, root, `${path}/${i}`)));
  }
  if (isObject(value)) {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${at}: missing the required field ${key}`);
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) errors.push(...schemaErrors(child, properties[key], root, `${path}/${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: unknown field ${key}${Object.keys(properties).length ? ` (fields: ${Object.keys(properties).join(", ")})` : " (it takes no fields)"}`);
      else if (isObject(schema.additionalProperties)) errors.push(...schemaErrors(child, schema.additionalProperties, root, `${path}/${key}`));
    }
  }
  return errors;
}
