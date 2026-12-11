/**
 * The JSON body limit for /api/v1/studio. Studio saves whole designs and video edit lists (the services cap them
 * at 1 MB), so a signed-in person may send up to 2 MB. Someone who is not signed in gets the platform's small
 * default: the larger limit would otherwise be parsed before the request is ever checked for a sign-in.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import { decodeData } from "@/shared/utils/jwt";
import { AuthenticatedUserSchema } from "@/shared/validators";

const large = express.json({ limit: "2mb" });

/** Whether the request carries a sign-in token that is genuine and not expired (the session itself is checked later). */
function carriesValidToken(req: Request): boolean {
  const raw = /(?:^|;\s*)access_token=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  if (!raw) return false;
  try {
    const decoded = decodeData(decodeURIComponent(raw), AuthenticatedUserSchema);
    return !!decoded && "valid" in decoded;
  } catch {
    return false;
  }
}

export function studioJsonBody(req: Request, res: Response, next: NextFunction): void {
  if (carriesValidToken(req)) return large(req, res, next);
  next();
}
