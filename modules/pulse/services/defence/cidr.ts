/** IP and CIDR helpers (IPv4 and IPv6) for the deny-list, the allow-list and the "never block" rules. No dependencies. */
import { isIP } from "node:net";

export interface Net {
  family: 4 | 6;
  base: bigint;
  bits: number;
}

/** "::ffff:1.2.3.4" is the same address as "1.2.3.4": normalise so lists compare equal. */
export function normaliseIp(raw: string): string {
  const ip = raw.trim().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return (mapped ? mapped[1] : ip).toLowerCase();
}

function v4ToBig(ip: string): bigint {
  return ip.split(".").reduce((n, o) => n * 256n + BigInt(o), 0n);
}

function v6ToBig(ip: string): bigint {
  let s = ip;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (tail) {
    const n = v4ToBig(tail[1]);
    s = s.slice(0, -tail[1].length) + `${((n >> 16n) & 0xffffn).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const [head, rest] = s.split("::");
  const a = head ? head.split(":") : [];
  const b = rest !== undefined && rest !== "" ? rest.split(":") : [];
  const groups = rest === undefined ? a : [...a, ...Array(8 - a.length - b.length).fill("0"), ...b];
  return groups.reduce((n, g) => (n << 16n) + BigInt(`0x${g || "0"}`), 0n);
}

/** Parses "1.2.3.4", "1.2.3.0/24" or an IPv6 form. Returns null when it isn't a valid address or range. */
export function parseNet(input: string): Net | null {
  const [addrRaw, bitsRaw, extra] = input.trim().split("/");
  if (extra !== undefined) return null;
  const addr = normaliseIp(addrRaw ?? "");
  const family = isIP(addr);
  if (family === 0) return null;
  const max = family === 4 ? 32 : 128;
  const bits = bitsRaw === undefined ? max : /^\d{1,3}$/.test(bitsRaw) ? Number(bitsRaw) : -1;
  if (bits < 0 || bits > max) return null;
  const value = family === 4 ? v4ToBig(addr) : v6ToBig(addr);
  const shift = BigInt(max - bits);
  return { family: family as 4 | 6, base: (value >> shift) << shift, bits };
}

export function netContains(net: Net, ip: string): boolean {
  const addr = parseNet(ip);
  if (!addr || addr.family !== net.family || addr.bits < net.bits) return false;
  const max = net.family === 4 ? 32 : 128;
  const shift = BigInt(max - net.bits);
  return addr.base >> shift === net.base >> shift;
}

/** True when one range is inside (or equal to) another. Used to refuse a block that overlaps the allow-list. */
export function netsOverlap(a: Net, b: Net): boolean {
  if (a.family !== b.family) return false;
  const bits = Math.min(a.bits, b.bits);
  const max = a.family === 4 ? 32 : 128;
  const shift = BigInt(max - bits);
  return a.base >> shift === b.base >> shift;
}

const PRIVATE = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "169.254.0.0/16", "100.64.0.0/10", "0.0.0.0/8", "::1/128", "fc00::/7", "fe80::/10", "::/128"]
  .map((c) => parseNet(c)!);

/** Loopback, private, link-local and carrier-grade NAT addresses: never blocked, because blocking them cuts off our own network. */
export function isPrivateAddress(ip: string): boolean {
  const addr = parseNet(ip);
  return !!addr && PRIVATE.some((n) => netsOverlap(n, addr) && addr.bits >= n.bits);
}

/** Largest range an automatic or manual block may cover: IPv4 /24, IPv6 /48 (pulse-management 06 §1). */
export const MAX_RANGE = { 4: 24, 6: 48 } as const;

export function canonical(net: Net): string {
  const max = net.family === 4 ? 32 : 128;
  if (net.family === 4) {
    const o = [24n, 16n, 8n, 0n].map((s) => Number((net.base >> s) & 255n)).join(".");
    return net.bits === max ? o : `${o}/${net.bits}`;
  }
  const groups = Array.from({ length: 8 }, (_, i) => ((net.base >> BigInt(112 - i * 16)) & 0xffffn).toString(16));
  const text = groups.join(":").replace(/(^|:)(0(:0)+)(:|$)/, "::").replace(/:{3,}/, "::");
  return net.bits === max ? text : `${text}/${net.bits}`;
}

/** The /24 (or /48) a hit address belongs to, for blocking a whole noisy range instead of one address. */
export function rangeOf(ip: string): string | null {
  const a = parseNet(ip);
  if (!a) return null;
  return a.family === 4 ? canonical(parseNet(`${normaliseIp(ip)}/24`)!) : canonical(parseNet(`${normaliseIp(ip)}/48`)!);
}
