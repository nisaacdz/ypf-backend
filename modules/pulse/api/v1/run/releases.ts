/**
 * Releases, on-call and runbooks.
 *   GET  /releases                          deploys with before/after health, failed checks per hour, response time vs last week, "what changed" timeline
 *   GET  /deploy-hooks                      which app/environment pairs have a CI secret (never the secret)
 *   POST /deploy-hooks                      { app, env } make or rotate a CI secret (returned once; lead or analyst)
 *   GET  /oncall                            rota weeks and runbooks
 *   PUT  /oncall/weeks/:weekStart           { primary, backup }  (pulse.oncall.manage)
 *   GET  /runbooks, GET /runbooks/:slug, PUT /runbooks   { slug?, title, steps[], services[] }
 */
import { Router } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { PulsePermissions as P } from "../../../policies";
import { managesAll } from "../../../services/run/common";
import { createDeployHook, HookInput, listDeployHooks } from "../../../services/run/deploys";
import { escalationChain, getRunbook, listRunbooks, oncallWeeks, RunbookInput, saveRunbook, setWeek } from "../../../services/run/oncall";
import { releasesData } from "../../../services/run/releases";
import { ok, wrap } from "../../util";
import { callerFor, subjectOf } from "./common";

const router = Router();

router.get("/releases", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await releasesData())));
router.get("/deploy-hooks", requirePermission(P.HEALTH_MANAGE), wrap(async (_req, res) => ok(res, await listDeployHooks())));
router.post("/deploy-hooks", requirePermission(P.HEALTH_MANAGE), validateBody(HookInput), wrap(async (req, res) => {
  if (!managesAll(await subjectOf(req))) throw new ApiError("Only the lead or an analyst can make a CI secret.", 403);
  ok(res, await createDeployHook(callerFor(req), req.Body as never), 201, "Copy the secret now: it isn't shown again.");
}));

router.get("/oncall", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, { weeks: await oncallWeeks(), runbooks: await listRunbooks(), escalation: await escalationChain() })));
router.put("/oncall/weeks/:weekStart", requirePermission(P.ONCALL_MANAGE), validateParams(z.object({ weekStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) })), validateBody(z.object({ primary: z.uuid(), backup: z.uuid() })), wrap(async (req, res) => {
  await setWeek(callerFor(req), { weekStart: (req.Params as { weekStart: string }).weekStart, ...(req.Body as { primary: string; backup: string }) });
  ok(res, null, 200, "Rota updated");
}));
router.get("/runbooks", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await listRunbooks())));
router.get("/runbooks/:slug", requirePermission(P.HEALTH_READ), validateParams(z.object({ slug: z.string().max(60) }), 404), wrap(async (req, res) => ok(res, await getRunbook((req.Params as { slug: string }).slug))));
router.put("/runbooks", requirePermission(P.HEALTH_MANAGE), validateBody(RunbookInput), wrap(async (req, res) => ok(res, await saveRunbook(callerFor(req), req.Body as never), 200, "Runbook saved")));

export default router;
