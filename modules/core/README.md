# Platform Core (`modules/core`)

The shared kernel that every YPF module (Finance, HR, the existing UMS
features) builds on. Design: `../../../platform-core/README.md`.

**Rule:** outside this folder, import only from `@/modules/core/public`. ESLint
(`no-restricted-imports`) blocks deep imports. Tests are exempt.

## What's here (slices 1–4)

| Piece | Files | Guarantees |
|---|---|---|
| **Audit log** | `audit/`, migration 0028 | Append-only (`UPDATE`/`DELETE`/`TRUNCATE` blocked by triggers). Hash-chained: each row stores `sha256` of its contents plus the previous hash, assigned by a trigger under a row lock, so the order is strict. `verifyAuditChain()` finds the first edited, missing or truncated row. An hourly job verifies incrementally and writes anchors. Written in the caller's transaction, so no audit means no change. Secrets are redacted and account numbers masked before writing. |
| **Domain events (outbox)** | `events/` | `publishEvent(tx, …)` commits atomically with the change. A drain job fans out one pg-boss job per handler. `core.processed_events` makes each handler's DB effects apply exactly once. |
| **Document numbers** | `sequences/` | `nextDocumentNumber(tx, { docType: "PV", scope: "GH", period: "2027" })` → `PV-GH-2027-000001`. Gap-free: a rolled-back transaction gives its number back. |
| **Field encryption** | `crypto/` | AES-256-GCM envelope encryption: one data key per value, wrapped by a KEK; the column name is bound as AAD. Key rotation by re-wrapping. Keyed blind indexes for equality search. A `KeyEncryptionProvider` interface is ready for Azure Key Vault. |
| **Idempotency** | `idempotency/` | `idempotent()` middleware: same key + same body replays the stored response, a different body gets 422, a request still in flight gets 409, and a 5xx releases the key. Scoped per user. Expired keys are purged daily. |
| **Policy engine** | `policy/` | Permissions and roles defined in code. Role *assignments* are scoped data (`role @ global/entity/chapter/project/…`, with ABAC attributes and validity windows). Rules: `notCreator()`, `notPriorActor()`, `withinApprovalLimit()` (exact decimal compare, currency-checked). SoD conflicts are checked when a role is granted, and overriding one needs `core.sod.override`. No self-grants. Every grant and revoke is audited and emits an event. `ADMIN.SUPER_ADMIN` bridges to `core.security_admin` + `core.audit_viewer` for bootstrap. |
| **RLS context** | `db/context.ts`, migration 0028 | `withActorContext(actor, scopes, fn)` sets transaction-local `app.actor_id` / `app.scopes`. SQL `core.has_scope(type, id)` (deny by default) and `core.current_actor_id()` are ready for module RLS policies. |
| **API** | `api/v1` → `/api/v1/core` (entry: `@/modules/core/routes`) | Roles: `GET roles/catalog`, `GET roles/me`, `GET roles/assignments`, `POST roles/assignments` (Idempotency-Key, step-up), `POST roles/assignments/:id/revoke`. Audit: `GET audit/events`, `POST audit/verify`. MFA: `GET mfa/status`, `POST mfa/totp/enroll`, `POST mfa/totp/confirm`, `POST mfa/verify`, `POST mfa/recovery-codes/regenerate`, `POST mfa/factors/:id/disable`, `POST mfa/admin/:constituentId/reset`. Sessions: `GET sessions`, `POST sessions/:id/revoke`, `POST sessions/revoke-others`, `POST sessions/admin/:constituentId/revoke-all`. Workflows: `GET workflows/types`, `GET/POST workflows/policies`, `POST workflows/policies/:id/activate`, `GET workflows/tasks`, `GET workflows/instances/:id`, `POST workflows/instances/:id/cancel`, `GET/POST workflows/delegations`, `POST workflows/delegations/:id/revoke`. Approve/reject/return go through each module's own route (it supplies current facts to `decide()`). AI: `GET ai/status`, `GET ai/features`, `PUT ai/features/:key`, `GET ai/usage`, `POST ai/interactions/:id/feedback`. |
| **Sessions** (slice 2) | `identity/sessions.ts`, migration 0029 | Every login creates a `core.auth_sessions` row whose id travels in the existing access-token cookie as `sid`. Every request checks the row (10 s in-process cache), so logout, password reset/change, admin "sign out everywhere" and MFA reset end access in every app that shares the `.ypfafrica.org` cookie. Sliding 3-day expiry, 30-day hard cap. Tokens issued before sessions existed still work, at AAL1 only. |
| **Two-step sign-in (TOTP)** (slice 2) | `identity/totp.ts`, `identity/mfa.ts` | RFC 6238 TOTP (any authenticator app) with no new dependencies, tested against the RFC vectors. Secrets envelope-encrypted, ±30 s drift, replay blocked per factor, 10 single-use recovery codes stored as keyed hashes, 5 failures lock MFA for 15 min per person, email on every change. Admins can reset a lost device (`core.mfa.reset`, not on yourself). |
| **Assurance & step-up** (slice 2) | `identity/assurance.ts`, `policy/engine.ts` | A session is AAL2 after MFA, until 30 min idle or 12 h. Permissions of `core`, `finance` and `hr` need AAL2 by default (`minAal` overrides). `stepUp: true` needs MFA within 5 min. Denials return 403 with `code: "MFA_REQUIRED"` or `"STEP_UP_REQUIRED"`, so the frontend can prompt and retry. |
| **Approval workflows** (slice 3) | `workflow/`, migration 0030 | **Policies** (the Delegation-of-Authority matrix) are versioned JSON: amount bands in one currency, each band an ordered list of steps (`permission`, `scope: resource/global`, `minApprovers`, `requireStepUp`, `slaHours`, optional `when` conditions on facts). Drafts must be **activated by a different person** than the author. **Submitting** freezes the active version, the facts (amount, scope, creator…) and the resolved chain. **Approvers** are whoever the policy engine allows for that step's permission at that scope (limits, MFA included). **SoD:** the requester can't decide, and nobody decides twice on one request (a unique index); a delegate and their delegator count as one person. **Changed facts** at decision time invalidate the request. Reject/return need a reason. **Delegation** (≤ 60 days, optionally one permission) lets a deputy act with the absent approver's authority. Overdue steps are escalated every 15 min (`core.workflow.step_overdue`). Decisions are append-only. Events: `core.workflow.step_activated`, `core.workflow.completed`. |
| **AI gateway** (slice 4) | `ai/`, migration 0031 | The only way YPF code calls a language model. **Provider:** Claude through the official `@anthropic-ai/sdk`, default `claude-opus-5-5` (`AI_DEFAULT_MODEL`), explicit effort per prompt, server-side refusal fallbacks (`fallbacks: "default"`), strict tools, automatic prompt caching. The `AiProvider` interface lets another vendor or `FakeProvider` (tests and local dev) plug in. **Registry:** code-defined AI features (switchable by admins) and versioned prompts with a data class and an optional Zod output schema (sent as a JSON-schema structured output and validated on return). **Guards:** global kill switch `AI_ENABLED`; per-feature switch; per-person daily token cap; PII redaction of input, documents and tool results (email, Ghana phone, Ghana Card, TIN, account/card numbers → `[EMAIL_1]`…); outside documents wrapped as `<untrusted_document>` with injection-attempt flags. **`runWithTools`:** a tool loop where tools run as the caller (read-only or drafts only), all results go back in one message, invalid input and unknown tools return errors to the model, and every figure in the final answer must appear in tool results (one corrective retry, then `UNGROUNDED`). **Log:** `core.ai_interactions` stores the redacted output, tool calls, tokens, latency, status and thumbs up/down. |
| **Jobs** | `jobs/` | Queues `core-outbox-drain` (every minute + on demand), `core-domain-event`, `core-audit-verify` (hourly), `core-idempotency-purge` (daily), `core-workflow-escalate` (every 15 min). |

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

