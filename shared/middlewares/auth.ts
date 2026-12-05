import { NextFunction, Request, Response } from "express";
import { ApiError, type AuthenticatedUser } from "../types";
import { decodeData, encodeData } from "../utils/jwt";
import { AuthenticatedUserSchema } from "../validators";
import type { GuardFunction } from "@/configs/authorizer";
import * as authService from "../services/authService";
import {
  getAccessCookieClearVariants,
  getAccessCookieOptions,
} from "../utils/cookies";
import {
  attachAuthState,
  getAuthState,
  getLiveSession,
  touchSession,
  useUpApprovalPin,
  type SessionRow,
} from "@/modules/core/public";

type Resolution =
  | { user: AuthenticatedUser; error?: undefined }
  | { user?: undefined; error: ApiError };

/**
 * Validates the access-token cookie and, when the token carries a session id,
 * the server-side session (core.auth_sessions). A revoked or expired session
 * ends access everywhere. Implements the 30-minute sliding token refresh, and
 * attaches the session's assurance level for the policy engine.
 */
async function resolveRequestUser(req: Request, res: Response): Promise<Resolution> {
  const accessToken = req.cookies.access_token;
  if (!accessToken) {
    return { error: new ApiError("You are not logged in. Please log in to get access.", 401) };
  }

  const decoded = decodeData(accessToken, AuthenticatedUserSchema);
  if (!decoded || !("valid" in decoded)) {
    return { error: new ApiError("Invalid token. Please log in again.", 401) };
  }

  // exp was already checked by decodeData; drop it (and iat) from the user object.
  const { exp, iat, ...user } = decoded.valid;
  void exp;

  let session: SessionRow | null = null;
  if (user.sid) {
    session = await getLiveSession(user.sid);
    if (!session || session.constituentId !== user.constituentId) {
      clearAccessCookie(res);
      return {
        error: new ApiError("Your session has ended. Please log in again.", 401, "SESSION_ENDED"),
      };
    }
  }
  // Assurance is computed from the session as it was before this request touches it.
  attachAuthState(req, session);
  // An approval PIN covers one action: once a request that relied on it
  // succeeds, it's used up.
  const pinEnteredAt = session?.approvalPinAt;
  if (session && pinEnteredAt) {
    res.on("finish", () => {
      if (getAuthState(req).approvalUsed && res.statusCode < 400) void useUpApprovalPin(session.id, pinEnteredAt).catch(() => undefined);
    });
  }

  const tokenAge = Math.floor(Date.now() / 1000) - iat;
  const refreshThreshold = 30 * 60; // 30 minutes in seconds

  if (tokenAge > refreshThreshold) {
    try {
      const fresh = await authService.loginWithUsername(user.email);
      const refreshed: AuthenticatedUser = { ...fresh, sid: user.sid };
      res.cookie(
        "access_token",
        encodeData(refreshed, { expiresIn: "3d" }),
        getAccessCookieOptions(),
      );
      if (session) await touchSession(session, true);
      return { user: refreshed };
    } catch {
      // If refresh fails, continue with the existing valid token.
    }
  }

  if (session) void touchSession(session);
  return { user };
}

function clearAccessCookie(res: Response) {
  for (const options of getAccessCookieClearVariants()) {
    res.clearCookie("access_token", options);
  }
}

export async function authenticate(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  if (req.User) {
    return next();
  }
  try {
    const result = await resolveRequestUser(req, res);
    if (result.error) return next(result.error);
    req.User = result.user;
    return next();
  } catch (err) {
    return next(err);
  }
}

export const authenticateLax = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    if (req.User) {
      return next();
    }
    if (!req.cookies.access_token) return next(); // Lax mode: no token → continue without user
    const result = await resolveRequestUser(req, res);
    if (result.user) req.User = result.user;
    return next();
  } catch {
    return next();
  }
};

export const authorize = (guard: GuardFunction) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const hasAccess = await guard(req);

      if (hasAccess) {
        return next();
      }

      return res.status(403).json({
        success: false,
        message: "You don't have permission to access this resource",
      });
    } catch (error) {
      return next(error);
    }
  };
};
