# YPF Finance (`modules/finance`)

The general ledger of YPF Finance. Design: `../../../finance-management/`.
Built on the platform core (`../core`). Outside this folder, import only
`@/modules/finance/public` (or `@/modules/finance/routes` for the router).

## What's here (Finance slices 1–4b: books, budgets and spend control, claims, advances, petty cash, suppliers, bills and supplier payments)

| Piece | Where | Guarantees |
|---|---|---|
| **Ledger schema** | `db/schema.ts` (Postgres schema `fin`), migrations 0032–0033 | Fiscal years with monthly periods, chart of accounts, funds, journal entries and lines with dimensions (fund, project, event, chapter, committee, department, grant). Money is `numeric(19,4)`, handled as decimal strings and never as floats. |
| **Database guards** | `0033_finance_ledger_guards.sql` | An entry can only become POSTED if it **balances**, has ≥ 2 lines, uses **postable, active** accounts of its entity, and its date falls in a period that **isn't hard-closed** (the period row is locked during posting). **Posted entries and lines can never be edited, deleted or truncated**; the only change allowed is marking an entry reversed, once. Every line has exactly one positive side. A **hard-closed period is final**, and period dates can't change. |
| **Chart of accounts** | `domain/coaTemplate.ts`, `services/setup.ts` | IFRS for SMEs with NPO presentation: net assets by donor restriction; revenue and expense lines always carry a fund; expenses carry a functional class (programme / management / fundraising); headings aren't postable; control accounts take sub-ledger postings only. **Draft for review by the finance lead and auditors.** |
| **Manual journals** | `services/journals.ts` | Draft → submit → approval workflow (`finance.manual_journal`) → POSTED with a gap-free number `JE-GH-2026-000001`. The drafter can't approve. Editing lines after submission **invalidates** the approval. Returned journals go back to draft; rejected ones are cancelled. |
| **Reversals** | same | A mirror entry with every line swapped, dated on or after the original. The original is linked to it and can't be reversed twice. Corrections never edit history. |
| **Periods** | `services/periods.ts` | OPEN → SOFT_CLOSED (approvers need `finance.period.post_soft_closed`) → HARD_CLOSED (needs no drafts or pending journals left in the period, and earlier periods closed first). Soft closes can be reopened with a reason; hard closes can't. |
| **Revenue sync** | `services/revenueSync.ts`, job `finance-revenue-sync` (every 15 min) | Posts completed **donations** (general → 4100 / GEN fund; project or cause → 4110 / PROJ fund + project), **dues** (4200 + chapter) and **shop sales** (4300) from the existing `finance` / `shop` tables. The debit side depends on how money came in: Paystack clearing 1105, cash 1101, MoMo 1120 or bank 1110. **Refunds** reverse the receipt. **Reads only**: the live payment code is untouched. Idempotent per transaction. Nothing posts before the go-live date setting. Foreign currency, unlinked transactions and closed periods go to `fin.posting_exceptions`. |
| **Reports** | `services/reports.ts` | Trial balance (any date range, optional fund filter; always reports whether it balances) and general ledger per account with opening balance and running balance. |
| **Permissions** | `policies.ts` | Roles `finance.director`, `finance.accountant`, `finance.treasurer`, `finance.auditor` (read-only; grant with an end date), scoped globally or to an entity. Every finance permission needs an MFA-verified session; changing accounts or funds, reversing, closing periods and ledger configuration also need a fresh step-up. |

### Slice 2: budgets and spend requests

