/**
 * /api/v1/hr grow and engage (People release 5, mounted from ./index.ts).
 * Two-step sign-in; who may do what is decided in the services.
 *
 *   Performance  GET /goals ?scope | POST /goals | POST /goals/:id/progress
 *                GET /reviews ?scope | POST /review-cycles | POST /review-cycles/:id/close
 *                POST /reviews/:id/self | manager | draft | calibrate | acknowledge
 *                GET /kudos | POST /kudos
 *                GET /pips | POST /pips | POST /pips/:id/milestones/:index | POST /pips/:id/close
 *   Learning     GET /learning | POST /courses | POST /courses/:id/assign
 *                POST /training/:id/complete | POST /training-requests | POST /training-requests/:id/decide
 *   Cases        GET /cases | POST /cases | POST /cases/:id/update (PIN) | POST /cases/:id/team (PIN)
 *                GET /case-workers | POST /cases/:id/access | POST /cases/:id/access/:requestId/decide (PIN)
 *                POST /cases/:id/access/:requestId/withdraw
 *                POST /speak-up | POST /speak-up/follow-up { code }
 *   Surveys      GET /surveys | POST /surveys | POST /surveys/:id/answer | GET /surveys/:id/results
 *   Benefits     GET /benefits | POST /benefits/:id/enrol
 *                POST /welfare | POST /welfare/:id/decide (PIN) | POST /welfare/:id/paid { reference }
 *   Insight      GET /reports | GET /board-summary
 *   Automations  GET /automations | POST /automations/:id { enabled, reason } | POST /automations/:id/run
 *   Assistant    POST /gtai { question } | GET /integrations | GET /grow-tasks (inbox)
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, getAuthState, requestContextFrom } from "@/modules/core/public";
import { viewerFor } from "../../services/records";
import * as Perf from "../../services/performance";
import * as Learn from "../../services/learning";
import * as Cases from "../../services/cases";
import * as Surveys from "../../services/surveys";
import * as Ben from "../../services/benefits";
import * as Rep from "../../services/reports";
import * as Auto from "../../services/automations";
import * as Gtai from "../../services/gtai";
import { growTasks } from "../../services/growNotes";

const growRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

const PATHS = /^\/(goals|reviews|review-cycles|kudos|pips|learning|courses|training|training-requests|cases|case-workers|speak-up|surveys|benefits|welfare|reports|board-summary|automations|gtai|integrations|grow-tasks)(\/|$)/;
growRouter.use((req, _res, next) => {
  if (!PATHS.test(req.path)) return next();
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to use YPF People", 403, "MFA_REQUIRED"));
  next();
});

const viewer = (req: Request) => viewerFor(req.User!.constituentId, req.User!.roles);
const ctx = (req: Request) => ({ actor: actorFromRequest(req), auth: getAuthState(req), request: requestContextFrom(req) });
const Id = z.object({ id: z.uuid() });
const id = (req: Request) => req.params.id as string;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const scope = (req: Request) => (req.query.scope === "all" ? "all" : req.query.scope === "team" ? "team" : "mine");
const Decide = z.object({ approve: z.boolean(), note: z.string().max(1000).default("") });
const rating = z.number().int().min(1).max(5);

/** A POST that runs a service with the viewer and context. */
const act = <T>(fn: (req: Request, v: Awaited<ReturnType<typeof viewer>>, c: ReturnType<typeof ctx>) => Promise<T>, message = "Done", status = 200) =>
  wrap(async (req, res) => ok(res, (await fn(req, await viewer(req), ctx(req))) ?? null, status, message));

// ─── Performance ────────────────────────────────────────────────────────────

growRouter.get("/goals", wrap(async (req, res) => ok(res, await Perf.goals(await viewer(req), scope(req)))));
growRouter.post(
  "/goals",
  validateBody(z.object({ id: z.uuid().optional(), employeeId: z.uuid().optional(), title: z.string().max(200), measure: z.string().max(500), due: date, supports: z.string().max(200).nullable().default(null) })),
  act((req, v, c) => Perf.saveGoal(v, req.Body, c.actor, c.request), "Saved"),
);
growRouter.post(
  "/goals/:id/progress",
  validateParams(Id, 404),
  validateBody(z.object({ progress: z.number().int().min(0).max(100), note: z.string().max(1000).default(""), status: z.enum(["ON_TRACK", "AT_RISK", "DONE"]) })),
  act((req, v, c) => Perf.updateGoal(v, id(req), req.Body.progress, req.Body.note, req.Body.status, c.actor, c.request), "Updated"),
);

