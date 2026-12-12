/**
 * Studio oversight (library and work): the UMS super admin reads everything the comms lead reads there and
 * changes nothing. A child's consent forms stay with the comms lead and the safeguarding lead, the live
 * addresses of drop links and sign sheets stay hidden, and the board still reads only the audit trail.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "crypto";
import { inArray } from "drizzle-orm";
import dbClient from "@/configs/db";
import { CoreRoles } from "@/modules/core/public";
import { RoleAssignments } from "@/modules/core/db/schema";
import { StudioRoles } from "@/modules/studio/policies";
import { storeBlob } from "@/modules/studio/services/blobs";
import { StudioAssets, StudioAttachments, StudioBlobs, StudioCampaigns, StudioConsentPeople, StudioDesignRequests, StudioDropLinks, StudioSignSheets } from "@/modules/studio/db/schema";
import { IN_2Y, inDays, makeKit, photo, png } from "../studioHelpers";

const kit = makeKit("sov", "Ov");
const { tag, made, person, api } = kit;
type P = Awaited<ReturnType<typeof person>>;

describe("Studio oversight: library and work (read-only)", () => {
  let lead: P, safeguarding: P, sa: P, board: P, member: P;
  let assetId = "",
    adultId = "",
    kidId = "",
    adultConsent = "",
    kidConsent = "",
    requestId = "",
    campaignId = "",
    blobId = "";
  let dropToken = "",
    sheetToken = "";
  const blobs: string[] = [];

  beforeAll(async () => {
    lead = await person("lead", { grant: [StudioRoles.COMMS_LEAD] });
    safeguarding = await person("safe", { grant: [StudioRoles.SAFEGUARDING] });
    board = await person("board", { grant: [CoreRoles.BOARD_MEMBER] });
    member = await person("member");
    sa = await person("super", { legacy: ["ADMIN.SUPER_ADMIN"] });

    const up = await api(lead)
      .up("/library/assets", await photo(), { title: `Oversight photo ${tag}` })
      .expect(201);
    assetId = up.body.data.asset.id;
    const evidence = async () => {
      const id = (
        await api(lead)
          .up("/library/evidence", await photo(), {})
          .expect(201)
      ).body.data.id as string;
      blobs.push(id);
      return id;
    };
    const base = { scopes: ["social"], method: "signed_form", validTo: IN_2Y };
    adultId = (
      await api(lead)
        .post("/library/people", {
          ...base,
          name: `Ama Oversight ${tag}`,
          evidenceId: await evidence(),
        })
        .expect(201)
    ).body.data.id;
    kidId = (
      await api(lead)
        .post("/library/people", {
          ...base,
          name: `Kofi Oversight ${tag}`,
          isMinor: true,
          guardian: "Esi Oversight",
          evidenceId: await evidence(),
        })
        .expect(201)
    ).body.data.id;
    const rows = (await api(lead).get("/library/people").expect(200)).body.data.rows as { id: string; consents: { id: string }[] }[];
    adultConsent = rows.find((r) => r.id === adultId)!.consents[0].id;
    kidConsent = rows.find((r) => r.id === kidId)!.consents[0].id;

    dropToken = (
      await api(lead)
        .post("/library/drop-links", { label: `Drop ${tag}`, days: 3 })
        .expect(201)
    ).body.data.link.token;
    sheetToken = (
      await api(lead)
        .post("/library/sign-sheets", { label: `Sheet ${tag}`, days: 3 })
        .expect(201)
    ).body.data.token;

    const file = await storeBlob(await png(), lead.id);
    blobId = file.id;
    blobs.push(blobId);
    campaignId = (
      await api(lead)
        .post("/campaigns", {
          name: `Oversight campaign ${tag}`,
          start: inDays(1),
          end: inDays(30),
        })
        .expect(201)
    ).body.data.id;
    requestId = (
      await api(lead)
        .post("/requests", {
          type: "post",
          title: `Oversight request ${tag}`,
          brief: "Thank our partners for the book packs.",
          channels: ["instagram"],
          deadline: inDays(14),
          eventId: null,
          campaign: `Oversight campaign ${tag}`,
          attachments: [{ id: blobId, name: "logo.png" }],
        })
        .expect(201)
    ).body.data.id;
    await api(lead)
      .post(`/requests/${requestId}/comments`, {
        text: "Lead comment on the brief",
      })
      .expect(200);
  });

  afterAll(async () => {
    const db = dbClient.db;
    const assets = await db
      .select({
        id: StudioAssets.id,
        a: StudioAssets.blobOriginal,
        p: StudioAssets.blobPoster,
      })
      .from(StudioAssets)
      .where(inArray(StudioAssets.uploadedBy, made));
    await db.delete(StudioDesignRequests).where(inArray(StudioDesignRequests.requesterId, made));
    await db.delete(StudioCampaigns).where(inArray(StudioCampaigns.createdBy, made));
    await db.delete(StudioAssets).where(
      inArray(
        StudioAssets.id,
        assets.map((a) => a.id),
      ),
    );
    await db.delete(StudioConsentPeople).where(inArray(StudioConsentPeople.createdBy, made));
    await db.delete(StudioDropLinks).where(inArray(StudioDropLinks.createdBy, made));
    await db.delete(StudioSignSheets).where(inArray(StudioSignSheets.createdBy, made));
    await db.delete(StudioAttachments).where(inArray(StudioAttachments.uploadedBy, made));
    const ids = [...assets.flatMap((a) => [a.a, a.p]), ...blobs].filter((b): b is string => !!b);
    if (ids.length) await db.delete(StudioBlobs).where(inArray(StudioBlobs.id, ids));
    await db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  /** The same answer the comms lead gets: status 200 and the same top-level fields. */
  const shape = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.length
        ? [shape(v[0])]
        : []
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, typeof (v as Record<string, unknown>)[k]]),
          )
        : typeof v;
  const readsLikeLead = async (path: string) => {
    const [a, b] = [await api(sa).get(path).expect(200), await api(lead).get(path).expect(200)];
    const [x, y] = [a.body.data, b.body.data];
    expect(shape(x?.rows ?? x)).toEqual(shape(y?.rows ?? y));
    return a.body.data;
  };

  describe("library", () => {
    it("reads assets, one asset, its file, versions list inputs, events, collections and search", async () => {
      const list = await readsLikeLead("/library/assets");
      expect(list.rows.some((r: { id: string }) => r.id === assetId)).toBe(true);
      expect((await readsLikeLead(`/library/assets?q=${encodeURIComponent("Oversight")}&limit=5`)).rows.length).toBeGreaterThan(0);
      const one = await readsLikeLead(`/library/assets/${assetId}`);
      expect(one.asset.id).toBe(assetId);
      await api(sa).get(`/library/assets/${assetId}/file`).expect(200);
      await api(sa)
        .get(`/library/assets/${assetId}/poster`)
        .expect((await api(lead).get(`/library/assets/${assetId}/poster`)).status);
      await readsLikeLead("/library/events");
      await readsLikeLead("/library/collections");
      const found = await api(sa).post("/library/search/interpret", { q: "photos from last week" }).expect(200);
      expect(found.body.data).toBeTruthy();
    });

    it("reads the consent register with names, scopes and status, and every file of an adult", async () => {
      const { rows } = await readsLikeLead("/library/people");
      const adult = rows.find((r: { id: string }) => r.id === adultId);
      const kid = rows.find((r: { id: string }) => r.id === kidId);
      expect(adult).toMatchObject({
        name: `Ama Oversight ${tag}`,
        isMinor: false,
      });
      expect(adult.consents[0]).toMatchObject({
        scopes: ["social"],
        method: "signed_form",
      });
      expect(kid).toMatchObject({
        name: `Kofi Oversight ${tag}`,
        isMinor: true,
      });
      expect(kid.consents[0]).toMatchObject({
        scopes: ["social"],
        evidence: null,
        evidenceUrl: null,
      });
      expect(adult.consents[0].evidenceUrl).toBeTruthy();
      await api(sa).get(`/library/consents/${adultConsent}/evidence`).expect(200);
    });

    it("never opens a child's consent form (comms lead and safeguarding lead only)", async () => {
      const denied = await api(sa).get(`/library/consents/${kidConsent}/evidence`).expect(403);
      expect(denied.body.code).toBe("RESTRICTED");
      await api(lead).get(`/library/consents/${kidConsent}/evidence`).expect(200);
      await api(safeguarding).get(`/library/consents/${kidConsent}/evidence`).expect(200);
      // Nor through the asset detail.
      const people = (await api(sa).get(`/library/assets/${assetId}`).expect(200)).body.data.asset.people ?? [];
      for (const p of people as {
        consents?: { evidenceUrl: string | null }[];
      }[])
        for (const c of p.consents ?? []) expect(c.evidenceUrl === null || !c.evidenceUrl.includes(kidConsent)).toBe(true);
    });

    it("lists drop links and sign sheets without their live addresses", async () => {
      const drops = await readsLikeLead("/library/drop-links");
      const mine = drops.rows.find((r: { label: string }) => r.label === `Drop ${tag}`);
      expect(mine.token).toMatch(/^hidden-/);
      expect(JSON.stringify(drops)).not.toContain(dropToken);
      const sheets = await readsLikeLead("/library/sign-sheets");
      const sheet = sheets.find((r: { label: string }) => r.label === `Sheet ${tag}`);
      expect(sheet.token).toMatch(/^hidden-/);
      expect(JSON.stringify(sheets)).not.toContain(sheetToken);
      // The lead still sees the real ones.
      expect((await api(lead).get("/library/drop-links").expect(200)).body.data.rows.find((r: { label: string }) => r.label === `Drop ${tag}`).token).toBe(dropToken);
    });
  });

  describe("work", () => {
    it("reads the board, one request with comments, history and attachments, and its files", async () => {
      const board_ = await api(sa).get("/requests").expect(200);
      expect(board_.body.data.rows.some((r: { id: string }) => r.id === requestId)).toBe(true);
      const one = await api(sa).get(`/requests/${requestId}`).expect(200);
      const mine = await api(lead).get(`/requests/${requestId}`).expect(200);
      expect(shape(one.body.data.request)).toEqual(shape(mine.body.data.request));
      expect(one.body.data.request.attachments[0].id).toBe(blobId);
      expect(one.body.data.request.canManage).toBe(false);
      expect(one.body.data.request.canEdit).toBe(false);
      expect(JSON.stringify(one.body.data.request)).toContain("Lead comment on the brief");
      expect(one.body.data.request.history.length).toBeGreaterThan(0);
      await api(sa).get(`/requests/${requestId}/attachments/${blobId}`).expect(200);
      expect((await api(sa).get("/requests/mine").expect(200)).body.data.rows).toEqual([]);
    });

    it("reads campaigns, team, makers, volunteers, role requests, audit, dashboard and who they are", async () => {
      const campaigns = await readsLikeLead("/campaigns");
      expect(campaigns.some((c: { id: string }) => c.id === campaignId)).toBe(true);
      const one = await api(sa).get(`/campaigns/${campaignId}`).expect(200);
      expect(one.body.data.campaign.requests.map((r: { id: string }) => r.id)).toContain(requestId);
      await readsLikeLead("/team");
      await readsLikeLead("/makers");
      await readsLikeLead("/volunteers");
      await api(sa).get("/roles/requests").expect(200);
      await api(sa).get("/chapters").expect(200);
      const audit = await api(sa).get("/audit").expect(200);
      expect(audit.body.data.events.length).toBeGreaterThan(0);
      const dash = await api(sa).get("/dashboard").expect(200);
      expect(dash.body.data.data.recent.length).toBeGreaterThan(0);
      expect(dash.body.data.data.myRequests).toEqual([]);
      expect((await api(sa).get("/me").expect(200)).body.data.roles).toContain(CoreRoles.OVERSIGHT_ADMIN);
    });

    it("gets no tasks and no notifications: those are for the people who do the work", async () => {
      expect((await api(sa).get("/tasks").expect(200)).body.data).toEqual([]);
      expect((await api(sa).get("/notifications").expect(200)).body.data).toEqual([]);
    });

    it("leaves the board as it was: audit only, nothing from the library", async () => {
      await api(board).get("/audit").expect(200);
      for (const path of ["/library/assets", `/library/assets/${assetId}`, "/library/people", "/library/drop-links", "/library/sign-sheets", "/library/collections", "/library/events"]) await api(board).get(path).expect(403);
    });
  });

  describe("every write is refused (403)", () => {
    const box = { x: 1, y: 1, w: 20, h: 20 };
    const verbal = { scopes: ["social"], method: "verbal_witnessed", witness: "A. Witness", validTo: IN_2Y };
    const writes = (): [string, string, () => object | undefined][] => [
      ["post", "/library/assets/bulk", () => ({ ids: [assetId], op: { archived: true } })],
      ["patch", `/library/assets/${assetId}`, () => ({ title: "Changed by oversight" })],
      ["del", `/library/assets/${assetId}`, () => undefined],
      ["post", `/library/assets/${assetId}/versions`, () => ({ ops: [], label: "x" })],
      ["post", `/library/assets/${assetId}/faces`, () => ({ box })],
      ["post", `/library/assets/${assetId}/faces/check`, () => ({})],
      ["post", `/library/assets/${assetId}/faces/${randomUUID()}/decide`, () => ({ decision: "blur", personId: null })],
      ["post", "/library/drop-links", () => ({ label: "x", days: 2 })],
      ["post", "/library/drop-links/revoke", () => ({ token: dropToken })],
      ["post", "/library/sign-sheets", () => ({ label: "x", days: 2 })],
      ["post", "/library/sign-sheets/revoke", () => ({ token: sheetToken })],
      ["post", "/library/people", () => ({ name: "Someone New", ...verbal })],
      ["post", `/library/people/${adultId}/consents`, () => verbal],
      ["post", `/library/people/${adultId}/withdraw`, () => ({ reason: "Oversight must not do this" })],
      ["post", "/library/consents/sign", () => ({ name: "Someone New", scopes: ["social"], signatureId: randomUUID() })],
      ["post", "/requests", () => ({ type: "post", title: "Oversight request", brief: "Oversight cannot ask the media team.", channels: ["instagram"], deadline: inDays(14), eventId: null })],
      ["patch", `/requests/${requestId}`, () => ({ title: "Changed by oversight" })],
      ["post", `/requests/${requestId}/comments`, () => ({ text: "A comment from oversight" })],
      ["post", `/requests/${requestId}/cancel`, () => ({ reason: "no" })],
      ["post", `/requests/${requestId}/reopen`, () => ({})],
      ["post", `/requests/${requestId}/status`, () => ({ status: "doing" })],
      ["post", `/requests/${requestId}/links`, () => ({ kind: "design", refId: randomUUID(), title: "x" })],
      ["post", `/requests/${requestId}/assign`, () => ({ assigneeId: lead.id })],
      ["post", `/requests/${requestId}/decline`, () => ({ reason: "Oversight cannot decline" })],
      [
        "post",
        "/campaigns",
        () => ({
          name: "Oversight campaign",
          start: inDays(1),
          end: inDays(5),
        }),
      ],
      [
        "patch",
        `/campaigns/${campaignId}`,
        () => ({
          name: "Renamed by oversight",
          start: inDays(1),
          end: inDays(5),
        }),
      ],
      ["del", `/campaigns/${campaignId}`, () => undefined],
      ["put", "/campaign-tags", () => ({ kind: "request", id: requestId, campaign: null })],
      [
        "post",
        "/volunteers/invite",
        () => ({
          email: `nobody-${tag}@ypf.test`,
          chapters: [],
          projects: [],
          expiresAt: inDays(10),
        }),
      ],
      ["del", `/volunteers/${randomUUID()}`, () => undefined],
      [
        "post",
        "/roles/requests",
        () => ({
          personId: lead.id,
          roles: [StudioRoles.DESIGNER],
          chapters: [],
          reason: "Oversight cannot ask for this",
        }),
      ],
    ];
    it("refuses every route that changes something", async () => {
      for (const [method, path, body] of writes()) {
        const res = await (api(sa) as unknown as Record<string, (u: string, b?: object) => Promise<{ status: number }>>)[method](path, body());
        expect([method, path, res.status]).toEqual([method, path, 403]);
      }
    });

    it("uploads are refused too, and nothing of oversight's reached the data or the audit trail", async () => {
      await api(sa)
        .up("/library/assets", await photo(), { title: "From oversight" })
        .expect(403);
      await api(sa)
        .up("/library/evidence", await photo(), {})
        .expect(403);
      const after = (await api(lead).get(`/library/assets/${assetId}`).expect(200)).body.data.asset;
      expect(after.title).toBe(`Oversight photo ${tag}`);
      expect(after.archived).not.toBe(true);
      const one = (await api(lead).get(`/requests/${requestId}`).expect(200)).body.data.request;
      expect(JSON.stringify(one)).not.toContain("A comment from oversight");
      expect(one.status).toBe("todo");
      expect((await api(lead).get("/campaigns").expect(200)).body.data.some((c: { id: string }) => c.id === campaignId)).toBe(true);
      // The only trace oversight leaves is the record that an adult's form was opened.
      const audit = (await api(lead).get("/audit").expect(200)).body.data.events as { actor: string; action: string }[];
      expect([...new Set(audit.filter((e) => e.actor === sa.id).map((e) => e.action))]).toEqual(["studio.consent.evidence_viewed"]);
    });
  });
});
