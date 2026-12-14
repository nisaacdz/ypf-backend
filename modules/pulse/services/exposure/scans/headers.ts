/** Built-in check: security headers and cookie flags on a proven site's home page, and that plain HTTP leads to HTTPS. */
import { ApiError } from "@/shared/types";
import { probe, type ProbeResponse } from "../netsafe";
import type { NormalizedFinding } from "../upsert";
import type { Severity } from "../common";

const TOOL = "Pulse headers check";

/** Gets the home page over HTTPS, following redirects only within the same site (each hop is re-validated). */
export async function fetchHome(host: string): Promise<{ res: ProbeResponse; url: string }> {
  let url = `https://${host}/`;
  for (let hop = 0; hop < 4; hop++) {
    const res = await probe(url);
    const loc = res.headers.location;
    if (res.status >= 300 && res.status < 400 && loc) {
      const next = new URL(loc, url);
      if (next.hostname !== host && next.hostname !== `www.${host}` && `www.${next.hostname}` !== host) return { res, url };
      url = next.toString();
      continue;
    }
    return { res, url };
  }
  throw new ApiError("The site redirected too many times.", 422);
}

interface HeaderRule { id: string; severity: Severity; cwe: string; title: string; impact: string; fix: string; missing: (h: ProbeResponse["headers"]) => boolean }
const RULES: HeaderRule[] = [
  { id: "hsts", severity: "medium", cwe: "CWE-319", title: "HSTS header missing", missing: (h) => !/max-age=\d{7,}/.test(String(h["strict-transport-security"] ?? "")),
    impact: "Without HSTS, someone on the same Wi-Fi could try to downgrade a first visit to plain HTTP and read or change what is sent.", fix: "Send `Strict-Transport-Security: max-age=31536000; includeSubDomains` from the site (in the web server, CDN or the app's headers config)." },
  { id: "csp", severity: "medium", cwe: "CWE-1021", title: "Content-Security-Policy header missing", missing: (h) => !h["content-security-policy"],
    impact: "A Content-Security-Policy limits what scripts a page may run. Without one, a single injected script can take over the page and read what people type.", fix: "Start with a report-only policy (`Content-Security-Policy-Report-Only: default-src 'self'`), fix what it reports, then enforce it." },
  { id: "framing", severity: "low", cwe: "CWE-1021", title: "Page can be shown inside another site's frame", missing: (h) => !h["x-frame-options"] && !/frame-ancestors/i.test(String(h["content-security-policy"] ?? "")),
    impact: "Another website could load this page invisibly inside its own and trick people into clicking buttons on it (clickjacking).", fix: "Send `X-Frame-Options: DENY` or the CSP directive `frame-ancestors 'none'`." },
  { id: "nosniff", severity: "low", cwe: "CWE-693", title: "X-Content-Type-Options header missing", missing: (h) => String(h["x-content-type-options"] ?? "").toLowerCase() !== "nosniff",
    impact: "Browsers may guess a file's type and run an uploaded file as a script.", fix: "Send `X-Content-Type-Options: nosniff`." },
  { id: "referrer", severity: "low", cwe: "CWE-200", title: "Referrer-Policy header missing", missing: (h) => !h["referrer-policy"],
    impact: "Full page addresses (which can contain ids or tokens) may be sent to other sites when someone follows a link.", fix: "Send `Referrer-Policy: strict-origin-when-cross-origin`." },
  { id: "permissions", severity: "low", cwe: "CWE-693", title: "Permissions-Policy header missing", missing: (h) => !h["permissions-policy"],
    impact: "Nothing stops embedded content from asking for the camera, microphone or location.", fix: "Send `Permissions-Policy: camera=(), microphone=(), geolocation=()` (allow only what the site uses)." },
];

export function parseCookie(raw: string) {
  const [pair, ...attrs] = raw.split(";").map((s) => s.trim());
  const a = attrs.map((x) => x.toLowerCase());
  return { name: pair.split("=")[0], secure: a.includes("secure"), httpOnly: a.includes("httponly"), sameSite: a.find((x) => x.startsWith("samesite=")) ?? null };
}
const SESSIONISH = /sess|token|auth|sid|jwt|login/i;

export async function checkHeaders(host: string): Promise<NormalizedFinding[]> {
  const out: NormalizedFinding[] = [];
  const origin = `https://${host}`;
  const { res } = await fetchHome(host);
  const f = (ruleId: string, family: string, s: Severity, cwe: string, title: string, impact: string, fix: string, key = origin): NormalizedFinding => ({
    tool: TOOL, ruleId, toolSeverity: s, kind: "surface", ruleFamily: `web:${family}`, locationKey: key, location: key, cwe: [cwe], title: `${title} on ${host}`, impact, fix,
  });
  for (const r of RULES) if (r.missing(res.headers)) out.push(f(r.id, `header:${r.id}`, r.severity, r.cwe, r.title, r.impact, r.fix));
  const leak = String(res.headers["x-powered-by"] ?? "") || (/\d/.test(String(res.headers.server ?? "")) ? String(res.headers.server) : "");
  if (leak) out.push(f("version-leak", "header:version", "low", "CWE-200", "Server announces its software and version", `The site tells every visitor what it runs (${leak.slice(0, 60)}), which helps an attacker pick known exploits.`, "Remove `X-Powered-By` and hide the version in `Server` (in Express: `app.disable('x-powered-by')`)."));
  for (const raw of res.setCookie) {
    const c = parseCookie(raw);
    const sess = SESSIONISH.test(c.name);
    if (!c.secure) out.push(f("cookie-secure", `cookie:${c.name}:secure`, sess ? "medium" : "low", "CWE-614", `Cookie "${c.name}" is missing the Secure flag`, "The cookie can be sent over plain HTTP, where anyone on the network could read it.", "Set the `Secure` flag on the cookie.", `${origin} cookie ${c.name}`));
    if (!c.httpOnly && sess) out.push(f("cookie-httponly", `cookie:${c.name}:httponly`, "medium", "CWE-1004", `Cookie "${c.name}" is missing the HttpOnly flag`, "A script injected into the page could read this sign-in cookie and use it to impersonate the person.", "Set the `HttpOnly` flag on the cookie.", `${origin} cookie ${c.name}`));
    if (!c.sameSite && sess) out.push(f("cookie-samesite", `cookie:${c.name}:samesite`, "low", "CWE-1275", `Cookie "${c.name}" has no SameSite setting`, "Other sites could cause the browser to send this cookie with requests they trigger.", "Set `SameSite=Lax` (or `Strict`) on the cookie.", `${origin} cookie ${c.name}`));
  }
  try {
    const plain = await probe(`http://${host}/`, { maxBytes: 2048 });
    const loc = String(plain.headers.location ?? "");
    if (plain.status === 200 || (plain.status >= 300 && plain.status < 400 && !loc.startsWith("https://"))) {
      out.push(f("http-no-redirect", "http-redirect", "medium", "CWE-319", "Plain HTTP does not redirect to HTTPS", "Anyone who types the address without https:// gets the site unencrypted, where it can be read or changed on the way.", "Redirect every http:// request to https:// (a 301 in the web server or CDN).", `http://${host}`));
    }
  } catch {
    /* Port 80 closed or filtered: nothing to report. */
  }
  return out;
}
