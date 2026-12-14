/** The asset register: what YPF runs and watches, each with an owner. Proof of ownership is in ownership.ts. */
import { randomBytes } from "node:crypto";
import net from "node:net";
import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import { ApiError } from "@/shared/types";
import { Constituents } from "@/db/schema/core";
import { RoleAssignments } from "@/modules/core/public";
import { PulseAssets, PulseFindings } from "../../db/schema/exposure";
import { ASSET_TYPES, OPEN_STATUSES, audit, db, iso, type AssetType, type Caller } from "./common";

export type AssetRow = typeof PulseAssets.$inferSelect;

const HOST_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/** A host name or domain, lower-cased, without scheme, path or port. */
export function normaliseHost(raw: string): string {
  let h = raw.trim().toLowerCase();
  h = h.replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/:\d+$/, "").replace(/\.$/, "");
  if (net.isIP(h)) return h;
  const labels = h.split(".");
  if (labels.length < 2 || h.length > 253 || !labels.every((l) => HOST_LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1])) {
    throw new ApiError("Enter a web address such as donate.ypfafrica.org.", 422);
  }
  return h;
}

/** Repos are "owner/name" or a GitHub URL; the asset name stays the short repo name. */
export function parseRepo(raw: string): { name: string; githubRepo: string | null } {
  const t = raw.trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const full = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(t);
  if (full) return { name: full[2], githubRepo: `${full[1]}/${full[2]}` };
  if (/^[A-Za-z0-9_.-]{2,100}$/.test(t)) return { name: t, githubRepo: null };
  throw new ApiError("Name the repository like YPF-Africa/ypf-backend.", 422);
}

export function normaliseName(type: AssetType, raw: string): { name: string; githubRepo: string | null } {
  if (type === "domain" || type === "app" || type === "host") return { name: normaliseHost(raw), githubRepo: null };
  if (type === "repo") return parseRepo(raw);
  const name = raw.trim();
  if (name.length < 3 || name.length > 120) throw new ApiError("Name the asset (3 to 120 characters).", 422);
  return { name, githubRepo: null };
}

export const dto = (a: AssetRow, ownerName: string | null, open = 0) => ({
  id: a.id,
  type: a.type as AssetType,
  name: a.name,
  owner: a.ownerId ?? "",
  ownerName: ownerName ?? "Nobody yet",
  ownerTeam: a.ownerTeam,
  criticality: a.criticality as "crown" | "high" | "medium" | "low",
  dataHeld: a.dataHeld,
  exposure: a.exposure as "internet" | "internal",
  githubRepo: a.githubRepo,
  tags: a.tags,
  verifiedAt: iso(a.verifiedAt),
  verifyMethod: a.verifyMethod as "github_app" | "dns_txt" | "well_known" | "manual" | null,
  /** Not a secret: it is meant to be published in DNS or on the site to prove ownership. */
  verifyToken: a.verifiedAt ? null : a.verifyToken,
  lastScanAt: iso(a.lastScanAt),
  openFindings: open,
});

export const nameOfPerson = (c: { firstName: string; lastName: string; preferredName: string | null }) => `${c.preferredName || c.firstName} ${c.lastName}`.trim();

/** Names for a set of people ids. */
export async function peopleNames(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return new Map();
  const rows = await db().select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName }).from(Constituents).where(inArray(Constituents.id, unique));
  return new Map(rows.map((r) => [r.id, nameOfPerson(r)]));
}

export async function listAssets() {
  const rows = await db().select().from(PulseAssets).where(isNull(PulseAssets.archivedAt)).orderBy(PulseAssets.type, PulseAssets.name);
  const [names, opens] = await Promise.all([
    peopleNames(rows.map((r) => r.ownerId)),
    db().select({ assetId: PulseFindings.assetId, n: count() }).from(PulseFindings).where(inArray(PulseFindings.status, [...OPEN_STATUSES])).groupBy(PulseFindings.assetId),
  ]);
  const openBy = new Map(opens.map((o) => [o.assetId, o.n]));
  return rows.map((r) => dto(r, r.ownerId ? names.get(r.ownerId) ?? null : null, openBy.get(r.id) ?? 0));
}

