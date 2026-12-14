/**
 * GitHub issues for findings (FX-3). With a fine-grained token in `PULSE_GITHUB_TOKEN` (or `GITHUB_TOKEN`) that can write
 * issues on the repo, Pulse creates a real issue. Without it, Pulse says so and records a link to an issue the person made
 * by hand. It never pretends. The issue text holds the explanation and fix only: no evidence, never a secret.
 */
import { eq } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseFindings } from "../../db/schema/exposure";
import { addEvent, audit, db, refOf, type Caller, type Viewer } from "./common";
import { loadFinding } from "./findings";
import { requireCanAct, ISSUE_URL } from "./updates";

const token = () => process.env.PULSE_GITHUB_TOKEN || process.env.GITHUB_TOKEN || "";
export const githubConnected = (): boolean => token().length > 0;

export function issueDraft(f: { refNo: number; title: string; severity: string; location: string; impact: string; fix: string; dueAt: Date }, assetName: string) {
  return {
    title: `[${refOf(f.refNo)}] ${f.title}`.slice(0, 250),
    body: [`**Severity:** ${f.severity} · **Asset:** ${assetName} · **Fix by:** ${f.dueAt.toISOString().slice(0, 10)}`, `**Where:** ${f.location}`, "", "### What it means", f.impact, "", "### How to fix it", f.fix, "", `Opened from YPF Pulse (${refOf(f.refNo)}). Pulse closes the finding after a verify scan no longer reports it.`].join("\n"),
  };
}

async function save(caller: Caller, id: string, refNo: number, number: number, url: string, how: string) {
  await db().transaction(async (tx) => {
    await tx.update(PulseFindings).set({ githubIssue: number, issueUrl: url, updatedAt: new Date() }).where(eq(PulseFindings.id, id));
    await addEvent(tx, id, caller.actor.constituentId, "issue", `${how} #${number}: ${url}`);
    await audit(tx, caller, "finding.issue_linked", { type: "pulse_finding", id }, { metadata: { ref: refOf(refNo), url, created: how.startsWith("GitHub issue created") } });
  });
}

/** Creates an issue in the asset's repo. Refuses honestly when GitHub is not connected. */
export async function createIssue(caller: Caller, v: Viewer, id: string): Promise<{ number: number; url: string }> {
  const { f, asset } = await loadFinding(v, id);
  requireCanAct(v, f);
  if (f.githubIssue && f.issueUrl) return { number: f.githubIssue, url: f.issueUrl };
  if (!githubConnected()) throw new ApiError("GitHub isn't connected to Pulse yet (no access token is set), so Pulse can't create the issue. Create it on GitHub and paste its link here.", 409, "GITHUB_NOT_CONNECTED");
  if (!asset.githubRepo) throw new ApiError(`${asset.name} has no GitHub repository set. Add it as owner/name on the asset.`, 422, "NO_REPO");
  const draft = issueDraft(f, asset.name);
  let res: Response;
  try {
    res = await fetch(`https://api.github.com/repos/${asset.githubRepo}/issues`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token()}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", "User-Agent": "YPF-Pulse" },
      body: JSON.stringify({ title: draft.title, body: draft.body, labels: ["security"] }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new ApiError("Could not reach GitHub. Try again in a minute.", 502);
  }
  if (!res.ok) throw new ApiError(res.status === 401 || res.status === 403 || res.status === 404 ? "GitHub refused: the token can't write issues on that repository." : `GitHub answered ${res.status}.`, 502, "GITHUB_REFUSED");
  const j = (await res.json()) as { number: number; html_url: string };
  await save(caller, id, f.refNo, j.number, j.html_url, "GitHub issue created");
  return { number: j.number, url: j.html_url };
}

/** Records the link to an issue made by hand (the honest path when GitHub isn't connected). */
export async function linkIssue(caller: Caller, v: Viewer, id: string, url: string): Promise<{ number: number; url: string }> {
  const { f } = await loadFinding(v, id);
  requireCanAct(v, f);
  if (!ISSUE_URL.test(url)) throw new ApiError("Paste the issue's GitHub link (https://github.com/…/issues/12).", 422);
  const number = Number(url.split("/").pop());
  await save(caller, id, f.refNo, number, url, "GitHub issue linked (made by hand)");
  return { number, url };
}
