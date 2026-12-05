/**
 * /api/v1/hr: YPF People. First slice: clocking in and out from any YPF app,
 * plus the HR side (everyone's clock-ins, work sites, rules).
 *
 *   GET  /hr/clock/me                today, last two weeks, sites and rules
 *   POST /hr/clock/in                { app, site, place, photo, lat, lng, accuracy, device }
 *   POST /hr/clock/out               { photo, lat, lng, accuracy, device }
 *   GET  /hr/clock/entries           ?from&to&constituentId      (hr.attendance.read)
 *   GET  /hr/clock/entries/open      forgotten clock-outs        (hr.attendance.read)
 *   GET  /hr/clock/entries/:id/photo/:which  the selfie          (owner or hr.attendance.read)
 *   GET  /hr/attendance/sites        all sites incl. inactive     (hr.attendance.read)
 *   PUT  /hr/attendance/sites        create/update a site         (hr.attendance.manage)
 *   PATCH /hr/attendance/policy      change the rules             (hr.attendance.manage)
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import {
  actorFromRequest,
  checkPermission,
  getRequestSubject,
  requestContextFrom,
  requirePermission,
  type Actor,
} from "@/modules/core/public";
import { HrPermissions as P } from "../../policies";
import {
  CLOCK_APPS,
  clockIn,
  clockOut,
  getEntryPhoto,
  getPolicy,
  listEntries,
  listSites,
  myClock,
  openPastEntries,
  policyDto,
  saveSite,
  siteDto,
  updatePolicy,
} from "../../services/clock";
import recordsRouter from "./records";
import paperworkRouter from "./paperwork";
import timeRouter from "./time";
import hiringRouter from "./hiring";
import payrollRouter from "./payroll";
import growRouter from "./grow";

const hrRouter = Router();
hrRouter.use(authenticate);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

const userActor = (req: Request) => actorFromRequest(req) as Actor & { type: "USER" };

/**
 * Staff = anyone who works in a YPF app: holds a role in any module, or is a
 * system admin. Members who only use the UMS as members don't clock in.
 */
async function requireStaff(req: Request, _res: Response, next: NextFunction) {
  try {
    const user = req.User!;
    const isAdmin =
      user.profiles.includes("ADMIN") || user.roles.includes("ADMIN.SUPER_ADMIN") || user.roles.includes("ADMIN.REGULAR_ADMIN");
    if (isAdmin) return next();
    const subject = await getRequestSubject(req);
    const now = Date.now();
    const hasRole = subject.grants.some(
      (g) => g.validFrom.getTime() <= now && (g.validUntil === null || g.validUntil.getTime() > now),
    );
    if (!hasRole) return next(new ApiError("Clocking in is for YPF staff. Ask HR to add you.", 403, "NOT_STAFF"));
    next();
  } catch (err) {
    next(err);
  }
}

const coord = (min: number, max: number) => z.number().finite().min(min).max(max).nullable();
const ProofBody = z.object({
  photo: z.string().max(600_000).nullable().default(null),
  lat: coord(-90, 90).default(null),
  lng: coord(-180, 180).default(null),
  accuracy: z.number().finite().min(0).max(100_000).nullable().default(null),
  device: z.string().trim().max(200).default(""),
});
const ClockInBody = ProofBody.extend({
  app: z
    .string()
    .transform((s) => s.trim().toUpperCase())
    .pipe(z.enum(CLOCK_APPS)),
  site: z.enum(["OFFICE", "FIELD", "REMOTE"]),
  place: z.string().trim().max(120).default(""),
});

// ─── Me ─────────────────────────────────────────────────────────────────────

hrRouter.get(
  "/clock/me",
  requireStaff,
  wrap(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, await myClock(req.User!.constituentId));
  }),
);

hrRouter.post(
  "/clock/in",
  requireStaff,
  validateBody(ClockInBody),
  wrap(async (req, res) => {
    const b = req.Body as z.infer<typeof ClockInBody>;
    const entry = await clockIn(
      userActor(req),
      { app: b.app, workplace: b.site, place: b.place, photo: b.photo, lat: b.lat, lng: b.lng, accuracy: b.accuracy, device: b.device },
      requestContextFrom(req),
    );
    ok(res, entry, 201, "Clocked in");
  }),
);