| Piece | Where | Guarantees |
|---|---|---|
| **Budgets** | `services/budgets.ts`, migration 0034 | Annual amounts per spending account (expense or asset), optionally split by fund / project / event / chapter / committee / department. Each account splits the same way on every line, so lines never overlap. Versioned: draft → approval workflow (`finance.budget`: Finance Director review, then Executive/Board approval) → APPROVED, which supersedes the previous version for that year. **Approved and pending budgets are locked by a DB trigger**; revise by drafting a new version (`copyFromApproved`). Control level per budget: **HARD** (block) or **SOFT** (allow and flag). |
| **Availability** | `services/availability.ts` | available = budget line − posted actuals − open commitments, within the fiscal year and matching the line's dimensions. **Donor-restricted funds** can never be overspent: available = received into the fund − spent − committed. Checks run under a per-entity/fiscal-year lock, so two requests can't both take the last of a line. |
| **Spend requests** | `services/spendRequests.ts` | Anyone signed in can ask to spend. Submit runs the budget and fund check and assigns `SR-GH-2026-000001`. **Hard budgets refuse** over-budget or unbudgeted lines. **Soft budgets** allow them with `overBudget`, which adds a Finance Director step in the default policy. The approval chain comes from the DoA policy (`finance.spend_request`) at the request's scope (its project / chapter / committee, else the entity). Budget holders approve only within their scope and `approvalLimit`. **Availability is re-checked at final approval**, so a request that was fine at submission is refused if others used the budget meanwhile. Approval creates **commitments** that immediately reduce availability; closing a request releases what's left. Edits after submission invalidate the approval. |
| **Reports** | `GET reports/budget-vs-actual?year=` | Per budget line: budget, actual, committed, available, % used, plus totals. |
| **Roles** | `policies.ts` | New: `finance.budget_holder` (grant at project/chapter/committee/department scope with `{ approvalLimit, currency }`), `finance.executive_approver`, `finance.board_approver`. The Finance Director doesn't hold the executive, board or final budget approvals, so no one person both reviews and finally approves. |

Default policies to activate (two different people, via `/api/v1/core/workflows/policies`):
`DEFAULT_SPEND_REQUEST_POLICY` (≤ GHS 2,000 budget holder · ≤ 20,000 + FD · ≤ 100,000 + ED · above + Board Treasurer; small over-budget requests + FD) and `DEFAULT_BUDGET_POLICY`.

### Slice 3: expense claims and AI receipt reading

| Piece | Where | Guarantees |
|---|---|---|
| **Receipts** | `services/receipts.ts`, migration 0035 | Type sniffed from the bytes (JPEG, PNG, WebP or PDF; ≤ 8 MB). Images are re-encoded (auto-rotate, ≤ 2000 px, JPEG), which **strips EXIF/GPS metadata**. Stored with **sha256** (exact copy) and **dHash** (the same receipt photographed again). A receipt can back only one claim line (unique index) and only the person who uploaded it can claim it. |
| **AI receipt reading** | `ai.ts` (prompt `finance.receipt_extract` v1, feature `finance.receipt_extraction`) | Claude reads the photo or PDF through the core AI gateway (image/PDF attachments added to the gateway this slice). It returns merchant, date, total, currency, receipt number, taxes, items, confidence per field, notes on signs of editing, and a **suggested expense account** from the chart of accounts. Output is schema-validated. If AI is off, over quota or fails, the upload still works and the person types the details. Images can't be redacted, so the interaction log records them as `UNREDACTED_ATTACHMENTS`. |
| **Duplicates** | `findDuplicates` | Across every active claim in the entity: identical file (**EXACT**), the same photo within 6 bits of perceptual hash, or the same merchant + date + total (**NEAR**). |
| **Claim policy** | `domain/claimPolicy.ts`; thresholds in `PUT settings/claim-policy` | **BLOCK:** future dates, an exact duplicate receipt. **JUSTIFY** (allowed with a written reason, flagged to approvers): no receipt above GHS 50, older than 90 days, amount above the receipt total, a different receipt currency or date, a near-duplicate. |
| **Budget** | `services/claims.ts` | A claim against an **approved spend request** draws down that request's commitments (closing them when used up); only any excess is budget-checked. Other claims are budget-checked like spend requests (hard budgets refuse). Re-checked at final approval. |
| **Approval** | workflow `finance.expense_claim`, `DEFAULT_EXPENSE_CLAIM_POLICY` | The budget holder approves within their scope and limit. The Finance Director also reviews claims over GHS 2,000 and any claim with policy flags or over budget. Claimants can't approve their own. Edits after submission invalidate the approval. |
| **Ledger** | | On approval: **Dr expense lines (with fund/project/…), Cr 2150 claims payable** (new control account; re-run setup to add it to existing ledgers). On payment: **Dr 2150, Cr bank / MoMo / petty cash** with a reference. Whoever records payment can't be the claimant or an approver. Approved and paid claim lines are locked by a DB trigger. |

### Slice 3b: cash advances and petty cash

