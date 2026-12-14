import { Request, Response, NextFunction } from "express";
import { getUmsPermissions } from "@/shared/services/umsAccessService";
import { Router } from "express";
import * as authHandler from "./authHandler";
import {
  validateBody,
  validateFile,
  validateQuery,
} from "@/shared/middlewares/validate";
import {
  UsernameAndPasswordSchema,
  ForgotPasswordSchema,
  ResetPasswordSchema,
  OnboardSchema,
  OnboardStatusQuerySchema,
  UpdateMeSchema,
  ChangePasswordSchema,
  UploadProfilePhotoSchema,
} from "./schemas";
import { authenticate, authenticateLax } from "@/shared/middlewares/auth";
import filesUpload from "@/shared/middlewares/multipart";
import dbClient from "@/configs/db";
import {
  actorFromRequest,
  requestContextFrom,
  revokeAllSessions,
  revokeSession,
} from "@/modules/core/public";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { assertSignInAllowed, emitSecuritySignal } from "@/shared/security/signalHooks";
import {
  getAccessCookieOptions,
  getAccessCookieClearVariants,
} from "@/shared/utils/cookies";

const authRouter = Router();

// Rate limiter for sensitive auth endpoints (5 attempts per 15 minutes)
const authRateLimiter = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 5 });

authRouter.post(
  "/login",
  authRateLimiter,
  validateBody(UsernameAndPasswordSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    // YPF Pulse can pause sign-in for one account (automatic 15-minute throttle, or a disabled account).
    const who = (req.Body as { username?: string })?.username;
    try {
      assertSignInAllowed(who);
      const { response, accessToken } =
        await authHandler.loginWithUsernameAndPassword(
          req.Body,
          requestContextFrom(req),
        );

      clearAccessTokenCookies(res);
      res.cookie("access_token", accessToken, getAccessCookieOptions());
      emitSecuritySignal({ kind: "auth.login_ok", ip: req.ip, accountId: response.data?.auth?.constituentId, identifier: who, userAgent: req.get("user-agent") });

      res.status(200).json(response);
    } catch (error) {
      if ((error as { statusCode?: number; status?: number })?.statusCode === 401 || (error as { status?: number })?.status === 401) {
        emitSecuritySignal({ kind: "auth.login_failed", ip: req.ip, identifier: who, userAgent: req.get("user-agent") });
      }
      next(error);
    }
  },
);

authRouter.post(
  "/forgot-password",
  authRateLimiter,
  validateBody(ForgotPasswordSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      emitSecuritySignal({ kind: "auth.password_reset_requested", ip: req.ip, identifier: (req.Body as { email?: string })?.email });
      const response = await authHandler.forgotPassword(req.Body);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.post(
  "/reset-password",
  validateBody(ResetPasswordSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      assertSignInAllowed((req.Body as { email?: string })?.email);
      const { response, accessToken } = await authHandler.resetPassword(
        req.Body,
        requestContextFrom(req),
      );

      clearAccessTokenCookies(res);
      res.cookie("access_token", accessToken, getAccessCookieOptions());

      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.post("/logout", async (req: Request, res: Response) => {
  // req.User is set by the global authenticateLax when the cookie is valid.
  if (req.User?.sid) {
    try {
      await revokeSession(req.User.sid, "logout", actorFromRequest(req), requestContextFrom(req));
    } catch {
      // Logging out must always succeed for the client; the cookie is cleared below.
    }
  }
  const { response } = await authHandler.logout();

  clearAccessTokenCookies(res);

  res.status(200).json(response);
});

// authRouter.post(
//   "/google",
//   validateBody(AuthCodeSchema),
//   async (req: Request, res: Response, next: NextFunction) => {
//     try {
//       const { response, token } = await authHandler.loginWithGoogleAuthCode(
//         req.Body,
//       );
//       res.cookie("access_token", token, {
//         httpOnly: true,
//         secure: variables.isProduction,
//         sameSite: "lax",
//         maxAge: 3 * 24 * 60 * 60 * 1000, // 3 days
//         path: "/",
//         partitioned: true,
//       });

//       res.status(200).json(response);
//     } catch (error) {
//       next(error);
//     }
//   },
// );

authRouter.get(
  "/me",
  authenticateLax,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.User) {
        res.status(200).json({
          success: true,
          data: null,
        });
        return;
      }

      const response = await authHandler.getMe(req.User);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

// What this person may do in the UMS (computed from the API's own guards).
authRouter.get(
  "/me/access",
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const permissions = await getUmsPermissions(req.User!);
      res.status(200).json({
        success: true,
        message: "Access fetched successfully",
        data: { permissions },
      });
    } catch (error) {
      next(error);
    }
  },
);

authRouter.patch(
  "/me",
  authenticate,
  validateBody(UpdateMeSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.updateMe(req.User!, req.Body);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.post(
  "/me/profile-photo",
  authenticate,
  filesUpload.mediaUpload.single("file"),
  validateFile(UploadProfilePhotoSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.uploadProfilePhoto(
        req.User!,
        req.File,
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.post(
  "/change-password",
  authenticate,
  authRateLimiter,
  validateBody(ChangePasswordSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.changePassword(req.User!, req.Body);
      // Keep this session; sign the person out of every other one.
      await dbClient.db.transaction((tx) =>
        revokeAllSessions(tx, req.User!.constituentId, "password changed", actorFromRequest(req), {
          exceptSessionId: req.User!.sid,
          request: requestContextFrom(req),
        }),
      );
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.get(
  "/me/preferences",
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.getPreferences(req.User!);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.patch(
  "/me/preferences",
  authenticate,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.updatePreferences(req.User!, req.Body);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.get(
  "/onboard/status",
  validateQuery(OnboardStatusQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.checkOnboardStatus(req.Query.user);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

authRouter.post(
  "/onboard",
  validateBody(OnboardSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await authHandler.onboard(req.Body);
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

export default authRouter;

function clearAccessTokenCookies(res: Response) {
  for (const options of getAccessCookieClearVariants()) {
    res.clearCookie("access_token", options);
  }
}
