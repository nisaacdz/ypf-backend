/**
 * Pulse's own search sources (incidents, playbooks, outside reports). Other areas register theirs in ../searchHub.ts.
 * The search route asks only the sources the person's permissions allow, and each source limits rows to what they may see.
 */
import { ilike, or, sql, desc } from "drizzle-orm";
import dbClient from "@/configs/db";
import { PulseDisclosures, PulsePlaybooks } from "../../db/schema";
import { PulsePermissions } from "../../policies";
import { registerSearchSource } from "../searchHub";
import { listIncidents } from "./incidents/dto";
import { ensurePlaybooks } from "./incidents/playbooks";

const like = (q: string) => `%${q.replace(/[%_\\]/g, "\\$&")}%`;

registerSearchSource("incidents", {
  kind: "incident",
  permission: PulsePermissions.INCIDENTS_MANAGE,
  async find(q, v) {
    return (await listIncidents(v, { q })).slice(0, 8).map((i) => ({ id: i.id, kind: "incident", title: `${i.ref} ${i.title}`, ref: `${i.severity.toUpperCase()} · ${i.status}`, href: `/incidents/${i.id}` }));
  },
});
registerSearchSource("playbooks", {
  kind: "playbook",
  permission: PulsePermissions.HEALTH_READ,
  async find(q) {
    await ensurePlaybooks();
    const rows = await dbClient.db.select().from(PulsePlaybooks).where(or(ilike(PulsePlaybooks.title, like(q)), ilike(PulsePlaybooks.description, like(q)))).limit(8);
    return rows.map((p) => ({ id: p.key, kind: "playbook", title: p.title, ref: "Playbook", href: `/playbooks#${p.key}` }));
  },
});
registerSearchSource("disclosures", {
  kind: "report",
  permission: PulsePermissions.FINDINGS_READ_ALL,
  async find(q) {
    const rows = await dbClient.db.select().from(PulseDisclosures).where(or(ilike(PulseDisclosures.subject, like(q)), sql`('VD-' || lpad(${PulseDisclosures.refNo}::text, 4, '0')) ilike ${like(q)}`)).orderBy(desc(PulseDisclosures.receivedAt)).limit(8);
    return rows.map((d) => ({ id: d.id, kind: "report", title: `VD-${String(d.refNo).padStart(4, "0")} ${d.subject}`, ref: d.status, href: "/disclosures" }));
  },
});
