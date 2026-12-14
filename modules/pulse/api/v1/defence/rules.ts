/**
 * Detection rules and the Pulse policy.
 *   GET   /rules                       rules with modes, thresholds, pending changes, plus the policy
 *   PATCH /rules/:key                  change mode/thresholds (lead, PIN) or ask for the change (analyst; always for "automatic")
 *   POST  /rules/:key/decision         approve or decline someone else's request (lead, PIN)
 *   POST  /rules/:key/simulate         what the rule would have matched over the last 7 days
 *   GET   /policy   PUT /policy   PUT /policy/kill-switch
 */
import { Router } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { checkPermission, requirePermission } from "@/modules/core/public";
import { PulsePermissions as P } from "../../../policies";
import { callerOf, ok, wrap } from "../../util";
import { changeRule, decideRuleChange, listRules, needsSecondPerson } from "../../../services/defence/rules";
import { simulateRule } from "../../../services/defence/detection";
import { getPolicy, savePolicy, setKillSwitch } from "../../../services/defence/policy";
import { anyOf, enforce } from "./guard";

const router = Router();
const Key = z.object({ key: z.string().regex(/^R\d{1,2}$/) });
const Mode = z.enum(["off", "dry_run", "alert", "auto"]);
const STEP_UP = ["STEP_UP_REQUIRED", "PIN_REQUIRED", "PIN_NOT_SET"];

router.get("/rules", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, { ...(await listRules()), policy: await getPolicy() })));

router.patch("/rules/:key", anyOf(P.RULES_MANAGE, P.RULES_DRAFT), wrap(async (req, res) => {
  const { key } = Key.parse(req.params);
  const b = z.object({ mode: Mode.optional(), params: z.record(z.string(), z.number()).optional(), reason: z.string().trim().max(500).default("") }).parse(req.body);
  const c = callerOf(req);
  const dec = await checkPermission(req, P.RULES_MANAGE);
  const manager = dec.allowed || STEP_UP.includes(dec.reason ?? "");
  // A change that needs a second person is only a request, so it needs no PIN; a direct change does.
  if (!(await needsSecondPerson(key, b, manager))) await enforce(req, res, P.RULES_MANAGE);
  const outcome = await changeRule(c.actor, key, b, manager, c.request);
  ok(res, outcome, outcome === "requested" ? 202 : 200);
}));

router.post("/rules/:key/decision", requirePermission(P.RULES_MANAGE), wrap(async (req, res) => {
  const { key } = Key.parse(req.params);
  const b = z.object({ approve: z.boolean(), note: z.string().trim().max(500).default("") }).parse(req.body);
  const c = callerOf(req);
  ok(res, await decideRuleChange(c.actor, key, b.approve, b.note, c.request));
}));

router.post("/rules/:key/simulate", anyOf(P.RULES_MANAGE, P.RULES_DRAFT), wrap(async (req, res) => {
  const { key } = Key.parse(req.params);
  const b = z.object({ params: z.record(z.string(), z.number()).optional(), days: z.number().int().min(1).max(30).default(7) }).parse(req.body ?? {});
  ok(res, await simulateRule(key, b));
}));

router.get("/policy", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await getPolicy())));
router.put("/policy", requirePermission(P.POLICY_MANAGE), wrap(async (req, res) => {
  const b = z.object({
    reason: z.string().trim().min(5).max(500),
    sla: z.object({ critical: z.number().int().min(1).max(365), high: z.number().int().min(1).max(365), medium: z.number().int().min(1).max(365), low: z.number().int().min(1).max(365) }).optional(),
    maxAccountLocks: z.number().int().min(1).max(50).optional(),
    maxBlockHours: z.number().int().min(1).max(24).optional(),
    maxAutoBlocksPerHour: z.number().int().min(1).max(200).optional(),
    allowlist: z.array(z.object({ cidr: z.string().trim().min(3).max(60), label: z.string().trim().min(2).max(80) })).max(100).optional(),
  }).parse(req.body);
  const { reason, ...patch } = b;
  if (!Object.keys(patch).length) throw new ApiError("Nothing to change.", 422);
  const c = callerOf(req);
  ok(res, await savePolicy(c.actor, patch, reason, c.request));
}));
router.put("/policy/kill-switch", requirePermission(P.POLICY_MANAGE), wrap(async (req, res) => {
  const b = z.object({ on: z.boolean(), reason: z.string().trim().min(5).max(500) }).parse(req.body);
  const c = callerOf(req);
  await setKillSwitch(c.actor, b.on, b.reason, c.request);
  ok(res, await getPolicy());
}));

export default router;
