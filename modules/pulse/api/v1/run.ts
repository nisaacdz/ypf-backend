/** /api/v1/pulse: run (service health, credits and renewals, jobs and backups, releases, on-call, runbooks). The routes are described at the top of each file in ./run. */
import { Router } from "express";
import board from "./run/board";
import credits from "./run/credits";
import jobs from "./run/jobs";
import releases from "./run/releases";

const router = Router();
router.use(board);
router.use(credits);
router.use(jobs);
router.use(releases);

export default router;
