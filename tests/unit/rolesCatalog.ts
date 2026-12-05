/**
 * The suite-wide role catalogue (no database): every module registers cleanly,
 * the oversight roles see only what they should, and separation-of-duties
 * rules are in place. If a screen in ypf-people / ypf-studio / ypf-pulse /
 * ypf-finance starts using a new permission, add it to the module's
 * policies.ts and extend these tests.
 */
import { describe, it, expect } from "vitest";
import { CoreRoles, getRole } from "@/modules/core/public";
import { FinancePermissions, FinanceRoles } from "@/modules/finance/public";
import { HrPermissions, HrRoles } from "@/modules/hr/public";
import { StudioPermissions, StudioRoles } from "@/modules/studio/public";
import { PulsePermissions, PulseRoles } from "@/modules/pulse/public";
import { conflictsWith, extendRole, listPermissions, listRoles } from "@/modules/core/policy/registry";
import { evaluate, type Subject } from "@/modules/core/policy/engine";
import { committeeIdsFrom } from "@/modules/core/policy/assignments";

const holder = (...roles: string[]): Subject => ({
  constituentId: "00000000-0000-0000-0000-000000000001",
  grants: roles.map((role) => ({ role, scope: { type: "global" as const }, attributes: {}, validFrom: new Date(0), validUntil: null })),
});
const allows = (s: Subject, p: string) => evaluate(s, p).allowed;

describe("role catalogue", () => {
  it("registers every app's roles", () => {
    const keys = listRoles().map((r) => r.key);
    for (const r of [
      ...Object.values(FinanceRoles),
      ...Object.values(HrRoles),
      ...Object.values(StudioRoles),
      ...Object.values(PulseRoles),
      CoreRoles.OVERSIGHT_ADMIN,
      CoreRoles.BOARD_MEMBER,
    ]) {
      expect(keys).toContain(r);
    }
  });

  it("only uses defined permissions, each prefixed by its module", () => {
    const defined = new Set(listPermissions().map((p) => p.key));
    for (const role of listRoles()) {
      for (const p of role.permissions) expect(defined.has(p), `${role.key} → ${p}`).toBe(true);
    }
    for (const p of listPermissions()) expect(p.key.startsWith(`${p.module}.`)).toBe(true);
  });

  it("gives every app a way to ask for role changes", () => {
    for (const p of [FinancePermissions.ROLES_REQUEST, HrPermissions.ROLES_REQUEST, StudioPermissions.ROLES_REQUEST, PulsePermissions.ROLES_REQUEST]) {
      expect(listPermissions().some((d) => d.key === p)).toBe(true);
    }
    expect(allows(holder(FinanceRoles.DIRECTOR), FinancePermissions.ROLES_REQUEST)).toBe(true);
    expect(allows(holder(HrRoles.MANAGER), HrPermissions.ROLES_REQUEST)).toBe(true);
    expect(allows(holder(StudioRoles.COMMS_LEAD), StudioPermissions.ROLES_REQUEST)).toBe(true);
    expect(allows(holder(PulseRoles.LEAD), PulsePermissions.ROLES_REQUEST)).toBe(true);
  });
});

