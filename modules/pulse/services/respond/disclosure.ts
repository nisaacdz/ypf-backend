/**
 * Responsible disclosure (OR-1): anyone can tell YPF about a weakness through a public form. The report is kept for a person to
 * review; it becomes a finding only when an analyst says so. What is kept is the report and, only if the reporter chose to give one,
 * a way to reach them. The sender's address is never stored: a salted hash of it is kept for the rate limit and nothing else.
 *
 * Limits (the HTTP rate limiter is off outside production, so these are enforced here too): 3 reports per sender per day, 30 an hour in all.
 */
import { createHmac } from "crypto";
import { and, count, desc, eq, gte } from "drizzle-orm";
import dbClient from "@/configs/db";
import variables from "@/configs/env";
import { ApiError } from "@/shared/types";
import { PulseDisclosures } from "../../db/schema";
import { PulsePermissions, PulseRoles } from "../../policies";
import { createManualFinding, findingsConnected } from "../findingHub";
import { auditPulse, namesOf, notFound, type Caller } from "./access";
import { notifyRole } from "./notify";

export const disclosureRef = (n: number) => `VD-${String(n).padStart(4, "0")}`;
const HOUR = 3_600_000;
const senderHash = (ip: string) => createHmac("sha256", `${variables.security.jwtSecret}:pulse-disclosure:${new Date().toISOString().slice(0, 10)}`).update(ip).digest("hex");

export interface DisclosureInput { subject: string; description: string; affected?: string; contact?: string; website?: string }

export async function submitDisclosure(input: DisclosureInput, ip: string): Promise<{ reference: string | null }> {
  // A hidden field only a bot fills in: say thanks and keep nothing.
  if (input.website?.trim()) return { reference: null };
  const hash = senderHash(ip || "unknown");
  const [mine, all] = await Promise.all([
    dbClient.db.select({ n: count() }).from(PulseDisclosures).where(and(eq(PulseDisclosures.senderHash, hash), gte(PulseDisclosures.receivedAt, new Date(Date.now() - 24 * HOUR)))),
    dbClient.db.select({ n: count() }).from(PulseDisclosures).where(gte(PulseDisclosures.receivedAt, new Date(Date.now() - HOUR))),
  ]);
  if (mine[0].n >= 3 || all[0].n >= 30) throw new ApiError("We've had several reports from you today. Please try again tomorrow, or email security@ypfafrica.org.", 429, "RATE_LIMITED");
  const [row] = await dbClient.db
    .insert(PulseDisclosures)
    .values({ subject: input.subject.trim(), description: input.description.trim(), affected: input.affected?.trim() ?? "", contact: input.contact?.trim() || null, senderHash: hash })
    .returning();
  const note = { title: `Weakness reported from outside: ${disclosureRef(row.refNo)}`, body: row.subject, href: "/disclosures", tone: "warn" as const, kind: "disclosure", dedupeKey: `disclosure:${row.id}` };
  await Promise.all([notifyRole(PulseRoles.LEAD, note), notifyRole(PulseRoles.ANALYST, note)]);
  return { reference: disclosureRef(row.refNo) };
}

export async function listDisclosures(status?: string) {
  const rows = await dbClient.db.select().from(PulseDisclosures).where(status ? eq(PulseDisclosures.status, status) : undefined).orderBy(desc(PulseDisclosures.receivedAt)).limit(200);
  const names = await namesOf(rows.map((r) => r.handledBy));
  return rows.map((r) => ({ id: r.id, ref: disclosureRef(r.refNo), receivedAt: r.receivedAt.toISOString(), subject: r.subject, description: r.description, affected: r.affected, contact: r.contact, status: r.status, findingRef: r.findingRef, handledBy: r.handledBy ? (names[r.handledBy] ?? "Someone") : null, handledAt: r.handledAt?.toISOString() ?? null, note: r.note }));
}

export async function handleDisclosure(c: Caller, id: string, action: "triage" | "dismiss" | "finding", note?: string) {
  const [row] = await dbClient.db.select().from(PulseDisclosures).where(eq(PulseDisclosures.id, id));
  if (!row) throw notFound("Report");
  if (row.status === "finding" || row.status === "dismissed") throw new ApiError("This report has already been handled.", 409);
  let findingRef: string | null = null;
  if (action === "finding") {
    if (!findingsConnected()) throw new ApiError("Findings aren't connected yet, so this can't become a finding. Mark it as looked at for now.", 409, "FINDINGS_NOT_CONNECTED");
    const made = await createManualFinding({ title: row.subject, severity: "medium", source: "disclosure", detail: `${row.description}\n\nAffected: ${row.affected || "not said"}\nReported ${disclosureRef(row.refNo)}`, location: row.affected || undefined, by: c.constituentId });
    findingRef = made?.ref ?? null;
  }
  const status = action === "triage" ? "triaged" : action === "dismiss" ? "dismissed" : "finding";
  await dbClient.db.transaction(async (tx) => {
    await tx.update(PulseDisclosures).set({ status, findingRef, handledBy: c.constituentId, handledAt: new Date(), note: note?.trim() || null }).where(eq(PulseDisclosures.id, id));
    await auditPulse(tx, c, `disclosure.${status}`, { type: "disclosure", id }, { target: disclosureRef(row.refNo), detail: row.subject, reason: note?.trim() });
  });
  return { status, findingRef };
}

/** RFC 9116 security.txt, served so the website can publish it at /.well-known/security.txt. */
export function securityTxt(): string {
  const contact = process.env.PULSE_SECURITY_CONTACT ?? "security@ypfafrica.org";
  const site = (variables.app.websiteUrl ?? "https://ypfafrica.org").replace(/\/$/, "");
  const expires = new Date(Date.now() + 330 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
  return [`Contact: mailto:${contact}`, `Expires: ${expires}`, "Preferred-Languages: en", `Policy: ${site}/security`, `Canonical: ${site}/.well-known/security.txt`, ""].join("\n");
}
export const DISCLOSURE_PERMISSION = PulsePermissions.FINDINGS_READ_ALL;