growRouter.get("/reviews", wrap(async (req, res) => ok(res, await Perf.reviews(await viewer(req), scope(req)))));
growRouter.post(
  "/review-cycles",
  validateBody(z.object({ name: z.string().max(120), kind: z.enum(["ANNUAL", "MID_YEAR", "PROBATION"]), selfDue: date, managerDue: date })),
  act((req, v, c) => Perf.openCycle(v, req.Body, c.actor, c.request), "Review cycle opened", 201),
);
growRouter.post("/review-cycles/:id/close", validateParams(Id, 404), act((req, v, c) => Perf.closeCycle(v, id(req), c.actor, c.request), "Cycle closed"));
growRouter.post(
  "/reviews/:id/self",
  validateParams(Id, 404),
  validateBody(z.object({ highlights: z.string().max(4000), challenges: z.string().max(4000), rating })),
  act((req, v, c) => Perf.submitSelfReview(v, id(req), req.Body, c.actor, c.request), "Sent to your manager"),
);
growRouter.post(
  "/reviews/:id/manager",
  validateParams(Id, 404),
  validateBody(z.object({ strengths: z.string().max(4000), growth: z.string().max(4000), rating })),
  act((req, v, c) => Perf.submitManagerReview(v, id(req), req.Body, c.actor, c.request), "Sent to HR for calibration"),
);
growRouter.post("/reviews/:id/draft", validateParams(Id, 404), act((req, v) => Perf.draftReview(v, id(req)), "Draft ready"));
growRouter.post("/reviews/:id/calibrate", validateParams(Id, 404), validateBody(z.object({ rating })), act((req, v, c) => Perf.calibrate(v, id(req), req.Body.rating, c.actor, c.request), "Calibrated"));
growRouter.post("/reviews/:id/acknowledge", validateParams(Id, 404), act((req, v, c) => Perf.acknowledgeReview(v, id(req), c.actor, c.request), "Acknowledged"));

growRouter.get("/kudos", wrap(async (req, res) => ok(res, await Perf.kudos(await viewer(req)))));
growRouter.post(
  "/kudos",
  validateBody(z.object({ toId: z.uuid(), value: z.string().max(60), message: z.string().max(500) })),
  act((req, v, c) => Perf.giveKudos(v, req.Body.toId, req.Body.value, req.Body.message, c.actor, c.request), "Kudos sent", 201),
);

growRouter.get("/pips", wrap(async (req, res) => ok(res, await Perf.pips(await viewer(req)))));
growRouter.post(
  "/pips",
  validateBody(z.object({ employeeId: z.uuid(), reason: z.string().max(4000), end: date, milestones: z.array(z.object({ text: z.string().max(300), due: date })).min(1).max(12) })),
  act((req, v, c) => Perf.startPip(v, req.Body, c.actor, c.request), "Improvement plan started", 201),
);
growRouter.post(
  "/pips/:id/milestones/:index",
  validateParams(z.object({ id: z.uuid(), index: z.coerce.number().int().min(0).max(20) }), 404),
  act((req, v, c) => Perf.togglePipMilestone(v, id(req), Number(req.params.index), c.actor, c.request), "Updated"),
);
growRouter.post(
  "/pips/:id/close",
  validateParams(Id, 404),
  validateBody(z.object({ passed: z.boolean(), note: z.string().max(4000) })),
  act((req, v, c) => Perf.closePip(v, id(req), req.Body.passed, req.Body.note, c.actor, c.request), "Plan closed"),
);

// ─── Learning ───────────────────────────────────────────────────────────────

