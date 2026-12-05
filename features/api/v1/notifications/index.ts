/**
 * /api/v1/notifications: the signed-in person's UMS notifications.
 *
 *   GET  /notifications        yours, worked out now ({ items, unread })
 *   POST /notifications/read   mark some ({ ids }) or all of them read
 *
 * Besides your own, you see what you look after: role changes to review if you
 * manage roles (and your session has passed two-step sign-in), contact form
 * messages if you're an admin, and applications if you're in HR.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import z from "zod";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody } from "@/shared/middlewares/validate";
import { ApiError } from "@/shared/types";
import { roleVisibility } from "@/modules/core/policy/visibility";
import { canAccessHr } from "@/shared/services/workspaceAccessService";
import { listNotifications, markNotificationsRead, type NotificationScope } from "@/shared/services/notificationService";

const notificationsRouter = Router();
notificationsRouter.use(authenticate);

async function scopeOf(req: Request): Promise<NotificationScope> {
  const user = req.User;
  if (!user?.constituentId) throw new ApiError("Notifications are for signed-in people", 401);
  const [roles, applications] = await Promise.all([
    // No role rights, or a session that hasn't done two-step sign-in: no reviews shown.
    roleVisibility(req).catch(() => null),
    canAccessHr(req).catch(() => false),
  ]);
  return {
    constituentId: user.constituentId,
    roles,
    contactInbox: user.profiles.includes("ADMIN"),
    applications,
    duesApprover: user.roles.includes("ADMIN.SUPER_ADMIN"),
  };
}

notificationsRouter.get("/", async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ success: true, data: await listNotifications(await scopeOf(req)) });
  } catch (err) {
    next(err);
  }
});

notificationsRouter.post(
  "/read",
  validateBody(z.object({ ids: z.array(z.string().max(200)).max(500).optional() })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await markNotificationsRead(await scopeOf(req), (req.Body as { ids?: string[] }).ids);
      res.status(200).json({ success: true, data: null });
    } catch (err) {
      next(err);
    }
  },
);

export default notificationsRouter;
