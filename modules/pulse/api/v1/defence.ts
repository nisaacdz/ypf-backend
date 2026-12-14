/** /api/v1/pulse: defence (alerts and detection, blocks, rules and policy, devices, access). Routes are described at the top of each file in ./defence. */
import { Router } from "express";
import { wireDefence } from "../../services/defence/wire";
import alerts from "./defence/alerts";
import rules from "./defence/rules";
import devices from "./defence/devices";
import access from "./defence/access";

wireDefence();

const router = Router();
router.use(alerts);
router.use(rules);
router.use(devices);
router.use(access);

export default router;
