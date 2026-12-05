/**
 * /api/v1/hr recruitment, joiners and leavers, policies (mounted from ./index.ts).
 * Two-step sign-in; who may do what is decided in services/hiring.ts and
 * services/joiners.ts. The public careers routes are in ./careers.ts.
 *
 *   GET  /hr/requisitions | /hr/requisitions/:id
 *   POST /hr/requisitions                        ask to hire
 *   POST /hr/requisitions/:id/decide             { decision, comment }   (PIN)
 *   GET  /hr/requisitions/:id/draft-job          job description draft
 *   POST /hr/requisitions/:id/job                advertise it
 *   GET  /hr/jobs | /hr/jobs/:id
 *   PUT  /hr/jobs/:id/questions | POST /hr/jobs/:id/kit
 *   GET  /hr/applications/:id
 *   POST /hr/applications/:id/move | reject | interviews | offer | assessment[/answer|/score] | references[/:index] | checks/:index
 *   POST /hr/applications/move-many | reject-many
 *   POST /hr/interviews/:id/scorecard
 *   POST /hr/offers/:id/decide (PIN) | send | convert
 *   GET  /hr/talent-pool | POST /hr/talent-pool/invite | GET /hr/hiring-analytics | GET /hr/hiring-tasks
 *   GET  /hr/onboardings | /hr/offboardings
 *   POST /hr/checklists/:kind/:planId/tasks/:taskId/toggle
 *   POST /hr/employees/:id/offboarding
 *   POST /hr/offboardings/:id/finance-clearance | final-pay | revoke-access (PIN)
 *   GET  /hr/policies | /hr/policy-gaps | PUT /hr/policies | POST /hr/policies/:id/acknowledge
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, getAuthState, requestContextFrom } from "@/modules/core/public";
import { viewerFor } from "../../services/records";
import * as H from "../../services/hiring";
import * as J from "../../services/joiners";
import { STAGES } from "../../domain/hiring";

const hiringRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

const PATHS = /^\/(requisitions|jobs|applications|interviews|offers|talent-pool|hiring-analytics|hiring-tasks|onboardings|offboardings|checklists|policies|policy-gaps|employees\/[0-9a-f-]{36}\/offboarding)(\/|$)/;
hiringRouter.use((req, _res, next) => {
  if (!PATHS.test(req.path)) return next();
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to use YPF People", 403, "MFA_REQUIRED"));
  next();
});

const viewer = (req: Request) => viewerFor(req.User!.constituentId, req.User!.roles);
const ctx = (req: Request) => ({ actor: actorFromRequest(req), auth: getAuthState(req), request: requestContextFrom(req) });
const Id = z.object({ id: z.uuid() });
const id = (req: Request) => req.params.id as string;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const money = z.string().max(20);
const contract = z.enum(["PERMANENT", "FIXED", "INTERN", "NSS", "CONSULTANT"]);
const Decide = z.object({ decision: z.enum(["APPROVE", "REJECT"]), comment: z.string().max(1000).default("") });
const Criteria = z.array(z.object({ text: z.string().max(300), type: z.enum(["MUST", "NICE"]) })).max(20);

// ─── Requests to hire ───────────────────────────────────────────────────────

hiringRouter.get("/requisitions", wrap(async (req, res) => ok(res, await H.requisitions(await viewer(req)))));
hiringRouter.get("/requisitions/:id", validateParams(Id, 404), wrap(async (req, res) => ok(res, await H.requisition(await viewer(req), id(req)))));
hiringRouter.post(
  "/requisitions",
  validateBody(
    z.object({
      title: z.string().max(120),
      departmentId: z.uuid(),
      gradeId: z.uuid(),
      reason: z.enum(["NEW", "REPLACEMENT"]),
      justification: z.string().max(3000),
      startDate: date,
      contractType: contract,
      monthlyCost: money,
      funding: z.string().max(120).default(""),
    }),
  ),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.createRequisition(await viewer(req), req.Body, c.actor, c.request), 201, "Request to hire sent");
  }),
);
hiringRouter.post(
  "/requisitions/:id/decide",
  validateParams(Id, 404),
  validateBody(Decide),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.decideRequisition(await viewer(req), id(req), req.Body.decision, req.Body.comment, c.actor, c.auth, c.request));
  }),
);
hiringRouter.get("/requisitions/:id/draft-job", validateParams(Id, 404), wrap(async (req, res) => ok(res, await H.draftJob(await viewer(req), id(req)))));
hiringRouter.post(
  "/requisitions/:id/job",
  validateParams(Id, 404),
  validateBody(z.object({ summary: z.string().max(500), description: z.string().max(10000), criteria: Criteria, closeAt: date, location: z.string().max(120).default(""), internal: z.boolean().default(false) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.openJob(await viewer(req), id(req), req.Body, c.actor, c.request), 201, "Job advertised");
  }),
);

// ─── Jobs ───────────────────────────────────────────────────────────────────

hiringRouter.get("/jobs", wrap(async (req, res) => ok(res, await H.jobs(await viewer(req)))));
hiringRouter.get("/jobs/:id", validateParams(Id, 404), wrap(async (req, res) => ok(res, await H.job(await viewer(req), id(req)))));
hiringRouter.put(
  "/jobs/:id/questions",
  validateParams(Id, 404),
  validateBody(z.object({ questions: z.array(z.object({ id: z.string().max(20).default(""), text: z.string().max(300), kind: z.enum(["YESNO", "TEXT"]), knockout: z.enum(["YES", "NO"]).optional() })).max(10) })),
  wrap(async (req, res) => {
    await H.setJobQuestions(await viewer(req), id(req), req.Body.questions);
    ok(res, null, 200, "Questions saved");
  }),
);
hiringRouter.post("/jobs/:id/kit", validateParams(Id, 404), wrap(async (req, res) => ok(res, await H.generateKit(await viewer(req), id(req)))));

// ─── Applications ───────────────────────────────────────────────────────────

const Ids = z.object({ ids: z.array(z.uuid()).min(1).max(200) });
hiringRouter.post(
  "/applications/move-many",
  validateBody(Ids.extend({ stage: z.enum(STAGES) })),
  wrap(async (req, res) => {
    await H.moveMany(await viewer(req), req.Body.ids, req.Body.stage);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/reject-many",
  validateBody(Ids.extend({ reason: z.string().max(1000), template: z.string().max(200).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await H.rejectMany(await viewer(req), req.Body.ids, req.Body.reason, req.Body.template, c.actor, c.request);
    ok(res, null);
  }),
);
hiringRouter.get("/applications/:id", validateParams(Id, 404), wrap(async (req, res) => ok(res, await H.application(await viewer(req), id(req)))));
hiringRouter.post(
  "/applications/:id/move",
  validateParams(Id, 404),
  validateBody(z.object({ stage: z.enum(STAGES), note: z.string().max(500).default("") })),
  wrap(async (req, res) => {
    await H.moveApplication(await viewer(req), id(req), req.Body.stage, req.Body.note);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/:id/reject",
  validateParams(Id, 404),
  validateBody(z.object({ reason: z.string().max(1000), sendEmail: z.boolean().default(true) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await H.rejectApplication(await viewer(req), id(req), req.Body.reason, req.Body.sendEmail, c.actor, c.request);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/:id/interviews",
  validateParams(Id, 404),
  validateBody(z.object({ stage: z.enum(["SCREEN", "INTERVIEW"]), at: z.string().max(40), minutes: z.number().int().min(10).max(480), mode: z.enum(["IN_PERSON", "VIDEO"]), location: z.string().max(300).default(""), panel: z.array(z.uuid()).max(10) })),
  wrap(async (req, res) => ok(res, await H.scheduleInterview(await viewer(req), id(req), req.Body), 201, "Interview booked")),
);
hiringRouter.post(
  "/interviews/:id/scorecard",
  validateParams(Id, 404),
  validateBody(z.object({ ratings: z.array(z.object({ competency: z.string().max(300), score: z.number().int(), note: z.string().max(1000).default("") })).max(20), recommendation: z.enum(["STRONG_YES", "YES", "NO", "STRONG_NO"]), notes: z.string().max(5000) })),
  wrap(async (req, res) => {
    await H.submitScorecard(await viewer(req), id(req), req.Body);
    ok(res, null, 201, "Scorecard sent");
  }),
);
hiringRouter.post(
  "/applications/:id/offer",
  validateParams(Id, 404),
  validateBody(z.object({ basic: money, allowances: z.array(z.object({ code: z.string().max(20), amount: money })).max(10).default([]), startDate: date, contractType: contract, probationMonths: z.number().int() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.createOffer(await viewer(req), id(req), req.Body, c.actor, c.request), 201, "Offer prepared");
  }),
);
hiringRouter.post(
  "/applications/:id/assessment",
  validateParams(Id, 404),
  validateBody(z.object({ task: z.string().max(5000), due: date })),
  wrap(async (req, res) => {
    await H.sendAssessment(await viewer(req), id(req), req.Body.task, req.Body.due);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/:id/assessment/answer",
  validateParams(Id, 404),
  validateBody(z.object({ answer: z.string().max(10000) })),
  wrap(async (req, res) => {
    await H.recordAssessmentAnswer(await viewer(req), id(req), req.Body.answer);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/:id/assessment/score",
  validateParams(Id, 404),
  validateBody(z.object({ score: z.number().int() })),
  wrap(async (req, res) => {
    await H.scoreAssessment(await viewer(req), id(req), req.Body.score);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/:id/references",
  validateParams(Id, 404),
  validateBody(z.object({ name: z.string().max(120), email: z.string().max(200), relation: z.string().max(120).default("") })),
  wrap(async (req, res) => {
    await H.requestReference(await viewer(req), id(req), req.Body);
    ok(res, null);
  }),
);
const Indexed = z.object({ id: z.uuid(), index: z.coerce.number().int().min(0).max(50) });
hiringRouter.post(
  "/applications/:id/references/:index",
  validateParams(Indexed, 404),
  validateBody(z.object({ response: z.string().max(5000) })),
  wrap(async (req, res) => {
    await H.recordReference(await viewer(req), id(req), Number(req.params.index), req.Body.response);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/applications/:id/checks/:index",
  validateParams(Indexed, 404),
  wrap(async (req, res) => {
    await H.toggleCheck(await viewer(req), id(req), Number(req.params.index));
    ok(res, null);
  }),
);

// ─── Offers ─────────────────────────────────────────────────────────────────

hiringRouter.post(
  "/offers/:id/decide",
  validateParams(Id, 404),
  validateBody(Decide),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.decideOffer(await viewer(req), id(req), req.Body.decision, req.Body.comment, c.actor, c.auth, c.request));
  }),
);
hiringRouter.post(
  "/offers/:id/send",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.sendOffer(await viewer(req), id(req), c.actor, c.request), 200, "Offer sent");
  }),
);
hiringRouter.post(
  "/offers/:id/convert",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await J.convertToEmployee(await viewer(req), id(req), c.actor, c.request), 201, "Employee record and onboarding created");
  }),
);

// ─── Talent and analytics ───────────────────────────────────────────────────

hiringRouter.get("/talent-pool", wrap(async (req, res) => ok(res, await H.talentPool(await viewer(req)))));
hiringRouter.post(
  "/talent-pool/invite",
  validateBody(z.object({ emails: z.array(z.string().max(200)).min(1).max(200), jobId: z.uuid() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await H.inviteToApply(await viewer(req), req.Body.emails, req.Body.jobId, c.actor, c.request));
  }),
);
hiringRouter.get("/hiring-analytics", wrap(async (req, res) => ok(res, await H.hiringAnalytics(await viewer(req)))));
hiringRouter.get("/hiring-tasks", wrap(async (req, res) => ok(res, await H.hiringTasks(await viewer(req)))));

// ─── Joiners and leavers ────────────────────────────────────────────────────

hiringRouter.get("/onboardings", wrap(async (req, res) => ok(res, await J.onboardings(await viewer(req)))));
hiringRouter.get("/offboardings", wrap(async (req, res) => ok(res, await J.offboardings(await viewer(req)))));
hiringRouter.post(
  "/checklists/:kind/:planId/tasks/:taskId/toggle",
  validateParams(z.object({ kind: z.enum(["on", "off"]), planId: z.uuid(), taskId: z.string().max(10) }), 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    await J.toggleTask(await viewer(req), req.params.kind as "on" | "off", req.params.planId as string, req.params.taskId as string, c.actor, c.request);
    ok(res, null);
  }),
);
hiringRouter.post(
  "/employees/:id/offboarding",
  validateParams(Id, 404),
  validateBody(z.object({ type: z.enum(["RESIGNATION", "END_OF_CONTRACT", "TERMINATION"]), noticeDate: date, lastDay: date, reason: z.string().max(2000).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await J.startOffboarding(await viewer(req), id(req), req.Body, c.actor, c.request), 201, "Exit started");
  }),
);
hiringRouter.post(
  "/offboardings/:id/finance-clearance",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await J.financeClearance(await viewer(req), id(req), c.actor, c.request));
  }),
);
hiringRouter.post(
  "/offboardings/:id/final-pay",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await J.calculateFinalPay(await viewer(req), id(req), c.actor, c.request));
  }),
);
hiringRouter.post(
  "/offboardings/:id/revoke-access",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await J.revokeAccess(await viewer(req), id(req), c.actor, c.auth, c.request), 200, "Access removed");
  }),
);

// ─── Policies ───────────────────────────────────────────────────────────────

hiringRouter.get("/policies", wrap(async (req, res) => ok(res, await J.policies(await viewer(req)))));
hiringRouter.get("/policy-gaps", wrap(async (req, res) => ok(res, await J.policyGaps(await viewer(req)))));
hiringRouter.put(
  "/policies",
  validateBody(z.object({ id: z.uuid().optional(), title: z.string().max(200), version: z.string().max(20), summary: z.string().max(1000), body: z.string().max(50000), mandatory: z.boolean() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await J.savePolicy(await viewer(req), req.Body, c.actor, c.request), 200, "Policy published");
  }),
);
hiringRouter.post(
  "/policies/:id/acknowledge",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    await J.acknowledge(await viewer(req), id(req), c.actor, c.request);
    ok(res, null, 200, "Thank you");
  }),
);

export default hiringRouter;
