/**
 * Where each credit and quota number comes from. Honest sources only:
 *   sms       Arkesel's balance API when ARKESEL_API_KEY is set, otherwise top-ups people recorded minus the
 *             segments counted in app.sms_messages ("estimated"), otherwise "no balance known".
 *   email     sends and failures from the job queue (pg-boss keeps about a week). SMTP gives no bounce data, so bounce rate is not measured.
 *   paystack  the Paystack balance API with the platform's own secret; "not connected" when it can't be read.
 *   ai        Studio's own spend table (GHS) and the core AI gateway's token log for Finance and People.
 *   storage   the size of Pulse's database and its biggest parts. Files kept in Azure Blob are not measured yet.
 */
import { sql } from "drizzle-orm";
import variables from "@/configs/env";
import logger from "@/configs/logger";
import { getArkeselBalance } from "@/shared/utils/sms";
import { rows } from "./common";
import { hasPgBoss } from "./queues";

export interface Reading {
  /** null = no number is known (the card says so). */
  balance: number | null;
  limit: number | null;
  estimated: boolean;
  hasApi: boolean;
  connected: boolean;
  note: string | null;
  /** Last 14 days, oldest first; null = no data for that day. */
  dailyUse: (number | null)[];
  extra: Record<string, string | number>;
}
export interface ProviderRow { key: string; quota: number | null; floor: number | null }

const DAYS = 14;
const fill = (found: { ago: number; v: number }[]): (number | null)[] => {
  const out: (number | null)[] = Array(DAYS).fill(null);
  for (const f of found) { const i = DAYS - 1 - f.ago; if (i >= 0 && i < DAYS) out[i] = f.v; }
  return out;
};

export async function readSms(p: ProviderRow, topups: { at: Date; units: number }[]): Promise<Reading> {
  const used = await rows<{ ago: number; v: string }>(sql`SELECT (current_date - created_at::date)::int AS ago, coalesce(sum(segment_count), 0) AS v FROM app.sms_messages WHERE status = 'SENT' AND created_at > now() - interval '14 days' GROUP BY 1`);
  const dailyUse = fill(used.map((u) => ({ ago: u.ago, v: Number(u.v) })));
  for (let i = 0; i < DAYS; i++) if (dailyUse[i] === null) dailyUse[i] = 0;
  const [f] = await rows<{ failed: string; sent: string }>(sql`SELECT count(*) FILTER (WHERE status = 'FAILED') AS failed, count(*) FILTER (WHERE status = 'SENT') AS sent FROM app.sms_messages WHERE created_at > now() - interval '7 days'`);
  const extra: Record<string, string | number> = { "Used for": "Sign-in codes, alerts and announcements", "Failed (7 days)": Number(f?.failed ?? 0) };
  if (variables.services.arkesel.sandbox) extra["Mode"] = "Sandbox (messages are not delivered)";
  if (variables.services.arkesel.apiKey) {
    const bal = await getArkeselBalance().catch(() => null);
    if (bal?.configured) return { balance: bal.balance, limit: null, estimated: false, hasApi: true, connected: true, note: null, dailyUse, extra };
    extra["Provider"] = "Pulse couldn't reach Arkesel just now";
  }
  if (topups.length) {
    const first = topups.reduce((m, t) => (t.at < m ? t.at : m), topups[0].at);
    const [s] = await rows<{ v: string }>(sql`SELECT coalesce(sum(segment_count), 0) AS v FROM app.sms_messages WHERE status = 'SENT' AND created_at >= ${first.toISOString()}::timestamptz`);
    const added = topups.reduce((n, t) => n + t.units, 0);
    return { balance: Math.max(0, added - Number(s.v)), limit: null, estimated: true, hasApi: false, connected: true, note: "Worked out from the top-ups you recorded minus messages sent. Set ARKESEL_API_KEY to read the real balance.", dailyUse, extra };
  }
  return { balance: null, limit: null, estimated: false, hasApi: false, connected: false, note: "No balance is known. Set ARKESEL_API_KEY, or record your last top-up.", dailyUse, extra };
}

