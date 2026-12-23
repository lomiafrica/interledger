export type JsonPrimitive = string | number | boolean | null;
export type JsonArray = JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;

export function isJsonString(value: JsonValue | undefined): value is string {
  return typeof value === "string";
}

export function isJsonNumber(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return typeof value === "boolean";
}

export function isJsonArray(value: JsonValue | undefined): value is JsonArray {
  return Array.isArray(value);
}

export function isJsonObject(
  value: JsonValue | undefined,
): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonText(raw: string): JsonValue {
  try {
    // SAFETY: JSON.parse returns primitives, arrays, or plain key-value objects matching JsonValue.
    return JSON.parse(raw) as JsonValue;
  } catch {
    throw new Error("Invalid JSON payload");
  }
}

export function parseJsonObject(raw: string): JsonObject {
  const parsed = parseJsonText(raw);
  if (!isJsonObject(parsed)) {
    throw new Error("Expected a JSON object payload");
  }
  return parsed;
}

export function readStringField(
  record: JsonObject,
  key: string,
): string | undefined {
  const value = record[key];
  return isJsonString(value) ? value : undefined;
}

export function readRequiredString(record: JsonObject, key: string): string {
  const value = readStringField(record, key);
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`Missing or empty string field "${key}"`);
  }
  return value;
}

export function readNumberField(
  record: JsonObject,
  key: string,
): number | undefined {
  const value = record[key];
  return isJsonNumber(value) ? value : undefined;
}

export function readNumericTextOrNumber(
  record: JsonObject,
  key: string,
): number | undefined {
  const value = record[key];
  if (isJsonNumber(value)) return value;
  if (isJsonString(value) && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

export function readBooleanField(
  record: JsonObject,
  key: string,
): boolean | undefined {
  const value = record[key];
  return isJsonBoolean(value) ? value : undefined;
}

export function readObjectField(
  record: JsonObject,
  key: string,
): JsonObject | undefined {
  const value = record[key];
  return isJsonObject(value) ? value : undefined;
}

export function readArrayField(
  record: JsonObject,
  key: string,
): JsonArray | undefined {
  const value = record[key];
  return isJsonArray(value) ? value : undefined;
}

export function canonicalJson(value: JsonValue): string {
  if (
    value === null ||
    isJsonString(value) ||
    isJsonNumber(value) ||
    isJsonBoolean(value)
  ) {
    return JSON.stringify(value);
  }
  if (isJsonArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const entries: string[] = [];
  for (const key of keys) {
    const entryValue = value[key];
    if (entryValue !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalJson(entryValue)}`);
    }
  }
  return `{${entries.join(",")}}`;
}
