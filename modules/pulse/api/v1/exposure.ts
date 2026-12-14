/** /api/v1/pulse: exposure (assets, findings, scans, posture). The routes are described at the top of each file in ./exposure. */
import { Router } from "express";
import { registerExposureHubs } from "../../services/exposure/integrations";
import assets from "./exposure/assets";
import findings from "./exposure/findings";
import sources from "./exposure/sources";

registerExposureHubs();

const router = Router();
router.use(assets);
router.use(findings);
router.use(sources);

export default router;
export { default as ingestRouter } from "./exposure/ingest";
