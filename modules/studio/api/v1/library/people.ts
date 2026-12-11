/**
 * /api/v1/studio/library: the consent register.
 *
 *   GET  /library/people                         everyone in the register with how many assets and live posts they're in
 *   POST /library/people                         record consent for someone { name, isMinor, guardian, scopes, method, evidenceId, witness, validTo }
 *   POST /library/people/:id/consents            renew or widen consent
 *   POST /library/people/:id/withdraw            { reason }  (global withdraw permission + step-up)
 *   POST /library/consents/sign                  consent signed on a device { ..., signatureId }
 *   POST /library/evidence                       multipart file: a signed form or signature, to attach to a consent
 *   GET  /library/consents/:id/evidence          the file (children's forms: comms lead and safeguarding lead only)
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ApiError } from "@/shared/types";
import { requirePermission } from "@/modules/core/public";
import { StudioPermissions as P } from "../../../policies";
import { ok, singleFile, wrap } from "../../util";
import * as C from "../../../services/library/people";
import { storeEvidence } from "../../../services/library/evidence";
import { tryAccess, viewerOf } from "../../../services/library/access";
import { consentPeopleIds, namesOf } from "../../../services/library/names";
import { sendBlob } from "./util";

const router = Router();
const Id = z.object({ id: z.uuid() });
const scopes = z.array(z.enum(["internal", "social", "website", "print", "press"])).min(1, "Choose what they agreed to").max(5);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const consent = {
  scopes,
  validTo: day,
  method: z.enum(["signed_form", "verbal_witnessed"]),
  evidenceId: z.uuid().nullable().default(null),
  witness: z.string().trim().max(120).nullable().default(null),
};

router.get(
  "/library/people",
  wrap(async (req, res) => {
    const rows = await C.listPeople(await viewerOf(req));
    ok(res, { rows, names: await namesOf(consentPeopleIds(rows)) });
  }),
);
router.post(
  "/library/people",
  validateBody(z.object({ name: z.string().trim().min(2, "Add their name").max(120), isMinor: z.boolean().default(false), guardian: z.string().trim().max(120).nullable().default(null), ...consent })),
  wrap(async (req, res) => ok(res, { id: await C.addPerson(await viewerOf(req), req.Body) }, 201, "Consent recorded")),
);
router.post(
  "/library/people/:id/consents",
  validateParams(Id, 404),
  validateBody(z.object(consent)),
  wrap(async (req, res) => {
    await C.renewConsent(await viewerOf(req), req.Params.id, req.Body);
    ok(res, null, 201);
  }),
);
router.post(
  "/library/people/:id/withdraw",
  validateParams(Id, 404),
  requirePermission(P.CONSENT_WITHDRAW),
  validateBody(z.object({ reason: z.string().trim().min(5, "Record why (for example: 'Parent asked by phone on 22 Nov')").max(1000) })),
  wrap(async (req, res) => ok(res, await C.withdrawConsent(await viewerOf(req), req.Params.id, req.Body.reason))),
);

router.post(
  "/library/consents/sign",
  validateBody(z.object({ name: z.string().trim().min(2, "Add their full name").max(120), isMinor: z.boolean().default(false), guardian: z.string().trim().max(120).nullable().default(null), guardianRelation: z.string().trim().max(40).nullable().default(null), scopes, phone: z.string().trim().max(30).nullable().default(null), eventId: z.uuid().nullable().default(null), signatureId: z.uuid() })),
  wrap(async (req, res) => ok(res, { id: await C.signConsent(await viewerOf(req), req.Body) }, 201)),
);

router.post(
  "/library/evidence",
  singleFile(10 * 1024 * 1024),
  wrap(async (req, res) => {
    const v = await viewerOf(req);
    if (!tryAccess(v, P.CONSENT_EDIT) && !tryAccess(v, P.UPLOAD)) throw new ApiError("You don't have permission to do this.", 403, "NO_GRANT");
    ok(res, await storeEvidence(v, req.file!.buffer), 201);
  }),
);
router.get("/library/consents/:id/evidence", validateParams(Id, 404), wrap(async (req, res) => sendBlob(req, res, await C.consentEvidenceFile(await viewerOf(req), req.Params.id), { cache: "no-store" })));

export default router;
