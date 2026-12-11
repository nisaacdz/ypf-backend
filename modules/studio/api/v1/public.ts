/**
 * /api/v1/studio-public: pages that need no sign-in, each behind a private link or code:
 * the photo drop link, the consent sign page, and a partner's approval link.
 * Every route here is rate-limited and returns the least it can.
 */
import { Router } from "express";
import { libraryPublicRouter } from "./library";
import publishingPublic from "./publishing/public";

const studioPublicRouter = Router();
studioPublicRouter.use(libraryPublicRouter);
studioPublicRouter.use(publishingPublic);

export default studioPublicRouter;
