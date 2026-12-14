/** Shared bits of the exposure routers. */
import type { Request } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { checkPermission } from "@/modules/core/public";
import { PulsePermissions as P } from "../../../policies";
import type { Caller, Viewer } from "../../../services/exposure/common";
import { callerOf } from "../../util";

export const IdParams = z.object({ id: z.uuid("That isn't a valid id") });
export const uuid = z.uuid("Choose from the list");

export function caller(req: Request): Caller {
  const c = callerOf(req);
  return { actor: c.actor, request: c.request };
}

/** What the signed-in person may see and do on findings (engineers: their own; analysts and the lead: everything). */
export async function viewerOf(req: Request): Promise<Viewer> {
  if (!req.User) throw new ApiError("You are not logged in.", 401);
  const [all, manage] = await Promise.all([checkPermission(req, P.FINDINGS_READ_ALL), checkPermission(req, P.FINDINGS_FALSE_POSITIVE)]);
  return { constituentId: req.User.constituentId, all: all.allowed, manage: manage.allowed };
}
