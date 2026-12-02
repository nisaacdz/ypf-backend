import { and, desc, eq, isNull } from "drizzle-orm";

import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { ApiError, type AuthenticatedUser } from "@/shared/types";
import type { WorkspaceRecordKind } from "@/shared/utils/workspaceRecordFields";
import {
  canAccessCommitteeLive,
  canManageCommitteeLive,
  isSystemAdminLive,
} from "./workspaceAccessService";

export type WorkspaceRecordPriority = "LOW" | "MEDIUM" | "HIGH" | "URGENT";
export type WorkspaceRecordFields = Record<string, string | number | boolean>;

export type WorkspaceRecord = {
  id: string;
  committeeId: string;
  workspace: WorkspaceRecordKind;
  area: string;
  category: string;
  title: string;
  status: string;
  priority: WorkspaceRecordPriority;
  owner?: string;
  details: string;
  outcome?: string;
  fields: WorkspaceRecordFields;
  authorId: string;
  authorName: string;
  createdAt: Date;
  updatedAt: Date;
};

export type WorkspaceRecordInput = {
  workspace: WorkspaceRecordKind;
  area: string;
  category: string;
  title: string;
  status: string;
  priority: WorkspaceRecordPriority;
  owner?: string;
  details: string;
  outcome?: string;
  fields: Record<string, unknown>;
};

const R = schema.WorkspaceRecords;

/** Drops empty text so "cleared" fields are not stored as "". */
function cleanFields(fields: Record<string, unknown>): WorkspaceRecordFields {
  const out: WorkspaceRecordFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string" && value.trim() !== "") out[key] = value.trim();
  }
  return out;
}

async function selectRecords(conditions: ReturnType<typeof eq>[]) {
  const rows = await dbClient.db
    .select({
      id: R.id,
      committeeId: R.committeeId,
      workspace: R.workspace,
      area: R.area,
      category: R.category,
      title: R.title,
      status: R.status,
      priority: R.priority,
      owner: R.owner,
      details: R.details,
      outcome: R.outcome,
      fields: R.fields,
      authorId: R.createdBy,
      authorFirstName: schema.Constituents.firstName,
      authorLastName: schema.Constituents.lastName,
      createdAt: R.createdAt,
      updatedAt: R.updatedAt,
    })
    .from(R)
    .innerJoin(schema.Constituents, eq(R.createdBy, schema.Constituents.id))
    .where(and(isNull(R.deletedAt), ...conditions))
    .orderBy(desc(R.createdAt));

  return rows.map(
    ({ authorFirstName, authorLastName, owner, outcome, ...row }): WorkspaceRecord => ({
      ...row,
      owner: owner ?? undefined,
      outcome: outcome ?? undefined,
      fields: row.fields ?? {},
      authorName: `${authorFirstName} ${authorLastName}`.trim(),
    }),
  );
}

/** All live records of one workspace in a committee (no permission check). */
export function loadWorkspaceRecords(committeeId: string, workspace: WorkspaceRecordKind) {
  return selectRecords([eq(R.committeeId, committeeId), eq(R.workspace, workspace)]);
}

/**
 * The records shaped like the old JSON notes, so the monthly report builders
 * (which parse `body`) keep working unchanged.
 */
export async function loadWorkspaceRecordsAsNotes(
  committeeId: string,
  workspace: WorkspaceRecordKind,
) {
  const records = await loadWorkspaceRecords(committeeId, workspace);
  return records.map((record) => ({
    id: record.id,
    createdAt: record.createdAt,
    authorName: record.authorName,
    body: JSON.stringify({
      ...record.fields,
      kind: `ypf.${workspace}.record.v1`,
      area: record.area,
      category: record.category,
      title: record.title,
      status: record.status,
      priority: record.priority,
      owner: record.owner,
      details: record.details,
      outcome: record.outcome,
    }),
  }));
}

export async function getWorkspaceRecords({
  committeeId,
  workspace,
  area,
  user,
}: {
  committeeId: string;
  workspace?: WorkspaceRecordKind;
  area?: string;
  user: AuthenticatedUser;
}): Promise<WorkspaceRecord[]> {
  if (!(await canAccessCommitteeLive(user, committeeId))) {
    throw new ApiError("You don't have permission to access this workspace", 403);
  }
  const conditions = [eq(R.committeeId, committeeId)];
  if (workspace) conditions.push(eq(R.workspace, workspace));
  if (area) conditions.push(eq(R.area, area));
  return selectRecords(conditions);
}

export async function createWorkspaceRecord({
  committeeId,
  record,
  user,
}: {
  committeeId: string;
  record: WorkspaceRecordInput;
  user: AuthenticatedUser;
}): Promise<string> {
  if (!(await canAccessCommitteeLive(user, committeeId))) {
    throw new ApiError("You don't have permission to access this workspace", 403);
  }

  const [row] = await dbClient.db
    .insert(R)
    .values({
      committeeId,
      ...record,
      owner: record.owner || null,
      outcome: record.outcome || null,
      fields: cleanFields(record.fields),
      createdBy: user.constituentId,
    })
    .returning({ id: R.id });

  return row.id;
}

async function findLiveRecord(recordId: string) {
  const record = await dbClient.db.query.WorkspaceRecords.findFirst({
    where: eq(R.id, recordId),
  });
  if (!record || record.deletedAt) throw new ApiError("Workspace record not found", 404);
  return record;
}

export async function updateWorkspaceRecord({
  recordId,
  record,
  user,
}: {
  recordId: string;
  record: WorkspaceRecordInput;
  user: AuthenticatedUser;
}): Promise<string> {
  const existing = await findLiveRecord(recordId);
  if (existing.workspace !== record.workspace) {
    throw new ApiError("A record can't be moved to another workspace", 400);
  }

  const canManage = await canManageCommitteeLive(user, existing.committeeId);
  if (!canManage && existing.createdBy !== user.constituentId) {
    throw new ApiError(
      "Only the record author, a workspace chair, or an admin can update this record",
      403,
    );
  }

  await dbClient.db
    .update(R)
    .set({
      area: record.area,
      category: record.category,
      title: record.title,
      status: record.status,
      priority: record.priority,
      owner: record.owner || null,
      details: record.details,
      outcome: record.outcome || null,
      fields: cleanFields(record.fields),
      updatedBy: user.constituentId,
      updatedAt: new Date(),
    })
    .where(eq(R.id, recordId));

  return recordId;
}

export async function deleteWorkspaceRecord({
  recordId,
  user,
}: {
  recordId: string;
  user: AuthenticatedUser;
}): Promise<void> {
  const existing = await findLiveRecord(recordId);

  if (!(await isSystemAdminLive(user)) && existing.createdBy !== user.constituentId) {
    throw new ApiError("Only the record author or an admin can delete this record", 403);
  }

  await dbClient.db
    .update(R)
    .set({ deletedAt: new Date(), updatedBy: user.constituentId })
    .where(eq(R.id, recordId));
}
