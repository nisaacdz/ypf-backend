/**
 * Scanner output is hostile and may carry secrets (a code snippet around a leaked key). Everything that is stored
 * as evidence, location or title passes through here first. Secret values are never kept.
 */
import { createHash } from "node:crypto";

const PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{10,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s'"]*:[^\s'"@]+@[^\s'"]+/gi,
];
/** Long random-looking runs: only for free text (evidence), never for paths or titles, which are legitimately long. */
const BLOBS: RegExp[] = [/\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}(?![A-Za-z0-9+/_-])/g, /\b[a-f0-9]{32,}\b/gi];

/** `password = "hunter2"`, `API_KEY: abc123`: keeps the name, drops the value. */
const ASSIGNMENT = /\b(api[_-]?key|secret|token|passw(?:or)?d|pwd)(\s*[:=]\s*)(["']?)[^\s"',;]{6,}\3/gi;

/** Removes anything that looks like a credential, and caps the length. */
export function redactText(input: string | null | undefined, max = 400, blobs = false): string {
  let s = String(input ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  s = s.replace(ASSIGNMENT, "$1$2$3[removed]$3");
  for (const re of blobs ? [...PATTERNS, ...BLOBS] : PATTERNS) s = s.replace(re, "[removed]");
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** SHA-256 of a value, so the same secret can be recognised again without being stored. */
export const sha256 = (v: string): string => createHash("sha256").update(v).digest("hex");
