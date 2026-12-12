/**
 * YPF Studio (media team) permissions and roles.
 *
 * The Studio screens (ypf-studio) already use these strings; registering them
 * here makes the roles grantable and checkable before the Studio endpoints
 * exist. Design: ../../../studio-management/03-SRS.md §1.
 *
 * Every Studio permission needs an MFA-verified session (core rule for
 * "studio"). Volunteers are granted at chapter or project scope with an end
 * date, so they only ever see and edit their own chapter's or project's work.
 */
import { CoreRoles, defineRole, definePermission, extendRole, notCreator } from "@/modules/core/public";

let registered = false;

export const StudioPermissions = {
  LIBRARY_READ: "studio.library.read",
  LIBRARY_DELETE: "studio.library.delete",
  UPLOAD: "studio.media.upload",
  CONSENT_EDIT: "studio.consent.edit",
  CONSENT_WITHDRAW: "studio.consent.withdraw",
  EDIT: "studio.media.edit",
  BRAND_DRAFT: "studio.brand.draft",
  BRAND_MANAGE: "studio.brand.manage",
  APPROVE: "studio.posts.approve",
  PUBLISH: "studio.posts.publish",
  ACCOUNTS_CONNECT: "studio.accounts.connect",
  REQUESTS_ASSIGN: "studio.requests.assign",
  VOLUNTEERS_MANAGE: "studio.volunteers.manage",
  AI_BUDGET: "studio.ai.budget",
  AUDIT_READ: "studio.audit.read",
  SETTINGS: "studio.settings.manage",
  ROLES_REQUEST: "studio.roles.request",
  /** Read everything in Studio (library, requests, designs, posts, accounts, AI) and change nothing. UMS oversight only. */
  OVERSIGHT_READ: "studio.oversight.read",
} as const;

export const StudioRoles = {
  COMMS_LEAD: "studio.comms_lead",
  DESIGNER: "studio.designer",
  CONTRIBUTOR: "studio.contributor",
  VOLUNTEER: "studio.volunteer",
  REVIEWER: "studio.reviewer",
  SAFEGUARDING: "studio.safeguarding",
  AUDITOR: "studio.auditor",
} as const;

export function registerStudioPolicies(): void {
  if (registered) return;
  registered = true;

  const P = StudioPermissions;
  definePermission({ key: P.LIBRARY_READ, module: "studio", description: "Browse the media library" });
  definePermission({ key: P.LIBRARY_DELETE, module: "studio", description: "Delete media that isn't used anywhere (otherwise archive it)" });
  definePermission({ key: P.UPLOAD, module: "studio", description: "Upload photos and video" });
  definePermission({ key: P.CONSENT_EDIT, module: "studio", description: "Record and edit consent for people in media" });
  definePermission({
    key: P.CONSENT_WITHDRAW,
    module: "studio",
    description: "Withdraw consent and force a takedown everywhere it was posted",
    stepUp: true,
  });
  definePermission({ key: P.EDIT, module: "studio", description: "Use the photo, video and design editors" });
  definePermission({
    key: P.BRAND_DRAFT,
    module: "studio",
    description: "Propose changes to the brand kit and templates; the comms lead approves them",
  });
  definePermission({
    key: P.BRAND_MANAGE,
    module: "studio",
    description: "Change the brand kit, lock templates and approve proposed changes (not your own)",
    rules: [notCreator()],
  });
  definePermission({ key: P.APPROVE, module: "studio", description: "Approve work for publishing (never your own)", rules: [notCreator()] });
  definePermission({ key: P.PUBLISH, module: "studio", description: "Publish or schedule approved posts" });
  definePermission({ key: P.ACCOUNTS_CONNECT, module: "studio", description: "Connect and disconnect YPF's social accounts", stepUp: true });
  definePermission({ key: P.REQUESTS_ASSIGN, module: "studio", description: "Assign media requests from other teams" });
  definePermission({ key: P.VOLUNTEERS_MANAGE, module: "studio", description: "Invite volunteer designers and set their chapter and end date" });
  definePermission({ key: P.AI_BUDGET, module: "studio", description: "Set the AI budget and prices", stepUp: true });
  definePermission({ key: P.AUDIT_READ, module: "studio", description: "Read the published log, takedowns, AI spend and audit trail" });
  definePermission({ key: P.SETTINGS, module: "studio", description: "Change Studio settings" });
  definePermission({
    key: P.OVERSIGHT_READ,
    module: "studio",
    description: "See everything happening in Studio, read-only (UMS super admin). Never changes anything, and never opens a child's consent forms.",
  });
  definePermission({
    key: P.ROLES_REQUEST,
    module: "studio",
    description: "Ask for someone to be given or lose a Studio role; the UMS super admin approves",
  });

  defineRole({
    key: StudioRoles.COMMS_LEAD,
    module: "studio",
    label: "Comms lead",
    permissions: Object.values(P).filter((p) => p !== P.BRAND_DRAFT && p !== P.OVERSIGHT_READ),
    scopeTypes: ["global", "entity"],
    sensitive: true,
  });
  defineRole({
    key: StudioRoles.DESIGNER,
    module: "studio",
    label: "Designer",
    permissions: [P.LIBRARY_READ, P.LIBRARY_DELETE, P.UPLOAD, P.CONSENT_EDIT, P.EDIT, P.BRAND_DRAFT, P.PUBLISH],
    scopeTypes: ["global", "entity"],
  });
  defineRole({
    key: StudioRoles.CONTRIBUTOR,
    module: "studio",
    label: "Contributor",
    permissions: [P.LIBRARY_READ, P.UPLOAD, P.CONSENT_EDIT, P.EDIT],
    scopeTypes: ["global", "entity", "project", "chapter"],
  });
  defineRole({
    key: StudioRoles.VOLUNTEER,
    module: "studio",
    label: "Volunteer designer (own chapter or project; grant with an end date)",
    permissions: [P.LIBRARY_READ, P.UPLOAD, P.EDIT],
    scopeTypes: ["chapter", "project"],
  });
  defineRole({
    key: StudioRoles.REVIEWER,
    module: "studio",
    label: "Reviewer",
    permissions: [P.LIBRARY_READ, P.APPROVE, P.PUBLISH],
    scopeTypes: ["global", "entity"],
  });
  defineRole({
    key: StudioRoles.SAFEGUARDING,
    module: "studio",
    label: "Safeguarding lead",
    permissions: [P.LIBRARY_READ, P.CONSENT_EDIT, P.CONSENT_WITHDRAW, P.AUDIT_READ],
    scopeTypes: ["global"],
    sensitive: true,
  });
  defineRole({
    key: StudioRoles.AUDITOR,
    module: "studio",
    label: "Board oversight (read-only)",
    permissions: [P.LIBRARY_READ, P.AUDIT_READ],
    scopeTypes: ["global"],
  });

  // The board reads the published log, takedowns, AI spend and audit, not the
  // raw library (it holds photos of children). The UMS super admin reads what
  // the Studio auditor does, library included, and can never change anything.
  extendRole(CoreRoles.BOARD_MEMBER, "studio", [P.AUDIT_READ]);
  extendRole(CoreRoles.OVERSIGHT_ADMIN, "studio", [P.LIBRARY_READ, P.AUDIT_READ, P.OVERSIGHT_READ]);
}
