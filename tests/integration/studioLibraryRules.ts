/**
 * YPF Studio library: the consent engine and the photo-operation rules, pure functions with no database.
 */
import { describe, it, expect } from "vitest";
import { randomUUID } from "crypto";
import { computeAssetStatus, type AssetFact, type PersonFact } from "@/modules/studio/domain/consent";
import { checkPhotoOps } from "@/modules/studio/domain/photoOps";

describe("consent engine (pure rules)", () => {
  const TODAY = "2026-12-01";
  const consent = (over: Partial<PersonFact["consents"][number]> = {}) => ({ scopes: ["social", "internal"], validFrom: "2026-01-01", validTo: "2027-12-31", withdrawnAt: null, ...over });
  const adult: PersonFact = { id: "adult", isMinor: false, isGroupSheet: false, guardianName: null, consents: [consent()] };
  const child: PersonFact = { id: "child", isMinor: true, isGroupSheet: false, guardianName: "Ama Mensah", consents: [consent()] };
  const sheet: PersonFact = { id: "sheet", isMinor: false, isGroupSheet: true, guardianName: null, consents: [consent()] };
  const people = (...ps: PersonFact[]) => new Map(ps.map((p) => [p.id, p]));
  const asset = (over: Partial<AssetFact> = {}): AssetFact => ({ id: "a", kind: "photo", facesChecked: true, groupConsentPersonId: null, legacyNoForm: false, faces: [], ...over });
  const face = (id: string, decision: AssetFact["faces"][number]["decision"], over: Partial<AssetFact["faces"][number]> = {}) => ({ id, decision, personId: null, possibleMinor: false, decidedBy: null, ...over });
  const status = (a: AssetFact, ps: Map<string, PersonFact>, scope: "social" | "print" = "social", blurred: string[] = []) => computeAssetStatus(a, ps, scope, { today: TODAY, blurred }).status;

  it("is clear only when every identifiable face is consented for the use or blurred", () => {
    expect(status(asset(), people())).toBe("clear");
    expect(status(asset({ faces: [face("f1", "consented", { personId: "adult" })] }), people(adult))).toBe("clear");
    expect(status(asset({ faces: [face("f1", "consented", { personId: "adult" })] }), people(adult), "print")).toBe("not_for_publication");
    expect(status(asset({ faces: [face("f1", "undecided")] }), people())).toBe("needs_consent");
    expect(status(asset({ faces: [face("f1", "blur")] }), people())).toBe("needs_blur");
    expect(status(asset({ faces: [face("f1", "blur")] }), people(), "social", ["f1"])).toBe("clear");
    expect(status(asset({ faces: [face("f1", "undecided"), face("f2", "blur")] }), people(), "social", ["f1"])).toBe("needs_blur");
  });

  it("takes the worst face, and a photo nobody has checked needs consent", () => {
    const a = asset({ faces: [face("f1", "consented", { personId: "adult" }), face("f2", "blur"), face("f3", "undecided")] });
    expect(status(a, people(adult))).toBe("needs_consent");
    expect(status(asset({ facesChecked: false }), people())).toBe("needs_consent");
    expect(status(asset({ facesChecked: false, groupConsentPersonId: "sheet" }), people(sheet))).toBe("clear");
    expect(status(asset({ groupConsentPersonId: "sheet" }), people(sheet), "print")).toBe("not_for_publication");
  });

  it("withdrawn and expired consent make an asset not for publication", () => {
    const withdrawn: PersonFact = { ...adult, consents: [consent({ withdrawnAt: "2026-11-01T00:00:00Z" })] };
    const expired: PersonFact = { ...adult, consents: [consent({ validTo: "2026-11-30" })] };
    const notYet: PersonFact = { ...adult, consents: [consent({ validFrom: "2026-12-02" })] };
    const a = asset({ faces: [face("f1", "consented", { personId: "adult" })] });
    for (const p of [withdrawn, expired, notYet]) expect(status(a, people(p))).toBe("not_for_publication");
    // A second, current consent restores it.
    expect(status(a, people({ ...adult, consents: [consent({ withdrawnAt: "2026-11-01T00:00:00Z" }), consent()] }))).toBe("clear");
  });

  it("older photos without forms are not for publication by default", () => {
    expect(status(asset({ legacyNoForm: true, facesChecked: false }), people())).toBe("not_for_publication");
    expect(status(asset({ legacyNoForm: true, faces: [face("f1", "undecided")] }), people())).toBe("not_for_publication");
    expect(status(asset({ legacyNoForm: true, faces: [face("f1", "consented", { personId: "adult" })] }), people(adult))).toBe("clear");
  });

  it("'not identifiable' counts only when a reviewer is recorded, and never for a possible child", () => {
    expect(status(asset({ faces: [face("f1", "not_identifiable")] }), people())).toBe("needs_consent");
    expect(status(asset({ faces: [face("f1", "not_identifiable", { decidedBy: "rev" })] }), people())).toBe("clear");
    expect(status(asset({ faces: [face("f1", "not_identifiable", { decidedBy: "rev", possibleMinor: true })] }), people())).toBe("needs_consent");
  });

  it("children need a guardian on record, and a sign-in sheet never covers a possible child", () => {
    expect(status(asset({ faces: [face("f1", "consented", { personId: "child", possibleMinor: true })] }), people(child))).toBe("clear");
    expect(status(asset({ faces: [face("f1", "consented", { personId: "child" })] }), people({ ...child, guardianName: null }))).toBe("needs_consent");
    expect(status(asset({ faces: [face("f1", "consented", { personId: "sheet", possibleMinor: true })] }), people(sheet))).toBe("needs_consent");
    expect(status(asset({ faces: [face("f1", "consented", { personId: "sheet" })] }), people(sheet))).toBe("clear");
  });

  it("designs and exports are not people", () => {
    expect(status(asset({ kind: "graphic", facesChecked: false }), people())).toBe("clear");
  });
});

