/**
 * Access: who holds sensitive roles across every YPF app (read from core), whether they use two-step sign-in,
 * who has gone dormant, which grants have expired but never ended, who holds too much, and the admin accounts
 * in outside systems. Quarterly review campaigns are in accessReview.ts; leavers in leavers.ts.
 */
import { eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { conflictsWith, getRole, listRoles, type Actor, type RequestContext } from "@/modules/core/public";
import { PulseAdminAccounts } from "../../db/schema/security";
import { DAY, auditPulse, iso, namesOf, userId } from "./common";

export const DORMANT_DAYS = 60;
export const OVER_PRIVILEGED_AT = 3;

export interface Holder {
  id: string;
  name: string;
  email: string | null;
  mfa: "on" | "off";
  lastSignIn: string | null;
  dormant: boolean;
  roles: { assignmentId: string; role: string; label: string; module: string; scope: string; grantedAt: string; validUntil: string | null; expired: boolean }[];
  sod: { roles: string[]; reason: string }[];
  flags: ("no_mfa" | "dormant" | "expired_grant" | "many_roles" | "sod")[];
}
export interface AccessOverview {
  holders: Holder[];
  summary: { people: number; grants: number; noMfa: number; dormant: number; expiredGrants: number; overPrivileged: number; sodConflicts: number };
  note: string;
}

interface Raw extends Record<string, unknown> {
  assignment_id: string;
  constituent_id: string;
  role: string;
  scope_type: string;
  valid_from: string;
  valid_until: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  mfa: boolean;
  last_sign_in: string | null;
}

/** Every active grant of a sensitive role, with the facts a reviewer needs. `only` narrows to some people. */
export async function sensitiveGrants(only?: string[]): Promise<Raw[]> {
  const sensitive = listRoles().filter((r) => r.sensitive).map((r) => r.key);
  if (!sensitive.length) return [];
  const roles = sql.join(sensitive.map((k) => sql`${k}`), sql`, `);
  const filter = only?.length ? sql` AND ra.constituent_id IN (${sql.join(only.map((i) => sql`${i}::uuid`), sql`, `)})` : sql``;
  return [...(await dbClient.db.execute<Raw>(sql`
    SELECT ra.id::text AS assignment_id, ra.constituent_id::text, ra.role, ra.scope_type, ra.valid_from, ra.valid_until, c.first_name, c.last_name, c.email,
      EXISTS (SELECT 1 FROM core.mfa_factors f WHERE f.constituent_id = ra.constituent_id AND f.confirmed_at IS NOT NULL AND f.disabled_at IS NULL) AS mfa,
      (SELECT max(s.created_at) FROM core.auth_sessions s WHERE s.constituent_id = ra.constituent_id) AS last_sign_in
    FROM core.role_assignments ra JOIN core.constituents c ON c.id = ra.constituent_id
    WHERE ra.revoked_at IS NULL AND ra.valid_from <= now() AND ra.role IN (${roles})${filter}
    ORDER BY c.first_name, ra.role`))];
}

export async function accessOverview(): Promise<AccessOverview> {
  const raw = await sensitiveGrants();
  const byPerson = new Map<string, Raw[]>();
  for (const r of raw) byPerson.set(r.constituent_id, [...(byPerson.get(r.constituent_id) ?? []), r]);
  const now = Date.now();
  const holders: Holder[] = [...byPerson.entries()].map(([id, grants]) => {
    const g0 = grants[0];
    const last = g0.last_sign_in ? new Date(g0.last_sign_in) : null;
    const dormant = !last || now - last.getTime() > DORMANT_DAYS * DAY;
    const held = grants.filter((g) => !g.valid_until || new Date(g.valid_until).getTime() > now).map((g) => g.role);
    const seen = new Set<string>();
    const sod = held.flatMap((role) => conflictsWith(role, held)).filter((c) => !seen.has(c.roles.join("|")) && !!seen.add(c.roles.join("|"))).map((c) => ({ roles: [...c.roles], reason: c.reason }));
    const expired = grants.some((g) => g.valid_until && new Date(g.valid_until).getTime() <= now);
    const flags: Holder["flags"] = [];
    if (!g0.mfa) flags.push("no_mfa");
    if (dormant) flags.push("dormant");
    if (expired) flags.push("expired_grant");
    if (grants.length >= OVER_PRIVILEGED_AT) flags.push("many_roles");
    if (sod.length) flags.push("sod");
    return {
      id,
      name: `${g0.first_name ?? ""} ${g0.last_name ?? ""}`.trim() || g0.email || "Someone",
      email: g0.email,
      mfa: g0.mfa ? "on" : "off",
      lastSignIn: iso(last),
      dormant,
      roles: grants.map((g) => ({ assignmentId: g.assignment_id, role: g.role, label: getRole(g.role)?.label ?? g.role, module: g.role.split(".")[0], scope: g.scope_type, grantedAt: new Date(g.valid_from).toISOString(), validUntil: g.valid_until ? new Date(g.valid_until).toISOString() : null, expired: !!g.valid_until && new Date(g.valid_until).getTime() <= now })),
      sod,
      flags,
    };
  });
  const count = (f: Holder["flags"][number]) => holders.filter((h) => h.flags.includes(f)).length;
  return {
    holders: holders.sort((a, b) => b.flags.length - a.flags.length || a.name.localeCompare(b.name)),
    summary: { people: holders.length, grants: raw.length, noMfa: count("no_mfa"), dormant: count("dormant"), expiredGrants: count("expired_grant"), overPrivileged: count("many_roles"), sodConflicts: count("sod") },
    note: `Sensitive roles recorded in the YPF platform. Roles from the older UMS title system are not listed here. "Dormant" means no sign-in for ${DORMANT_DAYS} days.`,
  };
}

// ── Admin accounts in outside systems ───────────────────────────────────────

export interface AdminAccountView {
  id: string;
  system: string;
  account: string;
  holders: string[];
  mfa: "on" | "off" | "unknown";
  reviewedAt: string | null;
}
const toView = (a: typeof PulseAdminAccounts.$inferSelect): AdminAccountView => ({ id: a.id, system: a.system, account: a.account, holders: a.holders, mfa: a.mfa as AdminAccountView["mfa"], reviewedAt: iso(a.reviewedAt) });

export async function listAdminAccounts(): Promise<{ accounts: AdminAccountView[]; people: Record<string, string> }> {
  const rows = await dbClient.db.select().from(PulseAdminAccounts).orderBy(PulseAdminAccounts.system, PulseAdminAccounts.account);
  return { accounts: rows.map(toView), people: await namesOf(rows.flatMap((r) => r.holders)) };
}

async function validHolders(ids: string[]): Promise<string[]> {
  const unique = [...new Set(ids)];
  if (!unique.length) return [];
  const found = await namesOf(unique);
  const missing = unique.filter((i) => !found[i]);
  if (missing.length) throw new ApiError("One of the people chosen isn't in the YPF directory.", 422);
  return unique;
}

export async function addAdminAccount(actor: Actor, input: { system: string; account: string; holders: string[]; mfa: "on" | "off" | "unknown" }, request?: RequestContext): Promise<AdminAccountView> {
  const holders = await validHolders(input.holders);
  try {
    const [row] = await dbClient.db.insert(PulseAdminAccounts).values({ system: input.system.trim(), account: input.account.trim(), holders, mfa: input.mfa }).returning();
    await auditPulse(dbClient.db, actor, "admin_account.added", { type: "admin_account", id: row.id }, { after: toView(row), request });
    return toView(row);
  } catch (e) {
    if (String((e as { cause?: { message?: string } }).cause?.message ?? e).includes("uq_pulse_admin_accounts")) throw new ApiError("That account is already in the register.", 409);
    throw e;
  }
}

/** Marks an account reviewed, optionally changing its two-step sign-in state or its holders. */
export async function reviewAdminAccount(actor: Actor, id: string, patch: { mfa?: "on" | "off" | "unknown"; holders?: string[] }, request?: RequestContext): Promise<AdminAccountView> {
  const [before] = await dbClient.db.select().from(PulseAdminAccounts).where(eq(PulseAdminAccounts.id, id));
  if (!before) throw new ApiError("Account not found", 404);
  const holders = patch.holders ? await validHolders(patch.holders) : undefined;
  const [row] = await dbClient.db.update(PulseAdminAccounts).set({ ...(patch.mfa ? { mfa: patch.mfa } : {}), ...(holders ? { holders } : {}), reviewedAt: new Date(), reviewedBy: userId(actor) }).where(eq(PulseAdminAccounts.id, id)).returning();
  await auditPulse(dbClient.db, actor, "admin_account.reviewed", { type: "admin_account", id }, { before: toView(before), after: toView(row), request });
  return toView(row);
}

export async function removeAdminAccount(actor: Actor, id: string, request?: RequestContext): Promise<void> {
  const [row] = await dbClient.db.delete(PulseAdminAccounts).where(eq(PulseAdminAccounts.id, id)).returning();
  if (!row) throw new ApiError("Account not found", 404);
  await auditPulse(dbClient.db, actor, "admin_account.removed", { type: "admin_account", id }, { before: toView(row), request });
}
