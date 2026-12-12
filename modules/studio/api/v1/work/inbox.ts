/**
 * The inbox and the home page.
 *
 *   GET  /studio/notifications          worked out from the state of things (every area registers a source)
 *   POST /studio/notifications/read     { ids? } mark some, or all, read
 *   GET  /studio/notify-prefs | PUT     "tell me when" choices
 *   GET  /studio/tasks                  what needs the signed-in person
 *   GET  /studio/audit                  the published log of Studio's changes (studio.audit.read)
 *   GET  /studio/dashboard              the home page, assembled from every area (services/dashboard.ts)
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody } from "@/shared/middlewares/validate";
import { requirePermission } from "@/modules/core/public";
import { StudioPermissions } from "../../../policies";
import { dashboard } from "../../../services/dashboard";
import { requireStaffOrThrow } from "../../../services/work/access";
import * as inbox from "../../../services/work/inbox";
import { ok, wrap } from "../../util";
import { requireAal2, viewerOf } from "./common";

const router = Router();
router.use(requireAal2);

router.get("/notifications", wrap(async (req, res) => { res.setHeader("Cache-Control", "no-store"); ok(res, await inbox.listNotifications(await viewerOf(req))); }));
router.post(
  "/notifications/read",
  validateBody(z.object({ ids: z.array(z.string().max(160)).max(500).optional() })),
  wrap(async (req, res) => {
    await inbox.markRead(await viewerOf(req), (req.Body as { ids?: string[] }).ids);
    ok(res, null);
  }),
);

const Choice = z.object({ inApp: z.boolean(), email: z.boolean() });
router.get("/notify-prefs", wrap(async (req, res) => ok(res, await inbox.getPrefs((await viewerOf(req)).constituentId))));
router.put(
  "/notify-prefs",
  validateBody(z.record(z.string().regex(/^[a-z_]{2,30}$/), Choice).refine((p) => Object.keys(p).length <= 20, "Too many settings")),
  wrap(async (req, res) => {
    await inbox.setPrefs((await viewerOf(req)).constituentId, req.Body as inbox.NotifyPrefs);
    ok(res, null, 200, "Saved");
  }),
);

router.get("/tasks", wrap(async (req, res) => ok(res, await inbox.listTasks(await viewerOf(req)))));
router.get("/audit", requirePermission(StudioPermissions.AUDIT_READ), wrap(async (_req, res) => ok(res, await inbox.studioAudit())));
router.get("/dashboard", wrap(async (req, res) => {
  const v = await viewerOf(req);
  requireStaffOrThrow(v.subject);
  ok(res, await dashboard(v));
}));

export default router;