describe("photo operation rules (pure)", () => {
  const ctx = { facesChecked: true, faces: [{ id: randomUUID(), box: { x: 40, y: 20, w: 10, h: 12 } }] };
  const refused = (ops: unknown, c = ctx) => {
    try {
      checkPhotoOps(ops, c);
    } catch (e) {
      return e as { statusCode: number; code?: string; message: string };
    }
    return null;
  };
  it("refuses generating or altering people, by name, with a reason", () => {
    for (const type of ["generate_person", "swap_face", "alter_face", "alter_body", "change_expression", "insert_person", "insert_object", "generative_fill", "remove_logo"]) {
      const e = refused([{ type }]);
      expect(e).toMatchObject({ statusCode: 422, code: "AI_OPERATION_BLOCKED" });
    }
  });
  it("refuses an erase over a face, before faces are marked, or of a large area; unknown ops are invalid", () => {
    expect(refused([{ type: "erase", box: { x: 42, y: 22, w: 3, h: 3 } }])).toMatchObject({ statusCode: 422, code: "AI_FACE_BLOCKED" });
    expect(refused([{ type: "erase", box: { x: 0, y: 0, w: 5, h: 5 } }], { ...ctx, facesChecked: false })).toMatchObject({ statusCode: 422, code: "AI_OPERATION_BLOCKED" });
    expect(refused([{ type: "erase", box: { x: 0, y: 40, w: 50, h: 50 } }])).toMatchObject({ statusCode: 422, code: "AI_OPERATION_BLOCKED" });
    expect(refused([{ type: "wobble" }])).toMatchObject({ statusCode: 400 });
    expect(refused([{ type: "erase", box: { x: 0, y: 70, w: 10, h: 10 } }, { type: "blur", faceIds: [ctx.faces[0].id] }, { type: "upscale", factor: 2 }])).toBeNull();
    expect(refused([{ type: "blur", faceIds: [randomUUID()] }])).toMatchObject({ statusCode: 422 });
  });
});
