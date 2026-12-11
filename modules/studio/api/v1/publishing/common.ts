/** What the publishing routes share. */
import type { NextFunction, Request, Response } from "express";
import { callerOf } from "../../../services/publishing/access";

export { StudioPermissions as P } from "../../../policies";

/** Checks the permission before the body is read, so someone without it is refused as that and never told what a valid request looks like. */
export const holds = (permission: string) => async (req: Request, _res: Response, next: NextFunction) => {
  try {
    (await callerOf(req)).need(permission);
    next();
  } catch (e) {
    next(e);
  }
};
