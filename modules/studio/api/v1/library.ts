/**
 * /api/v1/studio: library, consent and sign-in-free links. Each part lives in ./library/*.
 * Also registers what the library adds to the shared task list and notifications.
 */
import { Router } from "express";
import { registerCreativeHooks } from "../../services/library/creativeHooks";
import { registerLibrarySources } from "../../services/library/sources";
import assetsRouter from "./library/assets";
import peopleRouter from "./library/people";
import linksRouter from "./library/links";

registerLibrarySources();
registerCreativeHooks();

const router = Router();
router.use(assetsRouter);
router.use(peopleRouter);
router.use(linksRouter);

export { default as libraryPublicRouter } from "./library/public";
export default router;