export async function getAssetRow(id: string): Promise<AssetRow> {
  const [a] = await db().select().from(PulseAssets).where(and(eq(PulseAssets.id, id), isNull(PulseAssets.archivedAt)));
  if (!a) throw new ApiError("That asset isn't in the register.", 404);
  return a;
}

export interface AssetInput {
  type: AssetType;
  name: string;
  owner: string;
  ownerTeam?: string | null;
  criticality: "crown" | "high" | "medium" | "low";
  exposure: "internet" | "internal";
  dataHeld: string[];
  githubRepo?: string | null;
  tags?: string[];
}

async function requireOwner(ownerId: string): Promise<void> {
  const [c] = await db().select({ id: Constituents.id }).from(Constituents).where(eq(Constituents.id, ownerId));
  if (!c) throw new ApiError("Choose an owner from the YPF directory.", 422);
}

export async function createAsset(caller: Caller, input: AssetInput) {
  if (!ASSET_TYPES.includes(input.type)) throw new ApiError("Unknown asset type.", 422);
  const { name, githubRepo } = normaliseName(input.type, input.name);
  await requireOwner(input.owner);
  const row = await db().transaction(async (tx) => {
    const [dupe] = await tx.select({ id: PulseAssets.id }).from(PulseAssets).where(and(eq(PulseAssets.type, input.type), sql`lower(${PulseAssets.name}) = ${name.toLowerCase()}`));
    if (dupe) throw new ApiError("That asset is already listed.", 409);
    const [a] = await tx
      .insert(PulseAssets)
      .values({
        type: input.type, name, ownerId: input.owner, ownerTeam: input.ownerTeam ?? null, criticality: input.criticality, exposure: input.exposure,
        dataHeld: input.dataHeld, githubRepo: input.githubRepo ?? githubRepo, tags: input.tags ?? [], verifyToken: randomBytes(12).toString("hex"), createdBy: caller.actor.constituentId,
      })
      .returning();
    await audit(tx, caller, "asset.added", { type: "pulse_asset", id: a.id }, { after: { type: a.type, name: a.name, owner: a.ownerId, criticality: a.criticality } });
    return a;
  });
  return row;
}

export async function updateAsset(caller: Caller, id: string, patch: Partial<Omit<AssetInput, "type" | "name">> & { archive?: boolean }) {
  const before = await getAssetRow(id);
  if (patch.owner) await requireOwner(patch.owner);
  await db().transaction(async (tx) => {
    await tx
      .update(PulseAssets)
      .set({
        ...(patch.owner ? { ownerId: patch.owner } : {}),
        ...(patch.ownerTeam !== undefined ? { ownerTeam: patch.ownerTeam } : {}),
        ...(patch.criticality ? { criticality: patch.criticality } : {}),
        ...(patch.exposure ? { exposure: patch.exposure } : {}),
        ...(patch.dataHeld ? { dataHeld: patch.dataHeld } : {}),
        ...(patch.githubRepo !== undefined ? { githubRepo: patch.githubRepo } : {}),
        ...(patch.tags ? { tags: patch.tags } : {}),
        ...(patch.archive ? { archivedAt: new Date() } : {}),
        updatedAt: new Date(),
      })
      .where(eq(PulseAssets.id, id));
    await audit(tx, caller, patch.archive ? "asset.archived" : "asset.updated", { type: "pulse_asset", id }, { before: { owner: before.ownerId, criticality: before.criticality, exposure: before.exposure }, after: patch });
  });
}

/** People who hold a Pulse role: who an asset or finding can be given to. */
export async function listOwners() {
  const rows = await db()
    .selectDistinct({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName, email: Constituents.email, orgEmail: Constituents.orgEmail })
    .from(RoleAssignments)
    .innerJoin(Constituents, eq(Constituents.id, RoleAssignments.constituentId))
    .where(and(sql`${RoleAssignments.role} LIKE 'pulse.%'`, isNull(RoleAssignments.revokedAt), sql`${RoleAssignments.role} <> 'pulse.board_viewer'`));
  return rows.map((r) => ({ id: r.id, name: nameOfPerson(r), email: r.orgEmail ?? r.email })).sort((a, b) => a.name.localeCompare(b.name));
}
