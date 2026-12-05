/**
 * Starter chart of accounts for YPF Ghana: IFRS for SMEs with NPO
 * presentation (net assets by donor restriction, functional expenses).
 *
 * DRAFT FOR REVIEW: the finance lead and the auditors should confirm it
 * before go-live. Accounts can be added or renamed later; codes of accounts
 * that have postings should not be reused.
 */
export interface TemplateAccount {
  code: string;
  name: string;
  type: "ASSET" | "LIABILITY" | "NET_ASSETS" | "REVENUE" | "EXPENSE";
  parent?: string;
  postable?: boolean; // default true
  normalBalance?: "DEBIT" | "CREDIT"; // default by type
  isCash?: boolean;
  isControl?: boolean;
  restriction?: "WITHOUT_DONOR_RESTRICTIONS" | "WITH_DONOR_RESTRICTIONS";
  functionalClass?: "PROGRAMME" | "MANAGEMENT" | "FUNDRAISING";
  requiredDims?: string[];
  description?: string;
}

const H = (code: string, name: string, type: TemplateAccount["type"], parent?: string): TemplateAccount => ({
  code,
  name,
  type,
  parent,
  postable: false,
});

export const NPO_GHANA_COA: TemplateAccount[] = [
  // ── Assets ──
  H("1000", "Assets", "ASSET"),
  H("1100", "Cash and cash equivalents", "ASSET", "1000"),
  { code: "1101", name: "Petty cash", type: "ASSET", parent: "1100", isCash: true },
  { code: "1102", name: "Cash and cheques awaiting deposit", type: "ASSET", parent: "1100", description: "Collected in person; moves to the bank or MoMo when banked" },
  { code: "1105", name: "Paystack clearing", type: "ASSET", parent: "1100", description: "Card/MoMo collections received by Paystack, not yet settled to the bank" },
  { code: "1110", name: "Bank: CBG operating account", type: "ASSET", parent: "1100", isCash: true },
  { code: "1120", name: "Mobile money float", type: "ASSET", parent: "1100", isCash: true },
  H("1200", "Receivables", "ASSET", "1000"),
  { code: "1210", name: "Pledges receivable", type: "ASSET", parent: "1200", requiredDims: ["fund"] },
  { code: "1220", name: "Dues receivable", type: "ASSET", parent: "1200", isControl: true },
  { code: "1230", name: "Staff and volunteer advances", type: "ASSET", parent: "1200", isControl: true },
  { code: "1240", name: "Other receivables", type: "ASSET", parent: "1200" },
  { code: "1300", name: "Prepayments", type: "ASSET", parent: "1000" },
  H("1500", "Property and equipment", "ASSET", "1000"),
  { code: "1510", name: "Equipment", type: "ASSET", parent: "1500" },
  { code: "1590", name: "Accumulated depreciation", type: "ASSET", parent: "1500", normalBalance: "CREDIT" },

  // ── Liabilities ──
  H("2000", "Liabilities", "LIABILITY"),
  { code: "2100", name: "Accounts payable", type: "LIABILITY", parent: "2000", isControl: true },
  { code: "2150", name: "Staff and volunteer claims payable", type: "LIABILITY", parent: "2000", isControl: true, description: "Approved expense claims not yet reimbursed" },
  { code: "2200", name: "Accrued expenses", type: "LIABILITY", parent: "2000" },
  H("2300", "Payroll liabilities", "LIABILITY", "2000"),
  { code: "2310", name: "PAYE payable", type: "LIABILITY", parent: "2300", isControl: true },
  { code: "2320", name: "SSNIT / pension payable", type: "LIABILITY", parent: "2300", isControl: true },
  { code: "2330", name: "Net pay payable", type: "LIABILITY", parent: "2300", isControl: true },
  { code: "2400", name: "Withholding tax payable", type: "LIABILITY", parent: "2000" },
  { code: "2500", name: "Grants received in advance", type: "LIABILITY", parent: "2000", requiredDims: ["fund"] },
  { code: "2600", name: "Refunds payable", type: "LIABILITY", parent: "2000" },

  // ── Net assets ──
  H("3000", "Net assets", "NET_ASSETS"),
  { code: "3100", name: "Net assets without donor restrictions", type: "NET_ASSETS", parent: "3000", restriction: "WITHOUT_DONOR_RESTRICTIONS", description: "Also used for opening balances" },
  { code: "3200", name: "Net assets with donor restrictions", type: "NET_ASSETS", parent: "3000", restriction: "WITH_DONOR_RESTRICTIONS", requiredDims: ["fund"] },

  // ── Revenue (every line carries a fund) ──
  H("4000", "Revenue and support", "REVENUE"),
  { code: "4100", name: "Donations: unrestricted", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4110", name: "Donations: restricted", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4200", name: "Membership dues", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4300", name: "Shop sales", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4400", name: "Grants", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4500", name: "Sponsorships and partnerships", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4600", name: "Event income", type: "REVENUE", parent: "4000", requiredDims: ["fund", "event"] },
  { code: "4700", name: "In-kind contributions", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },
  { code: "4900", name: "Other income", type: "REVENUE", parent: "4000", requiredDims: ["fund"] },

  // ── Programme expenses ──
  H("5000", "Programme expenses", "EXPENSE"),
  { code: "5100", name: "Project costs", type: "EXPENSE", parent: "5000", functionalClass: "PROGRAMME", requiredDims: ["fund", "project"] },
  { code: "5200", name: "Event costs", type: "EXPENSE", parent: "5000", functionalClass: "PROGRAMME", requiredDims: ["fund", "event"] },
  { code: "5300", name: "Volunteer support and stipends", type: "EXPENSE", parent: "5000", functionalClass: "PROGRAMME", requiredDims: ["fund"] },

  // ── Management and general ──
  H("6000", "Management and general", "EXPENSE"),
  { code: "6100", name: "Salaries and wages", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6110", name: "Employer pension contributions", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6200", name: "Rent and utilities", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6300", name: "Office supplies", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6400", name: "Communication and internet", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6500", name: "Bank and payment charges", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6600", name: "Professional fees (audit, legal)", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6700", name: "Travel and transport", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6800", name: "Depreciation", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },
  { code: "6900", name: "Other expenses", type: "EXPENSE", parent: "6000", functionalClass: "MANAGEMENT", requiredDims: ["fund"] },

  // ── Fundraising ──
  H("7000", "Fundraising", "EXPENSE"),
  { code: "7100", name: "Fundraising costs", type: "EXPENSE", parent: "7000", functionalClass: "FUNDRAISING", requiredDims: ["fund"] },
];

