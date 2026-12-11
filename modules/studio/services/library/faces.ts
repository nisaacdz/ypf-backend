/**
 * Face regions: boxes people draw on a picture and decide on. There is no face recognition or
 * identification anywhere: a person marks where someone is and says whether they consented
 * (and who they are in the register), must be blurred, or can't be identified (back of a head,
 * a distant crowd). Whoever decides is recorded.
 */
import { and, eq } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { StudioConsentPeople, StudioFaceRegions, StudioAssets, type StudioBox } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import { refreshAssetStatuses } from "../consent";
import { accessFor, type Viewer } from "./access";
import { visibleAsset } from "./assets";
import { auditLib } from "./audit";
import { visiblePersonFor } from "./peopleAccess";

export type Decision = "consented" | "blur" | "not_identifiable" | "undecided";

async function editableAsset(v: Viewer, assetId: string) {
  accessFor(v, P.CONSENT_EDIT);
  const { row } = await visibleAsset(v, assetId, P.CONSENT_EDIT);
  if (row.kind === "graphic") throw new ApiError("Designs and exported graphics have no faces to check.", 422);
  return row;
}

export async function addFace(v: Viewer, assetId: string, box: StudioBox, possibleMinor: boolean): Promise<string> {
  const asset = await editableAsset(v, assetId);
  return dbClient.db.transaction(async (tx) => {
    const [f] = await tx.insert(StudioFaceRegions).values({ assetId, box, possibleMinor, source: "person", createdBy: v.constituentId }).returning({ id: StudioFaceRegions.id });
    await refreshAssetStatuses([asset.id], tx);
    await auditLib(tx, v, "face.added", { type: "studio_asset", id: assetId }, { faceId: f.id, possibleMinor });
    return f.id;
  });
}

/** "I've marked every face": the picture can now be judged on its faces instead of "not checked". */
export async function finishFaceCheck(v: Viewer, assetId: string): Promise<void> {
  const asset = await editableAsset(v, assetId);
  await dbClient.db.transaction(async (tx) => {
    await tx.update(StudioAssets).set({ facesChecked: true, unreviewed: false, updatedAt: new Date() }).where(eq(StudioAssets.id, asset.id));
    await refreshAssetStatuses([asset.id], tx);
    const faces = await tx.select({ id: StudioFaceRegions.id }).from(StudioFaceRegions).where(eq(StudioFaceRegions.assetId, asset.id));
    await auditLib(tx, v, "faces.checked", { type: "studio_asset", id: assetId }, { faces: faces.length });
  });
}

export async function decideFace(v: Viewer, assetId: string, faceId: string, decision: Decision, personId: string | null): Promise<void> {
  const asset = await editableAsset(v, assetId);
  const [face] = await dbClient.db.select().from(StudioFaceRegions).where(and(eq(StudioFaceRegions.id, faceId), eq(StudioFaceRegions.assetId, assetId))).limit(1);
  if (!face) throw new ApiError("Not found", 404);

  if (decision === "consented") {
    if (!personId) throw new ApiError("Choose who this is from the consent register.", 422);
    await visiblePersonFor(v, personId);
    const [p] = await dbClient.db.select().from(StudioConsentPeople).where(eq(StudioConsentPeople.id, personId)).limit(1);
    if (!p) throw new ApiError("Choose who this is from the consent register.", 422);
    if (face.possibleMinor && p.isGroupSheet) throw new ApiError("Event sign-in sheets cover adults only. A child needs a parent or guardian's consent.", 422, "MINOR_NEEDS_GUARDIAN");
    if (p.isMinor && !p.guardianName?.trim()) throw new ApiError("This child's consent has no guardian recorded.", 422, "MINOR_NEEDS_GUARDIAN");
  } else if (personId) {
    throw new ApiError("Only a consented face is linked to a person.", 422);
  }
  if (decision === "not_identifiable" && face.possibleMinor) throw new ApiError("A face that may be a child needs a guardian's consent or a blur. It can't be marked not identifiable.", 422, "MINOR_NEEDS_GUARDIAN");

  await dbClient.db.transaction(async (tx) => {
    await tx
      .update(StudioFaceRegions)
      .set({ decision, consentPersonId: decision === "consented" ? personId : null, decidedBy: decision === "undecided" ? null : v.constituentId, decidedAt: decision === "undecided" ? null : new Date() })
      .where(eq(StudioFaceRegions.id, faceId));
    await refreshAssetStatuses([asset.id], tx);
    await auditLib(tx, v, "face.decided", { type: "studio_asset", id: assetId }, { faceId, before: face.decision, decision, personId: decision === "consented" ? personId : null });
  });
}

