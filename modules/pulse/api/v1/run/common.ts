/** Shared bits of the run routers. */
import { z } from "zod";
import type { Request } from "express";
import { getRequestSubject } from "@/modules/core/public";
import { callerOf } from "../../util";
import type { Caller } from "../../../services/run/common";

export const callerFor = (req: Request): Caller => {
  const c = callerOf(req);
  return { actor: c.actor, request: c.request, constituentId: c.constituentId };
};
export const subjectOf = (req: Request) => getRequestSubject(req);
export const IdParams = z.object({ id: z.uuid() });