| Piece | Where | Guarantees |
|---|---|---|
| **Cash advances** | `services/advances.ts`, migration 0036 | Request (purpose, amount, expense account + dimensions, retirement date: 14 days by default, at most 60) → budget check → `CA-GH-2026-000001` → approval (`finance.cash_advance`, same DoA bands as spend requests) → commitment. **Treasury pays out:** Dr 1230 staff advances, Cr bank / MoMo / petty cash; never the holder or an approver. **Retire with an expense claim linked to the advance** (`advanceId`): it draws from the advance's commitment and posts Dr expenses, Cr 1230 up to what's outstanding; any excess goes to Cr 2150 and is paid like a claim. **Unused cash is refunded:** Dr cash, Cr 1230. The advance becomes RETIRED when nothing is outstanding and its commitment closes. **Overdue advances** (past due + 3 grace days) block new ones; a daily job emits `finance.cash_advance.overdue` for reminders. DB checks keep retired + refunded ≤ disbursed. |
| **Petty cash** | `services/pettyCash.ts` | Floats with a custodian, float amount and voucher limit. Balance comes from the ledger: postings on 1101 are tagged `{ pettyCashFund }` in line dims. **Top-ups** by treasury (not the custodian), by default back to the full float. **Vouchers** by the custodian only, posted at once (`PC-GH-2026-…`): within the voucher limit and the float's balance, the budget, and the receipt rules; **append-only** (DB trigger). **Cash counts** by note and coin; a difference must be accepted by someone else, then posts to 6900 (shortage) or 4900 (overage). Claims and advances can be paid from a float (with its id). |

### Slice 4a: suppliers, payment-detail controls, bills and withholding tax

| Piece | Where | Guarantees |
|---|---|---|
| **Suppliers** | `services/vendors.ts`, migration 0037 | Entered by an accountant and **verified by someone else** before their bills can be submitted. TINs encrypted, with a keyed hash that stops the same TIN being registered twice. Can be blocked. |
| **Payment details** (the main fraud target) | same, `providers/accountNames.ts` | **Encrypted** (only last-4 is ever shown; the full number needs `finance.vendor.bank_reveal` + step-up, and is audited). Every change is a **request**: the account name is **checked with Paystack** and compared with the supplier's name, and the request is flagged for **name mismatch**, **an account another supplier already uses** (keyed hash shared with future HR payee details), or **recent changes**. The supplier's **existing** contact is alerted (event). **A different person approves** (also a DB check), recording how they verified it, e.g. a call-back on the number already on file. A name mismatch needs explicit confirmation. Approved details are **immutable** (DB trigger) and retire the previous ones. **48-hour cooling-off** before any payment can use them (`payoutTarget()` returns `COOLING_OFF`). |
| **Withholding tax** | `services/taxes.ts` | Effective-dated tax codes; Ghana WHT defaults (goods 3%, works 5%, services 7.5%, rent 8%) are **seeded inactive** until the Finance Director confirms the current GRA rate. Rate changes are new versions, never edits. Expected WHT is worked out per bill from the supplier's category (single half-up rounding to the pesewa) and deducted at payment. |
| **Bills** | `services/bills.ts` | Supplier invoice entry with lines and an invoice file (upload through `POST receipts`, which the AI can read). **Duplicate invoice numbers are refused** (unique index); look-alike invoices (same supplier and amount within a week) and missing invoice files need a justification and add a Finance review. Budget: draws down a linked spend request's commitments, and the rest is checked (shared `commitmentCoverage.ts`, now also used by claims). Approval chain `finance.bill` (DoA bands). On approval: **Dr expense lines, Cr 2100 accounts payable {vendor}**. Lines locked after submission (DB trigger). **AP aging** report by supplier: current / 1–30 / 31–60 / 61–90 / 90+. |
| **SoD** | `policies.ts` | Role conflict accountant ↔ treasurer: whoever enters suppliers and bills shouldn't also approve payment details and release payments. |

### Slice 4b: paying suppliers (vouchers, batches, Paystack Transfers, emergency stop)

