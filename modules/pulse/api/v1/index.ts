/**
 * /api/v1/pulse: YPF Pulse, the technical team's app. Every area has its own router:
 *   run       service health, credits and renewals, jobs and backups, releases, on-call, maintenance, status posts
 *   security  assets, findings, scans, alerts and detection, blocks, devices, accounts and access
 *   respond   incidents, runbooks, the board summary, tasks, notifications, audit, search, the assistant
 */
import { Router } from "express";
import { authenticate } from "@/shared/middlewares/auth";
import runRouter from "./run";
import securityRouter from "./security";
import { ingestRouter } from "./exposure";
import respondRouter from "./respond";

const pulseRouter = Router();
pulseRouter.use(ingestRouter); // CI scan results: its own bearer token, not a sign-in cookie
pulseRouter.use(authenticate);
pulseRouter.use(runRouter);
pulseRouter.use(securityRouter);
pulseRouter.use(respondRouter);

export default pulseRouter;
