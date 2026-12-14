/**
 * Updates to staff and the public from inside an incident. Every update is kept on the timeline; with `post` it also goes to
 * the status page through the run area's status contract (../../statusHub.ts). A game day is practice: nothing is posted.
 */
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { PulseIncidentLinks } from "../../../db/schema";
import { PulsePermissions } from "../../../policies";
import { checkStatusText, postStatusUpdate, type StatusState } from "../../statusHub";
import { auditPulse, holds, type Caller, type Viewer } from "../access";
import { refOf, requireIncident } from "./dto";
import { pushEvent, requireManager, requireNotClosed } from "./timeline";

export interface CommsInput { state: StatusState; body: string; post: boolean; title?: string }

export async function postComms(c: Caller, v: Viewer, id: string, input: CommsInput) {
  requireManager(v);
  const i = await requireIncident(id);
  requireNotClosed(i);
  checkStatusText(input.body);
  if (input.post && !holds(v.subject, PulsePermissions.STATUS_POST)) throw new ApiError("Posting to the status page is for the lead, analysts and on-call responders.", 403, "FORBIDDEN");
  let result: { posted: boolean; id: string | null; href: string | null; reason: string | null } = { posted: false, id: null, href: null, reason: null };
  if (input.post && i.drill) result.reason = "This is a game day, so nothing was posted to the status page.";
  else if (input.post) result = await postStatusUpdate({ title: input.title?.trim() || i.title, state: input.state, services: i.services, body: input.body, incidentId: id, by: c.constituentId });
  await dbClient.db.transaction(async (tx) => {
    await pushEvent(tx, id, "comms", c.constituentId, `${input.post ? (result.posted ? "Posted to the status page" : "Update kept on the incident") : "Update for staff"} (${input.state}): ${input.body}`, { state: input.state, posted: result.posted, statusPostId: result.id, reason: result.reason });
    if (result.posted && result.id) {
      await tx.insert(PulseIncidentLinks).values({ incidentId: id, kind: "status_post", refId: result.id, label: `Status post: ${input.title?.trim() || i.title}`, href: result.href, addedBy: c.constituentId }).onConflictDoNothing();
    }
    await auditPulse(tx, c, result.posted ? "incident.status_posted" : "incident.update_recorded", { type: "incident", id }, { target: refOf(i.refNo), detail: `${input.state}: ${input.body.slice(0, 120)}` });
  });
  return result;
}
