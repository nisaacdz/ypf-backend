/**
 * Findings.
 *
 *   GET   /findings?status=&severity=&mine=1&assetId=   list (engineers: their own)
 *   GET   /findings/export.csv                          the same list as CSV
 *   POST  /findings/manual                              pen test, audit, disclosure (analyst, lead)
 *   GET   /findings/:id                                 one, with history and AI help if asked for
 *   PATCH /findings/:id                                 status, owner, note, rotated, PR link
 *   POST  /findings/:id/verify                          run the verify check (only then does "fixed" stick)
 *   POST  /findings/:id/issue | /issue-link             create a GitHub issue / record one made by hand
 *   POST  /findings/:id/explain                         AI explanation (advisory)
 *   POST  /findings/:id/accept-risk | /revoke-risk      the lead, never the owner, with the approval PIN
 *   POST  /findings/:id/false-positive                  analysts and the lead, never the owner
 */
import { Router } from "express";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { PulsePermissions as P } from "../../../policies";
import { PulseFindings } from "../../../db/schema/exposure";
import { explainFinding } from "../../../services/exposure/ai";
import { SEVERITIES, audit, db } from "../../../services/exposure/common";
import { findingsCsv } from "../../../services/exposure/export";
import { acceptRisk, markFalsePositive, revokeRisk } from "../../../services/exposure/exceptions";
import { getFinding, listFindings } from "../../../services/exposure/findings";
import { createIssue, githubConnected, linkIssue } from "../../../services/exposure/github";
import { addManualFinding } from "../../../services/exposure/manual";
import { updateFinding } from "../../../services/exposure/updates";
import { verifyFinding } from "../../../services/exposure/verify";
import { ok, wrap } from "../../util";
import { IdParams, caller, uuid, viewerOf } from "./common";

const router = Router();
const text = (n: number) => z.string().trim().max(n);
const Filter = z.object({
  status: z.enum(["open", "closed", "in_progress", "fixed_pending_verify", "risk_accepted", "false_positive"]).optional(),
  severity: z.enum(SEVERITIES).optional(),
  mine: z.enum(["1", "true"]).optional(),
  assetId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});
const id = (req: { Params?: unknown }) => (req.Params as { id: string }).id;
/** The finding's owner, so "not the owner" can be checked before the PIN is asked for. */
const ownerOf = async (req: { params: { id?: string } }) => {
  const [f] = req.params.id && z.uuid().safeParse(req.params.id).success ? await db().select({ o: PulseFindings.ownerId }).from(PulseFindings).where(eq(PulseFindings.id, req.params.id)) : [];
  return { resource: { createdBy: f?.o ?? null } };
};

router.get(
  "/findings",
  requirePermission(P.FINDINGS_READ),
  validateQuery(Filter),
  wrap(async (req, res) => {
    const q = req.Query as z.infer<typeof Filter>;
    ok(res, await listFindings(await viewerOf(req), { ...q, mine: !!q.mine }));
  }),
);

