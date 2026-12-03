/**
 * YPF Studio permissions and roles. Role keys match the Studio app
 * (ypf-studio/lib/permissions.ts). Permission keys follow the backend's
 * module.resource.action rule, so some differ from the app's display keys
 * ("studio.upload" = "studio.media.upload", "studio.edit" =
 * "studio.media.edit", "studio.approve" = "studio.content.approve",
 * "studio.publish" = "studio.content.publish", "studio.ai.budget" =
 * "studio.ai.manage_budget", "studio.settings" = "studio.settings.manage").
 */
import { definePermission, defineRole } from "@/modules/core/public";

export const StudioPermissions = {
  LIBRARY_READ: "studio.library.read",
  MEDIA_UPLOAD: "studio.media.upload",
  CONSENT_EDIT: "studio.consent.edit",
  CONSENT_WITHDRAW: "studio.consent.withdraw",
  MEDIA_EDIT: "studio.media.edit",
  BRAND_MANAGE: "studio.brand.manage",
  CONTENT_APPROVE: "studio.content.approve",
  CONTENT_PUBLISH: "studio.content.publish",
  ACCOUNTS_CONNECT: "studio.accounts.connect",
  REQUESTS_ASSIGN: "studio.requests.assign",
  VOLUNTEERS_MANAGE: "studio.volunteers.manage",
  AI_MANAGE_BUDGET: "studio.ai.manage_budget",
  AUDIT_READ: "studio.audit.read",
  SETTINGS_MANAGE: "studio.settings.manage",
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

let registered = false;

export function registerStudioPolicies(): void {
  if (registered) return;
  registered = true;
  const P = StudioPermissions;
  const describe: Record<string, string> = {
    [P.LIBRARY_READ]: "Browse the media library",
    [P.MEDIA_UPLOAD]: "Upload photos and video",
    [P.CONSENT_EDIT]: "Record and update consent",
    [P.CONSENT_WITHDRAW]: "Withdraw consent and pull affected media",
    [P.MEDIA_EDIT]: "Edit photos, designs and video",
    [P.BRAND_MANAGE]: "Manage the brand kit",
    [P.CONTENT_APPROVE]: "Approve content for publishing",
    [P.CONTENT_PUBLISH]: "Publish and schedule content",
    [P.ACCOUNTS_CONNECT]: "Connect social media accounts",
    [P.REQUESTS_ASSIGN]: "Assign media requests",
    [P.VOLUNTEERS_MANAGE]: "Give and remove volunteer access",
    [P.AI_MANAGE_BUDGET]: "Set the AI spending budget",
    [P.AUDIT_READ]: "Read the Studio audit trail",
    [P.SETTINGS_MANAGE]: "Change Studio settings",
  };
  // Publishing goes out under YPF's name and consent withdrawal is a
  // safeguarding action: both need a fresh step-up.
  const stepUp = new Set<string>([P.CONTENT_PUBLISH, P.CONSENT_WITHDRAW, P.ACCOUNTS_CONNECT]);
  for (const key of Object.values(P)) {
    definePermission({ key, module: "studio", description: describe[key], stepUp: stepUp.has(key) || undefined });
  }

  const scopes = ["global", "project", "chapter"] as const;
  const role = (key: string, label: string, permissions: string[], sensitive = false) =>
    defineRole({ key, module: "studio", label, permissions, scopeTypes: [...scopes], sensitive });

  role(StudioRoles.COMMS_LEAD, "Comms lead", Object.values(P), true);
  role(StudioRoles.DESIGNER, "Designer", [P.LIBRARY_READ, P.MEDIA_UPLOAD, P.CONSENT_EDIT, P.MEDIA_EDIT, P.CONTENT_PUBLISH]);
  role(StudioRoles.CONTRIBUTOR, "Contributor", [P.LIBRARY_READ, P.MEDIA_UPLOAD, P.CONSENT_EDIT, P.MEDIA_EDIT]);
  role(StudioRoles.VOLUNTEER, "Volunteer designer", [P.LIBRARY_READ, P.MEDIA_UPLOAD, P.MEDIA_EDIT]);
  role(StudioRoles.REVIEWER, "Reviewer", [P.LIBRARY_READ, P.CONTENT_APPROVE, P.CONTENT_PUBLISH]);
  role(StudioRoles.SAFEGUARDING, "Safeguarding lead", [P.LIBRARY_READ, P.CONSENT_EDIT, P.CONSENT_WITHDRAW, P.AUDIT_READ], true);
  role(StudioRoles.AUDITOR, "Board oversight", [P.LIBRARY_READ, P.AUDIT_READ]);
}
