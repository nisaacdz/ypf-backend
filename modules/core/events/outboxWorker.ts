import type { Job } from "pg-boss";
import { eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import logger from "@/configs/logger";
import jobDispatcher from "@/configs/jobs/dispatcher";
import { OutboxEvents, ProcessedEvents } from "../db/schema";
import { getHandler, handlersFor, type DomainEvent } from "./eventBus";
import { CoreQueues } from "../jobs/queues";

const DRAIN_BATCH = 100;
/** After this many failed fan-out attempts an event stops being retried (alerted). */
const MAX_FANOUT_ATTEMPTS = 10;

export interface DomainEventJobData {
  eventId: string;
  handler: string;
}

/**
 * Asks for an outbox drain soon. It's cheap and debounced to one queued drain
 * per 2 seconds, so call it after committing a transaction that published
 * events. A per-minute cron drain is the safety net if this is skipped.
 */
export async function requestOutboxDrain(): Promise<void> {
  try {
    await jobDispatcher.client.send(
      CoreQueues.OUTBOX_DRAIN,
      {},
      { singletonKey: "outbox-drain", singletonSeconds: 2 },
    );
  } catch (err) {
    logger.warn({ err }, "Could not request outbox drain; cron will pick it up");
  }
}

/**
 * Moves unpublished outbox rows into one pg-boss job per subscribed handler.
 * Rows are claimed with FOR UPDATE SKIP LOCKED, so concurrent drains don't
 * double-publish. If the process dies between enqueueing and commit, the
 * event is enqueued again. ProcessedEvents makes that harmless.
 */
export async function drainOutbox(): Promise<number> {
  const boss = jobDispatcher.client;

  return dbClient.db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(OutboxEvents)
      .where(
        sql`${OutboxEvents.publishedAt} IS NULL AND ${OutboxEvents.attempts} < ${MAX_FANOUT_ATTEMPTS}`,
      )
      .orderBy(OutboxEvents.occurredAt)
      .limit(DRAIN_BATCH)
      .for("update", { skipLocked: true });

    for (const row of rows) {
      try {
        for (const handler of handlersFor(row.eventType)) {
          await boss.send(
            CoreQueues.DOMAIN_EVENT,
            { eventId: row.id, handler } satisfies DomainEventJobData,
            { singletonKey: `${row.id}:${handler}`, retryLimit: 8, retryBackoff: true },
          );
        }
        await tx
          .update(OutboxEvents)
          .set({ publishedAt: new Date(), lastError: null })
          .where(eq(OutboxEvents.id, row.id));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await tx
          .update(OutboxEvents)
          .set({
            attempts: sql`${OutboxEvents.attempts} + 1`,
            lastError: message.slice(0, 2000),
          })
          .where(eq(OutboxEvents.id, row.id));
        logger.error({ err, eventId: row.id, type: row.eventType }, "Outbox fan-out failed");
      }
    }
    return rows.length;
  });
}

/** Runs one handler for one event, exactly once per (event, handler). */
export async function runDomainEventHandler(data: DomainEventJobData): Promise<void> {
  const sub = getHandler(data.handler);
  if (!sub) {
    // Handler removed or not registered in this process; fail loudly so the job retries
    // on a process that has it (or surfaces in failed jobs).
    throw new Error(`No event handler registered under "${data.handler}"`);
  }

  await dbClient.db.transaction(async (tx) => {
    const claimed = await tx
      .insert(ProcessedEvents)
      .values({ eventId: data.eventId, handler: data.handler })
      .onConflictDoNothing()
      .returning({ eventId: ProcessedEvents.eventId });
    if (claimed.length === 0) return; // already applied

    const [row] = await tx
      .select()
      .from(OutboxEvents)
      .where(eq(OutboxEvents.id, data.eventId));
    if (!row) throw new Error(`Outbox event ${data.eventId} not found`);

    const event: DomainEvent = {
      id: row.id,
      type: row.eventType,
      aggregateType: row.aggregateType,
      aggregateId: row.aggregateId,
      payload: row.payload,
      actorId: row.actorId,
      occurredAt: row.occurredAt,
    };
    await sub.handler(event, tx);
  });
}

export const outboxWorker = {
  async drain(jobs: Job[]) {
    if (jobs.length === 0) return;
    // One drain covers every queued drain request; keep going while full batches come back.
    let n: number;
    do {
      n = await drainOutbox();
    } while (n === DRAIN_BATCH);
  },

  async handle(jobs: Job<DomainEventJobData>[]) {
    for (const job of jobs) {
      await runDomainEventHandler(job.data);
    }
  },
};
