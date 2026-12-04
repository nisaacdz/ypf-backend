import { describe, expect, it, vi } from "vitest";

import { getUmsPermissions, UMS_PERMISSIONS } from "@/shared/services/umsAccessService";

// Committee-based guards read the database; stand them in with fixed answers
// keyed on the committee titles in the user's roles. Like the real ones,
// system admins pass every committee check.
vi.mock("@/shared/services/workspaceAccessService", () => {
  type R = { User?: { roles: string[]; profiles: string[] } };
  const isSystemAdmin = (req: R) =>
    Boolean(req.User?.profiles.includes("ADMIN") || req.User?.roles.some((r) => r.startsWith("ADMIN.")));
  const holds = (alias: string, title: string) => async (req: R) =>
    isSystemAdmin(req) || Boolean(req.User?.roles.includes(`MEMBER.${title}.${alias}`));
  return {
    canManageInstitutional: holds("institutional", "committeechair"),
    canManageProgramsRecords: holds("programs_records", "committeechair"),
    canManageCommunications: holds("media", "committeechair"),
    canManageTechnical: holds("technical", "committeechair"),
    canManageFinance: holds("finance", "committeechair"),
    canManageHr: holds("hr", "committeechair"),
    canAccessTechnical: async (req: R) =>
      Boolean(
        isSystemAdmin(req) ||
          req.User?.roles.includes("MEMBER.committeechair.technical") ||
          req.User?.roles.includes("MEMBER.committeemember.technical"),
      ),
  };
});


const user = (profiles: string[], roles: string[] = []) =>
  ({ constituentId: "c", profiles, roles }) as never;

describe("UMS access", () => {
  it("gives a super admin everything", async () => {
    expect((await getUmsPermissions(user(["ADMIN"], ["ADMIN.SUPER_ADMIN"]))).sort()).toEqual([...UMS_PERMISSIONS].sort());
  });

  it("keeps a plain member to reading", async () => {
    expect(await getUmsPermissions(user(["MEMBER"]))).toEqual([
      "ums.chapters.view",
      "ums.events.view",
      "ums.programs.view",
      "ums.announcements.view",
      "ums.committees.view",
    ]);
  });

  it("lets the Programs & Records chair run events and programmes, not members", async () => {
    const p = await getUmsPermissions(user(["MEMBER"], ["MEMBER.committeechair.programs_records"]));
    expect(p).toContain("ums.events.manage");
    expect(p).toContain("ums.programs.manage");
    expect(p).toContain("ums.announcements.publish");
    expect(p).not.toContain("ums.members.manage");
    expect(p).not.toContain("ums.system.view");
  });

  it("lets a Technical member see the system page but not operate it", async () => {
    const p = await getUmsPermissions(user(["MEMBER"], ["MEMBER.committeemember.technical"]));
    expect(p).toContain("ums.system.view");
    expect(p).not.toContain("ums.system.operate");
    expect(p).not.toContain("ums.backups.manage");
  });

  it("lets the Finance chair manage dues and nothing else admin-side", async () => {
    const p = await getUmsPermissions(user(["MEMBER"], ["MEMBER.committeechair.finance"]));
    expect(p).toContain("ums.dues.manage");
    expect(p).not.toContain("ums.registrations.manage");
    expect(p).not.toContain("ums.members.manage");
  });

  it("gives a regular admin oversight but not super-admin-only actions", async () => {
    const p = await getUmsPermissions(user(["ADMIN"], ["ADMIN.REGULAR_ADMIN"]));
    expect(p).toContain("ums.oversight.view");
    expect(p).toContain("ums.members.view");
    expect(p).not.toContain("ums.members.manage");
    expect(p).not.toContain("ums.backups.manage");
  });
});
