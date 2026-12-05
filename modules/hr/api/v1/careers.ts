/**
 * /api/v1/careers: YPF's public careers pages (no sign-in), served by YPF People.
 *
 *   GET  /careers/jobs                 open public jobs
 *   GET  /careers/jobs/:id             one open job (internal jobs by direct link)
 *   POST /careers/jobs/:id/apply       the application form
 *   POST /careers/status               { email } → where your applications are (stage names only)
 *   POST /careers/alerts               { email, interests }
 *   GET  /careers/offers/:token        your offer, through its private link
 *   POST /careers/offers/:token/respond { accept, signatureName }
 *
 * Writes are rate-limited per address.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import type { ApiResponse } from "@/shared/types";
import * as C from "../../services/careers";

const careersRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

const writes = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 20 });
const lookups = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 60 });
const Id = z.object({ id: z.uuid() });
const Token = z.object({ token: z.string().min(20).max(64).regex(/^[A-Za-z0-9_-]+$/) });

careersRouter.get("/jobs", wrap(async (_req, res) => ok(res, await C.careers())));
careersRouter.get("/jobs/:id", validateParams(Id, 404), wrap(async (req, res) => ok(res, await C.career(req.params.id as string))));
careersRouter.post(
  "/jobs/:id/apply",
  writes,
  validateParams(Id, 404),
  validateBody(
    z.object({
      name: z.string().max(120),
      email: z.string().max(200),
      phone: z.string().max(30).default(""),
      location: z.string().max(120).default(""),
      headline: z.string().max(200).default(""),
      experienceYears: z.number().int().min(0).max(60).default(0),
      education: z.string().max(300).default(""),
      cvText: z.string().max(20000),
      why: z.string().max(3000).default(""),
      consent: z.boolean(),
      extra: z.record(z.string().max(20), z.string().max(1000)).optional(),
    }),
  ),
  wrap(async (req, res) => {
    await C.apply(req.params.id as string, req.Body);
    ok(res, null, 201, "Application received");
  }),
);
careersRouter.post("/status", lookups, validateBody(z.object({ email: z.string().max(200) })), wrap(async (req, res) => ok(res, await C.applicationStatus(req.Body.email))));
careersRouter.post(
  "/alerts",
  writes,
  validateBody(z.object({ email: z.string().max(200), interests: z.array(z.string().max(60)).max(20).default([]) })),
  wrap(async (req, res) => {
    await C.jobAlert(req.Body.email, req.Body.interests);
    ok(res, null, 200, "Job alerts on");
  }),
);
careersRouter.get("/offers/:token", lookups, validateParams(Token, 404), wrap(async (req, res) => ok(res, await C.offerByToken(req.params.token as string))));
careersRouter.post(
  "/offers/:token/respond",
  writes,
  validateParams(Token, 404),
  validateBody(z.object({ accept: z.boolean(), signatureName: z.string().max(200).default("") })),
  wrap(async (req, res) => {
    await C.respondToOffer(req.params.token as string, req.Body.accept, req.Body.signatureName);
    ok(res, null, 200, req.Body.accept ? "Offer signed" : "Offer declined");
  }),
);

export default careersRouter;
