/**
 * Studio's monthly AI spend, as Finance sees it.
 *
 * Studio publishes `studio.ai.spend_month` once a month closes (totals and features, no names, no prompts).
 * Finance subscribes and records it in its own audit trail as an informational item, then tells the people
 * who book journals. It is deliberately NOT posted to the ledger on its own:
 *
 *  - the figure is Studio's own usage estimate, not an invoice. There is no supplier, bill or document behind it;
 *  - a journal needs a credit account (payable to whom?), a fund and an open period, and the manual-journal
 *    approval chain exists so that a person decides those things. A system entry would sidestep it;
 *  - the period it belongs to may already be closed.
 *
 * So the accountant sees the amount, books it (a bill when the provider invoices, or a manual journal if Finance
 * accrues it), and the audit trail keeps the figure either way. Handled once per month: the event bus
 * de-duplicates the delivery, and the audit action is keyed by the month.
 */
import { and, desc, eq, gt } from "drizzle-orm";
import dbClient from "@/configs/db";
import { recordAuditEvent, subscribe, systemActor, type DomainEvent } from "@/modules/core/public";
import { AuditEvents } from "@/modules/core/db/schema";

/** The event Studio publishes (its public contract: see modules/studio/services/events.ts). */
export const STUDIO_AI_SPEND_EVENT = "studio.ai.spend_month";
export const STUDIO_SPEND_ACTION = "studio_ai_spend.reported";

export interface StudioSpendPayload {
  month: string;
  currency: string;
  totalGhs: string;
  uses: number;
  capGhs?: string;
  byFeature?: { feature: string; costGhs: string; uses: number }[];
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONEY = /^\d{1,12}(\.\d{1,4})?$/;

/** Only what is needed, and only if it looks right: a bad payload is dropped, never booked. */
export function readSpend(p: unknown): StudioSpendPayload | null {
  const x = p as Partial<StudioSpendPayload> | null;
  if (!x || typeof x.month !== "string" || !MONTH.test(x.month)) return null;
  if (typeof x.totalGhs !== "string" || !MONEY.test(x.totalGhs)) return null;
  if (x.currency !== undefined && x.currency !== "GHS") return null;
  const uses = Number.isInteger(x.uses) && (x.uses as number) >= 0 ? (x.uses as number) : 0;
  const byFeature = Array.isArray(x.byFeature)
    ? x.byFeature.filter((f) => f && typeof f.feature === "string" && typeof f.costGhs === "string" && MONEY.test(f.costGhs)).slice(0, 30).map((f) => ({ feature: f.feature.slice(0, 80), costGhs: f.costGhs, uses: Number.isInteger(f.uses) ? f.uses : 0 }))
    : [];
  return { month: x.month, currency: "GHS", totalGhs: x.totalGhs, uses, capGhs: typeof x.capGhs === "string" && MONEY.test(x.capGhs) ? x.capGhs : undefined, byFeature };
}

export async function recordStudioSpend(event: Pick<DomainEvent<unknown>, "payload">, tx: Parameters<typeof recordAuditEvent>[0]): Promise<boolean> {
  const spend = readSpend(event.payload);
  if (!spend) return false;
  await recordAuditEvent(tx, {
    actor: systemActor("studio-ai-spend"),
    module: "finance",
    action: STUDIO_SPEND_ACTION,
    resource: { type: "studio_ai_spend", id: spend.month },
    after: { month: spend.month, amount: spend.totalGhs, currency: "GHS", uses: spend.uses, capGhs: spend.capGhs ?? null, byFeature: spend.byFeature },
    metadata: { source: "studio", booked: false },
  });
  return true;
}

export function registerStudioSpendSubscriber(): void {
  subscribe(STUDIO_AI_SPEND_EVENT, "finance.studio-ai-spend", async (event, tx) => {
    await recordStudioSpend(event, tx);
  });
}

const monthName = (m: string) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

/** For the people who book journals: each month with spend in the last 90 days, until it's read. */
export async function studioSpendNotices(): Promise<{ id: string; at: string; title: string; body: string | null; href: string | null; tone: "info" }[]> {
  const since = new Date(Date.now() - 90 * 86_400_000);
  const rows = await dbClient.db
    .select()
    .from(AuditEvents)
    .where(and(eq(AuditEvents.module, "finance"), eq(AuditEvents.action, STUDIO_SPEND_ACTION), gt(AuditEvents.occurredAt, since)))
    .orderBy(desc(AuditEvents.seq))
    .limit(6);
  const out: Awaited<ReturnType<typeof studioSpendNotices>> = [];
  for (const r of rows) {
    const a = r.after as { month?: string; amount?: string; uses?: number } | null;
    if (!a?.month || !a.amount || Number(a.amount) <= 0) continue;
    out.push({
      id: `studio-ai:${a.month}`,
      at: r.occurredAt.toISOString(),
      title: `Studio AI use for ${monthName(a.month)}: GHS ${Number(a.amount).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      body: `${a.uses ?? 0} uses. This is Studio's usage figure, not an invoice. Book it when the provider bills (as a bill), or accrue it with a manual journal if you want it in ${monthName(a.month)}.`,
      href: "/ledger/journals",
      tone: "info",
    });
  }
  return out;
}
