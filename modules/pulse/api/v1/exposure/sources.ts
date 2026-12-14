/**
 * Scan connections (ingest tokens), the deadline policy and the posture score.
 *
 *   GET    /ingest-sources           the pipelines allowed to post results (never the token)
 *   POST   /ingest-sources           the lead makes one for an asset; the token is shown ONCE
 *   DELETE /ingest-sources/:id       revoke
 *   GET    /sla  ·  PUT /sla         days to fix by severity (the lead, with the approval PIN)
 *   GET    /posture                  the security posture score, counts and trend (for the board summary and overview)
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { PulsePermissions as P } from "../../../policies";
import { getPosture } from "../../../services/exposure/posture";
import { getSla, setSla } from "../../../services/exposure/sla";
import { createSource, listSources, revokeSource } from "../../../services/exposure/ingest/tokens";
import { ok, wrap } from "../../util";
import { IdParams, caller, uuid } from "./common";

const router = Router();

router.get("/ingest-sources", requirePermission(P.ASSETS_MANAGE), wrap(async (_req, res) => ok(res, await listSources())));
router.post(
  "/ingest-sources",
  requirePermission(P.POLICY_MANAGE),
  validateBody(z.object({ name: z.string().trim().min(3, "Name the pipeline").max(80), assetId: uuid })),
  wrap(async (req, res) => ok(res, await createSource(caller(req), req.Body as { name: string; assetId: string }), 201, "Copy the token now: it is shown only once")),
);
router.delete(
  "/ingest-sources/:id",
  requirePermission(P.POLICY_MANAGE),
  validateParams(IdParams, 404),
  wrap(async (req, res) => {
    await revokeSource(caller(req), (req.Params as { id: string }).id);
    ok(res, null, 200, "Revoked");
  }),
);

router.get("/sla", requirePermission(P.FINDINGS_READ), wrap(async (_req, res) => ok(res, await getSla())));
const Sla = z.object({ critical: z.number().int(), high: z.number().int(), medium: z.number().int(), low: z.number().int() });
router.put(
  "/sla",
  requirePermission(P.POLICY_MANAGE),
  validateBody(Sla),
  wrap(async (req, res) => ok(res, await setSla(caller(req), req.Body as z.infer<typeof Sla>), 200, "Deadlines saved")),
);

router.get("/posture", requirePermission(P.SUMMARY_READ), validateQuery(z.object({ days: z.coerce.number().int().min(7).max(90).default(30) })), wrap(async (req, res) => ok(res, await getPosture((req.Query as { days: number }).days))));

export default router;
