/**
 * Credits, quotas and renewals.
 *   GET  /credits                          providers (with forecasts) and the expiry calendar
 *   POST /providers/:id/topups             { units, amount? } record credit that was bought
 *   POST /providers/:id/request-topup      { amount } ask Finance (recorded, audited, published for Finance)
 *   PUT  /providers/:id/thresholds         { warnDays, criticalDays, quota?, floor? }
 *   POST /expiries                         add a date;  POST /expiries/:id/renew  { expiresAt }
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { PulsePermissions as P } from "../../../policies";
import { listProviders, recordTopup, requestTopup, saveThresholds, ThresholdInput, TopupInput, TopupRequestInput } from "../../../services/run/credits";
import { addExpiry, ExpiryInput, listExpiries, renewExpiry } from "../../../services/run/expiry";
import { ok, wrap } from "../../util";
import { callerFor, IdParams } from "./common";

const router = Router();
const id = (req: { Params?: unknown }) => (req.Params as { id: string }).id;

router.get("/credits", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, { providers: await listProviders(), expiries: await listExpiries() })));
router.post("/providers/:id/topups", requirePermission(P.HEALTH_READ), validateParams(IdParams, 404), validateBody(TopupInput), wrap(async (req, res) => { await recordTopup(callerFor(req), id(req), req.Body as never); ok(res, null, 201, "Top-up recorded"); }));
router.post("/providers/:id/request-topup", requirePermission(P.HEALTH_READ), validateParams(IdParams, 404), validateBody(TopupRequestInput), wrap(async (req, res) => ok(res, { ref: await requestTopup(callerFor(req), id(req), (req.Body as { amount: string }).amount) }, 201, "Sent to Finance")));
router.put("/providers/:id/thresholds", requirePermission(P.HEALTH_MANAGE), validateParams(IdParams, 404), validateBody(ThresholdInput), wrap(async (req, res) => { await saveThresholds(callerFor(req), id(req), req.Body as never); ok(res, null, 200, "Saved"); }));
router.post("/expiries", requirePermission(P.HEALTH_READ), validateBody(ExpiryInput), wrap(async (req, res) => ok(res, await addExpiry(callerFor(req), req.Body as never), 201, "Added")));
router.post("/expiries/:id/renew", requirePermission(P.HEALTH_READ), validateParams(IdParams, 404), validateBody(z.object({ expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date") })), wrap(async (req, res) => ok(res, await renewExpiry(callerFor(req), id(req), (req.Body as { expiresAt: string }).expiresAt), 200, "Renewal recorded")));

export default router;
