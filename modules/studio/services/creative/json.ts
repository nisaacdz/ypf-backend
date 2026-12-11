/** Safe handling of JSON documents people send: size and depth caps, canonical hashing. */
import { createHash } from "crypto";
import { ApiError } from "@/shared/types";

/** Largest edit document stored, in bytes of JSON. */
export const MAX_DOC_BYTES = 1_000_000;
const MAX_STRING = 20_000;
const MAX_DEPTH = 14;

/** Walks the value once: refuses huge strings (embedded files must be uploaded instead), deep nesting and big documents. */
export function assertJsonBudget(value: unknown, what: string, maxBytes = MAX_DOC_BYTES): void {
  const walk = (v: unknown, depth: number): void => {
    if (depth > MAX_DEPTH) throw new ApiError(`${what} is nested too deeply.`, 422, "DOC_TOO_COMPLEX");
    if (typeof v === "string") {
      if (v.length > MAX_STRING) {
        throw new ApiError(
          v.startsWith("data:") ? `${what} has a picture or sound inside it. Upload it first and use its link.` : `${what} has a piece of text that is too long.`,
          422,
          v.startsWith("data:") ? "EMBEDDED_FILE" : "DOC_TOO_LARGE",
        );
      }
    } else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (v && typeof v === "object") Object.values(v).forEach((x) => walk(x, depth + 1));
  };
  walk(value, 0);
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new ApiError(`${what} is too large to save (limit ${Math.round(maxBytes / 1000)} KB).`, 413, "DOC_TOO_LARGE");
}

const canonical = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonical) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x)])) : v;

/** A stable hash of what a reviewer would see, whatever order the keys came in. */
export const hashOf = (v: unknown): string => createHash("sha256").update(JSON.stringify(canonical(v))).digest("hex");
