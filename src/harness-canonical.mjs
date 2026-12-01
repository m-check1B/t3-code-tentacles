import { createHash } from "node:crypto";

/**
 * Compares two JS strings by Unicode code point order (matching Python's
 * `str < str` / `json.dumps(..., sort_keys=True)` even for non-BMP characters).
 */
function compareCodePoints(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i);
    const cpB = b.codePointAt(j);
    if (cpA !== cpB) return cpA < cpB ? -1 : 1;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  if (i === a.length && j === b.length) return 0;
  return i === a.length ? -1 : 1;
}

function serializeValue(value, seen) {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("canonicalJsonString does not allow NaN or Infinity");
    }
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (kind === "string") {
    return JSON.stringify(value);
  }
  if (kind === "undefined" || kind === "bigint" || kind === "symbol" || kind === "function") {
    throw new TypeError(`canonicalJsonString cannot serialize type ${kind}`);
  }
  if (seen.has(value)) {
    throw new TypeError("canonicalJsonString encountered a circular reference");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = new Array(value.length);
      for (let index = 0; index < value.length; index += 1) {
        items[index] = serializeValue(value[index], seen);
      }
      return `[${items.join(",")}]`;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      if (typeof value.toJSON === "function") {
        return serializeValue(value.toJSON(), seen);
      }
      throw new TypeError("canonicalJsonString only supports plain objects, arrays, and JSON primitives");
    }
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort(compareCodePoints);
    const entries = new Array(keys.length);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      entries[index] = `${JSON.stringify(key)}:${serializeValue(value[key], seen)}`;
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Deterministic canonical UTF-8 JSON matching Python's
 * `json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)`.
 */
export function canonicalJsonString(value) {
  return serializeValue(value, new Set());
}

/** SHA-256 hex digest of a raw UTF-8 string. */
export function sha256Utf8(text) {
  if (typeof text !== "string") {
    throw new TypeError("sha256Utf8 expects a string");
  }
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** SHA-256 hex digest of the canonical UTF-8 JSON representation of `value`. */
export function canonicalSha256(value) {
  return createHash("sha256").update(canonicalJsonString(value), "utf8").digest("hex");
}

/** Exact UTF-8 byte length of a string. */
export function utf8ByteLength(text) {
  if (typeof text !== "string") {
    throw new TypeError("utf8ByteLength expects a string");
  }
  return Buffer.byteLength(text, "utf8");
}
