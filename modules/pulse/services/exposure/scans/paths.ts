/**
 * Built-in check: files that must never be public (an .env, the .git folder, a status page). GET only, a short fixed list,
 * a pause between requests, and an answer only counts when the content really looks like the file (so a site that returns
 * its home page for every address is not reported). The body is never stored: it may hold secrets.
 */
import { probe } from "../netsafe";
import type { NormalizedFinding } from "../upsert";
import type { Severity } from "../common";

const TOOL = "Pulse exposed-files check";
const PAUSE_MS = 250;

interface PathRule { path: string; severity: Severity; what: string; looksRight: (body: string, type: string) => boolean }
const notHtml = (t: string) => !/html/i.test(t);
const RULES: PathRule[] = [
  { path: "/.env", severity: "critical", what: "environment file (usually holds passwords and keys)", looksRight: (b, t) => notHtml(t) && /^[A-Z][A-Z0-9_]{2,}\s*=/m.test(b) },
  { path: "/.git/config", severity: "critical", what: "Git configuration (shows the whole source code can be downloaded)", looksRight: (b) => /\[core\]/.test(b) && /repositoryformatversion/.test(b) },
  { path: "/.git/HEAD", severity: "critical", what: "Git repository", looksRight: (b) => /^ref: refs\//.test(b.trim()) },
  { path: "/server-status", severity: "high", what: "Apache server status page", looksRight: (b) => /Apache Server Status/i.test(b) },
  { path: "/phpinfo.php", severity: "high", what: "PHP configuration page", looksRight: (b) => /phpinfo\(\)|PHP Version/i.test(b) },
  { path: "/.DS_Store", severity: "low", what: "macOS folder listing (reveals file names)", looksRight: (b) => b.startsWith("\u0000\u0000\u0000\u0001Bud1") || b.includes("Bud1") },
  { path: "/actuator/env", severity: "high", what: "Spring Boot environment endpoint", looksRight: (b, t) => /json/i.test(t) && /"propertySources"/.test(b) },
  { path: "/debug/vars", severity: "medium", what: "Go debug variables page", looksRight: (b, t) => /json/i.test(t) && /"memstats"/.test(b) },
];

export const EXPOSED_PATHS = RULES.map((r) => r.path);

export async function checkPaths(host: string, only?: string[]): Promise<NormalizedFinding[]> {
  const out: NormalizedFinding[] = [];
  for (const r of RULES.filter((x) => !only || only.includes(x.path))) {
    const url = `https://${host}${r.path}`;
    const res = await probe(url, { maxBytes: 16 * 1024 });
    if (res.status === 200 && r.looksRight(res.body, String(res.headers["content-type"] ?? ""))) {
      out.push({
        tool: TOOL, ruleId: `path:${r.path}`, toolSeverity: r.severity, kind: "surface", ruleFamily: `web:path:${r.path}`, locationKey: url, location: url, cwe: ["CWE-538"],
        title: `${r.path} is publicly readable on ${host}`,
        evidence: `GET ${r.path} answered 200 and looks like a ${r.what}. The content was not stored.`,
        impact: `Anyone on the internet can download the ${r.what}. ${r.severity === "critical" ? "Treat anything in it as already stolen." : "It helps an attacker plan a break-in."}`,
        fix: `Block ${r.path} in the web server or CDN (return 404), remove the file from what is deployed${r.path.startsWith("/.git") || r.path === "/.env" ? ", and rotate every secret that was in it" : ""}.`,
      });
    }
    await new Promise((res) => setTimeout(res, PAUSE_MS));
  }
  return out;
}
