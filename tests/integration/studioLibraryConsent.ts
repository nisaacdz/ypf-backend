/**
 * YPF Studio consent: faces and decisions, consent for adults and children (restricted evidence), the status
 * the Publishing area reads, the SQL function, renewing and withdrawing, and consent signed on a device.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { OutboxEvents } from "@/modules/core/db/schema";
import { StudioConsentPeople, StudioConsents } from "@/modules/studio/db/schema";
import { ConsentGateError, assertPublishable, consentStatusForAssets, livePostCount, registerLivePostCounter, registerLivePostLister } from "@/modules/studio/services/consent";
import { StudioEvents } from "@/modules/studio/services/events";
import { type P, api, libraryWorld } from "../studioLibraryWorld";
import { IN_2Y } from "../studioHelpers";

describe("YPF Studio library: faces, consent and withdrawal", () => {
  const w = libraryWorld();
  const { eventA, eventB, assetIds, audit, upload, evidence } = w;
  let lead: P, safeguarding: P, designer: P, contributor: P, volunteerA: P, staleLead: P;
  beforeAll(() => {
    ({ lead, safeguarding, designer, contributor, volunteerA, staleLead } = w.who());
  });

  // ─── Faces, consent, withdrawal ───────────────────────────────────────────

  describe("faces and consent", () => {
    let asset: string;
    let adultId: string;
    let childId: string;
    const faces: string[] = [];

    it("records consent for an adult with a signed form, and for a child only with a guardian", async () => {
      const bad = { name: "Ama Serwaa", scopes: ["social", "internal"], method: "signed_form", evidenceId: null, validTo: IN_2Y };
      expect((await api(designer).post("/library/people", bad).expect(422)).body.message).toMatch(/signed form/);
      expect((await api(designer).post("/library/people", { ...bad, method: "verbal_witnessed" }).expect(422)).body.message).toMatch(/witness/);
      await api(designer).post("/library/people", { ...bad, evidenceId: await evidence(designer), validTo: "2020-01-01" }).expect(422);
      await api(designer).post("/library/people", { ...bad, evidenceId: await evidence(designer), validTo: "2099-01-01" }).expect(422);
      await api(designer).post("/library/people", { ...bad, evidenceId: await evidence(designer), scopes: ["tv"] }).expect(400);
      expect((await api(designer).post("/library/people", { ...bad, evidenceId: await evidence(designer), isMinor: true }).expect(422)).body.message).toMatch(/guardian/);

      const ok = await api(designer).post("/library/people", { ...bad, evidenceId: await evidence(designer) }).expect(201);
      adultId = ok.body.data.id;
      const kid = await api(designer).post("/library/people", { name: "Kofi Mensah", isMinor: true, guardian: "Esi Mensah", scopes: ["social"], method: "signed_form", evidenceId: await evidence(designer), validTo: IN_2Y }).expect(201);
      childId = kid.body.data.id;
      expect((await audit("consent.recorded", childId))[0].metadata).toMatchObject({ isMinor: true, scopes: ["social"] });
      // The audit trail never carries a child's name or guardian.
      expect(JSON.stringify(await audit("consent.recorded", childId))).not.toMatch(/Kofi|Esi Mensah/);
    });

    it("an evidence file is used once, by whoever uploaded it", async () => {
      const ev = await evidence(designer);
      const body = { name: "Yaw Boateng", scopes: ["social"], method: "signed_form", evidenceId: ev, validTo: IN_2Y };
      await api(contributor).post("/library/people", body).expect(422);
      await api(designer).post("/library/people", body).expect(201);
      expect((await api(designer).post("/library/people", { ...body, name: "Yaw Two" }).expect(409)).body.code).toBe("EVIDENCE_USED");
    });

    it("children's consent forms are for the comms lead and safeguarding lead only", async () => {
      const list = async (who: P) => (await api(who).get("/library/people").expect(200)).body.data.rows.find((p: { id: string }) => p.id === childId);
      const asDesigner = await list(designer);
      expect(asDesigner).toMatchObject({ isMinor: true, guardian: "Esi Mensah" });
      expect(asDesigner.consents[0]).toMatchObject({ evidence: null, evidenceUrl: null, method: "signed_form" });
      for (const who of [lead, safeguarding]) {
        const c = (await list(who)).consents[0];
        expect(c.evidenceUrl).toMatch(/^\/library\/consents\/.+\/evidence$/);
        const file = await api(who).get(c.evidenceUrl).expect(200);
        expect(file.headers["cache-control"]).toBe("no-store");
      }
      const url = (await list(lead)).consents[0].evidenceUrl as string;
      expect((await api(designer).get(url).expect(403)).body.code).toBe("RESTRICTED");
      await api(contributor).get(url).expect(403);
      // An adult's form is open to staff who record consent.
      const adultEvidence = (await api(designer).get("/library/people").expect(200)).body.data.rows.find((p: { id: string }) => p.id === adultId).consents[0].evidenceUrl;
      await api(designer).get(adultEvidence).expect(200);
      await api(volunteerA).get(adultEvidence).expect(403);
    });

    it("marks faces and decides each one; the status follows", async () => {
      asset = (await upload(designer, { title: "Two people" })).body.data.asset.id;
      const f1 = (await api(designer).post(`/library/assets/${asset}/faces`, { box: { x: 10, y: 10, w: 12, h: 15 }, possibleMinor: false }).expect(201)).body.data.id;
      const f2 = (await api(designer).post(`/library/assets/${asset}/faces`, { box: { x: 50, y: 20, w: 10, h: 14 }, possibleMinor: true }).expect(201)).body.data.id;
      faces.push(f1, f2);
      await api(designer).post(`/library/assets/${asset}/faces`, { box: { x: 90, y: 90, w: 20, h: 20 } }).expect(400);
      await api(designer).post(`/library/assets/${asset}/faces/check`).expect(200);
      const status = async () => (await api(designer).get(`/library/assets/${asset}`).expect(200)).body.data.asset;
      expect((await status()).consentStatus).toBe("needs_consent");

      await api(designer).post(`/library/assets/${asset}/faces/${f1}/decide`, { decision: "consented", personId: null }).expect(422);
      await api(designer).post(`/library/assets/${asset}/faces/${f1}/decide`, { decision: "blur", personId: adultId }).expect(422);
      await api(designer).post(`/library/assets/${asset}/faces/${f1}/decide`, { decision: "consented", personId: randomUUID() }).expect(422);
      await api(designer).post(`/library/assets/${asset}/faces/${f1}/decide`, { decision: "consented", personId: adultId }).expect(200);
      // A possible child can't be waved through as "not identifiable".
      expect((await api(designer).post(`/library/assets/${asset}/faces/${f2}/decide`, { decision: "not_identifiable" }).expect(422)).body.code).toBe("MINOR_NEEDS_GUARDIAN");
      expect((await status()).consentStatus).toBe("needs_consent");
      await api(designer).post(`/library/assets/${asset}/faces/${f2}/decide`, { decision: "blur" }).expect(200);
      const d = await status();
      expect(d.consentStatus).toBe("needs_blur");
      expect(d.statusByScope).toMatchObject({ social: "needs_blur", print: "not_for_publication" });
      expect(d.faces.find((f: { id: string }) => f.id === f1)).toMatchObject({ decision: "consented", personId: adultId, decidedBy: designer.id });
      expect(d.people.map((p: { id: string }) => p.id)).toEqual([adultId]);

      await api(designer).post(`/library/assets/${asset}/faces/${f2}/decide`, { decision: "consented", personId: childId }).expect(200);
      expect((await status()).consentStatus).toBe("clear");
      expect((await audit("face.decided", asset)).length).toBeGreaterThanOrEqual(3);
      await api(contributor).post(`/library/assets/${asset}/faces/${randomUUID()}/decide`, { decision: "blur" }).then((r) => expect(r.status).toBe(404));
    });

    it("the service gives the Publishing area the status per use, with blurred faces counted, and a gate with no override", async () => {
      expect(await consentStatusForAssets([asset], "social")).toEqual({ [asset]: "clear" });
      expect((await consentStatusForAssets([asset], "print"))[asset]).toBe("not_for_publication");
      await assertPublishable([asset], "social");
      const e = await assertPublishable([asset], "print").catch((x) => x);
      expect(e).toBeInstanceOf(ConsentGateError);
      expect(e).toMatchObject({ statusCode: 409, code: "CONSENT_GATE" });
      expect(e.problems[0]).toMatchObject({ assetId: asset, status: "not_for_publication" });
      expect(e.message).not.toMatch(/Kofi|Ama/);

      // A face marked "blur" is fine in the version where it is blurred.
      const fresh = (await upload(designer, { title: "Blur me" })).body.data.asset.id;
      const f = (await api(designer).post(`/library/assets/${fresh}/faces`, { box: { x: 10, y: 10, w: 10, h: 10 } }).expect(201)).body.data.id;
      await api(designer).post(`/library/assets/${fresh}/faces/check`).expect(200);
      await api(designer).post(`/library/assets/${fresh}/faces/${f}/decide`, { decision: "blur" }).expect(200);
      expect((await consentStatusForAssets([fresh], "social"))[fresh]).toBe("needs_blur");
      expect((await consentStatusForAssets([fresh], "social", { blurred: { [fresh]: [f] } }))[fresh]).toBe("clear");
      await expect(assertPublishable([fresh], "social")).rejects.toThrow(/needs blur/);
      await assertPublishable([fresh], "social", { blurred: { [fresh]: [f] } });
      // Something that isn't in the library can't be published.
      const gone = randomUUID();
      expect(await consentStatusForAssets([gone], "social")).toEqual({ [gone]: "not_for_publication" });
    });

    it("the SQL function agrees with the service for every use", async () => {
      const blurFace = faces[1];
      for (const id of [asset, assetIds[0]]) {
        for (const scope of ["internal", "social", "website", "print", "press"] as const) {
          const [{ s }] = (await dbClient.db.execute(sql`SELECT studio.compute_consent_status(${id}::uuid, ${scope}) AS s`)) as unknown as { s: string }[];
          expect(s, `${id} ${scope}`).toBe((await consentStatusForAssets([id], scope))[id]);
        }
      }
      const [{ s }] = (await dbClient.db.execute(sql`SELECT studio.compute_consent_status(${asset}::uuid, 'social', ARRAY[${blurFace}]::uuid[]) AS s`)) as unknown as { s: string }[];
      expect(s).toBe("clear");
      const [{ gone }] = (await dbClient.db.execute(sql`SELECT studio.compute_consent_status(${randomUUID()}::uuid, 'social') AS gone`)) as unknown as { gone: string }[];
      expect(gone).toBe("not_for_publication");
    });

    it("renewing consent restores it; the register shows counts and the live-post hook", async () => {
      const fixed = new Map<string, number>();
      registerLivePostCounter(async (ids) => (ids.includes(asset) ? 2 : 0));
      registerLivePostLister(async (ids) => (ids.includes(asset) ? [{ id: "post-9", title: "Planting day", status: "published" }] : []));
      const row = (await api(designer).get("/library/people").expect(200)).body.data.rows.find((p: { id: string }) => p.id === adultId);
      expect(row).toMatchObject({ assetCount: 1, livePosts: 2, name: "Ama Serwaa" });
      expect(fixed.size).toBe(0);
      expect(await livePostCount([asset])).toBe(2);
      const renew = { scopes: ["print"], validTo: IN_2Y, method: "verbal_witnessed", witness: "Nana Yaa" };
      await api(contributor).post(`/library/people/${adultId}/consents`, { ...renew, validTo: "2020-01-01" }).expect(422);
      await api(designer).post(`/library/people/${adultId}/consents`, renew).expect(201);
      const p = (await api(designer).get("/library/people").expect(200)).body.data.rows.find((x: { id: string }) => x.id === adultId);
      expect(p.consents).toHaveLength(2);
      expect((await audit("consent.renewed", adultId)).length).toBe(1);
    });

    it("withdrawing needs the comms or safeguarding lead and a fresh step-up; it recomputes, lists live posts, publishes the event and is audited", async () => {
      await api(designer).post(`/library/people/${adultId}/withdraw`, { reason: "Asked by phone" }).expect(403);
      await api(contributor).post(`/library/people/${adultId}/withdraw`, { reason: "Asked by phone" }).expect(403);
      expect((await api(staleLead).post(`/library/people/${adultId}/withdraw`, { reason: "Asked by phone" }).expect(403)).body.code).toBe("STEP_UP_REQUIRED");
      await api(lead).post(`/library/people/${adultId}/withdraw`, { reason: "no" }).expect(400);
      await api(lead).post(`/library/people/${randomUUID()}/withdraw`, { reason: "Asked by phone" }).then((r) => expect(r.status).toBe(404));

      const before = new Date();
      const res = await api(safeguarding).post(`/library/people/${adultId}/withdraw`, { reason: "Parent asked by phone on 22 Nov" }).expect(200);
      expect(res.body.data).toEqual({ assets: 1, posts: [{ id: "post-9", title: "Planting day", status: "published" }] });

      const a = (await api(designer).get(`/library/assets/${asset}`).expect(200)).body.data.asset;
      expect(a.consentStatus).toBe("not_for_publication");
      expect(a.statusByScope.social).toBe("not_for_publication");
      expect(a.people.find((p: { id: string }) => p.id === adultId).consents.every((c: { withdrawnAt: string | null; withdrawReason: string }) => c.withdrawnAt && c.withdrawReason)).toBe(true);
      await expect(assertPublishable([asset], "social")).rejects.toThrow(/not for publication/);

      const events = await dbClient.db.select().from(OutboxEvents).where(and(eq(OutboxEvents.eventType, StudioEvents.CONSENT_WITHDRAWN), eq(OutboxEvents.aggregateId, adultId)));
      expect(events).toHaveLength(1);
      expect(events[0].occurredAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
      expect(events[0].payload).toMatchObject({ personId: adultId, withdrawnBy: safeguarding.id, reason: "Parent asked by phone on 22 Nov", scopes: expect.arrayContaining(["social", "print"]), assetIds: [asset] });
      const logged = await audit("consent.withdrawn", adultId);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ reason: "Parent asked by phone on 22 Nov", actorId: safeguarding.id });
      // Again: nothing left to withdraw.
      expect((await api(lead).post(`/library/people/${adultId}/withdraw`, { reason: "Asked twice" }).expect(409)).body.code).toBe("ALREADY_WITHDRAWN");
      // Consent can be given afresh later.
      await api(designer).post(`/library/people/${adultId}/consents`, { scopes: ["social"], validTo: IN_2Y, method: "verbal_witnessed", witness: "Nana Yaa" }).expect(201);
      expect((await api(designer).get(`/library/assets/${asset}`).expect(200)).body.data.asset.consentStatus).toBe("clear");
    });

    it("a reviewer can mark a distant crowd not identifiable, and who decided is recorded", async () => {
      const id = (await upload(contributor, { title: "Crowd" })).body.data.asset.id;
      const f = (await api(contributor).post(`/library/assets/${id}/faces`, { box: { x: 70, y: 5, w: 6, h: 8 } }).expect(201)).body.data.id;
      await api(contributor).post(`/library/assets/${id}/faces/check`).expect(200);
      expect((await consentStatusForAssets([id], "social"))[id]).toBe("needs_consent");
      await api(contributor).post(`/library/assets/${id}/faces/${f}/decide`, { decision: "not_identifiable" }).expect(200);
      expect((await consentStatusForAssets([id], "social"))[id]).toBe("clear");
      const d = (await api(contributor).get(`/library/assets/${id}`).expect(200)).body.data.asset;
      expect(d.faces[0]).toMatchObject({ decision: "not_identifiable", decidedBy: contributor.id });
      await api(contributor).post(`/library/assets/${id}/faces/${f}/decide`, { decision: "undecided" }).expect(200);
      expect((await consentStatusForAssets([id], "social"))[id]).toBe("needs_consent");
    });

    it("older photos without forms stay not for publication until consent is recorded", async () => {
      const id = (await upload(designer, { title: "From the 2019 archive", legacy: true })).body.data.asset;
      expect(id.consentStatus).toBe("not_for_publication");
    });
  });

  // ─── Signing ──────────────────────────────────────────────────────────────

  it("consent signed on a device uses the drawn signature as evidence; children sign through a guardian", async () => {
    const sig = await evidence(volunteerA);
    const body = { name: "Efua Owusu", scopes: ["internal", "social"], phone: "0244000111", eventId: eventA.id, signatureId: sig };
    await api(volunteerA).post("/library/consents/sign", { ...body, name: "E" }).expect(400);
    await api(volunteerA).post("/library/consents/sign", { ...body, isMinor: true }).then((r) => expect(r.status).toBe(422));
    const ok = await api(volunteerA).post("/library/consents/sign", body).expect(201);
    const row = (await dbClient.db.select().from(StudioConsentPeople).where(eq(StudioConsentPeople.id, ok.body.data.id)))[0];
    expect(row).toMatchObject({ displayName: "Efua Owusu", isMinor: false });
    expect(row.contactEncrypted).toMatch(/^enc:/);
    expect(row.contactEncrypted).not.toContain("0244000111");
    const c = (await dbClient.db.select().from(StudioConsents).where(eq(StudioConsents.personId, row.id)))[0];
    expect(c).toMatchObject({ method: "signed_form", evidenceBlobId: sig });
    expect(c.evidenceNote).toMatch(/Signed on device at Cape Coast clean-up/);
    // Same signature can't be reused for a second person; an event outside the chapter is refused.
    await api(volunteerA).post("/library/consents/sign", { ...body, name: "Someone Else" }).expect(409);
    await api(volunteerA).post("/library/consents/sign", { ...body, signatureId: await evidence(volunteerA), eventId: eventB.id }).expect(403);
    const child = await api(volunteerA).post("/library/consents/sign", { ...body, signatureId: await evidence(volunteerA), name: "Abena Owusu", isMinor: true, guardian: "Efua Owusu", guardianRelation: "Mother" }).expect(201);
    const kid = (await dbClient.db.select().from(StudioConsentPeople).where(eq(StudioConsentPeople.id, child.body.data.id)))[0];
    expect(kid).toMatchObject({ isMinor: true, guardianName: "Efua Owusu (Mother)" });
    const kc = (await dbClient.db.select().from(StudioConsents).where(eq(StudioConsents.personId, kid.id)))[0];
    expect((new Date(kc.validTo).getTime() - new Date(kc.validFrom).getTime()) / 86_400_000).toBe(365);
  });
});
