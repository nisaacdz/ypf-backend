/**
 * /api/v1/core/mfa/* and /api/v1/core/sessions/*: two-step sign-in and
 * session management for the signed-in person, plus admin recovery tools.
 *
 * Typical client flow:
 *   1. POST /auth/login                    → session at AAL1 (response.security.mfaEnrolled)
 *   2a. enrolled:     POST /core/mfa/verify { code }                  → AAL2
 *   2b. not enrolled: POST /core/mfa/totp/enroll → show QR of otpauthUri
 *                     POST /core/mfa/totp/confirm { factorId, code }  → AAL2 + recovery codes
 *   3. A 403 with code STEP_UP_REQUIRED → POST /core/mfa/verify again, then retry.
 *   4. A 403 with code PIN_REQUIRED (apps that confirm with the approval PIN,
 *      e.g. Finance) → POST /core/pin/verify { pin }, then retry. The PIN
 *      covers that one action. No PIN yet → verify with the authenticator,
 *      then POST /core/pin { pin }.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { ApiError, type ApiResponse } from "@/shared/types";
import dbClient from "@/configs/db";
import { actorFromRequest, requestContextFrom } from "../../actor";
import { hasFreshStepUp } from "../../identity/assurance";
import {
  adminResetMfa,
  confirmTotpEnrolment,
  disableFactor,
  getMfaStatus,
  regenerateRecoveryCodes,
  startTotpEnrolment,
  verifyMfa,
} from "../../identity/mfa";
import {
  getAuthState,
  getLiveSession,
  listSessions,
  revokeAllSessions,
  revokeSession,
  setAuthState,
  type SessionRow,
} from "../../identity/sessions";
import { computeAal } from "../../identity/assurance";
import { changePin, createPin, enterPin, pinStatus, resetPin } from "../../identity/approvalPin";
import { CorePermissions } from "../../policy/corePolicies";
import { requirePermission } from "../../policy/middleware";

const identityRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) =>
  res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);

const mfaVerifyLimiter = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 30 });

/** The caller's live server-side session, or 401 (e.g. a pre-sessions token). */
async function requireSession(req: Request): Promise<SessionRow> {
  const { sessionId } = getAuthState(req);
  const session = sessionId ? await getLiveSession(sessionId) : null;
  if (!session) {
    throw new ApiError("Please log in again to manage two-step sign-in.", 401, "SESSION_REQUIRED");
  }
  return session;
}

function requireFreshStepUp(req: Request) {
  if (!hasFreshStepUp(getAuthState(req))) {
    throw new ApiError(
      "For your security, confirm it's you with your authenticator app to continue.",
      403,
      "STEP_UP_REQUIRED",
    );
  }
}

async function refreshedAuth(req: Request, sessionId: string) {
  const session = await getLiveSession(sessionId);
  const state = session
    ? { sessionId, aal: computeAal(session), mfaVerifiedAt: session.mfaVerifiedAt }
    : getAuthState(req);
  setAuthState(req, state);
  return state;
}

// ─── MFA ────────────────────────────────────────────────────────────────────

identityRouter.get(
  "/mfa/status",
  wrap(async (req, res) => {
    const status = await getMfaStatus(req.User!.constituentId);
    ok(res, { ...status, session: getAuthState(req) });
  }),
);

identityRouter.post(
  "/mfa/totp/enroll",
  validateBody(z.object({ label: z.string().trim().min(1).max(60).default("Authenticator app") })),
  wrap(async (req, res) => {
    await requireSession(req);
    const status = await getMfaStatus(req.User!.constituentId);
    // Adding another authenticator to a protected account needs a fresh check.
    if (status.enrolled) requireFreshStepUp(req);
    const result = await startTotpEnrolment(
      req.User!.constituentId,
      req.User!.email,
      (req.Body as { label: string }).label,
      requestContextFrom(req),
    );
    res.setHeader("Cache-Control", "no-store");
    ok(res, result, 201, "Scan the QR code with your authenticator app, then confirm with a code.");
  }),
);

identityRouter.post(
  "/mfa/totp/confirm",
  mfaVerifyLimiter,
  validateBody(z.object({ factorId: z.uuid(), code: z.string().trim().min(6).max(12) })),
  wrap(async (req, res) => {
    const session = await requireSession(req);
    const body = req.Body as { factorId: string; code: string };
    const result = await confirmTotpEnrolment(
      req.User!.constituentId,
      body.factorId,
      body.code,
      session,
      requestContextFrom(req),
    );
    res.setHeader("Cache-Control", "no-store");
    ok(
      res,
      { ...result, session: await refreshedAuth(req, session.id) },
      200,
      result.recoveryCodes
        ? "Two-step sign-in is on. Save your recovery codes somewhere safe; they won't be shown again."
        : "Authenticator added.",
    );
  }),
);

identityRouter.post(
  "/mfa/verify",
  mfaVerifyLimiter,
  validateBody(z.object({ code: z.string().trim().min(6).max(16) })),
  wrap(async (req, res) => {
    const session = await requireSession(req);
    const result = await verifyMfa(
      req.User!.constituentId,
      (req.Body as { code: string }).code,
      session,
      requestContextFrom(req),
    );
    ok(res, { ...result, session: await refreshedAuth(req, session.id) }, 200, "Verified");
  }),
);

identityRouter.post(
  "/mfa/recovery-codes/regenerate",
  wrap(async (req, res) => {
    await requireSession(req);
    requireFreshStepUp(req);
    const codes = await regenerateRecoveryCodes(req.User!.constituentId, requestContextFrom(req));
    res.setHeader("Cache-Control", "no-store");
    ok(res, { recoveryCodes: codes }, 200, "New recovery codes created. The old ones no longer work.");
  }),
);

