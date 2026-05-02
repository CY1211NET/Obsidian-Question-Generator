export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export type JsonObject = { [key: string]: JsonValue };
export type JsonArray = JsonValue[];

export class JsonParseError extends Error {
  public readonly causeValue: unknown;

  constructor(message: string, causeValue?: unknown) {
    super(message);
    this.name = "JsonParseError";
    this.causeValue = causeValue;
  }
}

/**
 * Parse JSON and provide a helpful error. Also strips a UTF-8 BOM if present.
 */
export function parseJson<T = unknown>(raw: string, context?: string): T {
  const input = stripBom(raw);
  try {
    return JSON.parse(input) as T;
  } catch (e) {
    const msg = context
      ? `Failed to parse JSON (${context}).`
      : "Failed to parse JSON.";
    throw new JsonParseError(msg, e);
  }
}

/**
 * Parse a JSON string but returns null if it cannot be parsed.
 */
export function tryParseJson<T = unknown>(raw: string): T | null {
  const input = stripBom(raw);
  try {
    return JSON.parse(input) as T;
  } catch {
    return null;
  }
}

/**
 * Stringify JSON with stable indentation.
 */
export function stringifyJson(value: unknown, indent: number = 2): string {
  return JSON.stringify(value, null, indent) + "\n";
}

/**
 * Narrowing helper.
 */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Narrowing helper.
 */
export function isJsonArray(value: unknown): value is JsonArray {
  return Array.isArray(value);
}

export function assertJsonObject(
  value: unknown,
  context: string = "value"
): asserts value is JsonObject {
  if (!isJsonObject(value)) {
    throw new JsonParseError(`Expected ${context} to be a JSON object.`, value);
  }
}

export function assertJsonArray(
  value: unknown,
  context: string = "value"
): asserts value is JsonArray {
  if (!isJsonArray(value)) {
    throw new JsonParseError(`Expected ${context} to be a JSON array.`, value);
  }
}

export function getString(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): string | undefined {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (opts?.optional) return undefined;
    throw new JsonParseError(
      `Missing required string field "${key}" in ${opts?.context ?? "object"}.`,
      obj
    );
  }
  if (typeof v !== "string") {
    throw new JsonParseError(
      `Expected field "${key}" to be a string in ${opts?.context ?? "object"}.`,
      v
    );
  }
  return v;
}

export function getNumber(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (opts?.optional) return undefined;
    throw new JsonParseError(
      `Missing required number field "${key}" in ${opts?.context ?? "object"}.`,
      obj
    );
  }
  if (typeof v !== "number" || Number.isNaN(v)) {
    throw new JsonParseError(
      `Expected field "${key}" to be a number in ${opts?.context ?? "object"}.`,
      v
    );
  }
  return v;
}

export function getBoolean(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): boolean | undefined {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (opts?.optional) return undefined;
    throw new JsonParseError(
      `Missing required boolean field "${key}" in ${opts?.context ?? "object"}.`,
      obj
    );
  }
  if (typeof v !== "boolean") {
    throw new JsonParseError(
      `Expected field "${key}" to be a boolean in ${opts?.context ?? "object"}.`,
      v
    );
  }
  return v;
}

export function getObject(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): JsonObject | undefined {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (opts?.optional) return undefined;
    throw new JsonParseError(
      `Missing required object field "${key}" in ${opts?.context ?? "object"}.`,
      obj
    );
  }
  if (!isJsonObject(v)) {
    throw new JsonParseError(
      `Expected field "${key}" to be an object in ${opts?.context ?? "object"}.`,
      v
    );
  }
  return v;
}

export function getArray(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): JsonArray | undefined {
  const v = obj[key];
  if (v === undefined || v === null) {
    if (opts?.optional) return undefined;
    throw new JsonParseError(
      `Missing required array field "${key}" in ${opts?.context ?? "object"}.`,
      obj
    );
  }
  if (!isJsonArray(v)) {
    throw new JsonParseError(
      `Expected field "${key}" to be an array in ${opts?.context ?? "object"}.`,
      v
    );
  }
  return v;
}

export function getStringArray(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): string[] | undefined {
  const arr = getArray(obj, key, opts);
  if (arr === undefined) return undefined;
  const out: string[] = [];
  for (const v of arr) {
    if (typeof v !== "string") {
      throw new JsonParseError(
        `Expected field "${key}" to be an array of strings in ${opts?.context ?? "object"}.`,
        v
      );
    }
    out.push(v);
  }
  return out;
}

export function getNumberArray(
  obj: JsonObject,
  key: string,
  opts?: { optional?: boolean; context?: string }
): number[] | undefined {
  const arr = getArray(obj, key, opts);
  if (arr === undefined) return undefined;
  const out: number[] = [];
  for (const v of arr) {
    if (typeof v !== "number" || Number.isNaN(v)) {
      throw new JsonParseError(
        `Expected field "${key}" to be an array of numbers in ${opts?.context ?? "object"}.`,
        v
      );
    }
    out.push(v);
  }
  return out;
}

function stripBom(s: string): string {
  if (s.length > 0 && s.charCodeAt(0) === 0xfeff) return s.slice(1);
  return s;
}
