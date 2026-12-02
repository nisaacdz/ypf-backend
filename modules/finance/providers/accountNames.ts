/**
 * Account-name check ("who does this account number belong to?") before
 * payment details are approved. Paystack's Resolve Account Number endpoint
 * is used when a bank/MoMo code is given; it's best-effort, so a failure
 * leaves the name unverified (flagged to the approver) rather than blocking.
 */
import logger from "@/configs/logger";
import variables from "@/configs/env";

export interface AccountNameResolver {
  resolve(input: { accountNumber: string; providerCode: string }): Promise<string | null>;
}

export const paystackAccountNames: AccountNameResolver = {
  async resolve({ accountNumber, providerCode }) {
    try {
      const url = new URL("https://api.paystack.co/bank/resolve");
      url.searchParams.set("account_number", accountNumber);
      url.searchParams.set("bank_code", providerCode);
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${variables.services.paystack.secretKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { status?: boolean; data?: { account_name?: string } };
      return body.status && body.data?.account_name ? body.data.account_name : null;
    } catch (err) {
      logger.warn({ err }, "Account name check failed");
      return null;
    }
  },
};

let resolver: AccountNameResolver = paystackAccountNames;

export function getAccountNameResolver(): AccountNameResolver {
  return resolver;
}

/** Tests and local development swap in a fake. */
export function setAccountNameResolver(r: AccountNameResolver): void {
  resolver = r;
}