const RECIPIENTS = sql`CASE WHEN jsonb_typeof(data -> 'to') = 'array' THEN jsonb_array_length(data -> 'to') ELSE 1 END`;
export async function readEmail(p: ProviderRow): Promise<Reading> {
  if (!(await hasPgBoss())) return { balance: null, limit: p.quota, estimated: false, hasApi: false, connected: false, note: "The job queue isn't set up yet, so sends can't be counted.", dailyUse: Array(DAYS).fill(null), extra: {} };
  const found = await rows<{ ago: number; state: string; v: string }>(sql`
    SELECT (current_date - created_on::date)::int AS ago, state, sum(${RECIPIENTS}) AS v FROM (
      SELECT created_on, state, data FROM pgboss.job WHERE name IN ('send-email', 'send-bulk-email') AND created_on > now() - interval '14 days'
      UNION ALL SELECT created_on, state, data FROM pgboss.archive WHERE name IN ('send-email', 'send-bulk-email') AND created_on > now() - interval '14 days') j
    GROUP BY 1, 2`);
  const sent = fill(found.filter((f) => f.state === "completed").map((f) => ({ ago: f.ago, v: Number(f.v) })));
  const failedToday = Number(found.find((f) => f.state === "failed" && f.ago === 0)?.v ?? 0);
  const failedWeek = found.filter((f) => f.state === "failed" && f.ago < 7).reduce((n, f) => n + Number(f.v), 0);
  const today = sent[DAYS - 1] ?? 0;
  const extra: Record<string, string | number> = { "Failed today": failedToday, "Failed (7 days)": failedWeek, "Bounce rate": "Not measured (SMTP gives no bounce data)" };
  extra["Plan limit"] = p.quota ? `${p.quota.toLocaleString("en-GB")} a day` : "Not set: an engineer sets it here";
  return { balance: today, limit: p.quota, estimated: false, hasApi: false, connected: true, note: "Counted from the job queue, which keeps about a week of history.", dailyUse: sent.map((v) => (v === null ? null : v)), extra };
}

