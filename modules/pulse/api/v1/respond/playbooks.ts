/**
 * Playbooks: step lists for the problems the team meets, suggested by the kind of alert and run inside an incident.
 *
 *   GET /pulse/playbooks            all (any technical role)
 *   PUT /pulse/playbooks/:key       create or change one (pulse.incidents.manage); every change is audited and counted as a new version
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { PulsePermissions } from "../../../policies";
import { requireTechnical } from "../../../services/respond/access";
import { listPlaybooks, savePlaybook } from "../../../services/respond/incidents/playbooks";
import { ok, wrap } from "../../util";
import { callerFor, requireAal2, viewerOf } from "./common";

const router = Router();
router.use("/playbooks", requireAal2);

const Step = z.object({ text: z.string().trim().min(5, "Each step needs a few words").max(400), owner: z.enum(["lead", "responder", "analyst", "engineer", "anyone"]), needsPin: z.boolean() });
const Body = z.object({
  title: z.string().trim().min(4, "Give the playbook a title").max(100),
  description: z.string().trim().max(400).default(""),
  alertKinds: z.array(z.enum(["service", "credit", "job", "backup", "integrity", "attack", "finding", "device", "account", "expiry", "other"])).max(11).default([]),
  steps: z.array(Step).min(1, "Add at least one step").max(30),
});

router.get("/playbooks", wrap(async (req, res) => {
  requireTechnical((await viewerOf(req)).subject);
  ok(res, await listPlaybooks());
}));
router.put("/playbooks/:key", requirePermission(PulsePermissions.INCIDENTS_MANAGE), validateParams(z.object({ key: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/, "Use lower-case letters, numbers and dashes") })), validateBody(Body), wrap(async (req, res) => {
  await savePlaybook(callerFor(req), (req.Params as { key: string }).key, req.Body as z.infer<typeof Body>);
  ok(res, null, 200, "Playbook saved");
}));

export default router;
