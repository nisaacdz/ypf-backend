/**
 * Payout rail: sending money to a supplier's bank or MoMo account.
 *
 * Paystack Transfers (Ghana): a transfer recipient is created once per
 * approved payment method (type "ghipss" for banks, "mobile_money" for MoMo),
 * then each payment is a transfer from the Paystack balance with OUR
 * reference (ypf_pay_<id>). Paystack refuses a second transfer with the same
 * reference, so retrying after a timeout can never pay twice.
 *
 * Transfers must not need an OTP: OTP-gated transfers are left SENT and
 * flagged, never treated as failed (a later OTP would move the money).
 */
import variables from "@/configs/env";

export type TransferStatus = "pending" | "success" | "failed" | "reversed" | "otp" | "abandoned" | "blocked" | "rejected" | "received" | "processing";

export interface PayoutRail {
  createRecipient(input: { kind: "BANK" | "MOMO"; providerCode: string; accountNumber: string; accountName: string; currency: string }): Promise<string>;
  initiate(input: { amountMinor: number; recipientCode: string; reference: string; reason: string; currency: string }): Promise<{ status: TransferStatus; transferCode: string | null }>;
  /** null when the provider has no transfer with this reference. */
  verify(reference: string): Promise<{ status: TransferStatus; transferCode: string | null; reason: string | null } | null>;
}

export class PayoutProviderError extends Error {
  constructor(
    message: string,
    readonly httpStatus: number | null,
  ) {
    super(message);
  }
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; json: { status?: boolean; message?: string; data?: T } }> {
  let res: Response;
  try {
    res = await fetch(`https://api.paystack.co${path}`, {
      method,
      headers: { Authorization: `Bearer ${variables.services.paystack.secretKey}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new PayoutProviderError(`Paystack unreachable: ${(err as Error).message}`, null);
  }
  const json = (await res.json().catch(() => ({}))) as { status?: boolean; message?: string; data?: T };
  return { status: res.status, json };
}

export const paystackTransfers: PayoutRail = {
  async createRecipient({ kind, providerCode, accountNumber, accountName, currency }) {
    const r = await call<{ recipient_code: string }>("POST", "/transferrecipient", {
      type: kind === "MOMO" ? "mobile_money" : "ghipss",
      name: accountName,
      account_number: accountNumber,
      bank_code: providerCode,
      currency,
    });
    if (!r.json.status || !r.json.data?.recipient_code) throw new PayoutProviderError(`Recipient not created: ${r.json.message ?? r.status}`, r.status);
    return r.json.data.recipient_code;
  },
  async initiate({ amountMinor, recipientCode, reference, reason, currency }) {
    const r = await call<{ status: TransferStatus; transfer_code: string }>("POST", "/transfer", {
      source: "balance",
      amount: amountMinor,
      recipient: recipientCode,
      reference,
      reason: reason.slice(0, 100),
      currency,
    });
    if (!r.json.status || !r.json.data) throw new PayoutProviderError(`Transfer not accepted: ${r.json.message ?? r.status}`, r.status);
    return { status: r.json.data.status, transferCode: r.json.data.transfer_code ?? null };
  },
  async verify(reference) {
    const r = await call<{ status: TransferStatus; transfer_code: string; reason?: string; gateway_response?: string }>("GET", `/transfer/verify/${encodeURIComponent(reference)}`);
    if (r.status === 404 || (r.status === 400 && /not found/i.test(r.json.message ?? ""))) return null;
    if (!r.json.status || !r.json.data) throw new PayoutProviderError(`Verify failed: ${r.json.message ?? r.status}`, r.status);
    return { status: r.json.data.status, transferCode: r.json.data.transfer_code ?? null, reason: r.json.data.gateway_response ?? r.json.data.reason ?? null };
  },
};

let rail: PayoutRail = paystackTransfers;
export const getPayoutRail = () => rail;
/** Tests and local development swap in a fake. */
export function setPayoutRail(r: PayoutRail): void {
  rail = r;
}
