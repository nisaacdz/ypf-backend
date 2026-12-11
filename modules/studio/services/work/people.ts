/** Names of people for screens (the ids stay in the data; screens remember names beside them). */
import { inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { Constituents } from "@/db/schema/core";
import { fullName } from "./access";

export async function namesOf(ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((x): x is string => !!x))];
  if (!unique.length) return {};
  const rows = await dbClient.db
    .select({ id: Constituents.id, firstName: Constituents.firstName, lastName: Constituents.lastName, preferredName: Constituents.preferredName })
    .from(Constituents)
    .where(inArray(Constituents.id, unique));
  return Object.fromEntries(rows.map((r) => [r.id, fullName(r)]));
}
