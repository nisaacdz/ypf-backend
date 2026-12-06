/**
 * How much of a member's record the caller sees.
 *
 * Every member can find other members (names, photos, chapters, committees,
 * titles, member IDs, the public links on a profile). Personal details stay
 * with the people whose work needs them: admins, HR, the president and
 * chapter leaders (the People directory, `ums.members.view`) and Finance,
 * which records dues payments. Those details are a member's personal email,
 * WhatsApp number, membership status, card renewal date and dues standing. Your own record is
 * always shown in full.
 *
 * Ordinary members see only active members, so the status filter can't be
 * used to find out who was suspended.
 */
import type { Request } from "express";
import { UMS_ACCESS } from "@/shared/services/umsAccessService";
import { canAccessFinance } from "@/shared/services/workspaceAccessService";
import type { YPFMember, YPFMemberDetail } from "./dtos";

export async function seesPersonalDetails(req: Request): Promise<boolean> {
  if (!req.User) return false;
  const [people, finance] = await Promise.all([
    Promise.resolve(UMS_ACCESS["ums.members.view"](req)).catch(() => false),
    canAccessFinance(req).catch(() => false),
  ]);
  return Boolean(people || finance);
}

/** A list entry without personal details. */
export function limitMember(m: YPFMember): YPFMember {
  const { email: _email, dues: _dues, status: _status, validUntil: _v, renewalRequestedAt: _r, ...rest } = m;
  return rest;
}

/** A profile without personal details. */
export function limitMemberDetail(d: YPFMemberDetail): YPFMemberDetail {
  const { whatsapp: _whatsapp, validUntil: _v, renewalRequestedAt: _r, ...rest } = d;
  return rest;
}

/** The same key the shared response cache uses (path + sorted query). */
export function cacheKeyOf(req: Request): string {
  const path = req.originalUrl.split("?")[0];
  const query = new URLSearchParams((req.Query ?? {}) as Record<string, string>);
  query.sort();
  const qs = query.toString();
  return qs ? `${path}?${qs}` : path;
}