growRouter.get("/learning", wrap(async (req, res) => ok(res, await Learn.learning(await viewer(req)))));
growRouter.post(
  "/courses",
  validateBody(
    z.object({
      id: z.uuid().optional(),
      title: z.string().max(200),
      provider: z.string().max(120),
      kind: z.enum(["ONLINE", "IN_PERSON"]),
      hours: z.number().min(0).max(500),
      mandatory: z.boolean(),
      validMonths: z.number().int().nullable(),
      description: z.string().max(2000).default(""),
      link: z.string().max(500).nullable().optional(),
      content: z.string().max(50000).optional(),
      active: z.boolean().optional(),
    }),
  ),
  act((req, v, c) => Learn.saveCourse(v, req.Body, c.actor, c.request), "Course saved"),
);
growRouter.post(
  "/courses/:id/assign",
  validateParams(Id, 404),
  validateBody(z.object({ employeeIds: z.array(z.uuid()).min(1).max(500), due: date })),
  act((req, v, c) => Learn.assignTraining(v, id(req), req.Body.employeeIds, req.Body.due, c.actor, c.request), "Assigned"),
);
growRouter.post(
  "/training/:id/complete",
  validateParams(Id, 404),
  validateBody(z.object({ certificate: z.string().max(200).default("") })),
  act((req, v, c) => Learn.completeTraining(v, id(req), req.Body.certificate, c.actor, c.request), "Marked complete"),
);
growRouter.post(
  "/training-requests",
  validateBody(z.object({ title: z.string().max(200), provider: z.string().max(120), cost: z.string().max(20), reason: z.string().max(2000) })),
  act((req, v, c) => Learn.requestTraining(v, req.Body, c.actor, c.request), "Sent to the HR Manager", 201),
);
growRouter.post(
  "/training-requests/:id/decide",
  validateParams(Id, 404),
  validateBody(Decide),
  act((req, v, c) => Learn.decideTraining(v, id(req), req.Body.approve, req.Body.note, c.actor, c.request)),
);

// ─── Cases and speak up ─────────────────────────────────────────────────────

growRouter.get("/cases", wrap(async (req, res) => ok(res, await Cases.cases(await viewer(req)))));
growRouter.get("/case-workers", wrap(async (req, res) => ok(res, await Cases.caseWorkers(await viewer(req)))));
growRouter.post(
  "/cases",
  validateBody(z.object({ kind: z.enum(["DISCIPLINARY", "GRIEVANCE", "SAFEGUARDING"]), subjectEmployeeId: z.uuid().nullable(), summary: z.string().max(4000), severity: z.enum(["LOW", "MEDIUM", "HIGH"]) })),
  act((req, v, c) => Cases.openCase(v, req.Body, c.actor, c.request), "Case opened", 201),
);
growRouter.post(
  "/cases/:id/update",
  validateParams(Id, 404),
  validateBody(z.object({ status: z.enum(["OPEN", "INVESTIGATING", "HEARING", "OUTCOME", "APPEAL", "CLOSED"]), note: z.string().max(4000), private: z.boolean().default(false), outcome: z.string().max(4000).optional() })),
  act((req, v, c) => Cases.updateCase(v, id(req), req.Body, c.actor, c.auth, c.request), "Case updated"),
);
growRouter.post(
  "/cases/:id/team",
  validateParams(Id, 404),
  validateBody(z.object({ team: z.array(z.uuid()).max(10), reason: z.string().max(1000) })),
  act((req, v, c) => Cases.setCaseTeam(v, id(req), req.Body.team, req.Body.reason, c.actor, c.auth, c.request), "Case team updated"),
);
growRouter.post(
  "/cases/:id/access",
  validateParams(Id, 404),
  validateBody(z.object({ reason: z.string().max(1000) })),
  act((req, v, c) => Cases.requestCaseAccess(v, id(req), req.Body.reason, c.actor, c.request), "Access requested", 201),
);
growRouter.post(
  "/cases/:id/access/:requestId/decide",
  validateParams(z.object({ id: z.uuid(), requestId: z.string().max(80) }), 404),
  validateBody(z.object({ approve: z.boolean(), comment: z.string().max(1000).default("") })),
  act((req, v, c) => Cases.decideCaseAccess(v, id(req), req.params.requestId as string, req.Body.approve, req.Body.comment, c.actor, c.auth, c.request)),
);
growRouter.post(
  "/cases/:id/access/:requestId/withdraw",
  validateParams(z.object({ id: z.uuid(), requestId: z.string().max(80) }), 404),
  act((req, v, c) => Cases.withdrawCaseAccess(v, id(req), req.params.requestId as string, c.actor, c.request), "Access withdrawn"),
);
growRouter.post(
  "/speak-up",
  validateBody(z.object({ kind: z.enum(["GRIEVANCE", "SAFEGUARDING"]), summary: z.string().max(6000), anonymous: z.boolean(), about: z.string().max(200).default("") })),
  act((req, v, c) => Cases.speakUp(v, req.Body, c.actor, c.request), "Received", 201),
);
growRouter.post("/speak-up/follow-up", validateBody(z.object({ code: z.string().max(40) })), act((req, v) => Cases.followUp(v, req.Body.code), "Found"));