describe("oversight roles", () => {
  const board = holder(CoreRoles.BOARD_MEMBER);
  const ums = holder(CoreRoles.OVERSIGHT_ADMIN);

  it("let the board read Finance and the summaries, and nothing else", () => {
    expect(allows(board, "core.oversight.review")).toBe(true);
    expect(allows(board, FinancePermissions.REPORT_READ)).toBe(true);
    expect(allows(board, FinancePermissions.GRANT_READ)).toBe(true);
    expect(allows(board, HrPermissions.SUMMARY_READ)).toBe(true);
    expect(allows(board, StudioPermissions.AUDIT_READ)).toBe(true);
    expect(allows(board, PulsePermissions.SUMMARY_READ)).toBe(true);

    expect(allows(board, FinancePermissions.PAYMENT_RELEASE)).toBe(false);
    expect(allows(board, FinancePermissions.SPEND_APPROVE_BOARD)).toBe(false);
    expect(allows(board, HrPermissions.RECORDS_READ)).toBe(false);
    expect(allows(board, HrPermissions.COMPENSATION_READ)).toBe(false);
    expect(allows(board, StudioPermissions.LIBRARY_READ)).toBe(false); // photos of children
    expect(allows(board, "core.roles.approve")).toBe(false);
  });

  it("let the UMS super admin approve role changes and read audit trails, but never act", () => {
    expect(allows(ums, "core.roles.approve")).toBe(true);
    expect(allows(ums, HrPermissions.AUDIT_READ)).toBe(true);
    expect(allows(ums, FinancePermissions.PAYMENT_READ)).toBe(true);
    expect(allows(ums, "core.roles.assign")).toBe(false);
    expect(allows(ums, FinancePermissions.PAYMENT_PREPARE)).toBe(false);
    expect(allows(ums, HrPermissions.RECORDS_MANAGE)).toBe(false);
  });

  it("let the UMS super admin read every app, as in Finance, without changing anything", () => {
    // People: what an HR auditor views (records, pay, attendance, reports). Case files stay behind break-glass.
    for (const p of [HrPermissions.RECORDS_READ, HrPermissions.COMPENSATION_READ, HrPermissions.ATTENDANCE_READ, HrPermissions.REPORTS, HrPermissions.SUMMARY_READ]) {
      expect(allows(ums, p), p).toBe(true);
    }
    // Studio: the library and audit trail. Pulse: every read view.
    expect(allows(ums, StudioPermissions.LIBRARY_READ)).toBe(true);
    for (const p of [PulsePermissions.HEALTH_READ, PulsePermissions.FINDINGS_READ_ALL, PulsePermissions.ALERTS_READ, PulsePermissions.SUMMARY_READ]) {
      expect(allows(ums, p), p).toBe(true);
    }
    // No permission that changes anything, in any app.
    const reads = /\.(read|read_all|review)$/;
    for (const set of [HrPermissions, StudioPermissions, PulsePermissions, FinancePermissions]) {
      for (const p of Object.values(set).filter((x) => !reads.test(x))) expect(allows(ums, p), p).toBe(false);
    }
  });

  it("can only be widened by a module with its own permissions", () => {
    expect(() => extendRole(CoreRoles.BOARD_MEMBER, "hr", [FinancePermissions.PAYMENT_RELEASE])).toThrow(/own permissions/);
    expect(() => extendRole(FinanceRoles.AUDITOR, "finance", [FinancePermissions.PAYMENT_RELEASE])).toThrow(/not extensible/);
    expect(() => extendRole("core.nope", "finance", [])).toThrow(/unknown role/);
  });
});

describe("access admins", () => {
  it("can ask for role changes but see no data", () => {
    const fin = holder(FinanceRoles.ACCESS_ADMIN);
    expect(allows(fin, FinancePermissions.ROLES_REQUEST)).toBe(true);
    for (const p of Object.values(FinancePermissions).filter((x) => x !== FinancePermissions.ROLES_REQUEST)) {
      expect(allows(fin, p), p).toBe(false);
    }
    const hr = holder(HrRoles.ACCESS_ADMIN);
    expect(allows(hr, HrPermissions.ROLES_REQUEST)).toBe(true);
    expect(allows(hr, HrPermissions.RECORDS_READ)).toBe(false);
    expect(allows(hr, HrPermissions.SUMMARY_READ)).toBe(false);
  });

  it("can't also hold the roles they manage access to", () => {
    expect(conflictsWith(FinanceRoles.ACCESS_ADMIN, [FinanceRoles.TREASURER])).toHaveLength(1);
    expect(conflictsWith(HrRoles.ACCESS_ADMIN, [HrRoles.PAYROLL_OFFICER])).toHaveLength(1);
  });
});