### Approvals from a module

```ts
defineWorkflow({ docType: "finance.payment_voucher", module: "finance", label: "Payment voucher", resourceType: "payment_voucher" });

// submit (same tx as marking the PV "submitted")
await submitForApproval({ docType: "finance.payment_voucher", resource: { id: pv.id },
  facts: { amount: { value: pv.total, currency: "GHS" }, scope: { type: "project", id: pv.projectId }, createdBy: pv.createdBy },
  actor }, tx);

// approve route
const outcome = await decide({ instanceId, decision: "APPROVE", currentFacts, actor, auth: getAuthState(req) }, tx);
if (outcome.status === "APPROVED") await markPvApproved(tx, pv.id);
if (outcome.status === "INVALIDATED") throw new ApiError("The voucher changed; resubmit it", 409);
```

### AI from a module

```ts
defineAiFeature({ key: "finance.receipt_extraction", module: "finance", label: "Receipt capture", description: "…", defaultEnabled: true });
definePrompt({ id: "finance.receipt_extract", version: 1, feature: "finance.receipt_extraction",
  system: "You extract receipts for YPF expense claims…", effort: "low", maxTokens: 2048,
  dataClass: "CONFIDENTIAL", output: ReceiptSchema });

const r = await generate({ prompt: "finance.receipt_extract", actor, input: "Extract this receipt",
  documents: [{ label: "receipt (OCR)", content: ocrText }] });
if (r.status === "OK") prefillClaim(r.data);          // the person still confirms every field
if (r.injectionSignals.length) flagForReviewer(r);
```

