/** Dependency reports: `npm audit --json` (v6 and v7+ shapes) and OSV-Scanner JSON. One finding per package and advisory. */
import type { NormalizedFinding } from "../upsert";
import { normaliseSeverity } from "../severity";
import { cvss3Score } from "./cvss";
import { CVE, GHSA, MAX_ITEMS, PLAIN, asArr, asObj, asStr, clip, idsIn, strs, vulnIds } from "./shared";

function dep(tool: string, pkg: string, version: string | undefined, lockfile: string, ids: string[], severity: ReturnType<typeof normaliseSeverity>, title: string, extra: { cwe?: string[]; fixed?: string; devOnly?: boolean; ruleId: string }): NormalizedFinding {
  const v = vulnIds(ids);
  return {
    tool, ruleId: extra.ruleId, toolSeverity: severity, kind: "dependency", ruleFamily: `dep:${v.primary}`, aliases: v.aliases.map((a) => `dep:${a}`), locationKey: pkg,
    location: `${lockfile} · ${pkg}${version ? `@${version}` : ""}`, title: clip(`${pkg}: ${title}`, 200), cve: [v.primary, ...v.aliases].filter((i) => i.startsWith("CVE-") || i.startsWith("GHSA-")),
    cwe: extra.cwe ?? [], unreachable: extra.devOnly, ...PLAIN.dependency(pkg, extra.fixed),
  };
}

export function parseNpmAudit(body: unknown): { items: NormalizedFinding[]; skipped: number } {
  const root = asObj(body);
  const items: NormalizedFinding[] = [];
  let skipped = 0;
  for (const [name, raw] of Object.entries(asObj(root.vulnerabilities))) {
    const v = asObj(raw);
    const nodes = strs(v.nodes);
    // Packages that only exist under dev tooling are not shipped: lower them.
    const devOnly = nodes.length > 0 && nodes.every((n) => /(^|\/)node_modules\/(?:@types\/|eslint|vitest|typescript|jest|prettier|webpack|nodemon|ts-node|drizzle-kit)/.test(n));
    const fix = asObj(v.fixAvailable);
    const fixed = fix.name ? `${asStr(fix.name)}@${asStr(fix.version)}` : undefined;
    for (const via of asArr(v.via)) {
      if (items.length >= MAX_ITEMS) {
        skipped++;
        continue;
      }
      if (typeof via === "string") continue; // an indirect path: the advisory is reported on the package that has it
      const a = asObj(via);
      const url = asStr(a.url);
      const ids = [...idsIn(GHSA, url), ...idsIn(CVE, asStr(a.title))];
      if (!ids.length) ids.push(`NPM-${asStr(a.source) || name}`);
      items.push(dep("npm audit", asStr(a.name) || name, undefined, "package-lock.json", ids, normaliseSeverity(asStr(a.severity) || asStr(v.severity)), asStr(a.title, 160) || "known vulnerability", { cwe: strs(a.cwe, 5), fixed, devOnly, ruleId: ids[0] }));
    }
  }
  for (const [, raw] of Object.entries(asObj(root.advisories))) {
    const a = asObj(raw);
    const ids = [...asArr(a.cves).map((c) => asStr(c)), ...idsIn(GHSA, asStr(a.url))].filter(Boolean);
    items.push(dep("npm audit", asStr(a.module_name), undefined, "package-lock.json", ids.length ? ids : [`NPM-${asStr(a.id)}`], normaliseSeverity(asStr(a.severity)), asStr(a.title, 160), { cwe: idsIn(/CWE-\d+/gi, asStr(a.cwe)), fixed: asStr(a.patched_versions) || undefined, ruleId: ids[0] ?? asStr(a.id) }));
  }
  return { items, skipped };
}

export function parseOsv(body: unknown): { items: NormalizedFinding[]; skipped: number } {
  const items: NormalizedFinding[] = [];
  let skipped = 0;
  for (const res of asArr(asObj(body).results)) {
    const lock = asStr(asObj(asObj(res).source).path, 200) || "lockfile";
    for (const p of asArr(asObj(res).packages)) {
      const pk = asObj(asObj(p).package);
      const name = asStr(pk.name, 150);
      const version = asStr(pk.version, 60);
      if (!name) continue;
      const groups = asArr(asObj(p).groups).map(asObj);
      for (const vr of asArr(asObj(p).vulnerabilities)) {
        if (items.length >= MAX_ITEMS) {
          skipped++;
          continue;
        }
        const v = asObj(vr);
        const id = asStr(v.id, 80);
        const ids = [id, ...strs(v.aliases)];
        const grp = groups.find((g) => strs(g.ids).includes(id));
        const sevEntry = asArr(v.severity).map(asObj).find((s) => asStr(s.type).startsWith("CVSS"));
        const score = Number(asStr(grp?.max_severity)) || (sevEntry ? cvss3Score(asStr(sevEntry.score)) : null);
        const sev = score ? normaliseSeverity(score) : normaliseSeverity(asStr(asObj(v.database_specific).severity));
        const fixed = asArr(v.affected).flatMap((a) => asArr(asObj(a).ranges)).flatMap((r) => asArr(asObj(r).events)).map((e) => asStr(asObj(e).fixed)).find(Boolean);
        items.push(dep("OSV-Scanner", name, version, lock, ids, sev, asStr(v.summary, 160) || id, { cwe: strs(asObj(v.database_specific).cwe_ids, 5), fixed, ruleId: id }));
      }
    }
  }
  return { items, skipped };
}