export async function readPaystack(p: ProviderRow): Promise<Reading> {
  const none = (note: string): Reading => ({ balance: null, limit: null, estimated: false, hasApi: true, connected: false, note, dailyUse: Array(DAYS).fill(null), extra: {} });
  const key = variables.services.paystack.secretKey;
  if (!key) return none("PAYSTACK_SECRET isn't set, so Pulse can't read the balance.");
  try {
    const res = await fetch("https://api.paystack.co/balance", { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return none(res.status === 401 ? "Paystack refused the key (401). Check PAYSTACK_SECRET." : `Paystack answered ${res.status}.`);
    const json = (await res.json()) as { data?: { currency: string; balance: number }[] };
    const ghs = json.data?.find((d) => d.currency === "GHS") ?? json.data?.[0];
    if (!ghs) return none("Paystack returned no balance.");
    const extra: Record<string, string | number> = { Currency: ghs.currency };
    if (p.floor) extra["Lowest comfortable balance"] = `GHS ${p.floor.toLocaleString("en-GB")}`;
    return { balance: ghs.balance / 100, limit: null, estimated: false, hasApi: true, connected: true, note: key.startsWith("sk_test") ? "Reading the Paystack TEST account." : null, dailyUse: Array(DAYS).fill(null), extra };
  } catch (e) {
    logger.warn({ err: (e as Error).message }, "Paystack balance could not be read");
    return none("Pulse couldn't reach Paystack just now.");
  }
}

export async function readAiStudio(p: ProviderRow): Promise<Reading> {
  const month = new Date().toISOString().slice(0, 7);
  const probe = await rows<{ ok: boolean }>(sql`SELECT to_regclass('studio.ai_usage') IS NOT NULL AS ok`);
  if (!probe[0]?.ok) return { balance: null, limit: p.quota, estimated: false, hasApi: false, connected: false, note: "Studio's AI usage table isn't there yet.", dailyUse: Array(DAYS).fill(null), extra: {} };
  const [m] = await rows<{ v: string; uses: string }>(sql`SELECT coalesce(sum(cost_ghs), 0) AS v, count(*) AS uses FROM studio.ai_usage WHERE month = ${month}`);
  const [cap] = await rows<{ cap_ghs: string }>(sql`SELECT cap_ghs FROM studio.ai_budgets WHERE month <= ${month} ORDER BY month DESC LIMIT 1`);
  const daily = await rows<{ ago: number; v: string }>(sql`SELECT (current_date - at::date)::int AS ago, sum(cost_ghs) AS v FROM studio.ai_usage WHERE at > now() - interval '14 days' GROUP BY 1`);
  const dailyUse = fill(daily.map((d) => ({ ago: d.ago, v: Number(d.v) })));
  for (let i = 0; i < DAYS; i++) if (dailyUse[i] === null) dailyUse[i] = 0;
  return { balance: Number(m.v), limit: cap ? Number(cap.cap_ghs) : p.quota, estimated: false, hasApi: true, connected: true, note: null, dailyUse, extra: { "AI actions this month": Number(m.uses), "Cap set in": cap ? "Studio → AI budget" : "Not set" } };
}

export async function readAiCore(p: ProviderRow): Promise<Reading> {
  const month = new Date().toISOString().slice(0, 7);
  const byFeature = await rows<{ app: string; v: string }>(sql`SELECT split_part(feature, '.', 1) AS app, sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) AS v FROM core.ai_interactions WHERE to_char(created_at, 'YYYY-MM') = ${month} AND feature NOT LIKE 'studio.%' AND feature NOT LIKE 'aitest.%' GROUP BY 1 ORDER BY 2 DESC`);
  const daily = await rows<{ ago: number; v: string }>(sql`SELECT (current_date - created_at::date)::int AS ago, sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)) AS v FROM core.ai_interactions WHERE created_at > now() - interval '14 days' AND feature NOT LIKE 'studio.%' AND feature NOT LIKE 'aitest.%' GROUP BY 1`);
  const dailyUse = fill(daily.map((d) => ({ ago: d.ago, v: Number(d.v) })));
  for (let i = 0; i < DAYS; i++) if (dailyUse[i] === null) dailyUse[i] = 0;
  const extra: Record<string, string | number> = {};
  const label: Record<string, string> = { finance: "Finance", hr: "People", people: "People", core: "Platform" };
  for (const f of byFeature) extra[`${label[f.app] ?? f.app} (tokens)`] = Number(f.v).toLocaleString("en-GB");
  extra["Priced?"] = "No: the gateway logs tokens, not money";
  return { balance: byFeature.reduce((n, f) => n + Number(f.v), 0), limit: p.quota, estimated: false, hasApi: true, connected: true, note: null, dailyUse, extra };
}

export async function readStorage(p: ProviderRow, history: { at: Date; balance: number }[]): Promise<Reading> {
  const [db] = await rows<{ bytes: string }>(sql`SELECT pg_database_size(current_database()) AS bytes`);
  const parts = await rows<{ part: string; bytes: string }>(sql`
    SELECT CASE WHEN n.nspname = 'studio' AND c.relname = 'blobs' THEN 'Studio files' WHEN n.nspname = 'core' AND c.relname LIKE 'audit%' THEN 'Audit log' WHEN n.nspname = 'pulse' THEN 'Pulse checks' ELSE 'Other' END AS part, sum(pg_total_relation_size(c.oid)) AS bytes
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast', 'pgboss') GROUP BY 1`);
  const gb = (b: number | string) => Number(b) / 1024 ** 3;
  const size = gb(db.bytes);
  const extra: Record<string, string | number> = {};
  for (const x of parts.sort((a, b) => Number(b.bytes) - Number(a.bytes))) extra[x.part] = `${gb(x.bytes).toFixed(2)} GB`;
  extra["Files in Azure Blob"] = "Not measured yet";
  // Growth per day from the hourly readings: the change between the oldest reading in the last 14 days and now.
  const dailyUse: (number | null)[] = Array(DAYS).fill(null);
  const days = new Map<number, number>();
  for (const h of history) days.set(Math.floor((Date.now() - h.at.getTime()) / 86_400_000), h.balance);
  for (let ago = 0; ago < DAYS - 1; ago++) { const a = days.get(ago); const b = days.get(ago + 1); if (a !== undefined && b !== undefined) dailyUse[DAYS - 1 - ago] = Math.max(0, a - b); }
  return { balance: Math.round(size * 100) / 100, limit: p.quota, estimated: false, hasApi: true, connected: true, note: "The database only. Files in Azure Blob aren't measured yet.", dailyUse, extra };
}
