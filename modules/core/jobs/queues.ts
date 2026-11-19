/** pg-boss queues owned by the platform core. */
export const CoreQueues = {
  OUTBOX_DRAIN: "core-outbox-drain",
  DOMAIN_EVENT: "core-domain-event",
  AUDIT_VERIFY: "core-audit-verify",
  IDEMPOTENCY_PURGE: "core-idempotency-purge",
  WORKFLOW_ESCALATE: "core-workflow-escalate",
} as const;
