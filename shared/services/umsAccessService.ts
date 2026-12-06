import type { Request } from "express";

import {
  ADMIN,
  anyOf,
  MEMBER,
  Visitors,
  type GuardFunction,
} from "@/configs/authorizer";
import type { AuthenticatedUser } from "@/shared/types";
import {
  canAccessHr,
  canAccessTechnical,
  canManageCommunications,
  canManageFinance,
  canManageHr,
  canManageInstitutional,
  canManageProgramsRecords,
  canManageTechnical,
} from "./workspaceAccessService";

/**
 * What a signed-in person may do in the UMS, built from the same guards the
 * API routes use. The UMS asks for this list (GET /auth/me/access) instead of
 * keeping its own role table, so the screens and the API agree.
 *
 * Keep each rule in step with the routes named beside it. When the platform
 * policy engine lands, these become `ums.*` permissions there and this file
 * only changes its internals; the keys stay the same.
 *
 * The UMS generates lib/generated/backend-contract.ts from this file. After
 * changing it, run `npm run sync:contract -- <path to ypf-backend>` in the UMS.
 */
const isAdmin = Visitors.hasProfile("ADMIN");
const isSignedIn = Visitors.hasProfile("MEMBER", "ADMIN");
const isSystemAdminRole = Visitors.hasRole(ADMIN.SUPER, ADMIN.REGULAR);
const isSuperAdmin = Visitors.hasRole(ADMIN.SUPER);

export const UMS_ACCESS = {
  // The People directory (contact details, status history): admins, HR (who
  // look after membership), the president, and chapter leads and heads for
  // their own chapter. Not every committee title: Finance, Media and the
  // others don't need everyone's personal details for their work.
  "ums.members.view": anyOf(
    isAdmin,
    isSystemAdminRole,
    Visitors.hasRole(MEMBER.PRESIDENT, MEMBER.CHAPTERLEAD, MEMBER.CHAPTERHEAD),
    canAccessHr,
  ),
  // members: create, edit, status changes → ADMIN.SUPER
  "ums.members.manage": isSuperAdmin,
  // membership card renewals → super admins and the membership team (HR + admins)
  "ums.members.renew": anyOf(isSuperAdmin, canAccessHr),

  // chapters: list is public; create/delete → admin or Institutional chair
  "ums.chapters.view": isSignedIn,
  "ums.chapters.manage": anyOf(isAdmin, isSystemAdminRole, canManageInstitutional),

  // events / projects: create, edit, delete → admin, president, or the
  // Programs & Records chair
  "ums.events.view": isSignedIn,
  "ums.events.manage": anyOf(isAdmin, isSystemAdminRole, Visitors.hasRole(MEMBER.PRESIDENT), canManageProgramsRecords),
  "ums.programs.view": isSignedIn,
  "ums.programs.manage": anyOf(isAdmin, Visitors.hasRole(MEMBER.PRESIDENT), canManageProgramsRecords),

  // announcements: read → signed in; publish/edit/delete → admins and leaders
  "ums.announcements.view": isSignedIn,
  "ums.announcements.publish": Visitors.hasRole(ADMIN.SUPER, ADMIN.REGULAR, MEMBER.LEADER),

  // committees: list → signed in; create/edit → ADMIN.SUPER
  "ums.committees.view": isSignedIn,
  "ums.committees.manage": isSuperAdmin,

  // posts (website publications): admin, president, or the Media chair
  "ums.publications.manage": anyOf(isAdmin, Visitors.hasRole(MEMBER.PRESIDENT), canManageCommunications),

  // dues policy, recording payments, debtors → canManageFinance
  "ums.dues.manage": canManageFinance,

  // membership / volunteer applications: approve or decline → canManageHr
  "ums.registrations.manage": canManageHr,

  // gallery uploads and edits (media routes: canManageGallery)
  "ums.gallery.manage": anyOf(isAdmin, Visitors.hasRole(MEMBER.PRESIDENT), canManageProgramsRecords),

  // all-committee reports (/workspaces/reports → ADMIN.SUPER) and the
  // members/applications data beside them (ADMIN)
  "ums.reports.view": isSuperAdmin,

  // SMS, contact inbox, team page, shop → ADMIN profile
  "ums.communications.manage": isAdmin,
  "ums.website.manage": isAdmin,
  "ums.shop.manage": isAdmin,

  // system telemetry and controls, backups
  "ums.system.view": anyOf(isSuperAdmin, canAccessTechnical),
  "ums.system.operate": anyOf(isSuperAdmin, canManageTechnical),
  "ums.backups.manage": isSuperAdmin,

  // Finance / People oversight screens and every committee workspace
  "ums.oversight.view": isSystemAdminRole,
} satisfies Record<string, GuardFunction>;

export type UmsPermission = keyof typeof UMS_ACCESS;
export const UMS_PERMISSIONS = Object.keys(UMS_ACCESS) as UmsPermission[];

/** The UMS permissions this person holds right now. */
export async function getUmsPermissions(user: AuthenticatedUser): Promise<UmsPermission[]> {
  // The guards only read req.User (and req.Params for per-resource roles,
  // which none of these use).
  const req = { User: user, Params: {} } as unknown as Request;
  const granted = await Promise.all(
    UMS_PERMISSIONS.map(async (key) => ((await UMS_ACCESS[key](req)) ? key : null)),
  );
  return granted.filter((key): key is UmsPermission => key !== null);
}
