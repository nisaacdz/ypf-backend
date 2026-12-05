/**
 * Document types that can go through approval workflows. Each module
 * registers its own, e.g.
 *   defineWorkflow({ docType: "finance.payment_voucher", module: "finance",
 *                    label: "Payment voucher", resourceType: "payment_voucher" });
 */
export interface WorkflowDef {
  docType: string;
  module: string;
  label: string;
  resourceType: string;
  /**
   * The owning module withdraws its documents itself (cancelling the approval
   * request and the document together). The generic
   * `POST /core/workflows/instances/:id/cancel` then refuses, so a document
   * is never left waiting on an approval request that no longer exists.
   */
  withdrawInModule?: boolean;
}

const DOC_TYPE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const workflows = new Map<string, WorkflowDef>();

export function defineWorkflow(def: WorkflowDef): WorkflowDef {
  if (!DOC_TYPE.test(def.docType)) throw new Error(`docType "${def.docType}" must look like "module.thing"`);
  if (!def.docType.startsWith(`${def.module}.`)) {
    throw new Error(`docType "${def.docType}" must be prefixed by its module "${def.module}"`);
  }
  if (workflows.has(def.docType)) throw new Error(`Workflow "${def.docType}" already defined`);
  workflows.set(def.docType, def);
  return def;
}

export function getWorkflow(docType: string): WorkflowDef | undefined {
  return workflows.get(docType);
}

export function listWorkflows(): WorkflowDef[] {
  return [...workflows.values()];
}

/** Test helper. */
export function resetWorkflows(): void {
  workflows.clear();
}
