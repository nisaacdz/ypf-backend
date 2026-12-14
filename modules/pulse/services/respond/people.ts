/** The technical team, for the pickers (commander, task owner, on-call): everyone who holds a Pulse team role right now. */
import { activeRoleHolders } from "@/modules/core/public";
import { PulseRoles } from "../../policies";
import { namesOf } from "./access";

const TEAM = [PulseRoles.LEAD, PulseRoles.ANALYST, PulseRoles.ENGINEER, PulseRoles.RESPONDER] as const;

export async function teamMembers(): Promise<{ id: string; name: string; roles: string[] }[]> {
  const byRole = await Promise.all(TEAM.map(async (r) => [r, await activeRoleHolders(r)] as const));
  const ids = [...new Set(byRole.flatMap(([, h]) => h))];
  const names = await namesOf(ids);
  return ids
    .map((id) => ({ id, name: names[id] ?? "Someone", roles: byRole.filter(([, h]) => h.includes(id)).map(([r]) => r) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
