/** /api/v1/studio: work and access. The routes are described at the top of each file in ./work. */
import { Router } from "express";
import requests from "./work/requests";
import campaigns from "./work/campaigns";
import team from "./work/team";
import inbox from "./work/inbox";

const router = Router();
router.use(requests);
router.use(campaigns);
router.use(team);
router.use(inbox);

export default router;
