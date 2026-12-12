/**
 * /api/v1/studio/library: the media library.
 *
 *   GET    /library/events                                  UMS events (read-only)
 *   GET    /library/assets ?q&eventId&kind&consent&collection&archived&limit
 *   POST   /library/assets                                  multipart: file, poster?, meta{title,eventId,width,height,durationS,takenAt,consent?,consentPersonId?}
 *   POST   /library/assets/bulk                             { ids, op }
 *   GET    /library/assets/:id                              asset + people + status per use
 *   PATCH  /library/assets/:id                              { title, tags, eventId, archived, collections }
 *   DELETE /library/assets/:id                              (studio.library.delete; unused media only)
 *   GET    /library/assets/:id/file | /poster               the stored file (session cookie authorises it)
 *   GET    /library/assets/:id/versions/:versionId/file
 *   POST   /library/assets/:id/versions                     { ops, label } responsible-AI rules enforced
 *   POST   /library/assets/:id/versions/:versionId/export   multipart file (once)
 *   POST   /library/assets/:id/faces                        { box, possibleMinor }
 *   POST   /library/assets/:id/faces/check                  finish marking faces
 *   POST   /library/assets/:id/faces/:faceId/decide         { decision, personId }
 *   GET    /library/collections
 *   POST   /library/search/interpret                        { q }
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { requirePermission } from "@/modules/core/public";
import { StudioPermissions as P } from "../../../policies";
import { BoxSchema } from "../../../domain/photoOps";
import { ok, wrap } from "../../util";
import * as A from "../../../services/library/assets";
import * as F from "../../../services/library/faces";
import * as V from "../../../services/library/versions";
import * as U from "../../../services/library/ingest";
import * as S from "../../../services/library/search";
import { assetFile } from "../../../services/library/files";
import { accessFor, viewerOf } from "../../../services/library/access";
import { listEvents } from "../../../services/library/events";
import { assetPeopleIds, consentPeopleIds, namesOf } from "../../../services/library/names";
import { meta, mediaUpload, sendBlob, uploaded } from "./util";

const router = Router();
const Id = z.object({ id: z.uuid() });
const IdVersion = z.object({ id: z.uuid(), versionId: z.uuid() });
const IdFace = z.object({ id: z.uuid(), faceId: z.uuid() });
const bool = z.enum(["true", "false"]).transform((x) => x === "true");

router.get("/library/events", wrap(async (req, res) => ok(res, await listEvents(accessFor(await viewerOf(req), P.LIBRARY_READ)))));

router.get(
  "/library/assets",
  validateQuery(z.object({ q: z.string().max(200).optional(), eventId: z.uuid().optional(), kind: z.enum(["photo", "video", "graphic"]).optional(), consent: z.enum(["clear", "needs_blur", "needs_consent", "not_for_publication"]).optional(), collection: z.string().max(100).optional(), archived: bool.optional(), limit: z.coerce.number().int().min(1).max(1000).default(500) })),
  wrap(async (req, res) => {
    const q = req.Query as { q?: string; eventId?: string; kind?: "photo" | "video" | "graphic"; consent?: "clear"; collection?: string; archived?: boolean; limit: number };
    const rows = await A.listAssets(await viewerOf(req), q);
    ok(res, { rows, names: await namesOf(assetPeopleIds(rows)) });
  }),
);

const ConsentMeta = z.object({
  method: z.enum(["signed_form", "verbal_witnessed", "none"]),
  evidenceId: z.uuid().nullable().default(null),
  witness: z.string().trim().max(120).nullable().default(null),
  names: z.string().trim().max(200).default(""),
  minors: z.boolean().default(false),
  guardian: z.string().trim().max(120).nullable().default(null),
  scopes: z.array(z.enum(["internal", "social", "website", "print", "press"])).max(5).default([]),
});
const UploadMeta = z.object({
  title: z.string().trim().min(1).max(200),
  eventId: z.uuid().nullable().default(null),
  width: z.number().nullable().default(null),
  height: z.number().nullable().default(null),
  durationS: z.number().nullable().default(null),
  takenAt: z.number().nullable().default(null),
  consent: ConsentMeta.nullable().default(null),
  consentPersonId: z.uuid().nullable().default(null),
  legacy: z.boolean().default(false),
});

router.post(
  "/library/assets",
  mediaUpload(),
  meta(UploadMeta),
  wrap(async (req, res) => {
    const m = req.Body as z.infer<typeof UploadMeta>;
    const f = uploaded(req);
    const out = await U.uploadAsset(await viewerOf(req), f.file!, f.poster, { title: m.title, eventId: m.eventId, takenAtMs: m.takenAt, hints: { width: m.width, height: m.height, durationS: m.durationS }, consent: m.consent, consentPersonId: m.consentPersonId, legacyNoForm: m.legacy });
    ok(res, { ...out, names: await namesOf(assetPeopleIds([out.asset])) }, out.duplicate ? 200 : 201, out.duplicate ? "That file was already in the library" : undefined);
  }),
);

router.post(
  "/library/assets/bulk",
  validateBody(z.object({ ids: z.array(z.uuid()).min(1).max(200), op: z.object({ addTags: z.array(z.string().max(40)).max(20).optional(), removeTags: z.array(z.string().max(40)).max(20).optional(), collection: z.string().trim().min(1).max(100).optional(), eventId: z.uuid().nullable().optional(), archived: z.boolean().optional() }) })),
  wrap(async (req, res) => ok(res, await A.bulkAssets(await viewerOf(req), req.Body.ids, req.Body.op))),
);

router.get(
  "/library/assets/:id",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const asset = await A.getAsset(await viewerOf(req), req.Params.id);
    ok(res, { asset, names: await namesOf([...assetPeopleIds([asset]), ...consentPeopleIds(asset.people)]) });
  }),
);
router.patch(
  "/library/assets/:id",
  validateParams(Id, 404),
  validateBody(z.object({ title: z.string().max(200).optional(), tags: z.array(z.string().max(40)).max(40).optional(), eventId: z.uuid().nullable().optional(), archived: z.boolean().optional(), collections: z.array(z.string().max(100)).max(20).optional() })),
  wrap(async (req, res) => {
    await A.updateAsset(await viewerOf(req), req.Params.id, req.Body);
    ok(res, null);
  }),
);
router.delete(
  "/library/assets/:id",
  validateParams(Id, 404),
  requirePermission(P.LIBRARY_DELETE),
  wrap(async (req, res) => {
    await A.deleteAsset(await viewerOf(req), req.Params.id);
    ok(res, null);
  }),
);

router.get("/library/assets/:id/file", validateParams(Id, 404), wrap(async (req, res) => sendBlob(req, res, await assetFile(await viewerOf(req), req.Params.id, "file"))));
router.get("/library/assets/:id/poster", validateParams(Id, 404), wrap(async (req, res) => sendBlob(req, res, await assetFile(await viewerOf(req), req.Params.id, "poster"))));
router.get("/library/assets/:id/versions/:versionId/file", validateParams(IdVersion, 404), wrap(async (req, res) => sendBlob(req, res, await V.versionFile(await viewerOf(req), req.Params.id, req.Params.versionId))));
router.post(
  "/library/assets/:id/versions",
  validateParams(Id, 404),
  validateBody(z.object({ ops: z.array(z.unknown()).max(60), label: z.string().max(80).default("") })),
  wrap(async (req, res) => {
    const version = await V.savePhotoVersion(await viewerOf(req), req.Params.id, req.Body.ops, req.Body.label);
    ok(res, { version, names: await namesOf([version.createdBy]) }, 201);
  }),
);
router.post(
  "/library/assets/:id/versions/:versionId/export",
  validateParams(IdVersion, 404),
  mediaUpload(),
  wrap(async (req, res) => ok(res, await V.attachExport(await viewerOf(req), req.Params.id, req.Params.versionId, uploaded(req).file!))),
);

router.post(
  "/library/assets/:id/faces",
  validateParams(Id, 404),
  validateBody(z.object({ box: BoxSchema, possibleMinor: z.boolean().default(false) })),
  wrap(async (req, res) => ok(res, { id: await F.addFace(await viewerOf(req), req.Params.id, req.Body.box, req.Body.possibleMinor) }, 201)),
);
router.post("/library/assets/:id/faces/check", validateParams(Id, 404), wrap(async (req, res) => { await F.finishFaceCheck(await viewerOf(req), req.Params.id); ok(res, null); }));
router.post(
  "/library/assets/:id/faces/:faceId/decide",
  validateParams(IdFace, 404),
  validateBody(z.object({ decision: z.enum(["consented", "blur", "not_identifiable", "undecided"]), personId: z.uuid().nullable().default(null) })),
  wrap(async (req, res) => {
    await F.decideFace(await viewerOf(req), req.Params.id, req.Params.faceId, req.Body.decision, req.Body.personId);
    ok(res, null);
  }),
);

router.get("/library/collections", wrap(async (req, res) => ok(res, await A.listCollections(await viewerOf(req)))));
router.post("/library/search/interpret", validateBody(z.object({ q: z.string().trim().min(1).max(200) })), wrap(async (req, res) => ok(res, await S.interpretSearch(await viewerOf(req), req.Body.q))));

export default router;