// ─── Surveys ────────────────────────────────────────────────────────────────

growRouter.get("/surveys", wrap(async (req, res) => ok(res, await Surveys.surveys(await viewer(req)))));
growRouter.post(
  "/surveys",
  validateBody(z.object({ title: z.string().max(200), intro: z.string().max(2000).default(""), questions: z.array(z.object({ text: z.string().max(300), kind: z.enum(["SCALE", "ENPS", "TEXT"]) })).min(1).max(30), closes: date, opens: date.optional() })),
  act((req, v, c) => Surveys.createSurvey(v, req.Body, c.actor, c.request), "Survey created", 201),
);
growRouter.post(
  "/surveys/:id/answer",
  validateParams(Id, 404),
  validateBody(z.object({ answers: z.record(z.string().max(20), z.union([z.number(), z.string().max(2000)])) })),
  act((req, v) => Surveys.answerSurvey(v, id(req), req.Body.answers), "Thank you"),
);
growRouter.get("/surveys/:id/results", validateParams(Id, 404), wrap(async (req, res) => ok(res, await Surveys.surveyResults(await viewer(req), id(req)))));

// ─── Benefits and welfare ───────────────────────────────────────────────────

growRouter.get("/benefits", wrap(async (req, res) => ok(res, await Ben.benefits(await viewer(req)))));
growRouter.post(
  "/benefits/:id/enrol",
  validateParams(Id, 404),
  validateBody(z.object({ dependants: z.array(z.object({ name: z.string().max(120), relation: z.string().max(20), dob: date })).max(10).default([]) })),
  act((req, v, c) => Ben.enrol(v, id(req), req.Body.dependants, c.actor, c.request), "Saved"),
);
growRouter.post(
  "/welfare",
  validateBody(z.object({ kind: z.enum(["BEREAVEMENT", "WEDDING", "CHILDBIRTH", "HOSPITAL"]), note: z.string().max(500) })),
  act((req, v, c) => Ben.requestWelfare(v, req.Body.kind, req.Body.note, c.actor, c.request), "Sent to the HR Manager", 201),
);
growRouter.post(
  "/welfare/:id/decide",
  validateParams(Id, 404),
  validateBody(Decide),
  act((req, v, c) => Ben.decideWelfare(v, id(req), req.Body.approve, req.Body.note, c.actor, c.auth, c.request)),
);
growRouter.post(
  "/welfare/:id/paid",
  validateParams(Id, 404),
  validateBody(z.object({ reference: z.string().max(80) })),
  act((req, v, c) => Ben.recordWelfarePaid(v, id(req), req.Body.reference, c.actor, c.request), "Payment recorded"),
);

// ─── Reports and the board summary ──────────────────────────────────────────

growRouter.get("/reports", wrap(async (req, res) => ok(res, await Rep.reports(await viewer(req)))));
growRouter.get("/board-summary", wrap(async (req, res) => ok(res, await Rep.boardSummary(await viewer(req)))));

// ─── Automations ────────────────────────────────────────────────────────────

growRouter.get("/automations", wrap(async (req, res) => ok(res, await Auto.automations(await viewer(req)))));
growRouter.post(
  "/automations/:id",
  validateParams(z.object({ id: z.string().regex(/^[a-z-]{3,40}$/) }), 404),
  validateBody(z.object({ enabled: z.boolean(), reason: z.string().max(500) })),
  act((req, v, c) => Auto.setAutomation(v, id(req), req.Body.enabled, req.Body.reason, c.actor, c.request), "Saved"),
);
growRouter.post(
  "/automations/:id/run",
  validateParams(z.object({ id: z.string().regex(/^[a-z-]{3,40}$/) }), 404),
  act((req, v, c) => Auto.runAutomation(v, id(req), c.actor, c.request), "Ran"),
);

// ─── Assistant and integrations ─────────────────────────────────────────────

growRouter.post("/gtai", validateBody(z.object({ question: z.string().min(1).max(500) })), act((req, v) => Gtai.askGtai(v, req.Body.question), "Answered"));
growRouter.get("/grow-tasks", wrap(async (req, res) => ok(res, await growTasks(await viewer(req)))));
growRouter.get("/integrations", wrap(async (req, res) => ok(res, await Gtai.integrations(await viewer(req)))));

export default growRouter;
