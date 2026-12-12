/** /api/v1/studio: ai (budget, usage and prices; the assistant). Mounted by api/v1/index.ts; routes live in ./ai/*. */
import { Router } from "express";
import "../../services/ai/alerts";
import budgetRouter from "./ai/budget";
import assistantRouter from "./ai/assistant";

const router = Router();
router.use(budgetRouter);
router.use(assistantRouter);

export default router;
