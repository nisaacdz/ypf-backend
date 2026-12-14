/** Findings entered by a person: pen-test reports, audit notes, responsible-disclosure reports (VF-9). */
import { eq } from "drizzle-orm";
import { Constituents } from "@/db/schema/core";
import { ApiError } from "@/shared/types";
import { PulseFindings } from "../../db/schema/exposure";
import { getAssetRow, nameOfPerson } from "./assets";
import { audit, db, refOf, type Caller, type Severity } from "./common";
import { tellOwner } from "./notify";
import { redactText } from "./redact";
import { fingerprintOf, upsertFindings, type NormalizedFinding } from "./upsert";

export interface ManualInput {
  title: string;
  severity: Severity;
  assetId: string;
  location: string;
  impact: string;
  fix: string;
  owner: string;
  source: string;
  /** Who is recorded as having decided the severity, when not the caller (system entries). */
  actorId?: string | null;
}

export async function addManualFinding(caller: Caller | null, input: ManualInput): Promise<{ id: string; refNo: number }> {
  const asset = await getAssetRow(input.assetId);
  const [owner] = await db().select().from(Constituents).where(eq(Constituents.id, input.owner));
  if (!owner) throw new ApiError("Choose an owner from the YPF directory.", 422);
  const by = caller?.actor.constituentId ?? input.actorId ?? null;
  const [me] = by ? await db().select().from(Constituents).where(eq(Constituents.id, by)) : [];
  const source = redactText(input.source, 80).trim() || "Manual entry";
  const item: NormalizedFinding = {
    tool: source, ruleId: "manual", toolSeverity: input.severity, title: input.title, kind: "manual", ruleFamily: `manual:${source.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
    locationKey: `${input.title.toLowerCase().trim()}|${input.location.toLowerCase().trim()}`, location: input.location, impact: input.impact, fix: input.fix,
  };
  const r = await upsertFindings({ asset, items: [item], actorId: by, ownerId: input.owner, fixedSeverity: { severity: input.severity, reason: `Set by ${me ? nameOfPerson(me) : "Pulse"} (${source})` } });
  const [row] = await db().select({ id: PulseFindings.id, refNo: PulseFindings.refNo }).from(PulseFindings).where(eq(PulseFindings.fingerprint, fingerprintOf(asset.id, item)));
  if (!r.created) throw new ApiError(`That finding is already recorded${row ? ` as ${refOf(row.refNo)}` : ""}.`, 409);
  await audit(db(), caller ?? { system: true }, "finding.added_manually", { type: "pulse_finding", id: row.id }, { metadata: { source, severity: input.severity, asset: asset.name } });
  if (input.owner !== by) await tellOwner(input.owner, { id: row.id, refNo: row.refNo, title: input.title }, "is a new finding for you", input.severity === "critical" || input.severity === "high" ? "bad" : "warn", `exposure-manual:${row.id}`);
  return row;
}
