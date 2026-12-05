/**
 * Shared pieces of the Finance HTTP layer: handler wrapping, the response
 * envelope, entity scoping (`?entity=GH`) and common validators.
 */
import type { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { ApiError, type ApiResponse } from "@/shared/types";
import { requirePermission, type PolicyContext } from "@/modules/core/public";
import { getEntityByCode, type EntityRow } from "../../services/setup";

type Handler = (req: Request, res: Response) => Promise<unknown>;
export const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
export const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

// ─── Entity scoping ─────────────────────────────────────────────────────────
const ENTITY = Symbol("finance.entity");
type WithEntity = Request & { [ENTITY]?: EntityRow };

export async function entityOf(req: Request): Promise<EntityRow> {
  const r = req as WithEntity;
  if (!r[ENTITY]) {
    const raw = (req.query.entity as string | undefined) ?? "GH";
    if (!/^[A-Z]{2,10}$/.test(raw)) throw new ApiError("entity must be an entity code such as GH", 400);
    r[ENTITY] = await getEntityByCode(raw);
  }
  return r[ENTITY]!;
}
export const inEntity = async (req: Request): Promise<PolicyContext> => ({ scope: { type: "entity", id: (await entityOf(req)).id } });
export const need = (permission: string) => requirePermission(permission, inEntity);

export const DateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
export const Money = z.string().regex(/^(0|[1-9]\d{0,14})(\.\d{1,4})?$/, "Amounts are decimal strings, e.g. 1250.00");
export const Uuid = z.uuid().nullish();
export const DimFields = { fundId: Uuid, projectId: Uuid, eventId: Uuid, chapterId: Uuid, committeeId: Uuid, departmentId: Uuid };
export const IdParam = z.object({ id: z.uuid() });
