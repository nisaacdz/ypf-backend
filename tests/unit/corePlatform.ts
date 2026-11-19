/**
 * Pure unit tests for the platform core (no database).
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomBytes } from "crypto";
import { FieldEncryptor, isEncrypted } from "@/modules/core/crypto/fieldEncryption";
import { LocalKeyProvider, parseKeyring } from "@/modules/core/crypto/keyProvider";
import { redact, REDACTED } from "@/modules/core/audit/redact";
import { hashRequest, isValidIdempotencyKey, stableStringify } from "@/modules/core/idempotency/requestHash";
import { formatDocumentNumber, validateSpec } from "@/modules/core/sequences/documentNumbers";
import { compareDecimal } from "@/modules/core/policy/decimal";
import {
  conflictsWith,
  definePermission,
  defineRole,
  defineSodConflict,
  resetRegistry,
} from "@/modules/core/policy/registry";
import { evaluate, scopesFor, type Grant, type Subject } from "@/modules/core/policy/engine";
import { notCreator, notPriorActor, withinApprovalLimit } from "@/modules/core/policy/rules";

// ─── Field encryption ───────────────────────────────────────────────────────
describe("FieldEncryptor", () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  const bidxKey = randomBytes(32);
  const enc = new FieldEncryptor(new LocalKeyProvider(new Map([["k1", k1]]), "k1"), bidxKey);

  it("round-trips a value and never stores plaintext", async () => {
    const env = await enc.encrypt("0244123456", "fin.vendor_payment_methods.momo_no");
    expect(isEncrypted(env)).toBe(true);
    expect(env).not.toContain("0244123456");
    expect(await enc.decrypt(env, "fin.vendor_payment_methods.momo_no")).toBe("0244123456");
  });

  it("produces a different ciphertext every time", async () => {
    const a = await enc.encrypt("same", "hr.employees.national_id");
    const b = await enc.encrypt("same", "hr.employees.national_id");
    expect(a).not.toBe(b);
  });

  it("refuses to decrypt under a different context (column swap)", async () => {
    const env = await enc.encrypt("GHA-123456789-0", "hr.employees.national_id");
    await expect(enc.decrypt(env, "hr.employees.tin")).rejects.toThrow();
  });

  it("detects tampering with the ciphertext", async () => {
    const env = await enc.encrypt("secret salary 6000.00", "hr.compensation.basic");
    const parts = env.split(":");
    const ct = Buffer.from(parts[6], "base64url");
    ct[0] ^= 0xff;
    parts[6] = ct.toString("base64url");
    await expect(enc.decrypt(parts.join(":"), "hr.compensation.basic")).rejects.toThrow();
  });

  it("supports key rotation by re-wrapping without touching the ciphertext", async () => {
    const env = await enc.encrypt("1234567890", "fin.cash_accounts.account_no");
    const rotated = new FieldEncryptor(
      new LocalKeyProvider(new Map([["k1", k1], ["k2", k2]]), "k2"),
      bidxKey,
    );
    expect(rotated.needsRewrap(env)).toBe(true);
    const rewrapped = await rotated.rewrap(env);
    expect(rewrapped.split(":")[2]).toBe("k2");
    expect(rewrapped.split(":")[6]).toBe(env.split(":")[6]); // same ciphertext
    expect(await rotated.decrypt(rewrapped, "fin.cash_accounts.account_no")).toBe("1234567890");
    expect(rotated.needsRewrap(rewrapped)).toBe(false);
  });

  it("blind index is deterministic, normalised and context-separated", () => {
    const a = enc.blindIndex("0244 123-456", "payee.account_no");
    const b = enc.blindIndex(" 0244123456 ", "payee.account_no");
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(enc.blindIndex("0244123456", "hr.employees.ssnit")).not.toBe(a);
  });

  it("rejects malformed contexts and keyrings", async () => {
    await expect(enc.encrypt("x", "Bad Context!")).rejects.toThrow(/context/);
    expect(() => parseKeyring("k1:" + Buffer.alloc(16).toString("base64"))).toThrow(/32 bytes/);
    expect(() => parseKeyring("nokey")).toThrow();
    expect(() => new LocalKeyProvider(new Map([["k1", k1]]), "k9")).toThrow(/Active key/);
  });
});

// ─── Redaction ──────────────────────────────────────────────────────────────
describe("redact", () => {
  it("removes secrets and masks account numbers, recursively", () => {
    const out = redact({
      email: "ama@ypf.test",
      password: "hunter2",
      nested: { apiKey: "sk_live_x", accountNo: "0011223344", tin_enc: "enc:v1:..." },
      list: [{ token: "t" }],
    });
    expect(out.email).toBe("ama@ypf.test");
    expect(out.password).toBe(REDACTED);
    expect(out.nested.apiKey).toBe(REDACTED);
    expect(out.nested.tin_enc).toBe(REDACTED);
    expect(out.nested.accountNo).toBe("******3344");
    expect(out.list[0].token).toBe(REDACTED);
  });
});

// ─── Idempotency helpers ────────────────────────────────────────────────────
describe("idempotency request hashing", () => {
  it("is independent of key order", () => {
    expect(stableStringify({ b: 1, a: { d: [1, 2], c: null } })).toBe(
      stableStringify({ a: { c: null, d: [1, 2] }, b: 1 }),
    );
    expect(hashRequest("post", "/x", { a: 1, b: 2 })).toBe(hashRequest("POST", "/x", { b: 2, a: 1 }));
  });

  it("changes when method, path or body changes", () => {
    const base = hashRequest("POST", "/pay", { amount: "10.00" });
    expect(hashRequest("PUT", "/pay", { amount: "10.00" })).not.toBe(base);
    expect(hashRequest("POST", "/pay2", { amount: "10.00" })).not.toBe(base);
    expect(hashRequest("POST", "/pay", { amount: "10.01" })).not.toBe(base);
  });

  it("validates keys", () => {
    expect(isValidIdempotencyKey("3f2b1c9e-7d4a-4c1b-9a8e-0f6d5c4b3a21")).toBe(true);
    expect(isValidIdempotencyKey("short")).toBe(false);
    expect(isValidIdempotencyKey("has spaces in it")).toBe(false);
    expect(isValidIdempotencyKey(undefined)).toBe(false);
  });
});

// ─── Document numbers ───────────────────────────────────────────────────────
describe("document numbers", () => {
  it("formats with padding and optional period", () => {
    expect(formatDocumentNumber({ docType: "PV", scope: "GH", period: "2027" }, 123)).toBe(
      "PV-GH-2027-000123",
    );
    expect(formatDocumentNumber({ docType: "EMP", scope: "GH", width: 4 }, 7)).toBe("EMP-GH-0007");
  });

  it("rejects unsafe specs", () => {
    expect(() => validateSpec({ docType: "pv", scope: "GH" })).toThrow();
    expect(() => validateSpec({ docType: "PV", scope: "GH; DROP" })).toThrow();
    expect(() => validateSpec({ docType: "PV", scope: "GH", width: 0 })).toThrow();
  });
});

// ─── Decimal comparison ─────────────────────────────────────────────────────
describe("compareDecimal", () => {
  it("compares exactly without floating point", () => {
    expect(compareDecimal("20000", "20000.00")).toBe(0);
    expect(compareDecimal("19999.99", "20000")).toBe(-1);
    expect(compareDecimal("100000.0001", "100000")).toBe(1);
    expect(compareDecimal("9", "10")).toBe(-1);
    expect(compareDecimal("0.1", "0.09")).toBe(1);
  });

  it("rejects non-decimal input", () => {
    expect(() => compareDecimal("1e5", "1")).toThrow();
    expect(() => compareDecimal("-1", "1")).toThrow();
  });
});

// ─── Policy engine ──────────────────────────────────────────────────────────
describe("policy engine", () => {
  const PROJECT_A = "11111111-1111-4111-8111-111111111111";
  const PROJECT_B = "22222222-2222-4222-8222-222222222222";
  const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const SOMEONE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  beforeAll(() => {
    resetRegistry();
    definePermission({ key: "test.claim.view", module: "test", description: "view" });
    definePermission({
      key: "test.claim.approve",
      module: "test",
      description: "approve",
      rules: [notCreator(), withinApprovalLimit()],
    });
    definePermission({
      key: "test.batch.release",
      module: "test",
      description: "release",
      rules: [notPriorActor()],
    });
    defineRole({
      key: "test.budget_holder",
      module: "test",
      label: "Budget holder",
      permissions: ["test.claim.view", "test.claim.approve"],
      scopeTypes: ["project"],
    });
    defineRole({
      key: "test.director",
      module: "test",
      label: "Director",
      permissions: ["test.claim.view", "test.claim.approve", "test.batch.release"],
      scopeTypes: ["global"],
    });
    defineRole({
      key: "test.vendor_editor",
      module: "test",
      label: "Vendor editor",
      permissions: ["test.claim.view"],
      scopeTypes: ["global"],
    });
    defineSodConflict("test.vendor_editor", "test.director", "can't edit payees and release payments");
  });

  const grant = (g: Partial<Grant> & Pick<Grant, "role" | "scope">): Grant => ({
    attributes: {},
    validFrom: new Date(Date.now() - 1000),
    validUntil: null,
    ...g,
  });

  const holder: Subject = {
    constituentId: ME,
    grants: [
      grant({
        role: "test.budget_holder",
        scope: { type: "project", id: PROJECT_A },
        attributes: { approvalLimit: "2000.00", currency: "GHS" },
      }),
    ],
  };

  it("allows within scope and limit", () => {
    const d = evaluate(holder, "test.claim.approve", {
      scope: { type: "project", id: PROJECT_A },
      resource: { createdBy: SOMEONE },
      amount: { value: "1500.00", currency: "GHS" },
    });
    expect(d).toMatchObject({ allowed: true, reason: null });
  });

  it("denies other scopes, and global actions for scoped grants", () => {
    expect(evaluate(holder, "test.claim.view", { scope: { type: "project", id: PROJECT_B } }).allowed).toBe(false);
    expect(evaluate(holder, "test.claim.view").reason).toBe("NO_GRANT");
  });

  it("enforces segregation of duties: no self-approval", () => {
    const d = evaluate(holder, "test.claim.approve", {
      scope: { type: "project", id: PROJECT_A },
      resource: { createdBy: ME },
      amount: { value: "10.00", currency: "GHS" },
    });
    expect(d).toMatchObject({ allowed: false, reason: "SOD_SELF_APPROVAL" });
  });

  it("enforces approval limits and currency", () => {
    const ctx = { scope: { type: "project" as const, id: PROJECT_A }, resource: { createdBy: SOMEONE } };
    expect(evaluate(holder, "test.claim.approve", { ...ctx, amount: { value: "2000.01", currency: "GHS" } }).reason).toBe("OVER_APPROVAL_LIMIT");
    expect(evaluate(holder, "test.claim.approve", { ...ctx, amount: { value: "10", currency: "USD" } }).reason).toBe("CURRENCY_MISMATCH");
    expect(evaluate(holder, "test.claim.approve", ctx).reason).toBe("AMOUNT_REQUIRED");
  });

  it("a grant without an explicit limit cannot approve money", () => {
    const director: Subject = { constituentId: ME, grants: [grant({ role: "test.director", scope: { type: "global" } })] };
    expect(
      evaluate(director, "test.claim.approve", { resource: { createdBy: SOMEONE }, amount: { value: "1", currency: "GHS" } }).reason,
    ).toBe("NO_APPROVAL_LIMIT");
  });

  it("blocks prior actors from later steps", () => {
    const director: Subject = { constituentId: ME, grants: [grant({ role: "test.director", scope: { type: "global" } })] };
    expect(evaluate(director, "test.batch.release", { resource: { priorActors: [SOMEONE] } }).allowed).toBe(true);
    expect(evaluate(director, "test.batch.release", { resource: { priorActors: [ME] } }).reason).toBe("SOD_PRIOR_STEP");
  });

  it("ignores expired and not-yet-valid grants", () => {
    const s: Subject = {
      constituentId: ME,
      grants: [
        grant({ role: "test.director", scope: { type: "global" }, validUntil: new Date(Date.now() - 1) }),
        grant({ role: "test.director", scope: { type: "global" }, validFrom: new Date(Date.now() + 60_000) }),
      ],
    };
    expect(evaluate(s, "test.claim.view").allowed).toBe(false);
  });

  it("unknown permissions are denied", () => {
    expect(evaluate(holder, "test.nope.nope").reason).toBe("UNKNOWN_PERMISSION");
  });

  it("lists scopes for filtering / RLS", () => {
    expect(scopesFor(holder, "test.claim.view")).toEqual([{ type: "project", id: PROJECT_A }]);
    const director: Subject = { constituentId: ME, grants: [...holder.grants, grant({ role: "test.director", scope: { type: "global" } })] };
    expect(scopesFor(director, "test.claim.view")).toEqual([{ type: "global" }]);
  });

  it("detects SoD conflicts in either direction", () => {
    expect(conflictsWith("test.director", ["test.vendor_editor"])).toHaveLength(1);
    expect(conflictsWith("test.vendor_editor", ["test.director"])).toHaveLength(1);
    expect(conflictsWith("test.budget_holder", ["test.director"])).toHaveLength(0);
  });

  it("rejects badly named permissions and dangling role references", () => {
    expect(() => definePermission({ key: "bad", module: "test", description: "" })).toThrow();
    expect(() => definePermission({ key: "other.a.b", module: "test", description: "" })).toThrow(/prefixed/);
    expect(() =>
      defineRole({ key: "test.x", module: "test", label: "x", permissions: ["test.missing.perm"], scopeTypes: ["global"] }),
    ).toThrow(/unknown permission/);
  });
});
