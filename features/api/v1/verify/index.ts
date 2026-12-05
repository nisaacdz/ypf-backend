/**
 * /api/v1/verify — membership card checks.
 *
 * GET /verify/member/:token is public: anyone scanning a card's QR code with
 * a phone lands on the UMS verify page, which asks this. It's rate-limited and
 * answers only what a door check needs (see memberCardService).
 * GET /verify/my-card gives a signed-in member the token for their own card.
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import z from "zod";
import { authenticate } from "@/shared/middlewares/auth";
import { validateParams } from "@/shared/middlewares/validate";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { ApiError } from "@/shared/types";
import { checkCard, myCardToken } from "@/shared/services/memberCardService";

const verifyRouter = Router();
const checkLimiter = rateLimit({ windowMs: 15 * 60 * 1000, maxRequests: 120 });

verifyRouter.get(
  "/member/:token",
  checkLimiter,
  validateParams(z.object({ token: z.string().min(10).max(120) })),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ success: true, data: await checkCard(String(req.params.token)) });
    } catch (err) {
      next(err);
    }
  },
);

verifyRouter.get("/my-card", authenticate, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const constituentId = req.User?.constituentId;
    if (!constituentId) throw new ApiError("Sign in first", 401);
    const token = await myCardToken(constituentId);
    if (!token) throw new ApiError("No membership ID on your record yet", 404);
    res.status(200).json({ success: true, data: { token } });
  } catch (err) {
    next(err);
  }
});

export default verifyRouter;
