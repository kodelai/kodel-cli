/**
 * The JSON Schema subset a plugin's manifest may use for its options (and, in a later stage, for the
 * input of its tools): an object of strings, numbers, integers, booleans and enums, and lists of
 * those. Kodel checks a schema against this subset before it trusts a plugin and checks the person's
 * options against the schema before every start, so a plugin never sees options it did not declare.
 *
 * No zod crosses the plugin API (docs/plans/plugin_design.md, "The manifest"): the schema is data.
 */

export interface ScalarSchema {
  type: "string" | "number" | "integer" | "boolean";
  description?: string;
  enum?: (string | number)[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  default?: string | number | boolean;
  /** A secret's name: the form draws it as the name of a variable, never asks for the value. */
  format?: "env-name" | "url";
}

export interface ArraySchema {
  type: "array";
  description?: string;
  items: ScalarSchema;
  minItems?: number;
  maxItems?: number;
  default?: (string | number | boolean)[];
}

export type PropertySchema = ScalarSchema | ArraySchema;

export interface ObjectSchema {
  type: "object";
  description?: string;
  properties: Record<string, PropertySchema>;
  required?: string[];
}

export const OPTION_LIMITS = {
  properties: 50,
  enumValues: 100,
  text: 4_000,
  pattern: 200,
  items: 200,
} as const;

const NAME = /^[a-z][a-z0-9_]{0,63}$/;

const SCALAR_KEYS = new Set([
  "type",
  "description",
  "enum",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "default",
  "format",
]);
const ARRAY_KEYS = new Set(["type", "description", "items", "minItems", "maxItems", "default"]);
const OBJECT_KEYS = new Set(["type", "description", "properties", "required"]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

function unknownKeys(
  at: string,
  value: Record<string, unknown>,
  known: Set<string>,
  issues: string[],
) {
  for (const key of Object.keys(value)) {
    if (!known.has(key))
      issues.push(`${at}: "${key}" is not in the supported subset of JSON Schema`);
  }
}

function checkScalar(at: string, value: Record<string, unknown>, issues: string[]): void {
  unknownKeys(at, value, SCALAR_KEYS, issues);
  const type = value.type;
  if (type !== "string" && type !== "number" && type !== "integer" && type !== "boolean") {
    issues.push(`${at}: type must be string, number, integer, boolean or array`);
    return;
  }
  if (value.description !== undefined && typeof value.description !== "string") {
    issues.push(`${at}: description must be text`);
  }
  if (value.enum !== undefined) {
    const ok =
      Array.isArray(value.enum) &&
      value.enum.length > 0 &&
      value.enum.length <= OPTION_LIMITS.enumValues &&
      value.enum.every((e) =>
        type === "string" ? typeof e === "string" : typeof e === "number" && type !== "boolean",
      );
    if (!ok) issues.push(`${at}: enum must be a non-empty list of ${type} values`);
  }
  for (const key of ["minLength", "maxLength"] as const) {
    if (value[key] === undefined) continue;
    if (type !== "string") issues.push(`${at}: ${key} is for strings only`);
    else if (!isCount(value[key])) issues.push(`${at}: ${key} must be a whole number`);
  }
  for (const key of ["minimum", "maximum"] as const) {
    if (value[key] === undefined) continue;
    if (type !== "number" && type !== "integer") issues.push(`${at}: ${key} is for numbers only`);
    else if (typeof value[key] !== "number") issues.push(`${at}: ${key} must be a number`);
  }
  if (value.pattern !== undefined) {
    if (type !== "string") issues.push(`${at}: pattern is for strings only`);
    else if (typeof value.pattern !== "string" || value.pattern.length > OPTION_LIMITS.pattern) {
      issues.push(`${at}: pattern must be text of at most ${OPTION_LIMITS.pattern} characters`);
    } else {
      try {
        new RegExp(value.pattern, "u");
      } catch {
        issues.push(`${at}: pattern is not a valid regular expression`);
      }
    }
  }
  if (value.format !== undefined) {
    if (type !== "string") issues.push(`${at}: format is for strings only`);
    else if (value.format !== "env-name" && value.format !== "url") {
      issues.push(`${at}: format must be env-name or url`);
    }
  }
  if (value.default !== undefined) {
    const problem = checkValue(value as unknown as ScalarSchema, value.default);
    if (problem) issues.push(`${at}: default ${problem}`);
  }
}

function checkProperty(at: string, value: unknown, issues: string[]): void {
  if (!isRecord(value)) {
    issues.push(`${at}: must be a schema object`);
    return;
  }
  if (value.type !== "array") {
    checkScalar(at, value, issues);
    return;
  }
  unknownKeys(at, value, ARRAY_KEYS, issues);
  let items: Record<string, unknown> | undefined;
  if (!isRecord(value.items)) {
    issues.push(`${at}: items must be a schema of a string, number, integer or boolean`);
  } else if (value.items.type === "array" || value.items.type === "object") {
    issues.push(`${at}.items: lists hold strings, numbers, integers or booleans only`);
  } else {
    const before = issues.length;
    checkScalar(`${at}.items`, value.items, issues);
    if (issues.length === before) items = value.items;
  }
  for (const key of ["minItems", "maxItems"] as const) {
    if (value[key] !== undefined && !isCount(value[key])) {
      issues.push(`${at}: ${key} must be a whole number`);
    }
  }
  if (value.description !== undefined && typeof value.description !== "string") {
    issues.push(`${at}: description must be text`);
  }
  if (value.default !== undefined) {
    const problem = checkList(value as unknown as ArraySchema, items, value.default);
    if (problem) issues.push(`${at}: default ${problem}`);
  }
}

/** What is wrong with a list against its schema; `items` only when its schema fits the subset. */
function checkList(
  schema: ArraySchema,
  items: Record<string, unknown> | undefined,
  value: unknown,
): string | undefined {
  if (!Array.isArray(value)) return "must be a list";
  const most = isCount(schema.maxItems) ? schema.maxItems : OPTION_LIMITS.items;
  if (value.length > most) return "has too many items";
  if (isCount(schema.minItems) && value.length < schema.minItems) {
    return `needs at least ${schema.minItems} items`;
  }
  if (items === undefined) return undefined;
  for (const [i, item] of value.entries()) {
    const problem = checkValue(items as unknown as ScalarSchema, item);
    if (problem) return `[${i}] ${problem}`;
  }
  return undefined;
}

/** Problems of a schema against the subset, empty when it fits. */
export function checkOptionsSchema(value: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(value) || value.type !== "object") {
    return ["options: the schema must be an object schema (type: object)"];
  }
  unknownKeys("options", value, OBJECT_KEYS, issues);
  if (!isRecord(value.properties)) {
    issues.push("options: properties must be an object");
    return issues;
  }
  const names = Object.keys(value.properties);
  if (names.length > OPTION_LIMITS.properties) {
    issues.push(`options: at most ${OPTION_LIMITS.properties} properties`);
  }
  for (const name of names) {
    if (!NAME.test(name))
      issues.push(`options.${name}: a name is lower case letters, digits and _`);
    checkProperty(`options.${name}`, value.properties[name], issues);
  }
  if (value.required !== undefined) {
    if (!Array.isArray(value.required) || !value.required.every((r) => typeof r === "string")) {
      issues.push("options: required must be a list of property names");
    } else {
      for (const r of value.required) {
        if (!names.includes(r)) issues.push(`options: required "${r}" is not a property`);
      }
    }
  }
  return issues;
}

function checkValue(schema: ScalarSchema, value: unknown): string | undefined {
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") return "must be text";
      if (value.length > (schema.maxLength ?? OPTION_LIMITS.text)) return "is too long";
      if (schema.minLength !== undefined && value.length < schema.minLength) return "is too short";
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
        return "does not match its pattern";
      }
      if (schema.format === "env-name" && !/^[A-Z_][A-Z0-9_]{0,127}$/.test(value)) {
        return "must be the name of an environment variable (capital letters, digits and _)";
      }
      if (schema.format === "url" && !/^https?:\/\/[^\s]+$/.test(value))
        return "must be an http(s) URL";
      break;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "must be a number";
      if (schema.type === "integer" && !Number.isInteger(value)) return "must be a whole number";
      if (schema.minimum !== undefined && value < schema.minimum)
        return `must be at least ${schema.minimum}`;
      if (schema.maximum !== undefined && value > schema.maximum)
        return `must be at most ${schema.maximum}`;
      break;
    }
    case "boolean":
      if (typeof value !== "boolean") return "must be true or false";
      break;
  }
  if (schema.enum !== undefined && !schema.enum.includes(value as string | number)) {
    return `must be one of ${schema.enum.join(", ")}`;
  }
  return undefined;
}

