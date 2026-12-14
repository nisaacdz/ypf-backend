/**
 * Ingest tokens: one per pipeline and per asset, made by the lead in Pulse. Only the SHA-256 of the token is stored; the
 * token is shown once. It can only post findings for its own asset (never read), expires after 90 days, and can be revoked.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { PulseAssets, PulseIngestSources } from "../../../db/schema/exposure";
import { getAssetRow } from "../assets";
import { audit, db, type Caller } from "../common";

export const TOKEN_DAYS = 90;
const hash = (t: string) => createHash("sha256").update(t).digest("hex");

export async function createSource(caller: Caller, input: { name: string; assetId: string }) {
  const asset = await getAssetRow(input.assetId);
  if (asset.type === "third_party" || asset.type === "device") throw new ApiError("Only YPF's own repos, apps and sites can send scan results.", 422);
  if (!asset.verifiedAt) throw new ApiError(`${asset.name} has not been proven to belong to YPF yet. Prove ownership first, then connect its pipeline.`, 422, "NOT_VERIFIED");
  const token = `ypfp_${randomBytes(32).toString("base64url")}`;
  const expiresAt = new Date(Date.now() + TOKEN_DAYS * 86_400_000);
  const row = await db().transaction(async (tx) => {
    const [r] = await tx.insert(PulseIngestSources).values({ name: input.name.trim(), assetId: asset.id, tokenHash: hash(token), tokenPrefix: token.slice(0, 9), createdBy: caller.actor.constituentId, expiresAt }).returning();
    await audit(tx, caller, "ingest_source.created", { type: "pulse_ingest_source", id: r.id }, { metadata: { name: r.name, asset: asset.name, expiresAt: expiresAt.toISOString() } });
    return r;
  });
  return { id: row.id, name: row.name, assetId: asset.id, asset: asset.name, token, tokenPrefix: row.tokenPrefix, expiresAt: expiresAt.toISOString() };
}

export async function listSources() {
  const rows = await db().select({ s: PulseIngestSources, asset: PulseAssets.name }).from(PulseIngestSources).innerJoin(PulseAssets, eq(PulseAssets.id, PulseIngestSources.assetId)).orderBy(desc(PulseIngestSources.createdAt));
  const now = Date.now();
  return rows.map(({ s, asset }) => ({
    id: s.id, name: s.name, assetId: s.assetId, asset, tokenPrefix: s.tokenPrefix, createdAt: s.createdAt.toISOString(), expiresAt: s.expiresAt.toISOString(),
    lastUsedAt: s.lastUsedAt?.toISOString() ?? null, lastTool: s.lastTool, lastStatus: s.lastStatus,
    status: s.revokedAt ? ("revoked" as const) : s.expiresAt.getTime() < now ? ("expired" as const) : ("active" as const),
  }));
}

export async function revokeSource(caller: Caller, id: string) {
  const [s] = await db().select().from(PulseIngestSources).where(eq(PulseIngestSources.id, id));
  if (!s) throw new ApiError("No such connection.", 404);
  if (s.revokedAt) return;
  await db().transaction(async (tx) => {
    await tx.update(PulseIngestSources).set({ revokedAt: new Date(), revokedBy: caller.actor.constituentId }).where(and(eq(PulseIngestSources.id, id), isNull(PulseIngestSources.revokedAt)));
    await audit(tx, caller, "ingest_source.revoked", { type: "pulse_ingest_source", id }, { metadata: { name: s.name } });
  });
}

/** The pipeline behind a bearer token, or a 401 that says nothing about which part was wrong. */
export async function authenticateToken(header: string | undefined) {
  const m = /^Bearer\s+(ypfp_[A-Za-z0-9_-]{20,80})$/.exec(header ?? "");
  const fail = () => new ApiError("Invalid or expired scan token.", 401, "INGEST_TOKEN");
  if (!m) throw fail();
  const [r] = await db().select({ s: PulseIngestSources, a: PulseAssets }).from(PulseIngestSources).innerJoin(PulseAssets, eq(PulseAssets.id, PulseIngestSources.assetId)).where(eq(PulseIngestSources.tokenHash, hash(m[1])));
  if (!r || r.s.revokedAt || r.s.expiresAt.getTime() < Date.now() || r.a.archivedAt || !r.a.verifiedAt) throw fail();
  return r;
}
