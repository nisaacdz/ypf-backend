/** Small helpers shared by the report parsers. Reports are hostile input: nothing here trusts a field's type. */
import { redactText } from "../redact";

export const MAX_ITEMS = 20000;
export const asObj = (x: unknown): Record<string, unknown> => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : {});
export const asArr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
export const asStr = (x: unknown, max = 500): string => (typeof x === "string" ? x.slice(0, max) : typeof x === "number" ? String(x) : "");
export const strs = (x: unknown, max = 40): string[] => asArr(x).map((v) => asStr(v, 80)).filter(Boolean).slice(0, max);

export const CVE = /\bCVE-\d{4}-\d{4,}\b/gi;
export const GHSA = /\bGHSA(?:-[23456789cfghjmpqrvwx]{4}){3}\b/gi;
export const CWE = /\bCWE-\d{1,5}\b/gi;
export const idsIn = (re: RegExp, text: string): string[] => [...new Set((text.match(re) ?? []).map((s) => (s.startsWith("ghsa") || s.startsWith("GHSA") ? "GHSA" + s.slice(4).toLowerCase() : s.toUpperCase())))];

/** One finding per real problem: the primary id (GHSA, else CVE, else the tool's id) and every other id it goes by. */
export function vulnIds(all: string[]): { primary: string; aliases: string[] } {
  const u = [...new Set(all.filter(Boolean))];
  const primary = u.find((i) => i.startsWith("GHSA-")) ?? u.find((i) => i.startsWith("CVE-")) ?? u[0] ?? "unknown";
  return { primary, aliases: u.filter((i) => i !== primary) };
}

export const clip = (s: string, n: number) => redactText(s, n);

export const PLAIN = {
  dependency: (pkg: string, fixed?: string) => ({
    impact: `A library YPF uses (${pkg}) has a publicly known weakness. Attackers actively scan for software with known weaknesses, so the longer it stays, the more likely it is to be tried.`,
    fix: fixed ? `Upgrade ${pkg} to ${fixed} or later, run the tests, and deploy.` : `Upgrade ${pkg} to a patched version (see the advisory), run the tests, and deploy. If no fix exists yet, check whether the code path is used and note the decision.`,
  }),
  code: { impact: "The code scanner found a pattern that is often a security bug. Whether it can be exploited depends on how the code is used, which a person needs to check.", fix: "Read the rule's explanation, fix the code or add a short comment explaining why it is safe, and add a test for the case." },
  secret: { impact: "A credential appears to have been committed. Anyone who has ever had read access to the repository (including anyone who clones it later) could use it. Pulse never stores the secret itself.", fix: "1. Rotate the credential at the provider now.\n2. Put the new one in the secret store, never in code.\n3. Tick \"rotated\" on this finding; the next scan of the main branch then closes it.\n4. Optionally remove it from history with git filter-repo." },
  config: { impact: "A configuration is weaker than it should be (an unpinned build step, a permissive setting, a container running as root).", fix: "Apply the scanner's recommended setting and check the build still works." },
};
