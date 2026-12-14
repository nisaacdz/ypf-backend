/**
 * POST /api/v1/pulse/ingest/:tool: where a CI pipeline posts a scan report. No sign-in cookie: a per-pipeline bearer token
 * (made in Pulse, stored hashed, tied to one asset, 90 days). Mounted before the sign-in check in api/v1/index.ts.
 *
 * :tool is sarif | semgrep | codeql | trivy | gitleaks | zizmor | osv | npm-audit | generic.
 * Send the report as the body. Large reports: use `Content-Type: application/octet-stream` (the platform's normal JSON
 * limit is small); up to 10 MB. Query: `commit=<sha>`, `full=0` when the report covers only part of the repo (nothing is
 * then closed for being absent), `trigger=push|pr|schedule|manual`.
 */
import express, { Router } from "express";
import { z } from "zod";
import { ApiError } from "@/shared/types";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { validateParams, validateQuery } from "@/shared/middlewares/validate";
import { INGEST_TOOLS } from "../../../services/exposure/ingest/parse";
import { ingest } from "../../../services/exposure/ingest/service";
import { ok, wrap } from "../../util";

const router = Router();

router.post(
  "/ingest/:tool",
  rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 120 }),
  express.raw({ type: () => true, limit: "10mb" }),
  validateParams(z.object({ tool: z.enum(INGEST_TOOLS, "Unknown report type") }), 404),
  validateQuery(z.object({ commit: z.string().regex(/^[0-9a-fA-F]{7,64}$/).optional(), full: z.enum(["0", "1", "true", "false"]).default("1"), trigger: z.enum(["push", "pr", "schedule", "manual"]).default("push") })),
  wrap(async (req, res) => {
    let body: unknown = req.body;
    if (Buffer.isBuffer(body)) {
      try {
        body = JSON.parse(body.toString("utf8"));
      } catch {
        throw new ApiError("The report is not valid JSON.", 400);
      }
    }
    const q = req.Query as { commit?: string; full: string; trigger: "push" | "pr" | "schedule" | "manual" };
    const r = await ingest(req.headers.authorization, (req.Params as { tool: (typeof INGEST_TOOLS)[number] }).tool, body, { commit: q.commit, full: q.full === "1" || q.full === "true", trigger: q.trigger });
    ok(res, r, 200, "Received");
  }),
);

export default router;
