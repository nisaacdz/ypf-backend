/**
 * Devices.
 * Any signed-in staff member, for their own devices (called from the Studio, People and Finance apps' "My devices"):
 *   GET /devices/me   POST /devices/register (also POST /devices/me)   POST /devices/me/:id/check | /seen | /lost   DELETE /devices/me/:id
 * The technical team:
 *   GET /devices   GET /devices/compliance   POST /devices/:id/lost (PIN)   POST /devices/:id/remind
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { PulsePermissions as P } from "../../../policies";
import { callerOf, ok, wrap } from "../../util";
import { deviceCompliance, listDevices, markLostByTeam, myDevices, registerDevice, remindDevice, removeDevice, reportLostByOwner, submitCheck, touchDevice } from "../../../services/defence/devices";
import { anyOf } from "./guard";

const router = Router();
const Id = z.object({ id: z.uuid() });
const Register = z.object({
  name: z.string().trim().min(2).max(80),
  kind: z.enum(["laptop", "phone", "tablet"]),
  os: z.string().trim().min(2).max(40),
  osVersion: z.string().trim().max(40).optional(),
  ownership: z.enum(["ypf", "personal"]),
  apps: z.array(z.string().trim().max(30)).max(10).optional(),
});
const ctxOf = (req: import("express").Request) => ({ sessionId: req.User?.sid ?? null, userAgent: req.get("user-agent") ?? null, ip: req.ip ?? null });

router.get("/devices/me", wrap(async (req, res) => ok(res, await myDevices(callerOf(req).constituentId, req.User?.sid))));
const register = wrap(async (req, res) => ok(res, await registerDevice(callerOf(req).actor, Register.parse(req.body), ctxOf(req), callerOf(req).request), 201));
router.post("/devices/register", register);
router.post("/devices/me", register);
router.post("/devices/me/:id/check", wrap(async (req, res) => {
  const b = z.object({ answers: z.record(z.string(), z.boolean()) }).parse(req.body);
  ok(res, await submitCheck(callerOf(req).actor, Id.parse(req.params).id, b.answers, req.User?.sid, callerOf(req).request));
}));
router.post("/devices/me/:id/seen", wrap(async (req, res) => {
  await touchDevice(callerOf(req).actor, Id.parse(req.params).id, ctxOf(req));
  ok(res, null);
}));
router.post("/devices/me/:id/lost", wrap(async (req, res) => {
  await reportLostByOwner(callerOf(req).actor, Id.parse(req.params).id, req.User?.sid, callerOf(req).request);
  ok(res, null);
}));
router.delete("/devices/me/:id", wrap(async (req, res) => {
  await removeDevice(callerOf(req).actor, Id.parse(req.params).id, callerOf(req).request);
  ok(res, null);
}));

router.get("/devices", anyOf(P.DEVICES_MANAGE, P.ACTIONS_HIGH), wrap(async (_req, res) => ok(res, await listDevices())));
router.get("/devices/compliance", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await deviceCompliance())));
router.post("/devices/:id/lost", requirePermission(P.ACTIONS_HIGH), wrap(async (req, res) => {
  const b = z.object({ reason: z.string().trim().min(3).max(300).default("Reported lost") }).parse(req.body ?? {});
  const c = callerOf(req);
  ok(res, { sessionsEnded: await markLostByTeam(c.actor, Id.parse(req.params).id, b.reason, c.request) });
}));
router.post("/devices/:id/remind", requirePermission(P.DEVICES_MANAGE), wrap(async (req, res) => {
  await remindDevice(callerOf(req).actor, Id.parse(req.params).id, callerOf(req).request);
  ok(res, null);
}));

export default router;
