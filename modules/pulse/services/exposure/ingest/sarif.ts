/**
 * SARIF 2.1 (Semgrep, CodeQL, Trivy, gitleaks, zizmor and most others export it). Secret reports are handled so that
 * the matched text is never read into a stored field: only the rule, place, commit and a SHA-256 are kept.
 */
import { sha256 } from "../redact";
import { normaliseSeverity } from "../severity";
import type { FindingKind } from "../common";
import type { NormalizedFinding } from "../upsert";
import { CWE, CVE, GHSA, MAX_ITEMS, PLAIN, asArr, asObj, asStr, clip, idsIn, strs, vulnIds } from "./shared";

const FIXED = /Fixed Version:\s*(\S+)/i;
const PKG = /Package:\s*(\S+)/i;
const INSTALLED = /Installed Version:\s*(\S+)/i;

function kindOf(tool: string, ruleId: string, hint: FindingKind | null): FindingKind {
  const t = tool.toLowerCase();
  if (/gitleaks|trufflehog|detect-secrets|secret/.test(t) || (/secret/i.test(ruleId) && !/^CVE-/i.test(ruleId))) return "secret";
  if (hint) return hint;
  if (/trivy|grype|osv|dependency|snyk/.test(t)) return /^(CVE-|GHSA-)/i.test(ruleId) ? "dependency" : "config";
  if (/zizmor|checkov|tfsec|hadolint|kics/.test(t)) return "config";
  return "code";
}

export function parseSarif(body: unknown, hint: FindingKind | null): { items: NormalizedFinding[]; skipped: number; tools: string[] } {
  const items: NormalizedFinding[] = [];
  const tools = new Set<string>();
  let skipped = 0;
  for (const run of asArr(asObj(body).runs)) {
    const r = asObj(run);
    const driver = asObj(asObj(r.tool).driver);
    const tool = asStr(driver.name, 40).replace(/\s+(OSS|CE|Community Edition)$/i, "") || "SARIF tool";
    tools.add(tool);
    const rules = new Map(asArr(driver.rules).map((x) => [asStr(asObj(x).id, 200), asObj(x)]));
    for (const res of asArr(r.results)) {
      if (items.length >= MAX_ITEMS) {
        skipped++;
        continue;
      }
      const x = asObj(res);
      const ruleId = asStr(x.ruleId, 200) || asStr(asObj(x.rule).id, 200);
      if (!ruleId) {
        skipped++;
        continue;
      }
      const rule = rules.get(ruleId) ?? {};
      const kind = kindOf(tool, ruleId, hint);
      const message = asStr(asObj(x.message).text, 1500);
      const loc = asObj(asObj(asArr(x.locations)[0]).physicalLocation);
      const file = asStr(asObj(loc.artifactLocation).uri, 300).replace(/^file:\/\//, "").replace(/^\.\//, "");
      const line = Number(asObj(loc.region).startLine) || 0;
      const props = { ...asObj(asObj(rule).properties), ...asObj(x.properties) };
      const score = Number(props["security-severity"]);
      const sev = normaliseSeverity(Number.isFinite(score) && props["security-severity"] !== undefined ? score : asStr(x.level) || asStr(asObj(rule.defaultConfiguration).level) || "warning");
      const tags = strs(props.tags);
      const cwe = [...new Set([...tags.flatMap((t) => idsIn(CWE, t)), ...idsIn(CWE, asStr(rule.name) + " " + asStr(asObj(rule.shortDescription).text))])].slice(0, 5);
      const help = asStr(asObj(rule.help).text, 1500) || asStr(asObj(rule.fullDescription).text, 1500);
      const partial = Object.values(asObj(x.partialFingerprints)).map((v) => asStr(v, 100)).find(Boolean) ?? "";
      const commit = asStr(asObj(x.partialFingerprints).commitSha, 60);

      if (kind === "secret") {
        const snippet = asStr(asObj(asObj(loc.region).snippet).text, 2000);
        items.push({
          tool, ruleId, toolSeverity: "critical", kind, ruleFamily: `secret:${ruleId.toLowerCase()}`,
          locationKey: `${file}|${line}|${commit}`, location: `${file}${line ? `:${line}` : ""}${commit ? ` · commit ${commit.slice(0, 8)}` : ""}`,
          title: clip(`Secret found in code: ${ruleId}`, 160), secretHash: sha256(snippet || `${ruleId}|${file}|${line}|${commit}`),
          evidence: `Rule ${ruleId} matched at ${file}${line ? `:${line}` : ""}${commit ? ` in commit ${commit.slice(0, 8)}` : ""}. The value is not stored.`,
          ...PLAIN.secret,
        });
        continue;
      }
      if (kind === "dependency") {
        const pkg = PKG.exec(message)?.[1] || asStr(props.packageName) || "package";
        const ids = vulnIds([...idsIn(CVE, `${ruleId} ${message}`), ...idsIn(GHSA, `${ruleId} ${message}`), ruleId.toUpperCase()]);
        const fixed = FIXED.exec(message)?.[1];
        const version = INSTALLED.exec(message)?.[1];
        items.push({
          tool, ruleId, toolSeverity: sev, kind, ruleFamily: `dep:${ids.primary}`, aliases: ids.aliases.map((a) => `dep:${a}`), locationKey: pkg,
          location: `${file} · ${pkg}${version ? `@${version}` : ""}`, title: clip(`${pkg}: ${asStr(asObj(rule.shortDescription).text) || ruleId}`, 200),
          cve: [ids.primary, ...ids.aliases].filter((i) => i.startsWith("CVE-") || i.startsWith("GHSA-")), cwe, ...PLAIN.dependency(pkg, fixed),
        });
        continue;
      }
      items.push({
        tool, ruleId, toolSeverity: sev, kind, ruleFamily: `${kind}:${ruleId.toLowerCase()}`, locationKey: `${file}|${partial || line}`, location: `${file}${line ? `:${line}` : ""}`,
        title: clip(asStr(asObj(rule.shortDescription).text) || message.split("\n")[0] || ruleId, 200), cwe, evidence: message,
        impact: help ? clip(help, 600) : PLAIN[kind === "config" ? "config" : "code"].impact, fix: kind === "config" ? PLAIN.config.fix : PLAIN.code.fix,
      });
    }
  }
  return { items, skipped, tools: [...tools] };
}
