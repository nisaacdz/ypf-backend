/**
 * Domain events between modules, delivered through a transactional outbox.
 *
 *   await db.transaction(async (tx) => {
 *     ...change state...
 *     await publishEvent(tx, { type: "hr.payroll.approved", aggregate: {...}, payload });
 *   });
 *
 * The event row commits or rolls back with the business change. A pg-boss
 * worker drains the outbox and runs every subscribed handler as its own job,
 * so each handler gets its own retries. A handler runs inside a transaction
 * together with a `core.processed_events` insert, so its database effects
 * apply exactly once even if the job is delivered twice.
 */
import type { DbOrTx, Tx } from "../db/types";
import { OutboxEvents } from "../db/schema";
import type { Actor } from "../actor";

export interface DomainEvent<TPayload = unknown> {
  id: string;
  type: string;
  aggregateType: string | null;
  aggregateId: string | null;
  payload: TPayload;
  actorId: string | null;
  occurredAt: Date;
}

export type EventHandler<TPayload = unknown> = (
  event: DomainEvent<TPayload>,
  tx: Tx,
) => Promise<void>;

interface Subscription {
  handlerName: string;
  eventType: string;
  handler: EventHandler;
}

const EVENT_TYPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const HANDLER_NAME = /^[a-z][a-z0-9_.-]*$/;

const subscriptionsByType = new Map<string, Subscription[]>();
const subscriptionsByName = new Map<string, Subscription>();

/**
 * Registers a handler. `handlerName` must be globally unique and stable. It is
 * part of the dedupe key, so renaming a handler makes it re-run old events.
 */
export function subscribe<TPayload = unknown>(
  eventType: string,
  handlerName: string,
  handler: EventHandler<TPayload>,
): void {
  if (!EVENT_TYPE.test(eventType)) {
    throw new Error(`Invalid event type "${eventType}" (use "module.thing.happened")`);
  }
  if (!HANDLER_NAME.test(handlerName)) {
    throw new Error(`Invalid handler name "${handlerName}"`);
  }
  if (subscriptionsByName.has(handlerName)) {
    throw new Error(`Event handler "${handlerName}" is already registered`);
  }
  const sub: Subscription = {
    eventType,
    handlerName,
    handler: handler as EventHandler,
  };
  subscriptionsByName.set(handlerName, sub);
  const list = subscriptionsByType.get(eventType) ?? [];
  list.push(sub);
  subscriptionsByType.set(eventType, list);
}

export function handlersFor(eventType: string): string[] {
  return (subscriptionsByType.get(eventType) ?? []).map((s) => s.handlerName);
}

export function getHandler(handlerName: string): Subscription | undefined {
  return subscriptionsByName.get(handlerName);
}

/** Test helper: forget all subscriptions. */
export function clearSubscriptions(): void {
  subscriptionsByType.clear();
  subscriptionsByName.clear();
}

export interface PublishInput<TPayload> {
  type: string;
  aggregate?: { type: string; id: string };
  payload: TPayload;
  actor?: Actor;
}

/**
 * Writes the event to the outbox. Pass the open transaction (`tx`) of the
 * change the event describes. Publishing on the root handle outside a
 * transaction loses the atomicity guarantee.
 */
export async function publishEvent<TPayload>(
  db: DbOrTx,
  input: PublishInput<TPayload>,
): Promise<string> {
  if (!EVENT_TYPE.test(input.type)) {
    throw new Error(`Invalid event type "${input.type}"`);
  }
  const [row] = await db
    .insert(OutboxEvents)
    .values({
      eventType: input.type,
      aggregateType: input.aggregate?.type ?? null,
      aggregateId: input.aggregate?.id ?? null,
      payload: input.payload as unknown as object,
      actorId: input.actor?.type === "USER" ? input.actor.constituentId : null,
    })
    .returning({ id: OutboxEvents.id });
  return row.id;
}