## Configuration

`CORE_KEK_KEYS`, `CORE_KEK_ACTIVE`, `CORE_BLIND_INDEX_KEY`, and for AI `ANTHROPIC_API_KEY`, `AI_ENABLED`, `AI_DEFAULT_MODEL`, `AI_USER_DAILY_TOKEN_CAP`: see `.env.example`.
They're optional at boot. Encrypting or decrypting throws until they're set,
and production logs a warning at startup.

## Client sign-in flow

1. `POST /api/v1/auth/login` → session at AAL1; `data.security.mfaEnrolled` says what's next.
2. Enrolled: `POST /api/v1/core/mfa/verify { code }` (6-digit code or a recovery code) → AAL2.
   Not enrolled: `POST /core/mfa/totp/enroll` → show `otpauthUri` as a QR code → `POST /core/mfa/totp/confirm { factorId, code }` → AAL2 + 10 recovery codes (shown once).
3. Any 403 with `code: "STEP_UP_REQUIRED"` or `"MFA_REQUIRED"`: ask for a code, `POST /core/mfa/verify`, retry.
4. A 401 with `code: "SESSION_ENDED"`: the session was revoked or expired; send the person to log in.

## Not built yet (next slices)

1. **Passkeys (WebAuthn)** as a second MFA method (needs `@simplewebauthn/server`), and the UMS / Finance / HR frontend screens for the flow above.
2. **OIDC provider** for apps outside `.ypfafrica.org`. Apps on YPF subdomains already share one sign-in through the parent-domain cookie.
3. Password hardening: Argon2id rehash on login, breached-password check, per-account login throttling.
4. Notifications for workflow events (subscribe to `core.workflow.*` and email or notify eligible approvers), and a UI for the DoA matrix.
5. AI: OCR / document-AI adapter for receipt and statement images; eval sets per feature (real anonymised receipts, statements, Copilot Q&A) run in CI on prompt changes; a review queue UI for thumbs-down and non-OK interactions.
6. Azure Key Vault `KeyEncryptionProvider`; off-site export of audit anchors; restricted DB roles; purge job for long-expired sessions.
