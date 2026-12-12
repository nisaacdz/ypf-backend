/**
 * Studio domain events other areas react to (published through the core event bus).
 *
 *   studio.consent.withdrawn   { personId, scopes: string[], withdrawnBy, reason }
 *       Library publishes it; Publishing takes down live posts and blocks scheduled ones.
 *   studio.post.published      { postId, channelId, accountId }
 *   studio.post.taken_down     { postId, channelId, reason }
 *   studio.ai.spend_month      { month, currency, totalGhs, uses, capGhs, byFeature: [{ feature, costGhs, uses }] }
 *       The AI-budget area publishes it once per closed month; Finance can book it as a software expense.
 */
export const StudioEvents = {
  CONSENT_WITHDRAWN: "studio.consent.withdrawn",
  POST_PUBLISHED: "studio.post.published",
  POST_TAKEN_DOWN: "studio.post.taken_down",
  REQUEST_CREATED: "studio.request.created",
  REQUEST_ASSIGNED: "studio.request.assigned",
  AI_SPEND_MONTH: "studio.ai.spend_month",
} as const;
