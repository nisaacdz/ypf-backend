/** Telling people about findings, through the stored notifications every Pulse area uses. A failure to notify never fails the work. */
import logger from "@/configs/logger";
import { PulseRoles } from "../../policies";
import { notifyPerson, notifyRole } from "../respond/notify";
import { refOf } from "./common";

async function safely(p: Promise<unknown>): Promise<void> {
  try {
    await p;
  } catch (err) {
    logger.warn({ err }, "Pulse could not notify about a finding");
  }
}

/** A batch of new findings landed on an asset: one note to its owner, not one per finding. */
export const tellNewFindings = (ownerId: string | null, assetName: string, n: number, worst: string, runId: string) =>
  n > 0 && ownerId
    ? safely(notifyPerson(ownerId, { title: `${n} new finding${n > 1 ? "s" : ""} on ${assetName}`, body: `The most serious is ${worst}.`, href: "/findings?view=mine", tone: worst === "critical" || worst === "high" ? "bad" : "warn", kind: "finding", dedupeKey: `exposure-new:${runId}` }))
    : Promise.resolve();

export const tellOwner = (ownerId: string | null, f: { id: string; refNo: number; title: string }, title: string, tone: "info" | "warn" | "bad", key: string) =>
  ownerId ? safely(notifyPerson(ownerId, { title: `${refOf(f.refNo)} ${title}`, body: f.title, href: `/findings/${f.id}`, tone, kind: "finding", dedupeKey: key })) : Promise.resolve();

export const tellLeads = (f: { id: string; refNo: number; title: string }, title: string, body: string, key: string, except?: string | null) =>
  safely(notifyRole(PulseRoles.LEAD, { title: `${refOf(f.refNo)} ${title}`, body: `${f.title}. ${body}`, href: `/findings/${f.id}`, tone: "bad", kind: "finding", dedupeKey: key }, except ?? undefined));