identityRouter.post(
  "/mfa/factors/:id/disable",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    await requireSession(req);
    requireFreshStepUp(req);
    await disableFactor(req.User!.constituentId, (req.Params as { id: string }).id, requestContextFrom(req));
    ok(res, null, 200, "Authenticator removed");
  }),
);

identityRouter.post(
  "/mfa/admin/:constituentId/reset",
  requirePermission(CorePermissions.MFA_RESET),
  validateParams(z.object({ constituentId: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(500) })),
  wrap(async (req, res) => {
    await adminResetMfa(
      (req.Params as { constituentId: string }).constituentId,
      (req.Body as { reason: string }).reason,
      actorFromRequest(req),
      requestContextFrom(req),
    );
    ok(res, null, 200, "Two-step sign-in reset and all sessions ended for that person.");
  }),
);

// ─── Approval PIN ───────────────────────────────────────────────────────────

const pinLimiter = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 30 });
const pinBody = z.string().trim().regex(/^\d{4,6}$/, "Use 4 or 6 digits");

identityRouter.get(
  "/pin",
  wrap(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    ok(res, await pinStatus(req.User!.constituentId));
  }),
);

/** First PIN: right after confirming with the authenticator (fresh step-up). */
identityRouter.post(
  "/pin",
  pinLimiter,
  validateBody(z.object({ pin: pinBody })),
  wrap(async (req, res) => {
    await requireSession(req);
    requireFreshStepUp(req);
    ok(res, await createPin(req.User!.constituentId, (req.Body as { pin: string }).pin, requestContextFrom(req)), 201, "Approval PIN created");
  }),
);

identityRouter.post(
  "/pin/change",
  pinLimiter,
  validateBody(z.object({ current: pinBody, pin: pinBody })),
  wrap(async (req, res) => {
    await requireSession(req);
    const b = req.Body as { current: string; pin: string };
    ok(res, await changePin(req.User!.constituentId, b.current, b.pin, requestContextFrom(req)), 200, "PIN changed");
  }),
);

/** Forgotten or locked: right after confirming with the authenticator. */
identityRouter.post(
  "/pin/reset",
  pinLimiter,
  validateBody(z.object({ pin: pinBody })),
  wrap(async (req, res) => {
    await requireSession(req);
    requireFreshStepUp(req);
    ok(res, await resetPin(req.User!.constituentId, (req.Body as { pin: string }).pin, requestContextFrom(req)), 200, "PIN reset");
  }),
);

/** The PIN, entered to confirm one action; then retry that action. */
identityRouter.post(
  "/pin/verify",
  pinLimiter,
  validateBody(z.object({ pin: pinBody })),
  wrap(async (req, res) => {
    const session = await requireSession(req);
    if (computeAal(session) < 2) throw new ApiError("Verify with your authenticator app to continue.", 403, "MFA_REQUIRED");
    await enterPin(req.User!.constituentId, session.id, (req.Body as { pin: string }).pin, requestContextFrom(req));
    ok(res, null, 200, "Confirmed");
  }),
);

// ─── Sessions ───────────────────────────────────────────────────────────────

identityRouter.get(
  "/sessions",
  wrap(async (req, res) => {
    const current = getAuthState(req).sessionId;
    const rows = await listSessions(req.User!.constituentId);
    ok(
      res,
      rows.map((s) => ({
        id: s.id,
        current: s.id === current,
        createdAt: s.createdAt,
        lastSeenAt: s.lastSeenAt,
        expiresAt: s.expiresAt,
        ip: s.ip,
        userAgent: s.userAgent,
        mfaVerified: computeAal(s) === 2,
      })),
    );
  }),
);

identityRouter.post(
  "/sessions/:id/revoke",
  validateParams(z.object({ id: z.uuid() })),
  wrap(async (req, res) => {
    const id = (req.Params as { id: string }).id;
    const mine = (await listSessions(req.User!.constituentId)).some((s) => s.id === id);
    if (!mine) throw new ApiError("Session not found", 404);
    await revokeSession(id, "signed out by owner", actorFromRequest(req), requestContextFrom(req));
    ok(res, null, 200, "Signed out of that device");
  }),
);

identityRouter.post(
  "/sessions/revoke-others",
  wrap(async (req, res) => {
    const session = await requireSession(req);
    const n = await dbClient.db.transaction((tx) =>
      revokeAllSessions(tx, req.User!.constituentId, "signed out everywhere else by owner", actorFromRequest(req), {
        exceptSessionId: session.id,
        request: requestContextFrom(req),
      }),
    );
    ok(res, { revoked: n }, 200, "Signed out of every other device");
  }),
);

identityRouter.post(
  "/sessions/admin/:constituentId/revoke-all",
  requirePermission(CorePermissions.SESSIONS_REVOKE),
  validateParams(z.object({ constituentId: z.uuid() })),
  validateBody(z.object({ reason: z.string().trim().min(5).max(500) })),
  wrap(async (req, res) => {
    const n = await dbClient.db.transaction((tx) =>
      revokeAllSessions(
        tx,
        (req.Params as { constituentId: string }).constituentId,
        (req.Body as { reason: string }).reason,
        actorFromRequest(req),
        { request: requestContextFrom(req) },
      ),
    );
    ok(res, { revoked: n }, 200, "All sessions ended for that person");
  }),
);

export default identityRouter;
