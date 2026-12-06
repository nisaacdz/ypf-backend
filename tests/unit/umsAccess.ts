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
    canAccessHr: async (req: R) =>
      Boolean(isSystemAdmin(req) || req.User?.roles.includes("MEMBER.committeechair.hr") || req.User?.roles.includes("MEMBER.committeemember.hr")),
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
    // The People directory isn't for Finance.
    expect(p).not.toContain("ums.members.view");
    expect(await getUmsPermissions(user(["MEMBER"], ["MEMBER.committeemember.finance"]))).not.toContain("ums.members.view");
  });

  it("shows the People directory to HR, the president and chapter leaders only", async () => {
    for (const roles of [["MEMBER.committeemember.hr"], ["MEMBER.president"], ["MEMBER.chapterlead.c1"], ["MEMBER.chapterhead.c1"]]) {
      expect(await getUmsPermissions(user(["MEMBER"], roles))).toContain("ums.members.view");
    }
    for (const roles of [["MEMBER.committeechair.media"], ["MEMBER.committeemember.technical"], ["MEMBER.treasurer"]]) {
      expect(await getUmsPermissions(user(["MEMBER"], roles))).not.toContain("ums.members.view");
    }
  });

  it("gives a regular admin oversight but not super-admin-only actions", async () => {
    const p = await getUmsPermissions(user(["ADMIN"], ["ADMIN.REGULAR_ADMIN"]));
    expect(p).toContain("ums.oversight.view");
    expect(p).toContain("ums.members.view");
    expect(p).toContain("ums.members.renew");
    expect(p).not.toContain("ums.members.manage");
    expect(p).not.toContain("ums.backups.manage");
  });

  it("lets super admins and the membership team (HR) renew cards, and nobody else", async () => {
    for (const roles of [["ADMIN.SUPER_ADMIN"], ["MEMBER.committeechair.hr"], ["MEMBER.committeemember.hr"]]) {
      expect(await getUmsPermissions(user(["MEMBER"], roles))).toContain("ums.members.renew");
    }
    for (const roles of [[], ["MEMBER.committeechair.finance"], ["MEMBER.committeemember.technical"], ["MEMBER.president"], ["MEMBER.chapterlead.c1"]]) {
      expect(await getUmsPermissions(user(["MEMBER"], roles))).not.toContain("ums.members.renew");
    }
  });
});
