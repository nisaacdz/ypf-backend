/**
 * HTTP entry point of YPF Studio, mounted at /api/v1/studio. Only its roles and
 * permissions exist so far (so they can be assigned and /core/me reports
 * them); its endpoints arrive with the Studio backend.
 */
import { Router } from "express";
import { authenticate } from "@/shared/middlewares/auth";
import { registerStudioPolicies } from "./policies";

registerStudioPolicies();

export const studioRouter = Router();
studioRouter.use(authenticate);
