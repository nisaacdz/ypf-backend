import { ApiResponse } from "@/shared/types";
import * as transactionsService from "@/shared/services/transactionsService";
import { handleTransferWebhook } from "@/modules/finance/public";

export async function handlePaystackWebhook(
  payload: transactionsService.PaystackWebhookPayload,
): Promise<ApiResponse<null>> {
  // Outgoing supplier payments (Paystack Transfers) belong to Finance.
  if (typeof payload.event === "string" && payload.event.startsWith("transfer.")) {
    await handleTransferWebhook(payload as never);
    return { success: true, message: "Webhook processed", data: null };
  }

  const result = await transactionsService.handlePaystackWebhook(payload);

  if (result.wasUpdated && result.transactionId) {
    transactionsService.sendTransactionStatusChangeEmail(result.transactionId);
  }

  return {
    success: true,
    message: "Webhook processed",
    data: null,
  };
}
