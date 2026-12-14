/**
 * Weaknesses reported from outside, for the team to review (the public form is in ../public.ts).
 *
 *   GET   /pulse/disclosures?status=      reports (pulse.findings.read_all)
 *   PATCH /pulse/disclosures/:id          { action: triage | dismiss | finding, note? } a person decides; "finding" creates a manual finding
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { PulsePermissions } from "../../../policies";
import { handleDisclosure, listDisclosures } from "../../../services/respond/disclosure";
import { ok, wrap } from "../../util";
import { callerFor, IdParams } from "./common";

const router = Router();

router.get("/disclosures", requirePermission(PulsePermissions.FINDINGS_READ_ALL), validateQuery(z.object({ status: z.enum(["new", "triaged", "finding", "dismissed"]).optional() })), wrap(async (req, res) => ok(res, await listDisclosures((req.Query as { status?: string }).status))));
router.patch("/disclosures/:id", requirePermission(PulsePermissions.FINDINGS_READ_ALL), validateParams(IdParams, 404), validateBody(z.object({ action: z.enum(["triage", "dismiss", "finding"]), note: z.string().trim().max(600).optional() })), wrap(async (req, res) => {
  const b = req.Body as { action: "triage" | "dismiss" | "finding"; note?: string };
  ok(res, await handleDisclosure(callerFor(req), (req.Params as { id: string }).id, b.action, b.note), 200, "Saved");
}));

export default router;
