/**
 * SSRF-safe network probing. Every connection Pulse makes to a target goes through here:
 *  - only https/http on ports 443/80 (the checks never need anything else);
 *  - the name is resolved, and EVERY address must be public (no loopback, private, link-local, cloud
 *    metadata, carrier-grade NAT, multicast or reserved ranges);
 *  - the socket is pinned to the address that passed the check, so a DNS answer that changes between the
 *    check and the connection (rebinding) cannot reach an internal host;
 *  - GET/HEAD only, a short timeout, a hard cap on the bytes read, and no automatic redirects.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { ApiError } from "@/shared/types";

export const PROBE_UA = "YPF-Pulse-Scanner/1.0 (security self-check run by YPF Africa)";
const TIMEOUT_MS = 8000;
const MAX_BYTES = 256 * 1024;

function v4Blocked(ip: string): boolean {
  const [a, b, c] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

/** True for any address a probe must never touch. Unparseable input counts as blocked. */
export function isBlockedAddress(ip: string): boolean {
  const kind = net.isIP(ip);
  if (kind === 4) return v4Blocked(ip);
  if (kind !== 6) return true;
  const x = ip.toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped) return v4Blocked(mapped[1]);
  if (x === "::" || x === "::1") return true;
  if (/^f[cd]/.test(x) || /^fe[89ab]/.test(x) || /^ff/.test(x)) return true; // unique-local, link-local, multicast
  if (x.startsWith("64:ff9b:") || x.startsWith("2001:db8") || x.startsWith("100:")) return true;
  return false;
}

/** Resolves a name and refuses unless every answer is public. */
export async function resolvePublic(host: string): Promise<{ address: string; family: 4 | 6 }[]> {
  if (net.isIP(host)) {
    if (isBlockedAddress(host)) throw new ApiError("That address is on a private network, so Pulse will not connect to it.", 422, "TARGET_PRIVATE");
    return [{ address: host, family: net.isIP(host) as 4 | 6 }];
  }
  let answers: dns.LookupAddress[];
  try {
    answers = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new ApiError(`${host} does not resolve in DNS.`, 422, "TARGET_NO_DNS");
  }
  if (!answers.length || answers.some((a) => isBlockedAddress(a.address))) {
    throw new ApiError(`${host} points at a private or reserved address, so Pulse will not connect to it.`, 422, "TARGET_PRIVATE");
  }
  return answers.map((a) => ({ address: a.address, family: a.family as 4 | 6 }));
}

/** A `lookup` for sockets that validates at connect time (the address used is the address checked). */
const guardedLookup = ((hostname: string, options: dns.LookupOptions, cb: (...a: unknown[]) => void) => {
  resolvePublic(hostname).then(
    (list) => (options.all ? cb(null, list) : cb(null, list[0].address, list[0].family)),
    (e: Error) => cb(e),
  );
}) as unknown as typeof dns.lookup;

export interface ProbeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  setCookie: string[];
  body: string;
  truncated: boolean;
  tlsProtocol: string | null;
}

/** One GET or HEAD. Never follows redirects; the caller decides. */
export async function probe(rawUrl: string, opts: { method?: "GET" | "HEAD"; timeoutMs?: number; maxBytes?: number } = {}): Promise<ProbeResponse> {
  const url = new URL(rawUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new ApiError("Only web addresses can be checked.", 422);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  if (port !== "443" && port !== "80") throw new ApiError("Pulse only checks the standard web ports.", 422, "TARGET_PORT");
  if (url.username || url.password) throw new ApiError("Addresses with a password in them are not checked.", 422);
  const max = opts.maxBytes ?? MAX_BYTES;
  const lib = url.protocol === "https:" ? https : http;
  return new Promise<ProbeResponse>((resolve, reject) => {
    const req = lib.request(
      url,
      { method: opts.method ?? "GET", headers: { "User-Agent": PROBE_UA, Accept: "*/*", "Accept-Encoding": "identity" }, lookup: guardedLookup, timeout: opts.timeoutMs ?? TIMEOUT_MS },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > max) {
            truncated = true;
            res.destroy();
            return;
          }
          chunks.push(c);
        });
        const done = () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            setCookie: res.headers["set-cookie"] ?? [],
            body: Buffer.concat(chunks).toString("utf8"),
            truncated,
            tlsProtocol: (res.socket as tls.TLSSocket).getProtocol?.() ?? null,
          });
        res.on("end", done);
        res.on("close", done);
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new ApiError("The site did not answer in time.", 422, "TARGET_TIMEOUT")));
    req.on("error", (e) => reject(e instanceof ApiError ? e : new ApiError(`Could not connect: ${(e as Error).message}`, 422, "TARGET_UNREACHABLE")));
    req.end();
  });
}

export interface TlsInfo {
  protocol: string | null;
  authorized: boolean;
  authError: string | null;
  validTo: Date | null;
  issuer: string | null;
  subjectAltNames: string[];
}

/** Opens a TLS connection only to read the certificate and protocol (no request is sent). */
export async function tlsInfo(host: string, timeoutMs = TIMEOUT_MS): Promise<TlsInfo> {
  return new Promise<TlsInfo>((resolve, reject) => {
    const s = tls.connect({ host, port: 443, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, lookup: guardedLookup, timeout: timeoutMs }, () => {
      const cert = s.getPeerCertificate();
      const out: TlsInfo = {
        protocol: s.getProtocol(),
        authorized: s.authorized,
        authError: s.authorizationError ? String(s.authorizationError) : null,
        validTo: cert?.valid_to ? new Date(cert.valid_to) : null,
        issuer: (cert?.issuer?.O as string | undefined) ?? (cert?.issuer?.CN as string | undefined) ?? null,
        subjectAltNames: (cert?.subjectaltname ?? "").split(",").map((x) => x.trim().replace(/^DNS:/, "")).filter(Boolean),
      };
      s.end();
      resolve(out);
    });
    s.on("timeout", () => s.destroy(new Error("timed out")));
    s.on("error", (e) => reject(e instanceof ApiError ? e : new ApiError(`TLS connection failed: ${e.message}`, 422, "TARGET_UNREACHABLE")));
  });
}

/** DNS answers that never come must not hang a request or a scan. */
export function withTimeout<T>(p: Promise<T>, ms = 5000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(Object.assign(new Error("DNS did not answer in time"), { code: "ETIMEOUT" })), ms).unref())]);
}
