import { createHash } from "crypto";

const KEY = /^[A-Za-z0-9_\-:.]{8,255}$/;

export function isValidIdempotencyKey(key: unknown): key is string {
  return typeof key === "string" && KEY.test(key);
}

/** JSON with object keys sorted at every level, so equivalent bodies hash the same. */
export function stableStringify(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`);
  return `{${entries.join(",")}}`;
}

export function hashRequest(method: string, path: string, body: unknown): string {
  return createHash("sha256")
    .update(method.toUpperCase())
    .update("\n")
    .update(path)
    .update("\n")
    .update(stableStringify(body ?? null))
    .digest("hex");
}
