/** Nightly integrity checks, kept as history: the audit log hash chain is unbroken, and Finance's books balance. */
import { desc, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { verifyAuditChain } from "@/modules/core/public";
import { PulseIntegrityRuns } from "../../db/schema";
import { raiseAlert, resolveAlert } from "../alertHub";
import { rows } from "./common";

export const CHECKS = {
  audit_chain: { label: "Audit log is unbroken", run: auditChain },
  trial_balance: { label: "Finance trial balance balances", run: trialBalance },
} as const;
export type CheckName = keyof typeof CHECKS;

async function auditChain() {
  const r = await verifyAuditChain();
  return r.ok ? { ok: true, detail: `${r.checked.toLocaleString("en-GB")} entries checked; every link matches` } : { ok: false, detail: `The chain breaks at entry #${r.firstBadSeq}: ${r.reason ?? "a hash doesn't match"}` };
}

/** Posted journals only: total debits equal total credits, and no single entry is lopsided. */
async function trialBalance() {
  const has = await rows<{ ok: boolean }>(sql`SELECT to_regclass('fin.journal_lines') IS NOT NULL AS ok`);
  if (!has[0]?.ok) return { ok: true, detail: "Finance's ledger isn't set up yet, nothing to check" };
  const [t] = await rows<{ d: string; c: string; entries: string; lopsided: string }>(sql`
    SELECT coalesce(sum(l.debit), 0) AS d, coalesce(sum(l.credit), 0) AS c, count(DISTINCT e.id) AS entries,
      (SELECT count(*) FROM (SELECT e2.id FROM fin.journal_entries e2 JOIN fin.journal_lines l2 ON l2.entry_id = e2.id WHERE e2.status = 'POSTED' GROUP BY e2.id HAVING sum(l2.debit) <> sum(l2.credit)) x) AS lopsided
    FROM fin.journal_lines l JOIN fin.journal_entries e ON e.id = l.entry_id WHERE e.status = 'POSTED'`);
  const balanced = Number(t.d) === Number(t.c) && Number(t.lopsided) === 0;
  if (balanced) return { ok: true, detail: Number(t.entries) ? `${Number(t.entries).toLocaleString("en-GB")} posted journals; debits and credits both GHS ${Number(t.d).toLocaleString("en-GB", { minimumFractionDigits: 2 })}` : "No posted journals yet" };
  return { ok: false, detail: `Debits GHS ${Number(t.d).toFixed(2)} and credits GHS ${Number(t.c).toFixed(2)} differ; ${t.lopsided} journal(s) don't balance` };
}

export async function runIntegrity(names: CheckName[] = Object.keys(CHECKS) as CheckName[]) {
  const out: { name: string; ok: boolean; detail: string }[] = [];
  for (const name of names) {
    const t0 = Date.now();
    let r: { ok: boolean; detail: string };
    try { r = await CHECKS[name].run(); } catch (e) { r = { ok: false, detail: `The check itself failed: ${(e as Error).message.slice(0, 160)}` }; }
    await dbClient.db.insert(PulseIntegrityRuns).values({ name, ok: r.ok, detail: r.detail, ms: Date.now() - t0 });
    if (r.ok) await resolveAlert(`integrity:${name}`, "Passed again");
    else await raiseAlert({ kind: "integrity", severity: "critical", title: `${CHECKS[name].label}: failed`, detail: r.detail, dedupeKey: `integrity:${name}`, href: "/jobs" });
    out.push({ name, ...r });
  }
  return out;
}

export async function latestIntegrity() {
  const history = await dbClient.db.select().from(PulseIntegrityRuns).orderBy(desc(PulseIntegrityRuns.at)).limit(60);
  const seen = new Set<string>();
  const map = (r: typeof PulseIntegrityRuns.$inferSelect) => ({ id: r.id, name: CHECKS[r.name as CheckName]?.label ?? r.name, at: r.at.toISOString(), ok: r.ok, detail: r.detail });
  const latest = history.filter((h) => (seen.has(h.name) ? false : (seen.add(h.name), true))).map(map);
  return { latest, history: history.map(map) };
}
