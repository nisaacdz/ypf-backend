import { Router, type Response } from "express";
import { z } from "zod";
import { validateParams } from "@/shared/middlewares/validate";
import { ApiError } from "@/shared/types";
import { ok, singleFile, wrap } from "../../util";
import { callerOf } from "../../../services/creative/access";
import * as F from "../../../services/creative/fonts";

const router = Router();
const Id = z.object({ id: z.uuid() });

/** Files open only here, for a signed-in Studio user, with the type read from the bytes. */
function send(res: Response, file: { mime: string; data: Buffer; sha256: string }) {
  res.setHeader("Content-Type", file.mime);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.setHeader("ETag", `"${file.sha256}"`);
  res.send(file.data);
}

router.get("/fonts", wrap(async (req, res) => ok(res, await F.listFonts(await callerOf(req)))));

router.post("/fonts", singleFile(6 * 1024 * 1024), wrap(async (req, res) => {
  const name = z.string().trim().min(2, "Name the font").max(80).safeParse(req.body?.name);
  if (!name.success) throw new ApiError(name.error.issues[0].message, 422);
  ok(res, await F.addFont(await callerOf(req), name.data, { buffer: req.file!.buffer }), 201);
}));

router.get("/fonts/:id/file", validateParams(Id), wrap(async (req, res) => send(res, await F.openFont(await callerOf(req), (req.Params as z.infer<typeof Id>).id))));

router.delete("/fonts/:id", validateParams(Id), wrap(async (req, res) => {
  await F.deleteFont(await callerOf(req), (req.Params as z.infer<typeof Id>).id);
  ok(res, null);
}));

router.post("/creative-media", singleFile(25 * 1024 * 1024), wrap(async (req, res) => ok(res, await F.addMedia(await callerOf(req), { buffer: req.file!.buffer }), 201)));

router.get("/creative-media/:id", validateParams(Id), wrap(async (req, res) => send(res, await F.openMedia(await callerOf(req), (req.Params as z.infer<typeof Id>).id))));

export default router;