| Piece | Where | Guarantees |
|---|---|---|
| **Payment vouchers** | `services/payments.ts`, migration 0038 | Which approved bills of one supplier to pay, and how much of each (part payments allowed). Never more than is still owed **after other live vouchers** (bills locked while this is worked out). **WHT deducted per payment** at the bill's confirmed rate; the last payment on a bill takes whatever WHT is left, so rounding never drifts. Numbered `PV-GH-2026-000001`; approval chain `finance.payment_voucher` (`DEFAULT_PAYMENT_VOUCHER_POLICY`: Finance Director; above GHS 100,000 also the Executive Director with step-up). Items locked once submitted (DB trigger); vouchers are never deleted. |
| **Batches** | same | Approved vouchers paid together from one source: **Paystack balance** (Paystack Transfers) or a **manual** bank/MoMo transfer. Every payee checked at creation (supplier active, payment details approved and out of cooling-off, a bank/MoMo code for Paystack). Each payment gets our reference `ypf_pay_<id>`. The batch is **fingerprinted** (payments, payees, amounts, references). Numbered `PB-GH-2026-000001`. |
| **Release** | `releaseBatch` | Needs `finance.payment.release` + **fresh step-up**. **Never by** whoever prepared the batch or a voucher, approved a voucher (or was delegated for an approver), or entered one of its bills (also a DB check for the batch creator). **Two different releasers** above `dualReleaseAbove` (GHS 20,000 by default). Refused while payouts are frozen. The fingerprint is re-checked; a mismatch refuses the release and is audited in its own transaction. Each payee is re-checked and **held** (voucher back to approved, nothing sent) if the supplier was blocked, the payment details changed or are in cooling-off, or the bill was paid meanwhile. |
| **Paystack Transfers** | `providers/payouts.ts` (pluggable; fake in tests) | Transfer recipients (`ghipss` banks, `mobile_money` MoMo) created once per approved payment method and cached; account numbers decrypted only for that call. Transfers from the balance in pesewas with our reference, so **retries can't pay twice** (Paystack refuses a reused reference). A payment is marked SENT **before** the call; a timeout leaves it SENT and the poll job asks Paystack by reference before trying again (up to `maxSendAttempts`, then FAILED). OTP-gated transfers stay SENT and flagged, never failed (a later OTP would move the money). |
| **Webhooks** | `features/api/v1/webhooks`, `shared/middlewares/webhooks.ts` | `transfer.*` events go to Finance. **Only the reference is taken from the body**; the outcome comes from Paystack's verify endpoint. Duplicate webhooks are harmless. The signature is now checked over the **raw request bytes** (kept by the JSON parser for webhook routes only), fixing the old `JSON.stringify` caveat for every Paystack webhook. |
| **Outcomes** | `completePayment`, `failPayment`, `reversePayment` | **Success:** Dr 2100 AP (gross, per bill, `{vendor}`) / Cr cash (net: 1105 Paystack clearing, or 1110 bank / 1120 MoMo for manual) / Cr 2400 WHT payable; bills become PAID or PARTIALLY_PAID; voucher PAID. Idempotent (one journal per payment). **Failure:** voucher back to approved for another batch (new reference). **Reversed after success:** the journal is reversed, bills reopened, voucher back to approved. **Manual transfers** are confirmed with the bank's reference by a releaser who didn't prepare or approve them (step-up). Payments are append-only, their amount/payee/reference never change, and finished payments only move SUCCESS → REVERSED (DB trigger). |
| **Emergency stop** | `POST payouts/freeze` · `POST payouts/unfreeze` | Treasurers or the Finance Director can **freeze all outgoing payments** at once (step-up, reason, audited, event). While frozen nothing is released or sent; queued payments wait. **Only the Finance Director** (`finance.ledger.configure`) can unfreeze. |
| **Jobs** | `jobs.ts` | `finance-payments-poll` every 5 min: sends anything left queued after a release, verifies transfers pending longer than `verifyAfterMinutes` (30). `finance-payments-digest` at 6pm: `finance.payments.daily_digest` event with the day's payments by status (for notifications). |
| **Roles** | `policies.ts` | New permissions `finance.payment.{read,prepare,release}`, `finance.payouts.freeze`. Accountants prepare vouchers and batches; treasurers release, confirm manual transfers and can freeze; auditors read. |

## API (`/api/v1/finance`, `?entity=GH` by default)

