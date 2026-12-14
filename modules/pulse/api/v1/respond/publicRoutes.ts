/**
 * The respond area's public routes (mounted by ../public.ts at /api/v1/pulse-public), open to anyone, so they return the least:
 *
 *   POST /pulse-public/disclosure   report a weakness (a form on ypfafrica.org). Subject and description are needed; contact is optional.
 *                                   Rate limited; a hidden `website` field catches bots. Reports wait for a person to review them.
 *   GET  /pulse-public/security.txt the standard security.txt (RFC 9116), for the website to publish at /.well-known/security.txt
 */
import { Router } from "express";
import { z } from "zod";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { validateBody } from "@/shared/middlewares/validate";
import { securityTxt, submitDisclosure } from "../../../services/respond/disclosure";
import { ok, wrap } from "../../util";

const router = Router();

const Body = z.object({
  subject: z.string().trim().min(5, "Say in a few words what you found").max(120),
  description: z.string().trim().min(20, "Tell us a little more so we can find it").max(4000),
  affected: z.string().trim().max(300).optional(),
  contact: z.string().trim().max(200).optional(),
  website: z.string().max(200).optional(),
});

router.post("/disclosure", rateLimit({ windowMs: 60 * 60 * 1000, maxRequests: 10 }), validateBody(Body), wrap(async (req, res) => {
  const r = await submitDisclosure(req.Body as z.infer<typeof Body>, req.ip ?? "");
  ok(res, { reference: r.reference }, 201, "Thank you. Our security team will read your report. Please don't share the details publicly until we've had a chance to fix it.");
}));

router.get("/security.txt", rateLimit({ windowMs: 60_000, maxRequests: 60 }), (_req, res) => {
  res.type("text/plain").setHeader("Cache-Control", "public, max-age=3600");
  res.send(securityTxt());
});

export default router;
