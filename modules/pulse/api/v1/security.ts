/** /api/v1/pulse: security. Filled in by the area's owner; mounted by api/v1/index.ts. */
import { Router } from "express";

import exposureRouter from "./exposure";
import defenceRouter from "./defence";

const router = Router();
router.use(exposureRouter);
router.use(defenceRouter);

export default router;
