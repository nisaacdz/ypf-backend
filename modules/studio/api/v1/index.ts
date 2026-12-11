/**
 * /api/v1/studio: YPF Studio, the media team's app. Every area has its own router:
 *   library     media library, people and consent, face checks, collections, share and drop links
 *   work        media requests, campaigns, volunteers, role requests, notifications, team
 *   creative    brand kit, templates, designs, videos
 *   publishing  posts, review, scheduling, takedown, social accounts, calendar
 *   ai          AI budget and usage, assistant, insights
 */
import { Router } from "express";
import { authenticate } from "@/shared/middlewares/auth";
import libraryRouter from "./library";
import workRouter from "./work";
import creativeRouter from "./creative";
import publishingRouter from "./publishing";
import aiRouter from "./ai";

const studioRouter = Router();
studioRouter.use(authenticate);
studioRouter.use(libraryRouter);
studioRouter.use(workRouter);
studioRouter.use(creativeRouter);
studioRouter.use(publishingRouter);
studioRouter.use(aiRouter);

export default studioRouter;
