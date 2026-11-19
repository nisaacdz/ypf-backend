# Platform Core (`modules/core`)

The shared kernel that every YPF module (Finance, HR, the existing UMS
features) builds on. Design: `../../../platform-core/README.md`.

**Rule:** outside this folder, import only from `@/modules/core/public`. ESLint
(`no-restricted-imports`) blocks deep imports. Tests are exempt.

## What's here (slice 1)

| Piece | Files | Guarantees |
|---|---|---|
| **Audit log** | `audit/`, migration 0028 | Append-only (`UPDATE`/`DELETE`/`TRUNCATE` blocked by triggers). Hash-chained: each row stores `sha256` of its contents plus the previous hash, assigned by a trigger under a row lock, so the order is strict. `verifyAuditChain()` finds the first edited, missing or truncated row. An hourly job verifies incrementally and writes anchors. Written in the caller's transaction, so no audit means no change. Secrets are redacted and account numbers masked before writing. |
| **Domain events (outbox)** | `events/` | `publishEvent(tx, …)` commits atomically with the change. A drain job fans out one pg-boss job per handler. `core.processed_events` makes each handler's DB effects apply exactly once. |
| **Document numbers** | `sequences/` | `nextDocumentNumber(tx, { docType: "PV", scope: "GH", period: "2027" })` → `PV-GH-2027-000001`. Gap-free: a rolled-back transaction gives its number back. |
| **Field encryption** | `crypto/` | AES-256-GCM envelope encryption: one data key per value, wrapped by a KEK; the column name is bound as AAD. Key rotation by re-wrapping. Keyed blind indexes for equality search. A `KeyEncryptionProvider` interface is ready for Azure Key Vault. |
| **Idempotency** | `idempotency/` | `idempotent()` middleware: same key + same body replays the stored response, a different body gets 422, a request still in flight gets 409, and a 5xx releases the key. Scoped per user. Expired keys are purged daily. |
| **Policy engine** | `policy/` | Permissions and roles defined in code. Role *assignments* are scoped data (`role @ global/entity/chapter/project/…`, with ABAC attributes and validity windows). Rules: `notCreator()`, `notPriorActor()`, `withinApprovalLimit()` (exact decimal compare, currency-checked). SoD conflicts are checked when a role is granted, and overriding one needs `core.sod.override`. No self-grants. Every grant and revoke is audited and emits an event. `ADMIN.SUPER_ADMIN` bridges to `core.security_admin` + `core.audit_viewer` for bootstrap. |
| **RLS context** | `db/context.ts`, migration 0028 | `withActorContext(actor, scopes, fn)` sets transaction-local `app.actor_id` / `app.scopes`. SQL `core.has_scope(type, id)` (deny by default) and `core.current_actor_id()` are ready for module RLS policies. |
| **API** | `api/v1` → `/api/v1/core` | `GET roles/catalog`, `GET roles/me`, `GET roles/assignments`, `POST roles/assignments` (needs Idempotency-Key), `POST roles/assignments/:id/revoke`, `GET audit/events`, `POST audit/verify`. |
| **Jobs** | `jobs/` | Queues `core-outbox-drain` (every minute + on demand), `core-domain-event`, `core-audit-verify` (hourly), `core-idempotency-purge` (daily). |

## Using it from a module

```ts
import {
  definePermission, defineRole, defineSodConflict, notCreator, withinApprovalLimit,
  requirePermission, idempotent, recordAuditEvent, publishEvent, nextDocumentNumber,
  actorFromRequest, requestContextFrom, getFieldEncryptor,
} from "@/modules/core/public";

definePermission({
  key: "finance.payment_voucher.approve", module: "finance",
  description: "Approve payment vouchers",
  rules: [notCreator(), withinApprovalLimit()], stepUp: true,
});

await db.transaction(async (tx) => {
  const { number } = await nextDocumentNumber(tx, { docType: "PV", scope: "GH", period: "2027" });
  const accountNoEnc = await getFieldEncryptor().encrypt(accountNo, "fin.vendor_payment_methods.account_no");
  // …insert…
  await recordAuditEvent(tx, { actor, module: "finance", action: "payment_voucher.created", resource: { type: "pv", id }, after: pv, request });
  await publishEvent(tx, { type: "finance.payment_voucher.created", aggregate: { type: "pv", id }, payload: { id }, actor });
});
await requestOutboxDrain();
```

## Configuration

`CORE_KEK_KEYS`, `CORE_KEK_ACTIVE`, `CORE_BLIND_INDEX_KEY`: see `.env.example`.
They're optional at boot. Encrypting or decrypting throws until they're set,
and production logs a warning at startup.

## Not built yet (next slices)

1. **SSO / identity**: OIDC provider, accounts app, passkeys and TOTP MFA, step-up enforcement (`PermissionDef.stepUp` is declared but not yet enforced), sessions with global logout.
2. **Workflow / approval engine**: multi-step approvals, delegation, escalation.
3. **AI gateway**: provider adapter, prompt registry, redaction, metering.
4. Azure Key Vault `KeyEncryptionProvider`; off-site export of audit anchors.
5. Restricted DB roles (`app` role without UPDATE/DELETE on ledger/audit tables), set up in infrastructure.