router.get(
  "/findings/export.csv",
  requirePermission(P.FINDINGS_READ),
  validateQuery(Filter),
  wrap(async (req, res) => {
    const q = req.Query as z.infer<typeof Filter>;
    const { csv, rows } = await findingsCsv(await viewerOf(req), { ...q, mine: !!q.mine });
    await audit(db(), caller(req), "findings.exported", { type: "pulse_findings", id: "csv" }, { metadata: { rows } });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="ypf-pulse-findings-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }),
);

const Manual = z.object({
  title: text(200).min(6, "Add a title"),
  severity: z.enum(SEVERITIES),
  assetId: uuid,
  location: text(300).default(""),
  impact: text(1500).min(10, "Say what it means for YPF"),
  fix: text(1500).default(""),
  owner: uuid,
  source: text(80).min(2).default("Manual entry"),
});
router.post(
  "/findings/manual",
  requirePermission(P.ASSETS_MANAGE),
  validateBody(Manual),
  wrap(async (req, res) => ok(res, (await addManualFinding(caller(req), req.Body as z.infer<typeof Manual>)).id, 201, "Finding added")),
);

router.get("/github", requirePermission(P.FINDINGS_READ), wrap(async (_req, res) => ok(res, { connected: githubConnected() })));

router.get("/findings/:id", requirePermission(P.FINDINGS_READ), validateParams(IdParams, 404), wrap(async (req, res) => ok(res, await getFinding(await viewerOf(req), id(req)))));

const Patch = z.object({
  status: z.enum(["open", "in_progress", "fixed_pending_verify"]).optional(),
  owner: uuid.optional(),
  note: text(2000).optional(),
  rotated: z.boolean().optional(),
  prUrl: text(300).nullable().optional(),
});
router.patch(
  "/findings/:id",
  requirePermission(P.FINDINGS_UPDATE),
  validateParams(IdParams, 404),
  validateBody(Patch),
  wrap(async (req, res) => {
    await updateFinding(caller(req), await viewerOf(req), id(req), req.Body as z.infer<typeof Patch>);
    ok(res, null, 200, "Saved");
  }),
);

router.post("/findings/:id/verify", requirePermission(P.SCANS_RUN), validateParams(IdParams, 404), wrap(async (req, res) => ok(res, await verifyFinding(caller(req), await viewerOf(req), id(req)))));
router.post("/findings/:id/issue", requirePermission(P.FINDINGS_UPDATE), validateParams(IdParams, 404), wrap(async (req, res) => ok(res, await createIssue(caller(req), await viewerOf(req), id(req)), 201, "GitHub issue created")));
router.post(
  "/findings/:id/issue-link",
  requirePermission(P.FINDINGS_UPDATE),
  validateParams(IdParams, 404),
  validateBody(z.object({ url: text(300) })),
  wrap(async (req, res) => ok(res, await linkIssue(caller(req), await viewerOf(req), id(req), (req.Body as { url: string }).url), 200, "Link saved")),
);
router.post(
  "/findings/:id/explain",
  requirePermission(P.FINDINGS_READ),
  validateParams(IdParams, 404),
  validateBody(z.object({ refresh: z.boolean().optional() })),
  wrap(async (req, res) => ok(res, await explainFinding(caller(req), await viewerOf(req), id(req), { refresh: (req.Body as { refresh?: boolean }).refresh }))),
);

const Risk = z.object({ reason: text(1000).min(10, "Give the reason"), control: text(1000).min(5, "Say what reduces the risk meanwhile"), days: z.number().int().min(1, "At least 1 day").max(180, "At most 180 days") });
router.post(
  "/findings/:id/accept-risk",
  validateParams(IdParams, 404),
  validateBody(Risk),
  requirePermission(P.RISK_ACCEPT, ownerOf),
  wrap(async (req, res) => ok(res, await acceptRisk(caller(req), await viewerOf(req), id(req), req.Body as z.infer<typeof Risk>), 200, "Risk accepted")),
);
router.post(
  "/findings/:id/revoke-risk",
  validateParams(IdParams, 404),
  validateBody(z.object({ note: text(500).min(5, "Say why") })),
  requirePermission(P.RISK_ACCEPT),
  wrap(async (req, res) => {
    await revokeRisk(caller(req), await viewerOf(req), id(req), (req.Body as { note: string }).note);
    ok(res, null, 200, "The accepted risk was lifted");
  }),
);
router.post(
  "/findings/:id/false-positive",
  validateParams(IdParams, 404),
  validateBody(z.object({ reason: text(1000).min(10, "Explain why it isn't a real problem") })),
  requirePermission(P.FINDINGS_FALSE_POSITIVE, ownerOf),
  wrap(async (req, res) => {
    await markFalsePositive(caller(req), await viewerOf(req), id(req), (req.Body as { reason: string }).reason);
    ok(res, null, 200, "Marked as not a real problem");
  }),
);

export default router;
