/**
 * /api/v1/pulse-public: no sign-in, each route behind its own secret or built to be public:
 * the public status page, job check-ins (heartbeats) and the deploy webhook from CI.
 * Every route here is rate-limited and returns the least it can.
 */
import { Router } from "express";
import respondPublic from "./respond/publicRoutes";
import runPublic from "./public/run";

const pulsePublicRouter = Router();
pulsePublicRouter.use(respondPublic);
pulsePublicRouter.use(runPublic);

export default pulsePublicRouter;
