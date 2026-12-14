/**
 * /api/v1/pulse: respond. Incidents and playbooks, posture and the board summary, outside reports, and the shared pieces
 * (tasks, notifications, audit, search, the assistant). Each router describes its routes at the top of its file in ./respond.
 */
import { Router } from "express";
import disclosures from "./respond/disclosures";
import inbox from "./respond/inbox";
import incidents from "./respond/incidents";
import playbooks from "./respond/playbooks";
import summary from "./respond/summary";

const router = Router();
router.use(incidents);
router.use(playbooks);
router.use(summary);
router.use(disclosures);
router.use(inbox);

export default router;
