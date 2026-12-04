/**
 * /api/v1/core: platform-core admin surface (role assignments, audit log).
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { and, desc, eq, ilike, inArray, isNull, like, lt, or, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom } from "../../actor";
import { AuditEvents, RoleAssignments } from "../../db/schema";
import { verifyAuditChain } from "../../audit/auditLog";
import { idempotent } from "../../idempotency/middleware";
import { assignRole, revokeRole } from "../../policy/assignments";
import {
  cancelRoleRequest,
  createRoleRequest,
  decideRoleRequest,
  listRoleRequests,
  requestableModules,
} from "../../policy/roleRequests";
import { CorePermissions } from "../../policy/corePolicies";
import { getRequestSubject, requirePermission } from "../../policy/middleware";
import { evaluate } from "../../policy/engine";
import { getAuthState } from "../../identity/sessions";
import { listPermissions, listRoles, requiredAal, SCOPE_TYPES, stepUpSeconds } from "../../policy/registry";
import identityRouter from "./identity";
import workflowsRouter from "./workflows";
import aiRouter from "./ai";
import meRouter from "./me";

const coreRouter = Router();
coreRouter.use(authenticate);
coreRouter.use(identityRouter);
coreRouter.use(workflowsRouter);
coreRouter.use(aiRouter);
coreRouter.use(meRouter);

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

// ─── Roles ──────────────────────────────────────────────────────────────────

/** Every module that has roles, except core (whose roles are granted directly). */
const appModules = () => [...new Set(listRoles().map((r) => r.module))].filter((m) => m !== "core");

const DENIED: Record<string, string> = {
  MFA_REQUIRED: "This needs two-step sign-in. Verify with your authenticator app to continue.",
  STEP_UP_REQUIRED: "For your security, confirm it's you with your authenticator app to continue.",
};

/**
 * Whose roles the caller may see: everything (core.roles.read), or only the
 * apps they may ask changes for (`<module>.roles.request`). Session assurance
 * is enforced exactly as requirePermission does.
 */
async function roleVisibility(req: Request): Promise<{ all: true } | { all: false; modules: string[] }> {
  const subject = await getRequestSubject(req);
  const auth = getAuthState(req);
  const reasons: string[] = [];
  const read = evaluate(subject, CorePermissions.ROLES_READ, { auth });
  if (read.allowed) return { all: true };
  if (read.reason) reasons.push(read.reason);
  const modules: string[] = [];
  for (const m of requestableModules(subject, appModules())) {
    const d = evaluate(subject, `${m}.roles.request`, { auth });
    if (d.allowed) modules.push(m);
    else if (d.reason) reasons.push(d.reason);
  }
  if (modules.length > 0) return { all: false, modules };
  const assurance = reasons.find((r) => r in DENIED);
  if (assurance) throw new ApiError(DENIED[assurance], 403, assurance);
  throw new ApiError("You don't have permission to see roles", 403, "NO_GRANT");
}

type PersonRef = { id: string; name: string; email: string | null };

/** Names for the people on role rows, so admin screens don't show bare ids. */
async function peopleById(ids: (string | null | undefined)[]): Promise<Map<string, PersonRef>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map();
  const rows = await dbClient.db
    .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName, email: Constituents.email, orgEmail: Constituents.orgEmail })
    .from(Constituents)
    .where(inArray(Constituents.id, unique));
  return new Map(rows.map((r) => [r.id, { id: r.id, name: `${r.preferredName || r.firstName} ${r.lastName}`.trim(), email: r.orgEmail ?? r.email }]));
}

/**
 * Find a person to grant a role to, by name or email. Only for people who
 * manage roles (the same visibility as the role lists), and names and emails
 * only.
 */
