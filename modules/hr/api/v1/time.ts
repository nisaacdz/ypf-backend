/**
 * /api/v1/hr leave, timesheets and attendance (mounted from ./index.ts).
 * Two-step sign-in; who sees what is decided in services/leave.ts and
 * services/time.ts.
 *
 *   GET  /hr/leave/setup                     leave types and public holidays
 *   GET  /hr/leave/me                        your balances and requests
 *   GET  /hr/leave/requests ?scope=team|all
 *   GET  /hr/leave/employee/:id              one person's balances and requests (them, manager, HR)
 *   GET  /hr/leave/away ?start&end           who's away (names and dates only)
 *   POST /hr/leave                           { type, start, end, reason, reliefId, hasDocument }
 *   POST /hr/leave/:id/decide                { decision, comment }
 *   POST /hr/leave/:id/cancel
 *   GET  /hr/timesheets/me | /hr/timesheets   (HR: everyone's)
 *   GET  /hr/timesheets/suggest ?weekStart
 *   POST /hr/timesheets/:id/adjust           { day, hours, reason }        (HR)
 *   POST /hr/timesheets/:id/decide           { decision, comment }         (HR)
 *   GET  /hr/programmes | /hr/programme-splits | /hr/hours-by-programme
 *   GET  /hr/attendance                      clock-ins (HR: everyone; managers: their team)
 *   POST /hr/attendance/:id/review           { accept, note }
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, getAuthState, requestContextFrom } from "@/modules/core/public";
import { viewerFor } from "../../services/records";
import * as L from "../../services/leave";
import * as T from "../../services/time";

const timeRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

const PATHS = /^\/(leave|timesheets|programmes|programme-splits|hours-by-programme|attendance\/?$|attendance\/[0-9a-f-]{36})(\/|$)/;
timeRouter.use((req, _res, next) => {
  if (!PATHS.test(req.path)) return next();
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to use YPF People", 403, "MFA_REQUIRED"));
  next();
});

const viewer = (req: Request) => viewerFor(req.User!.constituentId, req.User!.roles);
const ctx = (req: Request) => ({ actor: actorFromRequest(req), request: requestContextFrom(req) });
const Id = z.object({ id: z.uuid() });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

// ─── Leave ──────────────────────────────────────────────────────────────────

timeRouter.get("/leave/setup", wrap(async (req, res) => ok(res, L.leaveSetup(await viewer(req)))));
timeRouter.get("/leave/me", wrap(async (req, res) => ok(res, await L.myLeave(await viewer(req)))));
timeRouter.get(
  "/leave/requests",
  validateQuery(z.object({ scope: z.enum(["team", "all"]).default("team") })),
  wrap(async (req, res) => ok(res, await L.leaveRequests(await viewer(req), (req.Query as { scope: "team" | "all" }).scope))),
);
timeRouter.get(
  "/leave/employee/:id",
  validateParams(Id, 404),
  wrap(async (req, res) => ok(res, await L.employeeLeave(await viewer(req), req.params.id as string))),
);
timeRouter.get(
  "/leave/away",
  validateQuery(z.object({ start: date, end: date })),
  wrap(async (req, res) => {
    const q = req.Query as { start: string; end: string };
    ok(res, await L.whoIsAway(await viewer(req), q.start, q.end));
  }),
);
timeRouter.post(
  "/leave",
  validateBody(z.object({ type: z.string().max(20), start: date, end: date, reason: z.string().max(1000).default(""), reliefId: z.uuid().nullable().default(null), hasDocument: z.boolean().default(false) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await L.requestLeave(await viewer(req), req.Body, c.actor, c.request), 201, "Leave requested");
  }),
);
timeRouter.post(
  "/leave/:id/decide",
  validateParams(Id, 404),
  validateBody(z.object({ decision: z.enum(["APPROVE", "REJECT"]), comment: z.string().max(1000).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await L.decideLeave(await viewer(req), req.params.id as string, req.Body.decision, req.Body.comment, c.actor, c.request));
  }),
);
timeRouter.post(
  "/leave/:id/cancel",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    await L.cancelLeave(await viewer(req), req.params.id as string, c.actor, c.request);
    ok(res, null, 200, "Leave cancelled");
  }),
);

// ─── Timesheets ─────────────────────────────────────────────────────────────

timeRouter.get("/timesheets/me", wrap(async (req, res) => ok(res, await T.myTimesheets(await viewer(req)))));
timeRouter.get("/timesheets", wrap(async (req, res) => ok(res, await T.teamTimesheets(await viewer(req)))));
timeRouter.get(
  "/timesheets/suggest",
  validateQuery(z.object({ weekStart: date })),
  wrap(async (req, res) => ok(res, await T.suggestTimesheet(await viewer(req), (req.Query as { weekStart: string }).weekStart))),
);
timeRouter.post(
  "/timesheets/:id/adjust",
  validateParams(Id, 404),
  validateBody(z.object({ day: z.number().int().min(0).max(6), hours: z.number().min(0).max(16), reason: z.string().max(500) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await T.adjustTimesheetDay(await viewer(req), req.params.id as string, req.Body.day, req.Body.hours, req.Body.reason, c.actor, c.request);
    ok(res, null, 200, "Day adjusted");
  }),
);
timeRouter.post(
  "/timesheets/:id/decide",
  validateParams(Id, 404),
  validateBody(z.object({ decision: z.enum(["APPROVE", "RETURN"]), comment: z.string().max(1000).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await T.decideTimesheet(await viewer(req), req.params.id as string, req.Body.decision, req.Body.comment, c.actor, c.request);
    ok(res, null);
  }),
);
timeRouter.get("/programmes", wrap(async (req, res) => ok(res, await T.programmes(await viewer(req)))));
timeRouter.get("/programme-splits", wrap(async (req, res) => ok(res, await T.programmeSplits(await viewer(req)))));
timeRouter.get("/hours-by-programme", wrap(async (req, res) => ok(res, await T.hoursByProgramme(await viewer(req)))));

// ─── Attendance ─────────────────────────────────────────────────────────────

timeRouter.get("/attendance", wrap(async (req, res) => ok(res, await T.attendance(await viewer(req)))));
timeRouter.post(
  "/attendance/:id/review",
  validateParams(Id, 404),
  validateBody(z.object({ accept: z.boolean(), note: z.string().max(1000).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await T.reviewClock(await viewer(req), req.params.id as string, req.Body.accept, req.Body.note, c.actor, c.request);
    ok(res, null);
  }),
);

export default timeRouter;
