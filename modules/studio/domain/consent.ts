/**
 * The consent engine: pure rules, no database.
 *
 * An asset is publishable for a use (scope) only when every identifiable face is
 * either consented for that use or blurred in the version being published.
 * The service (services/consent.ts) loads the rows and calls this; the SQL
 * function studio.compute_consent_status mirrors it and a test keeps them equal.
 *
 *   clear                 nothing stands in the way
 *   needs_blur            a face is marked "blur" and isn't blurred in this version
 *   needs_consent         someone identifiable has no decision, no guardian, or a reviewer marked
 *                         a flagged child "not identifiable"
 *   not_for_publication   consent was withdrawn, expired or doesn't cover this use; or an older
 *                         photo without forms
 *
 * When several apply the worst wins (not_for_publication > needs_consent > needs_blur).
 */
export const SCOPES = ["internal", "social", "website", "print", "press"] as const;
export type ConsentScope = (typeof SCOPES)[number];
export type ConsentStatus = "clear" | "needs_blur" | "needs_consent" | "not_for_publication";
export type FaceDecision = "consented" | "blur" | "not_identifiable" | "undecided";

export interface ConsentFact {
  scopes: readonly string[];
  /** YYYY-MM-DD, inclusive. */
  validFrom: string;
  validTo: string;
  withdrawnAt: Date | string | null;
}
export interface PersonFact {
  id: string;
  isMinor: boolean;
  isGroupSheet: boolean;
  guardianName: string | null;
  consents: readonly ConsentFact[];
}
export interface FaceFact {
  id: string;
  decision: FaceDecision;
  personId: string | null;
  possibleMinor: boolean;
  /** Who decided; "not identifiable" without one doesn't count. */
  decidedBy: string | null;
}
export interface AssetFact {
  id: string;
  kind: "photo" | "video" | "graphic";
  facesChecked: boolean;
  groupConsentPersonId: string | null;
  legacyNoForm: boolean;
  faces: FaceFact[];
}

export interface FaceVerdict {
  faceId: string;
  status: ConsentStatus;
  reason: string;
}
export interface AssetVerdict {
  status: ConsentStatus;
  /** Human-readable, no names (safe for notifications and errors). */
  reasons: string[];
  faces: FaceVerdict[];
}

const RANK: Record<ConsentStatus, number> = { clear: 0, needs_blur: 1, needs_consent: 2, not_for_publication: 3 };
export const worse = (a: ConsentStatus, b: ConsentStatus): ConsentStatus => (RANK[b] > RANK[a] ? b : a);

export const todayUtc = (now: Date = new Date()): string => now.toISOString().slice(0, 10);

/** Is there a current, not-withdrawn consent from this person covering the use? */
export function personCovers(person: PersonFact | undefined, scope: ConsentScope, today: string): boolean {
  return !!person?.consents.some((c) => !c.withdrawnAt && c.scopes.includes(scope) && c.validFrom <= today && c.validTo >= today);
}

function faceVerdict(face: FaceFact, people: ReadonlyMap<string, PersonFact>, scope: ConsentScope, today: string, legacy: boolean): FaceVerdict {
  const v = (status: ConsentStatus, reason: string): FaceVerdict => ({ faceId: face.id, status, reason });
  switch (face.decision) {
    case "not_identifiable":
      if (!face.decidedBy) return v("needs_consent", "A face was marked not identifiable, but nobody is recorded as deciding that");
      if (face.possibleMinor) return v("needs_consent", "A face that may be a child can't be marked not identifiable: it needs a guardian's consent or a blur");
      return v("clear", "Not identifiable");
    case "blur":
      return v("needs_blur", "A face is marked for blurring and isn't blurred");
    case "consented": {
      const p = face.personId ? people.get(face.personId) : undefined;
      if (!p || !personCovers(p, scope, today)) return v("not_for_publication", `Consent was withdrawn, has expired, or doesn't cover ${scope}`);
      if (p.isMinor && !p.guardianName?.trim()) return v("needs_consent", "A child's consent has no guardian recorded");
      if (face.possibleMinor && p.isGroupSheet) return v("needs_consent", "An event sign-in sheet covers adults only: a possible child needs a guardian's consent");
      return v("clear", "Consented");
    }
    default:
      return legacy ? v("not_for_publication", "Older photo with no consent form") : v("needs_consent", "Someone identifiable has no consent recorded");
  }
}

/**
 * Status of one asset for one use. `blurred` are face ids that are blurred in the
 * version being published; they stop counting.
 */
export function computeAssetStatus(
  asset: AssetFact,
  people: ReadonlyMap<string, PersonFact>,
  scope: ConsentScope,
  opts: { blurred?: readonly string[]; today?: string } = {},
): AssetVerdict {
  const today = opts.today ?? todayUtc();
  if (asset.kind === "graphic") return { status: "clear", reasons: [], faces: [] };

  if (asset.groupConsentPersonId && !personCovers(people.get(asset.groupConsentPersonId), scope, today)) {
    return { status: "not_for_publication", reasons: [`The event consent sheet was withdrawn, has expired, or doesn't cover ${scope}`], faces: [] };
  }
  if (!asset.facesChecked && !asset.groupConsentPersonId) {
    return asset.legacyNoForm
      ? { status: "not_for_publication", reasons: ["Older photo with no consent form"], faces: [] }
      : { status: "needs_consent", reasons: ["Nobody has checked the faces yet"], faces: [] };
  }

  const blurred = new Set(opts.blurred ?? []);
  const faces: FaceVerdict[] = [];
  let status: ConsentStatus = "clear";
  for (const face of asset.faces) {
    if (blurred.has(face.id)) continue;
    const verdict = faceVerdict(face, people, scope, today, asset.legacyNoForm);
    faces.push(verdict);
    status = worse(status, verdict.status);
  }
  const reasons = [...new Set(faces.filter((f) => f.status !== "clear").map((f) => f.reason))];
  return { status, reasons, faces };
}
