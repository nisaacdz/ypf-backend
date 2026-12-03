/**
 * /api/v1/core: platform-core admin surface (role assignments, audit log).
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { and, desc, eq, isNull, lt, type SQL } from "drizzle-orm";
import dbClient from "@/configs/db";
import { authenticate } from "@/shared/middlewares/auth";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import type { ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom } from "../../actor";
import { AuditEvents, RoleAssignments } from "../../db/schema";
import { verifyAuditChain } from "../../audit/auditLog";
import { idempotent } from "../../idempotency/middleware";
import { assignRole, revokeRole } from "../../policy/assignments";
import { CorePermissions } from "../../policy/corePolicies";
import { getRequestSubject, requirePermission } from "../../policy/middleware";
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

coreRouter.get(
  "/roles/catalog",
  requirePermission(CorePermissions.ROLES_READ),
  wrap(async (_req, res) =>
    ok(res, {
      roles: listRoles(),
      permissions: listPermissions().map((p) => ({
        key: p.key,
        module: p.module,
        description: p.description,
        minAal: requiredAal(p),
        stepUpSeconds: stepUpSeconds(p),
        ruleCount: p.rules?.length ?? 0,
      })),
      scopeTypes: SCOPE_TYPES,
    }),
  ),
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
  requirePermission(CorePermissions.ROLES_READ),
  validateQuery(
    z.object({
      constituentId: z.uuid().optional(),
      role: z.string().max(80).optional(),
      includeRevoked: z.enum(["true", "false"]).optional(),
    }),
  ),
  wrap(async (req, res) => {
    const q = req.Query as { constituentId?: string; role?: string; includeRevoked?: string };
    const filters: SQL[] = [];
    if (q.constituentId) filters.push(eq(RoleAssignments.constituentId, q.constituentId));
    if (q.role) filters.push(eq(RoleAssignments.role, q.role));
    if (q.includeRevoked !== "true") filters.push(isNull(RoleAssignments.revokedAt));
    const rows = await dbClient.db
      .select()
      .from(RoleAssignments)
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(RoleAssignments.createdAt))
      .limit(500);
    ok(res, rows);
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
