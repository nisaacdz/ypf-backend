/**
 * /api/v1/studio/library: links, and generic attachments.
 *
 *   GET  /library/drop-links | POST /library/drop-links { eventId, label, days } | POST /library/drop-links/revoke { token }
 *   GET  /library/sign-sheets | POST /library/sign-sheets { eventId, label, days } | POST /library/sign-sheets/revoke { token }
 *   POST /library/files                 multipart file: a request's reference file -> { id, fileName }
 *   GET  /library/files/:id             opens it (who uploaded it, and staff who read the whole library)
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ok, singleFile, wrap } from "../../util";
import * as D from "../../../services/library/dropLinks";
import * as SS from "../../../services/library/signSheets";
import * as Fi from "../../../services/library/files";
import { viewerOf } from "../../../services/library/access";
import { namesOf } from "../../../services/library/names";
import { sendBlob } from "./util";

const router = Router();
const Id = z.object({ id: z.uuid() });
const Create = z.object({ eventId: z.uuid().nullable().default(null), label: z.string().trim().max(120).default(""), days: z.number().int().min(1).max(30).default(7) });
const Token = z.object({ token: z.string().trim().min(8).max(200) });

router.get(
  "/library/drop-links",
  wrap(async (req, res) => {
    const rows = await D.listDropLinks(await viewerOf(req));
    ok(res, { rows, names: await namesOf(rows.map((r) => r.createdBy)) });
  }),
);
router.post(
  "/library/drop-links",
  validateBody(Create),
  wrap(async (req, res) => {
    const link = await D.createDropLink(await viewerOf(req), req.Body.eventId, req.Body.label, req.Body.days);
    ok(res, { link, names: await namesOf([link.createdBy]) }, 201);
  }),
);
router.post("/library/drop-links/revoke", validateBody(Token), wrap(async (req, res) => { await D.revokeDropLink(await viewerOf(req), req.Body.token); ok(res, null); }));

router.get("/library/sign-sheets", wrap(async (req, res) => ok(res, await SS.listSignSheets(await viewerOf(req)))));
router.post("/library/sign-sheets", validateBody(Create), wrap(async (req, res) => ok(res, await SS.createSignSheet(await viewerOf(req), req.Body.eventId, req.Body.label, req.Body.days), 201)));
router.post("/library/sign-sheets/revoke", validateBody(Token), wrap(async (req, res) => { await SS.revokeSignSheet(await viewerOf(req), req.Body.token); ok(res, null); }));

router.post("/library/files", singleFile(8 * 1024 * 1024), wrap(async (req, res) => ok(res, await Fi.uploadAttachment(await viewerOf(req), req.file!.buffer, req.file!.originalname), 201)));
router.get("/library/files/:id", validateParams(Id, 404), wrap(async (req, res) => {
  const a = await Fi.openAttachment(await viewerOf(req), req.Params.id);
  sendBlob(req, res, a.blob, { download: a.fileName, cache: "no-store" });
}));

export default router;