`POST setup` · `GET settings` · `PUT settings/revenue-sync-start-date` ·
`GET/POST accounts` · `PATCH accounts/:id` · `GET/POST funds` ·
`GET periods` · `POST fiscal-years` · `POST periods/:id/close {level: SOFT|HARD}` · `POST periods/:id/reopen` ·
`GET/POST journals` (POST needs Idempotency-Key) · `GET/PUT journals/:id` · `POST journals/:id/{submit,approve,reject,return,cancel,reverse}` ·
`GET reports/trial-balance?to=&from=&fundId=` · `GET reports/general-ledger?accountId=&from=&to=` ·
`POST ledger/sync` · `GET ledger/exceptions` ·
`GET/POST budgets` · `GET budgets/:id` · `PUT budgets/:id/lines` · `POST budgets/:id/{submit,approve,reject,return}` · `GET reports/budget-vs-actual?year=` ·
`POST receipts` (multipart `file`) · `GET receipts/:id/duplicates` ·
`GET/POST claims` · `GET/PUT claims/:id` · `GET claims/:id/check` · `POST claims/:id/{submit,approve,reject,return,cancel}` · `POST claims/:id/pay` (treasurer; Idempotency-Key) · `GET/PUT settings/claim-policy` ·
`GET/POST advances` · `GET advances/:id` · `POST advances/:id/{submit,approve,reject,return,cancel}` · `POST advances/:id/disburse` · `POST advances/:id/refunds` · `GET/PUT settings/advance-policy` ·
`GET/POST petty-cash` · `GET petty-cash/mine` · `GET petty-cash/:id` · `GET/POST petty-cash/:id/vouchers` · `POST petty-cash/:id/top-up` · `POST petty-cash/:id/counts` · `POST petty-cash/counts/:countId/accept` ·
`GET/POST vendors` · `GET vendors/:id` · `POST vendors/:id/{verify,block}` · `POST vendors/:id/payment-details` · `GET vendor-payment-changes` · `POST vendor-payment-details/:methodId/{approve,reject,reveal}` ·
`GET tax-codes` · `POST tax-codes/:id/confirm` · `POST tax-codes/rates` ·
`GET/POST bills` · `GET/PUT bills/:id` · `POST bills/:id/{submit,approve,reject,return,cancel}` · `GET reports/ap-aging?asOf=` ·
`GET/POST payment-vouchers` · `GET payment-vouchers/:id` · `POST payment-vouchers/:id/{submit,approve,reject,return,cancel}` ·
`GET/POST payment-batches` · `GET payment-batches/:id` · `POST payment-batches/:id/{release,cancel}` · `POST payments/:id/{confirm,fail}` (manual transfers) ·
`GET payouts/status` · `POST payouts/{freeze,unfreeze}` · `PUT settings/payment-policy` ·
`POST spend-requests/check` (preview, nothing saved) · `GET/POST spend-requests` · `GET/PUT spend-requests/:id` · `GET spend-requests/:id/availability` · `POST spend-requests/:id/{submit,approve,reject,return,cancel,close}`

## Going live

1. Apply migrations, then run `DATABASE_URL=… LEDGER_YEARS=2026,2027 npx tsx scripts/setup-finance-ledger.ts`.
2. Review the chart of accounts with the finance lead and auditors.
3. Grant `finance.director` / `finance.accountant` roles (`POST /api/v1/core/roles/assignments`). Every holder must enrol MFA.
4. Activate the manual-journal approval policy: `DEFAULT_MANUAL_JOURNAL_POLICY` in `policies.ts`, drafted and activated by two different people through `/api/v1/core/workflows/policies`.
5. Post opening balances as of the go-live date (a manual journal against 3100).
6. Set the revenue sync start date to the go-live date; the job then posts everything from that date on.

## Known limits (next Finance slices)

- **Single entity:** sub-ledger transactions don't record an entity yet, so the sync assumes one ledger (YPF Ghana). Add an entity link before a second country goes live.
- **Paystack fees and settlements:** fees and bank settlements aren't posted yet; Paystack clearing (1105) grows until settlement sync is built.
- **Older spend records:** existing `finance.expenditures` and the committee `budget_requests` aren't posted or migrated. Spend requests replace budget requests; claims, bills and payment vouchers (Finance slice 3) will consume commitments.
- **Commitment consumption:** expense claims draw down commitments; supplier bills (slice 4) will too.
- **Only supplier bills are paid through the system:** claims, advances and petty cash top-ups are still paid outside it and recorded. Routing them through payment batches comes with HR payroll payouts.
- **Paystack transfer fees** aren't posted (like collection fees); they show up when settlement sync is built.
- **Before turning on Paystack payouts:** disable OTP for API transfers in the Paystack dashboard, whitelist the server IPs, and fund the balance. Remitting WHT to GRA (clearing 2400) is a manual journal until the tax-return slice.
- **Possible-duplicate warnings at release** (same supplier and amount recently paid) aren't there yet; double payment is prevented structurally (amounts owed, one live payment per voucher, references).
- **Advances at termination:** unretired advances should block final pay; that arrives with HR payroll.
- **Budgets by month:** budgets are annual amounts; monthly phasing and virements between lines come later.
- **Performance:** balances are summed from lines on demand. Add materialised balances and RLS policies on `fin.*` before data volume grows.
- **Multi-currency:** foreign-currency postings go to exceptions for now.
