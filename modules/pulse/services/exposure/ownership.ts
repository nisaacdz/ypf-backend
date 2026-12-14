/**
 * Proof that YPF owns a target (guardrail 06 §2). Nothing unproven is ever actively scanned.
 *  - domains, apps, servers: a TXT record `ypf-pulse-verify=<token>` on the name or on `_ypf-pulse.<name>`,
 *    or the same text in `https://<name>/.well-known/ypf-pulse.txt`;
 *  - repos and cloud resources: the lead confirms by hand (needs the approval PIN, always audited);
 *  - third parties and people's devices are never scanned, so they can never be verified.
 */
import dns from "node:dns";
import { eq } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseAssets } from "../../db/schema/exposure";
import { getAssetRow, type AssetRow } from "./assets";
import { audit, db, type AssetType, type Caller } from "./common";
import { probe, resolvePublic, withTimeout } from "./netsafe";

export type VerifyMethod = "dns_txt" | "well_known" | "manual";
export const SCANNABLE: AssetType[] = ["domain", "app", "host"];

export function methodsFor(type: AssetType): VerifyMethod[] {
  if (type === "third_party" || type === "device") return [];
  return SCANNABLE.includes(type) ? ["dns_txt", "well_known", "manual"] : ["manual"];
}

export const proofText = (a: Pick<AssetRow, "verifyToken">) => `ypf-pulse-verify=${a.verifyToken}`;

/** What the person must do, in plain words, for the screen. */
export function instructions(a: AssetRow) {
  const t = proofText(a);
  return {
    methods: methodsFor(a.type as AssetType),
    dns: SCANNABLE.includes(a.type as AssetType) ? { name: `_ypf-pulse.${a.name}`, alsoAccepted: a.name, type: "TXT", value: t } : null,
    wellKnown: SCANNABLE.includes(a.type as AssetType) ? { url: `https://${a.name}/.well-known/ypf-pulse.txt`, content: t } : null,
  };
}

type Outcome = { found: true } | { found: false; reason: string; definite: boolean };

/** TXT lookup; `definite` is true only when DNS answered that the record is not there (not on timeouts). */
export async function checkDns(a: Pick<AssetRow, "name" | "verifyToken">): Promise<Outcome> {
  const want = proofText(a);
  let sawAnswer = false;
  for (const name of [`_ypf-pulse.${a.name}`, a.name]) {
    try {
      const records = await withTimeout(dns.promises.resolveTxt(name));
      sawAnswer = true;
      if (records.some((r) => r.join("").trim() === want)) return { found: true };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENODATA" || code === "ENOTFOUND") sawAnswer = true;
    }
  }
  return { found: false, definite: sawAnswer, reason: `No TXT record "${want}" was found on ${a.name} or _ypf-pulse.${a.name}. DNS changes can take a few minutes to reach us.` };
}

export async function checkWellKnown(a: Pick<AssetRow, "name" | "verifyToken">): Promise<Outcome> {
  const want = proofText(a);
  try {
    await resolvePublic(a.name);
    const r = await probe(`https://${a.name}/.well-known/ypf-pulse.txt`, { maxBytes: 4096 });
    if (r.status === 200 && r.body.split(/\r?\n/).some((l) => l.trim() === want)) return { found: true };
    return { found: false, definite: r.status === 404 || r.status === 200, reason: r.status === 200 ? `The file is there but does not contain "${want}".` : `https://${a.name}/.well-known/ypf-pulse.txt answered ${r.status}.` };
  } catch (e) {
    return { found: false, definite: false, reason: (e as Error).message };
  }
}

/** Re-runs one proof check without changing anything. */
export function runCheck(a: AssetRow, method: Exclude<VerifyMethod, "manual">): Promise<Outcome> {
  return method === "dns_txt" ? checkDns(a) : checkWellKnown(a);
}

async function markVerified(caller: Caller, a: AssetRow, method: VerifyMethod, reason?: string) {
  await db().transaction(async (tx) => {
    await tx.update(PulseAssets).set({ verifiedAt: new Date(), verifyMethod: method, verifiedBy: caller.actor.constituentId, updatedAt: new Date() }).where(eq(PulseAssets.id, a.id));
    await audit(tx, caller, "asset.verified", { type: "pulse_asset", id: a.id }, { metadata: { name: a.name, method }, reason });
  });
}

/**
 * Proves ownership. Without `method`, tries DNS then the well-known file for web names. `manual` is the lead's
 * confirmation (the router checks that person's permission and PIN) and needs a reason that is kept in the audit log.
 */
export async function verifyAsset(caller: Caller, id: string, opts: { method?: VerifyMethod; reason?: string } = {}) {
  const a = await getAssetRow(id);
  if (a.type === "third_party") throw new ApiError("Third parties are never scanned; track them in the admin accounts register.", 422, "NEVER_SCANNED");
  if (a.type === "device") throw new ApiError("Staff devices are checked by their owners, not scanned.", 422, "NEVER_SCANNED");
  if (opts.method === "manual") {
    if ((opts.reason ?? "").trim().length < 10) throw new ApiError("Say how you know YPF owns this (at least 10 characters).", 422);
    await markVerified(caller, a, "manual", opts.reason!.trim());
    return { verified: true, method: "manual" as const };
  }
  if (!SCANNABLE.includes(a.type as AssetType)) throw new ApiError("Repos and cloud resources are confirmed by the lead by hand.", 422, "MANUAL_ONLY");
  const methods: Exclude<VerifyMethod, "manual">[] = opts.method ? [opts.method] : ["dns_txt", "well_known"];
  const reasons: string[] = [];
  for (const m of methods) {
    const r = await runCheck(a, m);
    if (r.found) {
      await markVerified(caller, a, m);
      return { verified: true, method: m };
    }
    reasons.push(r.reason);
  }
  throw new ApiError(reasons.join(" "), 422, "NOT_PROVEN");
}

/** Guardrail: refuses any active scan of a target that is not proven. Called by every scan runner. */
export function requireProven(a: AssetRow): void {
  if (a.type === "third_party" || a.type === "device") throw new ApiError("This kind of asset is never scanned.", 422, "NEVER_SCANNED");
  if (!a.verifiedAt) throw new ApiError(`${a.name} has not been proven to belong to YPF yet, so Pulse will not scan it.`, 422, "NOT_VERIFIED");
}

/** Takes the proof away (the record is gone: the domain may have moved on). Scanning stops at once. */
export async function withdrawProof(a: AssetRow, why: string): Promise<void> {
  await db().transaction(async (tx) => {
    await tx.update(PulseAssets).set({ verifiedAt: null, verifyMethod: null, verifiedBy: null, updatedAt: new Date() }).where(eq(PulseAssets.id, a.id));
    await audit(tx, { system: true }, "asset.proof_withdrawn", { type: "pulse_asset", id: a.id }, { metadata: { name: a.name, was: a.verifyMethod }, reason: why });
  });
}
