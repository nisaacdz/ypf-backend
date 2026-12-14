/**
 * Keeps Pulse's outgoing checks safe (SSRF). A check may call only http(s) addresses of services an engineer
 * registered; the address is re-resolved on every connection and refused if it lands somewhere private.
 *
 *  - Never allowed, even for an `internal` service: link-local (169.254.0.0/16, fe80::/10: the cloud metadata
 *    address lives there), "this host" (0.0.0.0/8, ::), multicast and reserved ranges.
 *  - Allowed only when the service is flagged `internal`: loopback and private ranges (10/8, 172.16/12, 192.168/16,
 *    100.64/10, fc00::/7).
 */
import dns from "node:dns";
import net from "node:net";
import { ApiError } from "@/shared/types";

type Lookup = (hostname: string, options: dns.LookupOptions, cb: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void) => void;

const v4 = (ip: string) => ip.split(".").map(Number);
function v4Class(ip: string): "public" | "private" | "never" {
  const [a, b] = v4(ip);
  if (a === 0 || a >= 224 || (a === 169 && b === 254) || (a === 192 && b === 0 && v4(ip)[2] === 0)) return "never";
  if (a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || (a === 198 && (b === 18 || b === 19))) return "private";
  return "public";
}
/** How an address may be used: "public" always, "private" only for internal services, "never" not at all. */
export function addressClass(ip: string): "public" | "private" | "never" {
  const kind = net.isIP(ip);
  if (kind === 4) return v4Class(ip);
  if (kind !== 6) return "never";
  const x = ip.toLowerCase();
  const mapped = /^(?:0:0:0:0:0:ffff:|::ffff:)(\d+\.\d+\.\d+\.\d+)$/.exec(x);
  if (mapped) return v4Class(mapped[1]);
  if (x === "::" || x.startsWith("fe8") || x.startsWith("fe9") || x.startsWith("fea") || x.startsWith("feb") || x.startsWith("ff")) return "never";
  if (x === "::1" || x.startsWith("fc") || x.startsWith("fd")) return "private";
  return "public";
}
export const allowedAddress = (ip: string, internal: boolean) => { const c = addressClass(ip); return c === "public" || (c === "private" && internal); };

const BLOCKED_PORTS = new Set([22, 23, 25, 110, 135, 139, 143, 445, 1433, 3306, 5432, 6379, 9200, 11211, 27017]);

/** Checks an address typed in by an engineer. Throws a plain-language 422. */
export function parseServiceUrl(raw: string, internal: boolean): URL {
  let u: URL;
  try { u = new URL(raw); } catch { throw new ApiError("That isn't a web address. Use something like https://example.org", 422, "INVALID_URL"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new ApiError("Only http and https addresses can be checked.", 422, "INVALID_URL");
  if (u.username || u.password) throw new ApiError("Leave passwords out of the address.", 422, "INVALID_URL");
  const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
  if (!internal && BLOCKED_PORTS.has(port)) throw new ApiError("That port isn't a web port, so Pulse won't call it.", 422, "PORT_NOT_ALLOWED");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) && !allowedAddress(host, internal)) throw new ApiError("That address is on a private or reserved network. Only the lead or an analyst can register an internal service.", 422, "PRIVATE_ADDRESS");
  if (!internal && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))) throw new ApiError("That name points at a private network. Only the lead or an analyst can register an internal service.", 422, "PRIVATE_ADDRESS");
  return u;
}

/** A `lookup` for http.request / tls.connect that refuses private answers (so DNS tricks can't point a check inward). */
export function guardedLookup(internal: boolean): Lookup {
  return (hostname, options, cb) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
      if (err) return cb(err, "", 4);
      const list = addrs as dns.LookupAddress[];
      const bad = list.find((a) => !allowedAddress(a.address, internal));
      if (bad || !list.length) {
        const e = new Error(`${hostname} resolves to a private address, so Pulse won't call it`) as NodeJS.ErrnoException;
        e.code = "EPRIVATE";
        return cb(e, "", 4);
      }
      if ((options as dns.LookupOptions).all) return cb(null, list);
      cb(null, list[0].address, list[0].family);
    });
  };
}
