/**
 * /api/v1/studio-public (library part): pages with no sign-in, each behind a secret link.
 * Every route is rate-limited, says as little as possible, and treats the file as hostile.
 *
 *   GET  /drop/:token             what the upload page shows { label, event, expiresAt }
 *   POST /drop/:token             multipart file, poster?, meta{name,phone,title,consent,minors,note,batchId,width,height,durationS}
 *   GET  /sign/:token             what the sign page shows
 *   POST /sign/:token             multipart file (the drawn signature), meta{name,isMinor,guardian,guardianRelation,scopes,phone}
 */
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { validateParams } from "@/shared/middlewares/validate";
import { requestContextFrom } from "@/modules/core/public";
import { ok, wrap } from "../../util";
import * as D from "../../../services/library/dropLinks";
import * as SS from "../../../services/library/signSheets";
import { meta, mediaUpload, uploaded } from "./util";

const router = Router();
const Token = z.object({ token: z.string().trim().min(8).max(200) });
const lookups = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 60 });
const uploads = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 120 });
const signs = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 30 });

/** A signature is a small drawing; the limit stops anyone with a link from making the server buffer more. */
const MAX_SIGNATURE_UPLOAD = 1024 * 1024;
/** Checks the link is still good before the upload is read (the token was validated for shape just before). */
const stillLive = (check: (token: string) => Promise<void>): RequestHandler => (req, _res, next) => {
  check(req.Params.token).then(() => next(), next);
};

const DropMeta = z.object({
  name: z.string().trim().min(2, "Add your name").max(80),
  phone: z.string().trim().max(30).default(""),
  title: z.string().trim().min(1).max(200),
  consent: z.enum(["signed_forms", "verbal", "none"]).default("none"),
  minors: z.boolean().default(false),
  note: z.string().trim().max(500).default(""),
  batchId: z.uuid().nullable().default(null),
  width: z.number().nullable().default(null),
  height: z.number().nullable().default(null),
  durationS: z.number().nullable().default(null),
  takenAt: z.number().nullable().default(null),
});
const SignMeta = z.object({
  name: z.string().trim().min(2, "Add your full name").max(120),
  isMinor: z.boolean().default(false),
  guardian: z.string().trim().max(120).nullable().default(null),
  guardianRelation: z.string().trim().max(40).nullable().default(null),
  scopes: z.array(z.enum(["internal", "social", "website", "print", "press"])).min(1, "Tick at least one use").max(5),
  phone: z.string().trim().max(30).nullable().default(null),
});

router.get("/drop/:token", lookups, validateParams(Token, 410), wrap(async (req, res) => ok(res, await D.dropInfo(req.Params.token))));
router.post(
  "/drop/:token",
  uploads,
  validateParams(Token, 410),
  stillLive(D.assertDropLive),
  mediaUpload(),
  meta(DropMeta),
  wrap(async (req, res) => {
    const m = req.Body as z.infer<typeof DropMeta>;
    const f = uploaded(req);
    ok(res, await D.dropUpload(req.Params.token, f.file!, f.poster, { ...m, hints: { width: m.width, height: m.height, durationS: m.durationS }, takenAtMs: m.takenAt }, requestContextFrom(req)), 201);
  }),
);

router.get("/sign/:token", lookups, validateParams(Token, 410), wrap(async (req, res) => ok(res, await SS.signSheetInfo(req.Params.token))));
router.post(
  "/sign/:token",
  signs,
  validateParams(Token, 410),
  stillLive(SS.assertSheetLive),
  mediaUpload(MAX_SIGNATURE_UPLOAD),
  meta(SignMeta),
  wrap(async (req, res) => {
    await SS.submitSignature(req.Params.token, uploaded(req).file!, req.Body, requestContextFrom(req));
    ok(res, null, 201, "Thank you. Your consent is saved.");
  }),
);

export default router;