describe("app roles", () => {
  it("Finance: approvers approve, the director doesn't, grants are managed", () => {
    expect(allows(holder(FinanceRoles.EXECUTIVE_APPROVER), FinancePermissions.SPEND_APPROVE_EXECUTIVE)).toBe(true);
    expect(allows(holder(FinanceRoles.BOARD_APPROVER), FinancePermissions.BUDGET_APPROVE)).toBe(true);
    expect(allows(holder(FinanceRoles.DIRECTOR), FinancePermissions.BUDGET_APPROVE)).toBe(false);
    expect(allows(holder(FinanceRoles.GRANTS_MANAGER), FinancePermissions.GRANT_MANAGE)).toBe(true);
    expect(allows(holder(FinanceRoles.GRANTS_MANAGER), FinancePermissions.PAYMENT_READ)).toBe(false);
    expect(allows(holder(FinanceRoles.TREASURER), FinancePermissions.INCOME_RECORD)).toBe(true);
    expect(getRole(FinanceRoles.GRANTS_MANAGER)?.scopeTypes).toContain("grant");
  });

  it("People: everyone clocks in, HR approves timesheets but not their own, payroll needs different people", () => {
    expect(allows(holder(HrRoles.EMPLOYEE), HrPermissions.CLOCK_SELF)).toBe(true);
    expect(allows(holder(HrRoles.EMPLOYEE), HrPermissions.RECORDS_READ)).toBe(false);
    const officer = holder(HrRoles.OFFICER);
    expect(allows(officer, HrPermissions.TIMESHEETS_APPROVE)).toBe(true);
    expect(evaluate(officer, HrPermissions.TIMESHEETS_APPROVE, { resource: { createdBy: officer.constituentId } }).reason).toBe("SOD_SELF_APPROVAL");
    expect(conflictsWith(HrRoles.PAYROLL_OFFICER, [HrRoles.PAYROLL_APPROVER])).toHaveLength(1);
    expect(allows(holder(HrRoles.EXECUTIVE), HrPermissions.CASES_BREAK_GLASS_APPROVE)).toBe(true);
    expect(allows(holder(HrRoles.OFFICER), HrPermissions.CASES_BREAK_GLASS_APPROVE)).toBe(false);
  });

  it("Studio: designers draft the brand kit, only the comms lead changes it, volunteers are scoped", () => {
    expect(allows(holder(StudioRoles.DESIGNER), StudioPermissions.BRAND_DRAFT)).toBe(true);
    expect(allows(holder(StudioRoles.DESIGNER), StudioPermissions.BRAND_MANAGE)).toBe(false);
    expect(allows(holder(StudioRoles.COMMS_LEAD), StudioPermissions.BRAND_MANAGE)).toBe(true);
    expect(getRole(StudioRoles.VOLUNTEER)?.scopeTypes).toEqual(["chapter", "project"]);
  });

  it("Pulse: the planned permissions exist and land on the right roles", () => {
    expect(allows(holder(PulseRoles.ENGINEER), PulsePermissions.SCANS_RUN)).toBe(true);
    expect(allows(holder(PulseRoles.ENGINEER), PulsePermissions.ALERTS_READ)).toBe(false);
    expect(allows(holder(PulseRoles.RESPONDER), PulsePermissions.INCIDENTS_MANAGE)).toBe(true);
    expect(allows(holder(PulseRoles.ANALYST), PulsePermissions.RULES_DRAFT)).toBe(true);
    expect(allows(holder(PulseRoles.ANALYST), PulsePermissions.RULES_MANAGE)).toBe(false);
    expect(allows(holder(PulseRoles.LEAD), PulsePermissions.RULES_MANAGE)).toBe(true);
  });
});

describe("committee bridge", () => {
  it("reads committee ids only from committee title roles", () => {
    const id = "0b6f8c1e-6a8a-4b55-9a77-8d1f2f0c1a23";
    expect(committeeIdsFrom([`MEMBER.committeemember.${id}`, `MEMBER.committeechair.${id.toUpperCase()}`])).toEqual([id]);
    expect(committeeIdsFrom([`MEMBER.chapterlead.${id}`, "ADMIN.SUPER_ADMIN", "MEMBER.committeemember.not-a-uuid"])).toEqual([]);
    expect(committeeIdsFrom(undefined)).toEqual([]);
  });
});
