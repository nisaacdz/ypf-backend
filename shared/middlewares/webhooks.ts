import { NextFunction, Request, Response } from "express";
import crypto from "crypto";
import variables from "@/configs/env";
import logger from "@/configs/logger";
import { emitSecuritySignal } from "@/shared/security/signalHooks";

/**
 * Verifies the HMAC-SHA512 signature on incoming Paystack webhooks.
 *
 * Paystack computes the HMAC over the raw request body bytes, which the
 * JSON parser keeps for webhook routes (`req.rawBody`, see configs/server.ts).
 * Re-serialising the parsed body is only a fallback for callers that
 * bypass that parser.
 *
 * Comparison uses crypto.timingSafeEqual to avoid leaking the signature one
 * byte at a time via timing differences.
 */
export function verifyPaystackSignature(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  const signature = req.headers["x-paystack-signature"];
  if (!req.body || typeof signature !== "string") {
    emitSecuritySignal({ kind: "webhook.signature_failed", ip: req.ip, identifier: "paystack", data: { reason: "missing" } });
    return res.status(400).json({ success: false, message: "Invalid request" });
  }

  const expected = crypto
    .createHmac("sha512", variables.services.paystack.secretKey)
    .update(req.rawBody ?? Buffer.from(JSON.stringify(req.body)))
    .digest("hex");

  // Constant-time compare. Both strings are hex digests of identical length,
  // but `timingSafeEqual` throws on length mismatch — guard explicitly so a
  // truncated signature gets a clean 400 instead of a 500.
  const sigBuf = Buffer.from(signature, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  const ok =
    sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);

  if (!ok) {
    emitSecuritySignal({ kind: "webhook.signature_failed", ip: req.ip, identifier: "paystack", data: { reason: "bad_signature" } });
    logger.warn(
      {
        sourceIp: req.ip,
        signaturePrefix: signature.slice(0, 8),
      },
      "Rejected Paystack webhook with bad signature",
    );
    return res
      .status(400)
      .json({ success: false, message: "Invalid signature" });
  }

  req.Body = req.body;
  return next();
}
