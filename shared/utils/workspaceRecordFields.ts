/**
 * The typed record shapes of the committee workspaces that stay in the UMS.
 * Every record shares area/category/title/status/priority/owner/details/
 * outcome (real columns); the keys below are the extra fields each workspace
 * stores in `workspace_records.fields`. Keep in step with the UMS hooks in
 * lib/use-<workspace>-workspace.ts.
 *
 * The UMS generates lib/generated/backend-contract.ts from this file. After
 * changing it, run `npm run sync:contract -- <path to ypf-backend>` in the UMS.
 */
export const WORKSPACE_RECORD_KINDS = [
  "governance",
  "legal",
  "welfare",
  "sponsorship",
  "institutional",
  "records",
] as const;

export type WorkspaceRecordKind = (typeof WORKSPACE_RECORD_KINDS)[number];

export const WORKSPACE_RECORD_AREAS: Record<WorkspaceRecordKind, readonly string[]> = {
  governance: [
    "approvals",
    "committee_health",
    "escalations",
    "board_minutes",
    "directives",
    "decisions",
    "announcements",
    "executive_minutes",
    "advisory_notes",
    "strategic_reviews",
    "recommendations",
    "risk_insights",
  ],
  legal: ["contracts", "policies", "compliance", "risks"],
  welfare: ["cases", "beneficiaries", "outreach"],
  sponsorship: ["pipeline", "packages", "commitments"],
  institutional: ["chapters", "applications", "health", "coordination", "check_ins"],
  records: ["member_records", "attendance", "certificates", "archives", "retention"],
};

/** Yes/no fields; everything else is text. */
const BOOLEAN_FIELDS = new Set(["safeguardingFlag", "privacyFlag", "legalHold"]);

export const WORKSPACE_RECORD_FIELDS: Record<WorkspaceRecordKind, readonly string[]> = {
  governance: [
    "governanceAlias",
    "sourceCommittee",
    "targetCommittee",
    "requestedBy",
    "decisionLevel",
    "approvalType",
    "meetingType",
    "meetingDate",
    "dueDate",
    "decisionDate",
    "reviewDate",
    "riskLevel",
    "recommendationType",
    "recommendation",
    "decision",
    "resolution",
    "followUpAction",
  ],
  legal: [
    "requestedByCommittee",
    "riskLevel",
    "dueDate",
    "reviewDate",
    "expiryDate",
    "approvalState",
    "counterparty",
    "contractType",
    "agreementStatus",
    "effectiveDate",
    "renewalDate",
    "signatory",
    "financeHandoff",
    "sponsorshipHandoff",
    "signedDocumentUrl",
    "clauseNotes",
    "policyArea",
    "version",
    "appliesTo",
    "nextReviewDate",
    "changeSummary",
    "approvalBody",
    "publicationState",
    "obligationType",
    "recurrence",
    "evidenceRequired",
    "evidenceStatus",
    "responsibleBody",
    "submissionDate",
    "requestingCommittee",
    "subject",
    "riskType",
    "mitigationPlan",
    "clearanceDecision",
    "clearanceDate",
    "safeguardingFlag",
    "privacyFlag",
  ],
  welfare: ["subject", "followUpDate", "amountNeeded", "handoff"],
  sponsorship: [
    "partnerName",
    "contactName",
    "contactEmail",
    "outreachChannel",
    "nextAction",
    "probability",
    "estimatedValue",
    "currency",
    "followUpDate",
    "activationDate",
    "renewalDate",
    "agreementStatus",
    "financeHandoff",
    "legalHandoff",
    "targetProgram",
    "deliverables",
    "packageTier",
    "approvalState",
    "assetUrl",
  ],
  institutional: [
    "chapterName",
    "country",
    "region",
    "city",
    "chapterStatus",
    "chapterLead",
    "leadApplicant",
    "applicantContact",
    "institution",
    "proposedLeadership",
    "memberInterestCount",
    "readinessStatus",
    "decision",
    "healthStatus",
    "membershipActivity",
    "leadershipStatus",
    "duesHealth",
    "programActivity",
    "reportingCompliance",
    "welfareConcerns",
    "governanceRisk",
    "technicalSupport",
    "participatingChapters",
    "leadChapter",
    "supportingCommittees",
    "timeline",
    "attendanceExpectation",
    "handoffNeeds",
    "checkInType",
    "checkInDate",
    "attendees",
    "keyIssues",
    "supportRequested",
    "followUpDate",
  ],
  records: [
    "sourceCommittee",
    "recordDate",
    "dueDate",
    "verificationStatus",
    "confidentiality",
    "memberName",
    "publicId",
    "memberEmail",
    "dataIssueType",
    "missingFields",
    "chapterStatus",
    "committeeStatus",
    "titleStatus",
    "duplicateRisk",
    "correctionAction",
    "attendanceType",
    "sourceEntity",
    "eventOrProgramId",
    "attendanceDate",
    "expectedCount",
    "recordedCount",
    "missingCount",
    "attendanceSource",
    "evidenceStatus",
    "recipientName",
    "recipientPublicId",
    "certificateType",
    "sourceProgramOrEvent",
    "eligibilityBasis",
    "approvalState",
    "issuanceStatus",
    "certificateId",
    "certificateUrl",
    "reissueReason",
    "documentCategory",
    "documentOwner",
    "documentDate",
    "version",
    "retentionClass",
    "archiveLocation",
    "legalHold",
    "privacyFlag",
    "archiveRecord",
    "retentionRule",
    "reviewDate",
    "sensitivityLevel",
    "dispositionRecommendation",
    "dispositionStatus",
    "approvedBy",
    "dispositionDate",
  ],
};

export const GOVERNANCE_ALIASES = ["management_board", "executives", "advisory_board"] as const;

/**
 * Problems with a record's extra fields for its workspace, as
 * `[fieldName, message]` pairs. Empty when the fields are valid.
 */
export function workspaceRecordFieldIssues(
  workspace: WorkspaceRecordKind,
  fields: Record<string, unknown>,
): Array<[string, string]> {
  const allowed = new Set(WORKSPACE_RECORD_FIELDS[workspace]);
  const issues: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.has(key)) {
      issues.push([key, `"${key}" is not a ${workspace} record field`]);
    } else if (BOOLEAN_FIELDS.has(key) ? typeof value !== "boolean" : typeof value !== "string") {
      issues.push([key, `"${key}" must be ${BOOLEAN_FIELDS.has(key) ? "true or false" : "text"}`]);
    } else if (typeof value === "string" && value.length > 5000) {
      issues.push([key, `"${key}" is too long`]);
    }
  }
  if (workspace === "governance") {
    const alias = fields.governanceAlias;
    if (typeof alias !== "string" || !(GOVERNANCE_ALIASES as readonly string[]).includes(alias)) {
      issues.push(["governanceAlias", "Pick the governance body (management board, executives or advisory board)"]);
    }
  }
  return issues;
}
