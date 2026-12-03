/**
 * HTTP entry point of YPF Pulse, mounted at /api/v1/pulse. Only its roles and
 * permissions exist so far (so they can be assigned and /core/me reports
 * them); its endpoints arrive with the Pulse backend.
 */
import { Router } from "express";
import { authenticate } from "@/shared/middlewares/auth";
import { registerPulsePolicies } from "./policies";

registerPulsePolicies();

export const pulseRouter = Router();
pulseRouter.use(authenticate);