export const DEFAULT_FUNDS = [
  { code: "GEN", name: "General fund", restriction: "UNRESTRICTED" as const, purpose: "Where it's needed most" },
  { code: "PROJ", name: "Project and cause gifts", restriction: "TEMP_PURPOSE" as const, purpose: "Gifts given to a specific project or cause" },
];

export function defaultNormalBalance(type: TemplateAccount["type"]): "DEBIT" | "CREDIT" {
  return type === "ASSET" || type === "EXPENSE" ? "DEBIT" : "CREDIT";
}

/** Accounts the revenue sync posts to (codes from the template above). */
export const POSTING_ACCOUNTS = {
  PETTY_CASH: "1101",
  CASH_AWAITING_DEPOSIT: "1102",
  PAYSTACK_CLEARING: "1105",
  BANK: "1110",
  MOMO: "1120",
  DONATIONS_UNRESTRICTED: "4100",
  DONATIONS_RESTRICTED: "4110",
  DUES: "4200",
  SHOP_SALES: "4300",
  CLAIMS_PAYABLE: "2150",
  STAFF_ADVANCES: "1230",
  ACCOUNTS_PAYABLE: "2100",
  WHT_PAYABLE: "2400",
  OTHER_EXPENSES: "6900",
  BANK_CHARGES: "6500",
  OTHER_INCOME: "4900",
} as const;
