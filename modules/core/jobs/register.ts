import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { CoreQueues } from "./queues";
import { outboxWorker } from "../events/outboxWorker";
import { verifySinceLastAnchor } from "../audit/auditLog";
import { purgeExpiredIdempotencyKeys } from "../idempotency/middleware";
import { isFieldEncryptionConfigured } from "../crypto";
import { escalateOverdueSteps } from "../workflow/engine";
import variables from "@/configs/env";

/** Creates core queues, starts their workers and schedules recurring jobs. */
export async function registerCoreJobs(boss: PgBoss): Promise<void> {
  for (const name of Object.values(CoreQueues)) {
    await boss.createQueue(name);
  }

  await boss.work(CoreQueues.OUTBOX_DRAIN, { batchSize: 10 }, outboxWorker.drain);
  // batchSize 1: a failing handler must not fail (and retry) its neighbours.
  await boss.work(CoreQueues.DOMAIN_EVENT, { batchSize: 1 }, outboxWorker.handle);

  await boss.work(CoreQueues.AUDIT_VERIFY, { batchSize: 1 }, async () => {
    const result = await verifySinceLastAnchor();
    if (!result.ok) {
      // Tampering or corruption. Surfaces in Sentry via the error logger.
      logger.fatal({ result }, "AUDIT CHAIN VERIFICATION FAILED");
      throw new Error(`Audit chain broken at seq ${result.firstBadSeq}: ${result.reason}`);
    }
    logger.info({ checked: result.checked, headSeq: result.lastSeq, headHash: result.lastHash }, "Audit chain verified");
  });

  await boss.work(CoreQueues.IDEMPOTENCY_PURGE, { batchSize: 1 }, async () => {
    const n = await purgeExpiredIdempotencyKeys();
    logger.info({ purged: n }, "Expired idempotency keys purged");
  });

  await boss.work(CoreQueues.WORKFLOW_ESCALATE, { batchSize: 1 }, async () => {
    const n = await escalateOverdueSteps();
    if (n > 0) logger.info({ escalated: n }, "Overdue approval steps escalated");
  });

  // Safety-net drain every minute (normal path: requestOutboxDrain after commit).
  await boss.schedule(CoreQueues.OUTBOX_DRAIN, "* * * * *", {}, { tz: "Africa/Accra" });
  await boss.schedule(CoreQueues.AUDIT_VERIFY, "15 * * * *", {}, { tz: "Africa/Accra" });
  await boss.schedule(CoreQueues.IDEMPOTENCY_PURGE, "45 3 * * *", {}, { tz: "Africa/Accra" });
  await boss.schedule(CoreQueues.WORKFLOW_ESCALATE, "*/15 * * * *", {}, { tz: "Africa/Accra" });

  if (variables.app.isProduction && !isFieldEncryptionConfigured()) {
    logger.warn(
      "Field encryption keys are not configured (CORE_KEK_KEYS / CORE_KEK_ACTIVE / CORE_BLIND_INDEX_KEY). Restricted-data features will refuse to run.",
    );
  }
}
