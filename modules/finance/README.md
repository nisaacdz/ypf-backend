# YPF Finance (`modules/finance`)

The general ledger of YPF Finance. Design: `../../../finance-management/`.
Built on the platform core (`../core`). Outside this folder, import only
`@/modules/finance/public` (or `@/modules/finance/routes` for the router).

## What's here (Finance slice 1: "the books")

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

## API (`/api/v1/finance`, `?entity=GH` by default)

`POST setup` · `GET settings` · `PUT settings/revenue-sync-start-date` ·
`GET/POST accounts` · `PATCH accounts/:id` · `GET/POST funds` ·
`GET periods` · `POST fiscal-years` · `POST periods/:id/close {level: SOFT|HARD}` · `POST periods/:id/reopen` ·
`GET/POST journals` (POST needs Idempotency-Key) · `GET/PUT journals/:id` · `POST journals/:id/{submit,approve,reject,return,cancel,reverse}` ·
`GET reports/trial-balance?to=&from=&fundId=` · `GET reports/general-ledger?accountId=&from=&to=` ·
`POST ledger/sync` · `GET ledger/exceptions`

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
- **Older spend records:** existing `finance.expenditures` and `budget_requests` aren't posted; they're replaced by spend requests, claims and payment vouchers in Finance slice 2.
- **Performance:** balances are summed from lines on demand. Add materialised balances and RLS policies on `fin.*` before data volume grows.
- **Multi-currency:** foreign-currency postings go to exceptions for now.
