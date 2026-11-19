/**
 * Idempotency-Key support for money-moving and other non-repeatable POSTs.
 *
 *   router.post("/payment-batches/:id/release", authenticate, idempotent(), handler)
 *
 * - First request with a key: runs normally. Responses below 500 are stored.
 * - Retry with the same key and same body: the stored response is replayed
 *   (header `Idempotent-Replayed: true`). The handler doesn't run again.
 * - Same key, different body: 422.
 * - Same key while the first request is still running: 409.
 * - 5xx responses or dropped connections release the key so the client can retry.
 *
 * Keys are scoped per actor (constituent id) so one user can't replay another's.
 */
import type { NextFunction, Request, Response } from "express";
import { and, eq, lt, or } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { IdempotencyKeys } from "../db/schema";
import { hashRequest, isValidIdempotencyKey } from "./requestHash";

export interface IdempotencyOptions {
  /** Reject requests without the header (default true). */
  required?: boolean;
  /** How long a completed response can be replayed (default 72 h). */
  ttlHours?: number;
  /** An IN_PROGRESS row older than this is treated as abandoned (default 10 min). */
  staleAfterMinutes?: number;
}

const HEADER = "idempotency-key";

function actorKeyOf(req: Request): string {
  if (req.User?.constituentId) return `user:${req.User.constituentId}`;
  return `anon:${req.ip ?? req.socket?.remoteAddress ?? "unknown"}`;
}

export function idempotent(options: IdempotencyOptions = {}) {
  const required = options.required ?? true;
  const ttlMs = (options.ttlHours ?? 72) * 3600_000;
  const staleMs = (options.staleAfterMinutes ?? 10) * 60_000;

  return async (req: Request, res: Response, next: NextFunction) => {
    const key = req.header(HEADER);
    if (key === undefined) {
      if (required) return next(new ApiError("Idempotency-Key header is required.", 400));
      return next();
    }
    if (!isValidIdempotencyKey(key)) {
      return next(
        new ApiError("Idempotency-Key must be 8–255 characters of [A-Za-z0-9_-:.].", 400),
      );
    }

    const db = dbClient.db;
    const actorKey = actorKeyOf(req);
    const path = req.originalUrl.split("?")[0];
    const requestHash = hashRequest(req.method, path, req.body);
    const now = Date.now();

    try {
      const claim = () =>
        db
          .insert(IdempotencyKeys)
          .values({
            actorKey,
            key,
            method: req.method,
            path,
            requestHash,
            status: "IN_PROGRESS",
            expiresAt: new Date(now + ttlMs),
          })
          .onConflictDoNothing()
          .returning({ key: IdempotencyKeys.key });

      let claimed = await claim();

      if (claimed.length === 0) {
        const [existing] = await db
          .select()
          .from(IdempotencyKeys)
          .where(and(eq(IdempotencyKeys.actorKey, actorKey), eq(IdempotencyKeys.key, key)));

        const expired = existing && existing.expiresAt.getTime() < now;
        const abandoned =
          existing &&
          existing.status === "IN_PROGRESS" &&
          now - existing.createdAt.getTime() > staleMs;

        if (!existing || expired || abandoned) {
          // Release the row only if it is still expired/abandoned (re-checked in
          // SQL, so a concurrent fresh claim is never deleted), then retry once.
          if (existing) {
            await db
              .delete(IdempotencyKeys)
              .where(
                and(
                  eq(IdempotencyKeys.actorKey, actorKey),
                  eq(IdempotencyKeys.key, key),
                  or(
                    lt(IdempotencyKeys.expiresAt, new Date(now)),
                    and(
                      eq(IdempotencyKeys.status, "IN_PROGRESS"),
                      lt(IdempotencyKeys.createdAt, new Date(now - staleMs)),
                    ),
                  ),
                ),
              );
          }
          claimed = await claim();
          if (claimed.length === 0) {
            return next(new ApiError("A request with this Idempotency-Key is in progress.", 409));
          }
        } else if (existing.requestHash !== requestHash) {
          return next(
            new ApiError(
              "This Idempotency-Key was already used for a different request.",
              422,
            ),
          );
        } else if (existing.status === "IN_PROGRESS") {
          return next(new ApiError("A request with this Idempotency-Key is in progress.", 409));
        } else {
          res.setHeader("Idempotent-Replayed", "true");
          res.status(existing.responseStatus ?? 200);
          if (existing.responseBody === null) return res.end();
          return res.json(existing.responseBody);
        }
      }
    } catch (err) {
      return next(err);
    }

    // We own the key: capture the response and persist it when it finishes.
    let capturedBody: unknown = null;
    const originalJson = res.json.bind(res);
    res.json = (body: unknown) => {
      capturedBody = body;
      return originalJson(body);
    };

    let settled = false;
    const release = () =>
      db
        .delete(IdempotencyKeys)
        .where(and(eq(IdempotencyKeys.actorKey, actorKey), eq(IdempotencyKeys.key, key)));

    res.on("finish", () => {
      settled = true;
      const op =
        res.statusCode >= 500
          ? release()
          : db
              .update(IdempotencyKeys)
              .set({
                status: "COMPLETED",
                responseStatus: res.statusCode,
                responseBody: capturedBody as object | null,
              })
              .where(and(eq(IdempotencyKeys.actorKey, actorKey), eq(IdempotencyKeys.key, key)));
      void op.catch((err: unknown) =>
        logger.error({ err, key }, "Failed to persist idempotency result"),
      );
    });
    res.on("close", () => {
      if (settled) return;
      void release().catch((err: unknown) =>
        logger.error({ err, key }, "Failed to release idempotency key"),
      );
    });

    return next();
  };
}

/** Deletes expired keys. Run daily. */
export async function purgeExpiredIdempotencyKeys(): Promise<number> {
  const rows = await dbClient.db
    .delete(IdempotencyKeys)
    .where(lt(IdempotencyKeys.expiresAt, new Date()))
    .returning({ key: IdempotencyKeys.key });
  return rows.length;
}