coreRouter.get(
  "/people/search",
  validateQuery(z.object({ q: z.string().trim().min(2).max(80) })),
  wrap(async (req, res) => {
    await roleVisibility(req);
    const q = `%${(req.Query as { q: string }).q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const rows = await dbClient.db
      .select({ id: Constituents.id })
      .from(Constituents)
      .where(or(ilike(Constituents.firstName, q), ilike(Constituents.lastName, q), ilike(Constituents.preferredName, q), ilike(Constituents.email, q), ilike(Constituents.orgEmail, q)))
      .limit(10);
    const people = await peopleById(rows.map((r) => r.id));
    ok(res, rows.map((r) => people.get(r.id)).filter(Boolean));
  }),
);

coreRouter.get(
  "/roles/catalog",
  wrap(async (req, res) => {
    // Security admins see the whole catalogue; an app's lead or access admin
    // sees only the roles they may ask for.
    const vis = await roleVisibility(req);
    const visible = (module: string) => vis.all || vis.modules.includes(module);
    ok(res, {
      roles: listRoles().filter((r) => visible(r.module)),
      permissions: listPermissions()
        .filter((p) => visible(p.module))
        .map((p) => ({
          key: p.key,
          module: p.module,
          description: p.description,
          minAal: requiredAal(p),
          stepUpSeconds: stepUpSeconds(p),
          ruleCount: p.rules?.length ?? 0,
        })),
      scopeTypes: SCOPE_TYPES,
    });
  }),
);

coreRouter.get(
  "/roles/me",
  wrap(async (req, res) => {
    const subject = await getRequestSubject(req);
    ok(res, subject.grants);
  }),
);

coreRouter.get(
  "/roles/assignments",
  validateQuery(
    z.object({
      constituentId: z.uuid().optional(),
      role: z.string().max(80).optional(),
      module: z.string().regex(/^[a-z][a-z0-9]*$/).max(40).optional(),
      includeRevoked: z.enum(["true", "false"]).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const q = req.Query as { constituentId?: string; role?: string; module?: string; includeRevoked?: string };
    const filters: SQL[] = [];
    // Security admins see every assignment. An app's lead or access admin
    // (holder of `<module>.roles.request`) sees only that app's roles.
    const vis = await roleVisibility(req);
    if (!vis.all) {
      const module = q.module ?? (q.role ? q.role.split(".")[0] : undefined);
      if (!module || !vis.modules.includes(module)) {
        throw new ApiError("You can only see the roles of the apps you manage. Pass ?module=", 403);
      }
      filters.push(like(RoleAssignments.role, `${module}.%`));
    } else if (q.module) {
      filters.push(like(RoleAssignments.role, `${q.module}.%`));
    }
    if (q.constituentId) filters.push(eq(RoleAssignments.constituentId, q.constituentId));
    if (q.role) filters.push(eq(RoleAssignments.role, q.role));
    if (q.includeRevoked !== "true") filters.push(isNull(RoleAssignments.revokedAt));
    const rows = await dbClient.db
      .select()
      .from(RoleAssignments)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(RoleAssignments.createdAt))
      .limit(500);
    const people = await peopleById(rows.flatMap((r) => [r.constituentId, r.grantedBy, r.revokedBy]));
    ok(
      res,
      rows.map((r) => ({
        ...r,
        person: people.get(r.constituentId) ?? null,
        grantedByName: r.grantedBy ? (people.get(r.grantedBy)?.name ?? null) : null,
        revokedByName: r.revokedBy ? (people.get(r.revokedBy)?.name ?? null) : null,
      })),
    );
  }),
);

const AssignBody = z.object({
  constituentId: z.uuid(),
  role: z.string().min(3).max(80),
  scope: z
    .object({ type: z.enum(SCOPE_TYPES), id: z.uuid().nullish() })
    .optional(),
  attributes: z.record(z.string(), z.unknown()).optional(),
  validUntil: z.coerce.date().nullish(),
  reason: z.string().trim().max(500).optional(),
  sodOverrideReason: z.string().trim().max(500).optional(),
});

coreRouter.post(
  "/roles/assignments",
  requirePermission(CorePermissions.ROLES_ASSIGN),
  idempotent(),
  validateBody(AssignBody),
  wrap(async (req, res) => {
    const body = req.Body as z.infer<typeof AssignBody>;
    const row = await assignRole(
      {
        constituentId: body.constituentId,
        role: body.role,
        scope: body.scope ? { type: body.scope.type, id: body.scope.id ?? null } : undefined,
        attributes: body.attributes,
        validUntil: body.validUntil ?? null,
        reason: body.reason,
        sodOverrideReason: body.sodOverrideReason,
      },
      actorFromRequest(req),
      requestContextFrom(req),
    );
    ok(res, row, 201, "Role granted");
  }),
);

coreRouter.post(
  "/roles/assignments/:id/revoke",
  requirePermission(CorePermissions.ROLES_ASSIGN),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(3).max(500) })),
  wrap(async (req, res) => {
    const row = await revokeRole(
      (req.Params as { id: string }).id,
      (req.Body as { reason: string }).reason,
      actorFromRequest(req),
      requestContextFrom(req),
    );
    ok(res, row, 200, "Role revoked");
  }),
);

// ─── Role-change requests (app lead asks, UMS super admin approves) ─────────

coreRouter.get(
  "/roles/requests",
  validateQuery(
    z.object({
      status: z.enum(["PENDING", "APPROVED", "DECLINED", "CANCELLED"]).optional(),
      module: z.string().regex(/^[a-z][a-z0-9]*$/).max(40).optional(),
      constituentId: z.uuid().optional(),
    }),
  ),
  wrap(async (req, res) => {
    const q = req.Query as { status?: "PENDING" | "APPROVED" | "DECLINED" | "CANCELLED"; module?: string; constituentId?: string };
    const vis = await roleVisibility(req);
    const rows = await listRoleRequests(q, vis.all ? null : vis.modules);
    const people = await peopleById(rows.flatMap((r) => [r.constituentId, r.requestedBy, r.decidedBy]));
    ok(
      res,
      rows.map((r) => ({
        ...r,
        person: people.get(r.constituentId) ?? null,
        requestedByName: people.get(r.requestedBy)?.name ?? null,
        decidedByName: r.decidedBy ? (people.get(r.decidedBy)?.name ?? null) : null,
      })),
    );
  }),
);

/** What the caller may do with role requests, so screens can show the right buttons. */
coreRouter.get(
  "/roles/requests/abilities",
  wrap(async (req, res) => {
    // Holding the permission is what matters here; the action itself still
    // checks two-step sign-in and the approval PIN when it runs.
    const subject = await getRequestSubject(req);
    ok(res, {
      requestableModules: requestableModules(subject, appModules()),
      canApprove: evaluate(subject, CorePermissions.ROLES_APPROVE).allowed,
      canAssignDirectly: evaluate(subject, CorePermissions.ROLES_ASSIGN).allowed,
      canReadAll: evaluate(subject, CorePermissions.ROLES_READ).allowed,
    });
  }),
);

const RequestBody = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("GRANT"),
    constituentId: z.uuid(),
    role: z.string().min(3).max(80),
    scope: z.object({ type: z.enum(SCOPE_TYPES), id: z.uuid().nullish() }).optional(),
    attributes: z.record(z.string(), z.unknown()).optional(),
    validUntil: z.coerce.date().nullish(),
    reason: z.string().trim().min(3).max(500),
  }),
  z.object({
    action: z.literal("REVOKE"),
    assignmentId: z.uuid(),
    reason: z.string().trim().min(3).max(500),
  }),
]);

coreRouter.post(
  "/roles/requests",
  idempotent(),
  validateBody(RequestBody),
  wrap(async (req, res) => {
    const body = req.Body as z.infer<typeof RequestBody>;
    const row = await createRoleRequest(
      body.action === "GRANT"
        ? {
            ...body,
            scope: body.scope ? { type: body.scope.type, id: body.scope.id ?? null } : undefined,
            validUntil: body.validUntil ?? null,
          }
        : body,
      actorFromRequest(req),
      requestContextFrom(req),
      getAuthState(req),
    );
    ok(res, row, 201, "Sent to the UMS super admin for approval");
  }),
);

coreRouter.post(
  "/roles/requests/:id/decide",
  requirePermission(CorePermissions.ROLES_APPROVE),
  validateParams(z.object({ id: z.uuid() })),
  validateBody(
    z.object({
      decision: z.enum(["APPROVE", "DECLINE"]),
      comment: z.string().trim().max(500).optional(),
      sodOverrideReason: z.string().trim().max(500).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const body = req.Body as { decision: "APPROVE" | "DECLINE"; comment?: string; sodOverrideReason?: string };
    const row = await decideRoleRequest((req.Params as { id: string }).id, body, actorFromRequest(req), requestContextFrom(req));
    ok(res, row, 200, row.status === "APPROVED" ? "Approved and applied" : "Declined");
  }),
);

coreRouter.post(
  "/roles/requests/:id/cancel",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    ok(res, await cancelRoleRequest((req.Params as { id: string }).id, actorFromRequest(req), requestContextFrom(req)), 200, "Cancelled");
  }),
);

// ─── Audit log ──────────────────────────────────────────────────────────────

coreRouter.get(
  "/audit/events",
  requirePermission(CorePermissions.AUDIT_READ),
  validateQuery(
    z.object({
      module: z.string().max(40).optional(),
      action: z.string().max(120).optional(),
      resourceType: z.string().max(80).optional(),
      resourceId: z.string().max(120).optional(),
      actorId: z.uuid().optional(),
      beforeSeq: z.coerce.number().int().positive().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }),
  ),
  wrap(async (req, res) => {
    const q = req.Query as {
      module?: string;
      action?: string;
      resourceType?: string;
      resourceId?: string;
      actorId?: string;
      beforeSeq?: number;
      limit: number;
    };
    const filters: SQL[] = [];
    if (q.module) filters.push(eq(AuditEvents.module, q.module));
    if (q.action) filters.push(eq(AuditEvents.action, q.action));
    if (q.resourceType) filters.push(eq(AuditEvents.resourceType, q.resourceType));
    if (q.resourceId) filters.push(eq(AuditEvents.resourceId, q.resourceId));
    if (q.actorId) filters.push(eq(AuditEvents.actorId, q.actorId));
    if (q.beforeSeq) filters.push(lt(AuditEvents.seq, q.beforeSeq));
    const rows = await dbClient.db
      .select()
      .from(AuditEvents)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(AuditEvents.seq))
      .limit(q.limit);
    ok(res, { events: rows, nextBeforeSeq: rows.length === q.limit ? rows[rows.length - 1].seq : null });
  }),
);

coreRouter.post(
  "/audit/verify",
  requirePermission(CorePermissions.AUDIT_VERIFY),
  validateBody(
    z.object({
      fromSeq: z.number().int().positive().default(1),
      toSeq: z.number().int().positive().nullish(),
    }),
  ),
  wrap(async (req, res) => {
    const b = req.Body as { fromSeq: number; toSeq?: number | null };
    ok(res, await verifyAuditChain(b.fromSeq, b.toSeq ?? null));
  }),
);

export default coreRouter;
