/**
 * Pure unit tests: TOTP against the RFC test vectors, assurance levels,
 * and MFA / step-up enforcement in the policy engine.
 */
import { describe, it, expect, beforeAll } from "vitest";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCode,
  generateTotpSecret,
  hotp,
  normaliseRecoveryCode,
  otpauthUri,
  totp,
  verifyTotp,
} from "@/modules/core/identity/totp";
import { computeAal, hasFreshStepUp } from "@/modules/core/identity/assurance";
import { definePermission, defineRole, requiredAal, resetRegistry } from "@/modules/core/policy/registry";
import { evaluate, type Subject } from "@/modules/core/policy/engine";

const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");

describe("HOTP / TOTP", () => {
  it("matches the RFC 4226 HOTP vectors", () => {
    expect([0, 1, 2, 3, 4].map((c) => hotp(RFC_SECRET, c))).toEqual([
      "755224",
      "287082",
      "359152",
      "969429",
      "338314",
    ]);
  });

  it("matches the RFC 6238 SHA-1 TOTP vectors (8 digits)", () => {
    const cases: [number, string][] = [
      [59, "94287082"],
      [1111111109, "07081804"],
      [1111111111, "14050471"],
      [1234567890, "89005924"],
      [2000000000, "69279037"],
    ];
    const b32 = base32Encode(RFC_SECRET);
    for (const [t, code] of cases) {
      expect(totp(b32, new Date(t * 1000), 8)).toBe(code);
    }
  });

  it("base32 round-trips", () => {
    const b = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255]);
    expect(base32Decode(base32Encode(b))).toEqual(b);
    expect(base32Encode(RFC_SECRET)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });

  it("accepts ±1 step of drift, rejects older codes and replays", () => {
    const secret = generateTotpSecret();
    const now = new Date(1_800_000_000_000);
    const prev = totp(secret, new Date(now.getTime() - 30_000));
    const next = totp(secret, new Date(now.getTime() + 30_000));
    const old = totp(secret, new Date(now.getTime() - 120_000));

    const step = verifyTotp(secret, totp(secret, now), { at: now });
    expect(step).not.toBeNull();
    expect(verifyTotp(secret, prev, { at: now })).toBe(step! - 1);
    expect(verifyTotp(secret, next, { at: now })).toBe(step! + 1);
    expect(verifyTotp(secret, old, { at: now })).toBeNull();
    // Replay: the same code (or an older one) after it was accepted.
    expect(verifyTotp(secret, totp(secret, now), { at: now, afterStep: step })).toBeNull();
    expect(verifyTotp(secret, prev, { at: now, afterStep: step })).toBeNull();
    expect(verifyTotp(secret, "12345", { at: now })).toBeNull();
    expect(verifyTotp(secret, "abcdef", { at: now })).toBeNull();
  });

  it("builds an otpauth URI authenticator apps understand", () => {
    const uri = otpauthUri({ secret: "JBSWY3DPEHPK3PXP", accountName: "ama@ypf.test" });
    expect(uri).toMatch(/^otpauth:\/\/totp\/YPF%20Africa%3Aama%40ypf\.test\?/);
    expect(uri).toContain("secret=JBSWY3DPEHPK3PXP");
    expect(uri).toContain("issuer=YPF+Africa");
  });

  it("generates readable, unique recovery codes", () => {
    const codes = new Set(Array.from({ length: 200 }, generateRecoveryCode));
    expect(codes.size).toBe(200);
    for (const c of codes) expect(c).toMatch(/^[a-z2-7]{5}-[a-z2-7]{5}$/);
    expect(normaliseRecoveryCode(" ABCDE-fghij ")).toBe("abcdefghij");
  });
});

describe("assurance levels", () => {
  const now = new Date("2026-11-19T12:00:00Z");
  const mins = (m: number) => new Date(now.getTime() - m * 60_000);

  it("is AAL1 without MFA, AAL2 with recent MFA", () => {
    expect(computeAal({ mfaVerifiedAt: null, lastSeenAt: now }, now)).toBe(1);
    expect(computeAal({ mfaVerifiedAt: mins(10), lastSeenAt: mins(1) }, now)).toBe(2);
  });

  it("drops to AAL1 after 30 min idle or 12 h since MFA", () => {
    expect(computeAal({ mfaVerifiedAt: mins(40), lastSeenAt: mins(31) }, now)).toBe(1);
    expect(computeAal({ mfaVerifiedAt: mins(12 * 60 + 1), lastSeenAt: mins(1) }, now)).toBe(1);
  });

  it("step-up is fresh for 5 minutes by default", () => {
    expect(hasFreshStepUp({ sessionId: "s", aal: 2, mfaVerifiedAt: mins(4) }, 300, now)).toBe(true);
    expect(hasFreshStepUp({ sessionId: "s", aal: 2, mfaVerifiedAt: mins(6) }, 300, now)).toBe(false);
    expect(hasFreshStepUp({ sessionId: "s", aal: 1, mfaVerifiedAt: mins(1) }, 300, now)).toBe(false);
  });
});

describe("policy engine: MFA and step-up", () => {
  beforeAll(() => {
    resetRegistry();
    definePermission({ key: "finance.report.view", module: "finance", description: "view" });
    definePermission({ key: "finance.payment.release", module: "finance", description: "release", stepUp: true });
    definePermission({ key: "membership.profile.view", module: "membership", description: "view" });
    defineRole({
      key: "finance.director",
      module: "finance",
      label: "FD",
      permissions: ["finance.report.view", "finance.payment.release"],
      scopeTypes: ["global"],
    });
    defineRole({
      key: "membership.member",
      module: "membership",
      label: "Member",
      permissions: ["membership.profile.view"],
      scopeTypes: ["global"],
    });
  });

  const subject: Subject = {
    constituentId: "c1",
    grants: ["finance.director", "membership.member"].map((role) => ({
      role,
      scope: { type: "global" as const },
      attributes: {},
      validFrom: new Date(0),
      validUntil: null,
    })),
  };

  it("finance/hr/core permissions default to AAL2; others to AAL1", () => {
    expect(requiredAal({ key: "finance.a.b", module: "finance", description: "" })).toBe(2);
    expect(requiredAal({ key: "hr.a.b", module: "hr", description: "" })).toBe(2);
    expect(requiredAal({ key: "membership.a.b", module: "membership", description: "" })).toBe(1);
  });

  it("denies AAL2 permissions to an AAL1 session", () => {
    const auth = { sessionId: "s", aal: 1 as const, mfaVerifiedAt: null };
    expect(evaluate(subject, "finance.report.view", { auth }).reason).toBe("MFA_REQUIRED");
    expect(evaluate(subject, "membership.profile.view", { auth }).allowed).toBe(true);
  });

  it("requires a fresh step-up for stepUp permissions", () => {
    const stale = { sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 10 * 60_000) };
    const fresh = { sessionId: "s", aal: 2 as const, mfaVerifiedAt: new Date(Date.now() - 60_000) };
    expect(evaluate(subject, "finance.report.view", { auth: stale }).allowed).toBe(true);
    expect(evaluate(subject, "finance.payment.release", { auth: stale }).reason).toBe("STEP_UP_REQUIRED");
    expect(evaluate(subject, "finance.payment.release", { auth: fresh }).allowed).toBe(true);
  });

  it("still reports NO_GRANT (not MFA_REQUIRED) when the person lacks the role", () => {
    const nobody: Subject = { constituentId: "c2", grants: [] };
    expect(evaluate(nobody, "finance.report.view", { auth: { sessionId: null, aal: 1, mfaVerifiedAt: null } }).reason).toBe("NO_GRANT");
  });
});
