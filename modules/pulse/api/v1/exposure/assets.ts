/**
 * The asset register and ownership proof.
 *
 *   GET   /assets                    the register with owners and open-finding counts
 *   POST  /assets                    add (analyst, lead)
 *   PATCH /assets/:id                change owner, importance, exposure, what it holds; archive
 *   GET   /assets/:id/proof          what to publish to prove ownership
 *   POST  /assets/:id/verify         check the proof now; { method: "manual", reason } is the lead's hand confirmation (PIN)
 *   POST  /assets/:id/scan           run the built-in checks now (proven web assets only)
 *   GET   /scans?assetId=            recent scan runs
 *   GET   /owners                    people who can own an asset or finding
 */
import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { checkPermission, requirePermission } from "@/modules/core/public";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { PulsePermissions as P } from "../../../policies";
import { PulseScanRuns } from "../../../db/schema/exposure";
import { createAsset, dto, getAssetRow, listAssets, listOwners, peopleNames, updateAsset } from "../../../services/exposure/assets";
import { ASSET_TYPES, db } from "../../../services/exposure/common";
import { instructions, verifyAsset } from "../../../services/exposure/ownership";
import { runBuiltinScan } from "../../../services/exposure/scans/runner";
import { ok, wrap } from "../../util";
import { IdParams, caller, uuid } from "./common";

const router = Router();
const text = (n: number) => z.string().trim().max(n);
const Asset = z.object({
  type: z.enum(ASSET_TYPES, "Choose a type"),
  name: text(200).min(2, "Name the asset"),
  owner: uuid,
  ownerTeam: text(80).nullish(),
  criticality: z.enum(["crown", "high", "medium", "low"]).default("medium"),
  exposure: z.enum(["internet", "internal"]).default("internal"),
  dataHeld: z.array(text(60).min(1)).max(12).default([]),
  githubRepo: z.string().trim().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Use owner/name").nullish(),
  tags: z.array(text(60).min(1)).max(20).default([]),
});
const Patch = Asset.omit({ type: true, name: true }).partial().extend({ archive: z.literal(true).optional() });

router.get("/owners", requirePermission(P.FINDINGS_READ), wrap(async (_req, res) => ok(res, await listOwners())));
router.get("/assets", requirePermission(P.FINDINGS_READ), wrap(async (_req, res) => ok(res, await listAssets())));

router.post(
  "/assets",
  requirePermission(P.ASSETS_MANAGE),
  validateBody(Asset),
  wrap(async (req, res) => {
    const a = await createAsset(caller(req), req.Body as z.infer<typeof Asset>);
    const names = await peopleNames([a.ownerId]);
    ok(res, dto(a, a.ownerId ? names.get(a.ownerId) ?? null : null), 201, "Asset added");
  }),
);

router.patch(
  "/assets/:id",
  requirePermission(P.ASSETS_MANAGE),
  validateParams(IdParams, 404),
  validateBody(Patch),
  wrap(async (req, res) => {
    await updateAsset(caller(req), (req.Params as { id: string }).id, req.Body as z.infer<typeof Patch>);
    ok(res, null, 200, "Saved");
  }),
);

router.get(
  "/assets/:id/proof",
  requirePermission(P.ASSETS_MANAGE),
  validateParams(IdParams, 404),
  wrap(async (req, res) => ok(res, instructions(await getAssetRow((req.Params as { id: string }).id)))),
);

const Verify = z.object({ method: z.enum(["dns_txt", "well_known", "manual"]).optional(), reason: text(500).optional() });
router.post(
  "/assets/:id/verify",
  requirePermission(P.ASSETS_MANAGE),
  validateParams(IdParams, 404),
  validateBody(Verify),
  // The lead's hand confirmation (repos, cloud) is a security decision: lead only, with the approval PIN.
  (req, res, next) => ((req.Body as z.infer<typeof Verify>).method === "manual" ? requirePermission(P.POLICY_MANAGE)(req, res, next) : next()),
  wrap(async (req, res) => {
    const b = req.Body as z.infer<typeof Verify>;
    const r = await verifyAsset(caller(req), (req.Params as { id: string }).id, b);
    ok(res, r, 200, r.method === "manual" ? "Confirmed by hand" : "Found it. Scanning can start.");
  }),
);

router.post(
  "/assets/:id/scan",
  requirePermission(P.SCANS_RUN),
  validateParams(IdParams, 404),
  wrap(async (req, res) => {
    const a = await getAssetRow((req.Params as { id: string }).id);
    const manager = (await checkPermission(req, P.ASSETS_MANAGE)).allowed;
    if (!manager && a.ownerId !== req.User!.constituentId) throw new ApiError("Engineers can scan their own assets. Ask an analyst for this one.", 403);
    const r = await runBuiltinScan(a, { trigger: "manual", caller: caller(req) });
    ok(res, { runId: r.runId, checked: r.completed, couldNotRun: r.failed, found: r.found, created: r.created, closed: r.closed }, 200, "Scan finished");
  }),
);

router.get(
  "/scans",
  requirePermission(P.FINDINGS_READ_ALL),
  validateQuery(z.object({ assetId: z.uuid().optional() })),
  wrap(async (req, res) => {
    const { assetId } = req.Query as { assetId?: string };
    const q = db().select().from(PulseScanRuns);
    const rows = await (assetId ? q.where(eq(PulseScanRuns.assetId, assetId)) : q).orderBy(desc(PulseScanRuns.startedAt)).limit(50);
    ok(res, rows.map((r) => ({ id: r.id, assetId: r.assetId, source: r.source, trigger: r.trigger, status: r.status, startedAt: r.startedAt.toISOString(), finishedAt: r.finishedAt?.toISOString() ?? null, counts: r.counts, detail: r.detail })));
  }),
);

export default router;
