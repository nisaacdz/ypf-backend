/**
 * /api/v1/studio creative: brand kit, fonts, templates, designs, videos.
 *
 *   GET  /brand-kit                          the active kit
 *   PUT  /brand-kit                          { kit, reason }            comms lead, approval PIN
 *   GET  /brand-proposals                    lead: all; designers: their own
 *   POST /brand-proposals                    { kit, reason }            designers
 *   POST /brand-proposals/:id/decide         { approve, comment }       comms lead (not their own), approval PIN
 *   POST /brand-proposals/:id/withdraw
 *   GET  /fonts   POST /fonts (multipart: name, file)   GET /fonts/:id/file   DELETE /fonts/:id
 *   POST /creative-media (multipart: file)   GET /creative-media/:id        pictures and sounds embedded in designs and videos
 *   GET  /templates   POST /templates/from-design   POST /templates/from-image
 *   POST /templates/:id/publish   POST /templates/:id/retire   DELETE /templates/:id
 *   GET  /designs   POST /designs   GET|PATCH|DELETE /designs/:id   POST /designs/:id/duplicate
 *   POST /designs/:id/comments   POST /designs/:id/comments/:commentId/resolve
 *   POST /designs/:id/brand-check   POST /designs/:id/captions
 *   GET  /videos   POST /videos   GET|PATCH|DELETE /videos/:id   POST /videos/:id/duplicate
 *   GET  /video-templates   POST /video-templates   DELETE /video-templates/:id
 *   POST /videos/:id/transcribe | /silence | /highlights | /render    GET /videos/:id/transcript | /renders    (pipeline.ts)
 *   GET  /video-renders  /video-renders/:id    POST /video-renders/:id/cancel    GET /video-tools/status
 *   GET  /creative-links/:requestId          designs and videos made for a media request
 *
 * Every route needs two-step sign-in (a Studio permission) and is checked in the services.
 */
import { Router } from "express";
import { registerCreativeSources } from "../../../services/creative/sources";
import brand from "./brand";
import files from "./files";
import templates from "./templates";
import designs from "./designs";
import videos from "./videos";
import pipeline from "./pipeline";

registerCreativeSources();

const router = Router();
router.use(brand, files, templates, designs, videos, pipeline);

export default router;
