/** Links into the Finance app, shared by notifications and oversight. */
/** The Finance app page for each kind of approval request. */
export const PATH: Record<string, (id: string) => string> = {
  "finance.spend_request": (id) => `/spend/${id}`,
  "finance.expense_claim": (id) => `/claims/${id}`,
  "finance.cash_advance": (id) => `/advances/${id}`,
  "finance.bill": (id) => `/bills/${id}`,
  "finance.payment_voucher": (id) => `/payments/vouchers/${id}`,
  "finance.manual_journal": (id) => `/ledger/journals/${id}`,
  "finance.budget": (id) => `/budgets/${id}`,
};