hrRouter.post(
  "/clock/out",
  requireStaff,
  validateBody(ProofBody),
  wrap(async (req, res) => {
    const b = req.Body as z.infer<typeof ProofBody>;
    ok(res, await clockOut(userActor(req), b, requestContextFrom(req)), 200, "Clocked out");
  }),
);

// ─── HR ─────────────────────────────────────────────────────────────────────

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

hrRouter.get(
  "/clock/entries",
  requirePermission(P.ATTENDANCE_READ),
  validateQuery(z.object({ from: day, to: day, constituentId: z.uuid().optional() })),
  wrap(async (req, res) => {
    const q = req.Query as { from: string; to: string; constituentId?: string };
    if (q.from > q.to) throw new ApiError("'from' must be on or before 'to'", 400);
    ok(res, await listEntries(q));
  }),
);

hrRouter.get(
  "/clock/entries/open",
  requirePermission(P.ATTENDANCE_READ),
  wrap(async (_req, res) => ok(res, await openPastEntries())),
);

hrRouter.get(
  "/clock/entries/:id/photo/:which",
  validateParams(z.object({ id: z.uuid(), which: z.enum(["in", "out"]) }), 404),
  wrap(async (req, res) => {
    const { id, which } = req.Params as { id: string; which: "in" | "out" };
    const row = await getEntryPhoto(id, which);
    if (!row) throw new ApiError("Clock-in not found", 404);
    if (row.constituentId !== req.User!.constituentId) {
      const decision = await checkPermission(req, P.ATTENDANCE_READ);
      if (!decision.allowed) throw new ApiError("You can only see your own selfies", 403, decision.reason ?? "FORBIDDEN");
    }
    if (!row.photo || !row.type) throw new ApiError("No selfie (or it has been deleted after the keep period)", 404, "NO_PHOTO");
    res.setHeader("Content-Type", row.type);
    res.setHeader("Cache-Control", "private, no-store");
    res.status(200).send(row.photo);
  }),
);

hrRouter.get(
  "/attendance/sites",
  requirePermission(P.ATTENDANCE_READ),
  wrap(async (_req, res) => {
    const [sites, policy] = await Promise.all([listSites(true), getPolicy()]);
    ok(res, { sites: sites.map(siteDto), policy: policyDto(policy) });
  }),
);

hrRouter.put(
  "/attendance/sites",
  requirePermission(P.ATTENDANCE_MANAGE),
  validateBody(
    z.object({
      id: z.uuid().optional(),
      name: z.string().trim().min(2).max(120),
      kind: z.enum(["OFFICE", "PARTNER"]),
      lat: z.number().finite().min(-90).max(90),
      lng: z.number().finite().min(-180).max(180),
      radiusM: z.number().int().min(10).max(50_000),
      active: z.boolean().default(true),
    }),
  ),
  wrap(async (req, res) => ok(res, await saveSite(userActor(req), req.Body, requestContextFrom(req)), 200, "Work site saved")),
);

hrRouter.patch(
  "/attendance/policy",
  requirePermission(P.ATTENDANCE_MANAGE),
  validateBody(
    z
      .object({
        requirePhoto: z.boolean(),
        requireLocation: z.boolean(),
        officeRadiusM: z.number().int().min(10).max(50_000),
        maxAccuracyM: z.number().int().min(5).max(100_000),
        keepPhotosDays: z.number().int().min(1).max(365),
        lateAfter: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM"),
      })
      .partial()
      .refine((v) => Object.keys(v).length > 0, "Nothing to change"),
  ),
  wrap(async (req, res) => ok(res, await updatePolicy(userActor(req), req.Body, requestContextFrom(req)), 200, "Rules saved")),
);

// Recruitment, joiners and leavers, policies: ./hiring.ts.
hrRouter.use(hiringRouter);
// Payroll, pay items, staff loans: ./payroll.ts.
hrRouter.use(payrollRouter);
hrRouter.use(growRouter);
// Leave, timesheets, attendance review: ./time.ts.
hrRouter.use(timeRouter);
// Documents, probation, contracts, compliance, letters: ./paperwork.ts.
hrRouter.use(paperworkRouter);
// Staff records: see ./records.ts for the routes.
hrRouter.use(recordsRouter);

export default hrRouter;
