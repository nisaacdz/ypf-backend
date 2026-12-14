/**
 * Where an incident's public update goes, without the respond area knowing who stores status posts.
 *
 * CONTRACT. The run area owns the status page and calls `registerStatusSink` once when it loads, with a function that
 * creates a status post (or adds an update to the post it made earlier for this incident) and returns its id.
 * Until a sink exists, `postStatusUpdate` says plainly that nothing was posted, and the incident still records the update.
 * The text has already been checked here: no addresses, errors or versions (06-guardrails §6).
 */
import { ApiError } from "@/shared/types";

export type StatusState = "investigating" | "identified" | "monitoring" | "resolved";
export interface StatusUpdateInput {
  title: string;
  state: StatusState;
  /** Service names or keys, as the run area knows them. */
  services: string[];
  body: string;
  /** Lets the sink add to the same post on the next update. */
  incidentId: string;
  by: string;
}
type StatusSink = (input: StatusUpdateInput) => Promise<{ id: string; href?: string }>;
let sink: StatusSink | null = null;
export const registerStatusSink = (s: StatusSink): void => void (sink = s);
export const statusPageConnected = (): boolean => sink !== null;

/** Anything that helps an attacker or confuses staff stays off the status page. */
const TECHNICAL = /\b(\d{1,3}\.){3}\d{1,3}\b|stack ?trace|exception|ECONN|postgres|redis|\bv?\d+\.\d+\.\d+\b|:\d{4}\b|password|api[ -]?key|token/i;
export function checkStatusText(body: string): void {
  if (body.trim().length < 10) throw new ApiError("Write a short update people can understand.", 422);
  if (TECHNICAL.test(body)) throw new ApiError("Keep technical details (addresses, errors, versions, keys) off the status page.", 422, "STATUS_TECHNICAL");
}

export async function postStatusUpdate(input: StatusUpdateInput): Promise<{ posted: boolean; id: string | null; href: string | null; reason: string | null }> {
  checkStatusText(input.body);
  if (!sink) return { posted: false, id: null, href: null, reason: "The status page isn't connected yet, so this was kept on the incident only." };
  const r = await sink(input);
  return { posted: true, id: r.id, href: r.href ?? null, reason: null };
}