/**
 * Check options against a schema that passed `checkOptionsSchema`. Returns the options with the
 * defaults filled in, or the problems. Keys the schema does not declare are problems: a misspelled
 * option must not be passed over in silence.
 */
export function validateOptions(
  schema: ObjectSchema | undefined,
  value: unknown,
): { ok: true; options: Record<string, unknown> } | { ok: false; issues: string[] } {
  const given = value === undefined || value === null ? {} : value;
  if (!isRecord(given)) return { ok: false, issues: ["options must be an object"] };
  const properties = schema?.properties ?? {};
  const issues: string[] = [];
  const out: Record<string, unknown> = {};
  // Own keys only: a key of Object.prototype (`constructor`, `__proto__`) is no option, given or declared.
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(properties, key)) {
      issues.push(`options.${key} is not an option of this plugin`);
    }
  }
  for (const [name, prop] of Object.entries(properties)) {
    const v = (Object.hasOwn(given, name) ? given[name] : undefined) ?? prop.default;
    if (v === undefined) {
      if (schema?.required?.includes(name)) issues.push(`options.${name} is required`);
      continue;
    }
    if (prop.type === "array") {
      if (!Array.isArray(v)) {
        issues.push(`options.${name} must be a list`);
        continue;
      }
      if (v.length > (prop.maxItems ?? OPTION_LIMITS.items))
        issues.push(`options.${name} has too many items`);
      if (prop.minItems !== undefined && v.length < prop.minItems) {
        issues.push(`options.${name} needs at least ${prop.minItems} items`);
      }
      v.forEach((item, i) => {
        const problem = checkValue(prop.items, item);
        if (problem) issues.push(`options.${name}[${i}] ${problem}`);
      });
    } else {
      const problem = checkValue(prop, v);
      if (problem) issues.push(`options.${name} ${problem}`);
    }
    out[name] = v;
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, options: out };
}
