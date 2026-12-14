/**
 * Service health.
 *   GET    /overview                  the run half of the Overview page
 *   GET    /services                  the status board: services, planned maintenance, status posts
 *   GET    /services/:id              one service: checks, runbook, releases, maintenance
 *   POST   /services/:id/check        run its checks now
 *   POST   /services                  register a service (engineers: their own)
 *   PATCH  /services/:id              change one (owner, lead or analyst)
 *   DELETE /services/:id              remove one (lead or analyst)
 *   POST   /maintenance               plan a window; DELETE /maintenance/:id cancels it
 *   GET    /status/posts              status posts;  POST /status/posts  { ... }  and  POST /status/posts/:id/updates
 *   GET    /run/team                  people with a Pulse role, for pickers
 */
import { Router } from "express";
import { PulsePermissions as P } from "../../../policies";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { checkNow, boardData, serviceDetail } from "../../../services/run/board";
import { overviewData } from "../../../services/run/overview";
import { createService, removeService, ServiceInput, ServicePatch, updateService } from "../../../services/run/registry";
import { addMaintenance, cancelMaintenance, listPosts, MaintenanceInput, PostInput, postStatus } from "../../../services/run/status";
import { team } from "../../../services/run/oncall";
import { ok, wrap } from "../../util";
import { callerFor, IdParams, subjectOf } from "./common";

const router = Router();

router.get("/overview", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await overviewData())));
router.get("/services", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await boardData())));
router.get("/services/:id", requirePermission(P.HEALTH_READ), validateParams(IdParams, 404), wrap(async (req, res) => ok(res, await serviceDetail((req.Params as { id: string }).id))));
router.post("/services/:id/check", requirePermission(P.HEALTH_READ), validateParams(IdParams, 404), wrap(async (req, res) => ok(res, await checkNow((req.Params as { id: string }).id))));

router.post("/services", requirePermission(P.HEALTH_MANAGE), validateBody(ServiceInput), wrap(async (req, res) => {
  const s = await createService(callerFor(req), await subjectOf(req), req.Body as never);
  ok(res, { id: s.id, key: s.key }, 201, "Service registered");
}));
router.patch("/services/:id", requirePermission(P.HEALTH_MANAGE), validateParams(IdParams, 404), validateBody(ServicePatch), wrap(async (req, res) => {
  const s = await updateService(callerFor(req), await subjectOf(req), (req.Params as { id: string }).id, req.Body as never);
  ok(res, { id: s.id }, 200, "Service updated");
}));
router.delete("/services/:id", requirePermission(P.HEALTH_MANAGE), validateParams(IdParams, 404), wrap(async (req, res) => {
  await removeService(callerFor(req), await subjectOf(req), (req.Params as { id: string }).id);
  ok(res, null, 200, "Service removed");
}));

router.post("/maintenance", requirePermission(P.HEALTH_MANAGE), validateBody(MaintenanceInput), wrap(async (req, res) => ok(res, await addMaintenance(callerFor(req), await subjectOf(req), req.Body as never), 201, "Maintenance planned")));
router.delete("/maintenance/:id", requirePermission(P.HEALTH_MANAGE), validateParams(IdParams, 404), wrap(async (req, res) => {
  await cancelMaintenance(callerFor(req), await subjectOf(req), (req.Params as { id: string }).id);
  ok(res, null, 200, "Maintenance cancelled");
}));

router.get("/status/posts", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await listPosts())));
router.post("/status/posts", requirePermission(P.STATUS_POST), validateBody(PostInput), wrap(async (req, res) => ok(res, await postStatus(callerFor(req), req.Body as never), 201, "Posted")));
router.post("/status/posts/:id/updates", requirePermission(P.STATUS_POST), validateParams(IdParams, 404), validateBody(PostInput.pick({ state: true, body: true })), wrap(async (req, res) => {
  const b = req.Body as { state: "investigating" | "identified" | "monitoring" | "resolved"; body: string };
  ok(res, await postStatus(callerFor(req), { title: "", services: [], public: false, ...b }, (req.Params as { id: string }).id), 200, "Updated");
}));

router.get("/run/team", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await team())));

export default router;
