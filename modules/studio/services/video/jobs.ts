import type PgBoss from "pg-boss";
import logger from "@/configs/logger";
import { RENDER_QUEUE, RENDER_SWEEP_QUEUE } from "./queues";
import { processRender, sweepRenders } from "./renderJob";

export const StudioVideoQueues = { RENDER: RENDER_QUEUE, SWEEP: RENDER_SWEEP_QUEUE } as const;

/**
 * The video render worker: one render at a time per server process (FFmpeg is heavy), plus a
 * once-a-minute sweep that starts renders whose queue message was missed and fails ones that were
 * interrupted. Wired in configs/jobs/workers.ts next to registerStudioPublishingJobs.
 */
export async function registerStudioVideoJobs(boss: PgBoss): Promise<void> {
  await boss.createQueue(RENDER_QUEUE);
  await boss.work(RENDER_QUEUE, { batchSize: 1 }, async (jobs) => {
    for (const job of jobs) {
      const id = (job.data as { renderId?: string } | undefined)?.renderId;
      if (id) await processRender(id);
    }
  });
  await boss.createQueue(RENDER_SWEEP_QUEUE);
  await boss.work(RENDER_SWEEP_QUEUE, { batchSize: 1 }, async () => {
    const n = await sweepRenders();
    if (n) logger.info({ renders: n }, "Studio renders started by the sweep");
  });
  await boss.schedule(RENDER_SWEEP_QUEUE, "* * * * *", {}, { tz: "Africa/Accra" });
}
