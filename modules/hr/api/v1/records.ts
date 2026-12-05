/**
 * /api/v1/hr staff records (mounted from ./index.ts). Every route needs a
 * session that passed two-step sign-in; who sees what is decided in
 * services/records.ts from the person's People roles.
 *
 *   GET   /hr/whoami                      { employeeId, reports, can: {...} }
 *   GET   /hr/me                          your own record (or null)
 *   PATCH /hr/me/contact                  { phone, emergencyName, emergencyRelation, emergencyPhone }
 *   POST  /hr/me/bank-change              { kind, provider, number, accountName }          (PIN)
 *   GET   /hr/directory                   names and titles for pickers
 *   GET   /hr/employees                   staff list (restricted fields per viewer)
 *   GET   /hr/employees/:id               one record, with job history
 *   POST  /hr/employees                   add someone (HR; PIN when setting pay)
 *   POST  /hr/employees/import        { rows, commit }: check a staff list; add all of it (HR; PIN with pay)
 *   PATCH /hr/employees/:id               change a record (HR)
 *   PUT   /hr/employees/:id/programme-split
 *   GET   /hr/departments | PUT /hr/departments
 *   GET   /hr/grades      | PUT /hr/grades                                                  (PIN)
 *   GET   /hr/positions   | PUT /hr/positions
 *   GET   /hr/job-changes ?status          | POST /hr/job-changes
 *   POST  /hr/job-changes/:id/decide      { decision, comment }                             (PIN)
 *   GET   /hr/bank-changes                 (HR)
 *   POST  /hr/bank-changes/:id/decide     { decision, note }                                (PIN)
 *   GET   /hr/settings    | PATCH /hr/settings/:section  { patch, reason }                  (PIN)
 *   GET   /hr/audit                        People audit log (HR Manager, auditor)
 *   GET   /hr/notifications | POST /hr/notifications/read  { ids? }
 *   GET   /hr/pending                      counts waiting for this person
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom } from "@/modules/core/public";
import { getAuthState } from "@/modules/core/identity/sessions";
import * as R from "../../services/records";
import { listPeopleNotifications, markPeopleNotificationsRead } from "../../services/notifications";

const recordsRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

recordsRouter.use((req, _res, next) => {
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to use YPF People", 403, "MFA_REQUIRED"));
  next();
});

const viewer = (req: Request) => R.viewerFor(req.User!.constituentId, req.User!.roles);
const ctx = (req: Request) => ({ actor: actorFromRequest(req), auth: getAuthState(req), request: requestContextFrom(req) });

const Id = z.object({ id: z.uuid() });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const amount = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, "Amounts are like 2500.00");
const Split = z.array(z.object({ projectId: z.string().nullable(), pct: z.number().int().min(1).max(100) })).min(1).max(10);
const Personal = z.object({ dob: z.string(), ghanaCard: z.string(), ssnitNo: z.string().nullable(), tin: z.string().nullable() }).partial();
const Emergency = z.object({ name: z.string().max(120), relation: z.string().max(60), phone: z.string().max(20) });
const Pay = z.object({ basic: amount, allowances: z.array(z.object({ code: z.string(), amount })).max(20).default([]) });
const Decide = z.object({ decision: z.enum(["APPROVE", "REJECT"]) });

recordsRouter.get(
  "/whoami",
  wrap(async (req, res) => {
    const v = await viewer(req);
    const { constituentId: _c, employeeId: _e, ...can } = v;
    ok(res, { ...(await R.whoAmI(v)), can });
  }),
);

recordsRouter.get("/me", wrap(async (req, res) => ok(res, await R.me(await viewer(req)))));

recordsRouter.patch(
  "/me/contact",
  validateBody(z.object({ phone: z.string().max(20), emergencyName: z.string().max(120), emergencyRelation: z.string().max(60), emergencyPhone: z.string().max(20) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await R.updateMyContact(await viewer(req), req.Body, c.actor, c.request);
    ok(res, null, 200, "Contact details saved");
  }),
);

recordsRouter.post(
  "/me/bank-change",
  validateBody(z.object({ kind: z.enum(["BANK", "MOMO"]), provider: z.string().max(80), number: z.string().max(30), accountName: z.string().max(120) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.requestBankChange(await viewer(req), req.Body, c.actor, c.auth, c.request), 201, "Sent to HR to check");
  }),
);

recordsRouter.get("/directory", wrap(async (req, res) => ok(res, await R.directory(await viewer(req)))));
recordsRouter.get("/employees", wrap(async (req, res) => ok(res, await R.listEmployees(await viewer(req)))));

recordsRouter.get(
  "/employees/:id",
  validateParams(Id),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.getEmployee(await viewer(req), req.params.id as string, c.actor, c.request));
  }),
);

const EmployeeBody = z.object({
  name: z.string().max(120),
  title: z.string().max(120),
  email: z.string().max(200),
  phone: z.string().max(20).optional(),
  location: z.string().max(80).optional(),
  departmentId: z.uuid(),
  positionId: z.uuid().nullable().optional(),
  managerId: z.uuid().nullable().optional(),
  status: z.enum(["PRE_HIRE", "ACTIVE", "ON_LEAVE", "NOTICE"]).optional(),
  contractType: z.enum(["PERMANENT", "FIXED", "INTERN", "NSS", "CONSULTANT"]),
  hireDate: date,
  contractEnd: date.nullable().optional(),
  probationEnd: date.nullable().optional(),
  payGroup: z.enum(["STAFF", "INTERN_NSS"]).optional(),
  emergencyContact: Emergency.optional(),
  personal: Personal.optional(),
  pay: Pay.optional(),
});

recordsRouter.post(
  "/employees",
  validateBody(EmployeeBody),
  wrap(async (req, res) => {
    const c = ctx(req);
    const r = await R.createEmployee(await viewer(req), req.Body, c.actor, c.auth, c.request);
    ok(res, r, 201, r.linkedLogin ? "Added and linked to their YPF login" : "Added. Their login links when they sign up with this email.");
  }),
);

const cell = (max: number) => z.string().max(max).optional();
recordsRouter.post(
  "/employees/import",
  validateBody(
    z.object({
      commit: z.boolean().default(false),
      rows: z
        .array(
          z.object({
            name: z.string().max(120),
            title: z.string().max(120),
            email: z.string().max(200),
            phone: cell(20),
            department: z.string().max(120),
            position: cell(120),
            managerEmail: cell(200),
            contract: z.string().max(40),
            startDate: z.string().max(20),
            contractEnd: cell(20),
            probationEnd: cell(20),
            location: cell(80),
            dob: cell(20),
            ghanaCard: cell(20),
            ssnitNo: cell(30),
            tin: cell(30),
            basic: cell(20),
          }),
        )
        .min(1)
        .max(500),
    }),
  ),
  wrap(async (req, res) => {
    const c = ctx(req);
    const r = await R.importEmployees(await viewer(req), req.Body.rows, req.Body.commit, c.actor, c.auth, c.request);
    ok(res, r, 200, r.created ? `${r.created} people added` : undefined);
  }),
);

recordsRouter.patch(
  "/employees/:id",
  validateParams(Id),
  validateBody(EmployeeBody.omit({ pay: true, title: true, contractEnd: true }).partial().extend({ status: z.enum(["PRE_HIRE", "ACTIVE", "ON_LEAVE", "NOTICE"]).optional() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.updateEmployee(await viewer(req), req.params.id as string, req.Body, c.actor, c.request), 200, "Record saved");
  }),
);

recordsRouter.put(
  "/employees/:id/programme-split",
  validateParams(Id),
  validateBody(z.object({ split: Split.nullable() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await R.setProgrammeSplit(await viewer(req), req.params.id as string, req.Body.split, c.actor, c.request);
    ok(res, null, 200, "Programme split saved");
  }),
);

recordsRouter.get("/departments", wrap(async (req, res) => ok(res, await R.listDepartments(await viewer(req)))));
recordsRouter.put(
  "/departments",
  validateBody(z.object({ id: z.uuid().optional(), name: z.string().max(120), headEmployeeId: z.uuid().nullable().optional() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.saveDepartment(await viewer(req), req.Body, c.actor, c.request), 200, "Department saved");
  }),
);

recordsRouter.get("/grades", wrap(async (req, res) => ok(res, await R.listGrades(await viewer(req)))));
recordsRouter.put(
  "/grades",
  validateBody(z.object({ id: z.uuid().optional(), code: z.string().max(10), name: z.string().max(80), min: amount, mid: amount, max: amount })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.saveGrade(await viewer(req), req.Body, c.actor, c.auth, c.request), 200, "Grade saved");
  }),
);

recordsRouter.get("/positions", wrap(async (req, res) => ok(res, await R.listPositions(await viewer(req)))));
recordsRouter.put(
  "/positions",
  validateBody(
    z.object({
      id: z.uuid().optional(),
      title: z.string().max(120),
      departmentId: z.uuid(),
      gradeId: z.uuid(),
      reportsToPositionId: z.uuid().nullable().optional(),
      status: z.enum(["FILLED", "VACANT", "FROZEN"]).optional(),
      funding: Split.optional(),
    }),
  ),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.savePosition(await viewer(req), req.Body, c.actor, c.request), 200, "Position saved");
  }),
);

recordsRouter.get(
  "/job-changes",
  validateQuery(z.object({ status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional() })),
  wrap(async (req, res) => ok(res, await R.listJobChanges(await viewer(req), (req.Query as { status?: "PENDING" | "APPROVED" | "REJECTED" }).status))),
);

recordsRouter.post(
  "/job-changes",
  validateBody(
    z.object({
      employeeId: z.uuid(),
      type: z.enum(["PROMOTION", "PAY_CHANGE", "TRANSFER", "CONTRACT_RENEWAL"]),
      title: z.string().max(120).optional(),
      gradeId: z.uuid().optional(),
      basic: amount.optional(),
      contractEnd: date.optional(),
      effectiveDate: date,
      reason: z.string().max(1000),
    }),
  ),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.requestJobChange(await viewer(req), req.Body, c.actor, c.request), 201, "Sent to the HR Manager");
  }),
);

recordsRouter.post(
  "/job-changes/:id/decide",
  validateParams(Id),
  validateBody(Decide.extend({ comment: z.string().max(1000).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.decideJobChange(await viewer(req), req.params.id as string, req.Body.decision, req.Body.comment, c.actor, c.auth, c.request));
  }),
);

recordsRouter.get("/bank-changes", wrap(async (req, res) => ok(res, await R.listBankChanges(await viewer(req)))));
recordsRouter.post(
  "/bank-changes/:id/decide",
  validateParams(Id),
  validateBody(Decide.extend({ note: z.string().max(1000) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await R.decideBankChange(await viewer(req), req.params.id as string, req.Body.decision, req.Body.note, c.actor, c.auth, c.request));
  }),
);

recordsRouter.get(
  "/settings",
  wrap(async (req, res) => {
    const v = await viewer(req);
    if (!v.staff) throw new ApiError("YPF People is for YPF staff", 403, "NOT_STAFF");
    ok(res, await R.getSettings());
  }),
);

recordsRouter.patch(
  "/settings/:section",
  validateParams(z.object({ section: z.enum(["organisation", "approvals", "security", "gtai", "attendance"]) })),
  validateBody(z.object({ patch: z.record(z.string(), z.unknown()), reason: z.string().max(500) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await R.updateSettings(await viewer(req), req.params.section as R.PeopleSettingsSection, req.Body.patch, req.Body.reason, c.actor, c.auth, c.request);
    ok(res, await R.getSettings(), 200, "Settings saved");
  }),
);

recordsRouter.get("/audit", wrap(async (req, res) => ok(res, await R.hrAuditLog(await viewer(req)))));

recordsRouter.get("/notifications", wrap(async (req, res) => ok(res, await listPeopleNotifications(await viewer(req)))));
recordsRouter.post(
  "/notifications/read",
  validateBody(z.object({ ids: z.array(z.string().max(120)).max(500).optional() })),
  wrap(async (req, res) => {
    await markPeopleNotificationsRead(await viewer(req), req.Body.ids);
    ok(res, null);
  }),
);

recordsRouter.get("/pending", wrap(async (req, res) => ok(res, await R.pendingCounts(await viewer(req)))));

export default recordsRouter;
