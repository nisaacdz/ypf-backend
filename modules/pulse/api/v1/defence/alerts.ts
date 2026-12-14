/**
 * Alerts and blocks.
 *   GET  /alerts, /alerts/:id          POST /alerts/:id/ack | /notes | /close
 *   GET  /actions, /pickers            POST /actions (block an address, or a bigger action with the PIN)
 *   POST /actions/:id/lift | /extend
 *   GET  /timeline?kind=ip|account&subject=   GET /digest
 */
import { Router } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { PulsePermissions as P } from "../../../policies";
import { callerOf, ok, wrap } from "../../util";
import { acknowledgeAlert, addAlertNote, alertDetail, closeAlert, listAlerts, loadAlert } from "../../../services/defence/alerts";
import { extendBlock, liftAction, listActions, pickers } from "../../../services/defence/blocks";
import { takeHumanAction } from "../../../services/defence/humanActions";
import { timelineFor } from "../../../services/defence/timeline";
import { latestDigest } from "../../../services/defence/digest";
import { anyOf, holds, permFor, enforce } from "./guard";
import { requirePermission } from "@/modules/core/public";

const router = Router();
const Id = z.object({ id: z.uuid() });

router.get("/alerts", requirePermission(P.HEALTH_READ), wrap(async (req, res) => ok(res, await listAlerts({ security: await holds(req, P.ALERTS_READ) }))));
router.get("/alerts/:id", requirePermission(P.HEALTH_READ), wrap(async (req, res) => ok(res, await alertDetail(Id.parse(req.params).id, { security: await holds(req, P.ALERTS_READ) }))));

/** Security alerts need the triage permission; health alerts can be worked by any technical role. */
async function triageAllowed(req: Parameters<typeof holds>[0], id: string, health: string): Promise<boolean> {
  const sec = await holds(req, P.ALERTS_READ);
  const a = await loadAlert(id, { security: sec });
  return a.kind === "security" ? holds(req, P.ALERTS_TRIAGE) : (await holds(req, health)) || holds(req, P.ALERTS_TRIAGE);
}

router.post("/alerts/:id/ack", requirePermission(P.HEALTH_READ), wrap(async (req, res) => {
  const { id } = Id.parse(req.params);
  if (!(await triageAllowed(req, id, P.HEALTH_READ))) throw new ApiError("You can't triage security alerts.", 403);
  await acknowledgeAlert(id, callerOf(req).actor, await holds(req, P.ALERTS_READ), callerOf(req).request);
  ok(res, null);
}));
router.post("/alerts/:id/notes", requirePermission(P.HEALTH_READ), wrap(async (req, res) => {
  const { id } = Id.parse(req.params);
  const { text } = z.object({ text: z.string().trim().min(2).max(2000) }).parse(req.body);
  if (!(await triageAllowed(req, id, P.HEALTH_READ))) throw new ApiError("You can't triage security alerts.", 403);
  await addAlertNote(id, callerOf(req).actor, text, await holds(req, P.ALERTS_READ));
  ok(res, null, 201);
}));
router.post("/alerts/:id/close", requirePermission(P.HEALTH_READ), wrap(async (req, res) => {
  const { id } = Id.parse(req.params);
  const b = z.object({ verdict: z.enum(["true_positive", "benign", "false_positive"]), note: z.string().trim().max(2000).default("") }).parse(req.body);
  if (!(await triageAllowed(req, id, P.HEALTH_MANAGE))) throw new ApiError("You can't close security alerts.", 403);
  const c = callerOf(req);
  await closeAlert(id, c.actor, b.verdict, b.note, await holds(req, P.ALERTS_READ), c.request);
  ok(res, null);
}));

router.get("/actions", requirePermission(P.ALERTS_READ), wrap(async (_req, res) => ok(res, await listActions())));
router.get("/pickers", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await pickers())));

const ActionBody = z.object({
  kind: z.enum(["ip_block", "revoke_sessions", "disable_account", "payouts_freeze", "maintenance"]),
  subject: z.string().trim().min(1).max(200),
  reason: z.string().trim().min(5).max(500),
  hours: z.number().int().min(1).max(24).default(1),
});
router.post("/actions", permFor((req) => (req.body?.kind === "ip_block" ? P.ALERTS_TRIAGE : P.ACTIONS_HIGH)), wrap(async (req, res) => {
  const b = ActionBody.parse(req.body);
  const c = callerOf(req);
  const row = await takeHumanAction(c.actor, b.kind, b.subject, b.reason, b.hours, c.request);
  ok(res, row, 201);
}));
router.post("/actions/:id/lift", requirePermission(P.BLOCKS_LIFT), wrap(async (req, res) => {
  const c = callerOf(req);
  await liftAction(Id.parse(req.params).id, c.actor, z.object({ note: z.string().trim().max(500).default("") }).parse(req.body).note, c.request);
  ok(res, null);
}));
router.post("/actions/:id/extend", requirePermission(P.BLOCKS_LIFT), wrap(async (req, res) => {
  const c = callerOf(req);
  ok(res, await extendBlock(Id.parse(req.params).id, z.object({ hours: z.number().int().min(1).max(24) }).parse(req.body).hours, c.actor, c.request));
}));

router.get("/timeline", requirePermission(P.ALERTS_READ), wrap(async (req, res) => {
  const q = z.object({ kind: z.enum(["ip", "account"]), subject: z.string().trim().min(3).max(200), days: z.coerce.number().int().min(1).max(30).default(7) }).parse(req.query);
  ok(res, await timelineFor(q.kind, q.subject, q.days));
}));
router.get("/digest", requirePermission(P.ALERTS_READ), wrap(async (_req, res) => ok(res, await latestDigest())));

export { anyOf, enforce };
export default router;
