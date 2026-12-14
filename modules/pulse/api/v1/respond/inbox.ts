/**
 * The shared pieces every screen uses.
 *
 *   GET  /pulse/tasks                    what needs the signed-in person (every area contributes)
 *   GET  /pulse/notifications            worked out from what each area reports, plus messages kept for the person
 *   POST /pulse/notifications/read       { ids? } mark some, or all, read
 *   GET  /pulse/notify-prefs | PUT       "tell me when" choices
 *   GET  /pulse/audit                    the published log of Pulse's changes (pulse.audit.read)
 *   GET  /pulse/search?q=                records across alerts, findings, incidents, assets, services and reports, only what the person may see
 *   POST /pulse/gtai/ask  { question }   the assistant: advisory, grounded, 503 when AI is off
 *   GET  /pulse/people                   the technical team, for pickers
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateQuery } from "@/shared/middlewares/validate";
import { PulsePermissions } from "../../../policies";
import { requireTechnical } from "../../../services/respond/access";
import { pulseAudit } from "../../../services/respond/audit";
import { askGtai } from "../../../services/respond/gtai";
import * as inbox from "../../../services/respond/inbox";
import { teamMembers } from "../../../services/respond/people";
import "../../../services/respond/search";
import { searchAll } from "../../../services/searchHub";
import { ok, wrap } from "../../util";
import { callerFor, requireAal2, viewerOf } from "./common";

const router = Router();
const guard = [requireAal2];

router.get("/notifications", ...guard, wrap(async (req, res) => { res.setHeader("Cache-Control", "no-store"); ok(res, await inbox.listNotifications(await viewerOf(req))); }));
router.post("/notifications/read", ...guard, validateBody(z.object({ ids: z.array(z.string().max(160)).max(500).optional() })), wrap(async (req, res) => {
  await inbox.markRead(await viewerOf(req), (req.Body as { ids?: string[] }).ids);
  ok(res, null);
}));

const kinds = inbox.NOTIFY_KINDS.map((k) => k.id) as [string, ...string[]];
router.get("/notify-prefs", ...guard, wrap(async (req, res) => ok(res, { kinds: inbox.NOTIFY_KINDS, prefs: await inbox.getPrefs((await viewerOf(req)).constituentId) })));
router.put("/notify-prefs", ...guard, validateBody(z.partialRecord(z.enum(kinds), z.object({ inApp: z.boolean() }))), wrap(async (req, res) => {
  await inbox.setPrefs((await viewerOf(req)).constituentId, req.Body as inbox.NotifyPrefs);
  ok(res, null, 200, "Saved");
}));

router.get("/tasks", ...guard, wrap(async (req, res) => { res.setHeader("Cache-Control", "no-store"); ok(res, await inbox.listTasks(await viewerOf(req))); }));
router.get("/audit", requirePermission(PulsePermissions.AUDIT_READ), wrap(async (_req, res) => ok(res, await pulseAudit())));

router.get("/search", ...guard, validateQuery(z.object({ q: z.string().trim().max(80).default("") })), wrap(async (req, res) => {
  const v = await viewerOf(req);
  requireTechnical(v.subject);
  ok(res, await searchAll((req.Query as { q: string }).q, v));
}));

router.post("/gtai/ask", ...guard, validateBody(z.object({ question: z.string().trim().min(2, "Type a question").max(600) })), wrap(async (req, res) => {
  ok(res, await askGtai(callerFor(req), await viewerOf(req), (req.Body as { question: string }).question));
}));

router.get("/people", ...guard, wrap(async (req, res) => {
  requireTechnical((await viewerOf(req)).subject);
  ok(res, await teamMembers());
}));

export default router;
