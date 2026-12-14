/**
 * Jobs and backups.
 *   GET  /jobs                              heartbeats (scheduled jobs and backups), queues, failed jobs, restore tests, integrity checks
 *   POST /jobs/failed/:id/retry             run a failed job again (safe queues only)
 *   POST /jobs/heartbeats/:key/run          run a late scheduled job now (safe queues only)
 *   POST /jobs/heartbeats                   { name, schedule, everyMin, graceMin } make a check-in job; its secret is returned once
 *   POST /jobs/heartbeats/:key/rotate       new secret for a check-in job (returned once)
 *   PUT  /jobs/backup-threshold             { maxAgeHours }  how old a backup may be before Pulse alerts (null = work it out from the real schedule)
 *   POST /jobs/drills                       { minutes, ok, note } record a restore test
 *   POST /jobs/integrity/run                run the integrity checks now
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { PulsePermissions as P } from "../../../policies";
import { BackupThresholdInput, createCheckinJob, HeartbeatInput, rotateCheckinSecret, setBackupThreshold } from "../../../services/run/heartbeats";
import { runIntegrity } from "../../../services/run/integrity";
import { DrillInput, jobsData, recordDrill, retryJob, runHeartbeat } from "../../../services/run/jobs";
import { ok, wrap } from "../../util";
import { callerFor, IdParams } from "./common";

const router = Router();
const Key = z.object({ key: z.string().regex(/^[a-z0-9][a-z0-9:._-]{1,80}$/i) });

router.get("/jobs", requirePermission(P.HEALTH_READ), wrap(async (_req, res) => ok(res, await jobsData())));
router.post("/jobs/failed/:id/retry", requirePermission(P.JOBS_RETRY), validateParams(IdParams, 404), wrap(async (req, res) => { await retryJob(callerFor(req), (req.Params as { id: string }).id); ok(res, null, 200, "Queued again"); }));
router.post("/jobs/heartbeats/:key/run", requirePermission(P.JOBS_RETRY), validateParams(Key, 404), wrap(async (req, res) => ok(res, await runHeartbeat(callerFor(req), (req.Params as { key: string }).key))));
router.post("/jobs/heartbeats", requirePermission(P.HEALTH_MANAGE), validateBody(HeartbeatInput), wrap(async (req, res) => ok(res, await createCheckinJob(callerFor(req), req.Body as never), 201, "Job added. Copy its secret now: it isn't shown again.")));
router.post("/jobs/heartbeats/:key/rotate", requirePermission(P.HEALTH_MANAGE), validateParams(Key, 404), wrap(async (req, res) => ok(res, await rotateCheckinSecret(callerFor(req), (req.Params as { key: string }).key), 200, "New secret. Copy it now: it isn't shown again.")));
router.put("/jobs/backup-threshold", requirePermission(P.HEALTH_MANAGE), validateBody(BackupThresholdInput), wrap(async (req, res) => ok(res, await setBackupThreshold(callerFor(req), req.Body as never), 200, "Backup alert time saved")));
router.post("/jobs/drills", requirePermission(P.HEALTH_MANAGE), validateBody(DrillInput), wrap(async (req, res) => { await recordDrill(callerFor(req), req.Body as never); ok(res, null, 201, "Restore test recorded"); }));
router.post("/jobs/integrity/run", requirePermission(P.HEALTH_MANAGE), wrap(async (_req, res) => ok(res, await runIntegrity())));

export default router;
