/** The names of the people behind ids on a response, so screens can say "uploaded by Ama" (one query for the lot). */
import { inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import type { AssetDto } from "./assetDto";
import type { ConsentPersonDto } from "./peopleDto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function namesOf(ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x && UUID.test(x)))];
  if (!unique.length) return {};
  const rows = await dbClient.db.select({ id: Constituents.id, first: Constituents.firstName, last: Constituents.lastName }).from(Constituents).where(inArray(Constituents.id, unique));
  return Object.fromEntries(rows.map((r) => [r.id, `${r.first} ${r.last}`.trim()]));
}

export const assetPeopleIds = (assets: AssetDto[]): string[] => assets.flatMap((a) => [a.uploadedBy, ...a.versions.map((v) => v.createdBy), ...a.faces.map((f) => f.decidedBy)]).filter((x): x is string => !!x);
export const consentPeopleIds = (people: ConsentPersonDto[]): string[] => people.flatMap((p) => p.consents.flatMap((c) => [c.recordedBy, c.withdrawnBy])).filter((x): x is string => !!x);
