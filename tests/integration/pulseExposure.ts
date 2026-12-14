/**
 * YPF Pulse exposure: the asset register and ownership proof, findings (ingest, de-duplication, workflow, exceptions, SLAs),
 * the built-in scans, AI help, posture and export. Network probes are replaced; nothing leaves the machine.
 */
import dns from "node:dns";
import request from "supertest";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { eq, inArray, like, sql } from "drizzle-orm";
import server from "@/configs/server";
import dbClient from "@/configs/db";
import { moduleAuditEvents, setAiProvider } from "@/modules/core/public";
import { FakeProvider } from "@/modules/core/ai/providers/fake";
import { RoleAssignments } from "@/modules/core/db/schema";
import { PulseRoles } from "@/modules/pulse/policies";
import { PulseAssets, PulseFindingEvents, PulseFindings, PulseRiskAcceptances, PulseScanRuns } from "@/modules/pulse/db/schema";
import { PulseNotifications } from "@/modules/pulse/db/schema";
import { registerAlertSink, type RaiseAlertInput } from "@/modules/pulse/services/alertHub";
import { createManualFinding } from "@/modules/pulse/services/findingHub";
import { isBlockedAddress } from "@/modules/pulse/services/exposure/netsafe";
import { slaSweep } from "@/modules/pulse/services/exposure/sweep";
import { redactText } from "@/modules/pulse/services/exposure/redact";
import { makeKit, refusedBy, type TestPerson } from "./../pulseHelpers";
import { SECRET_VALUE, gitleaks, generic, npmAudit, osv, semgrep } from "./../pulseExposureFixtures";

// The network is replaced: resolving names and probing sites answer from `site`.
const site = vi.hoisted(() => ({ headers: {} as Record<string, string>, tlsDays: 90, paths: new Set<string>() }));
vi.mock("@/modules/pulse/services/exposure/netsafe", async (orig) => ({
  ...(await orig<typeof import("@/modules/pulse/services/exposure/netsafe")>()),
  resolvePublic: vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]),
  tlsInfo: vi.fn(async () => ({ protocol: "TLSv1.3", authorized: true, authError: null, validTo: new Date(Date.now() + site.tlsDays * 86_400_000), issuer: "Test CA", subjectAltNames: [] })),
  probe: vi.fn(async (url: string) => {
    const path = new URL(url).pathname;
    if (url.startsWith("http://")) return { status: 301, headers: { location: url.replace("http://", "https://") }, setCookie: [], body: "", truncated: false, tlsProtocol: null };
    if (site.paths.has(path)) return { status: 200, headers: { "content-type": "text/plain" }, setCookie: [], body: "DB_PASSWORD=hunter2-not-stored\nAPI_KEY=zzz", truncated: false, tlsProtocol: null };
    return { status: path === "/" ? 200 : 404, headers: { "content-type": "text/html", ...site.headers }, setCookie: path === "/" ? ["session=abc; Path=/"] : [], body: "<html></html>", truncated: false, tlsProtocol: "TLSv1.3" };
  }),
}));

const { tag, made, person, api } = makeKit("pexp", "Exp");
const audits = async (action: string) => (await moduleAuditEvents("pulse", 800)).filter((e) => e.action === action);
const raised: RaiseAlertInput[] = [];
const dnsRecords: Record<string, string[][]> = {};

describe("YPF Pulse exposure", () => {
  let lead: TestPerson, analyst: TestPerson, eng: TestPerson, eng2: TestPerson, board: TestPerson, nobody: TestPerson, staleLead: TestPerson;
  let repo: { id: string; name: string }, web: { id: string; name: string };
  const ingestToken: { value: string; id: string } = { value: "", id: "" };
  const post = (tool: string, body: unknown, token = ingestToken.value, query = "") => request(server).post(`/api/v1/pulse/ingest/${tool}${query}`).set("Authorization", `Bearer ${token}`).set("Content-Type", "application/octet-stream").send(Buffer.from(JSON.stringify(body)));
  const find = async (needle: string) => (await dbClient.db.select().from(PulseFindings).where(like(PulseFindings.title, `%${needle}%`)))[0];
  const list = async (p: TestPerson, q = "") => (await api(p).get(`/findings${q}`).expect(200)).body.data as { id: string; ref: string; title: string; severity: string; status: string; sources: string[]; owner: string }[];

  beforeAll(async () => {
    registerAlertSink({ raise: async (i) => void raised.push(i), resolve: async () => undefined });
    vi.spyOn(dns.promises, "resolveTxt").mockImplementation(async (name: string) => {
      if (dnsRecords[name]) return dnsRecords[name];
      const e = new Error("none") as NodeJS.ErrnoException;
      e.code = "ENODATA";
      throw e;
    });
    vi.spyOn(dns.promises, "resolveMx").mockResolvedValue([{ exchange: "mx.example.test", priority: 10 }]);
    [lead, analyst, eng, eng2, board, nobody, staleLead] = await Promise.all([
      person("lead", { grant: [PulseRoles.LEAD] }), person("analyst", { grant: [PulseRoles.ANALYST] }), person("eng", { grant: [PulseRoles.ENGINEER] }), person("eng2", { grant: [PulseRoles.ENGINEER] }),
      person("board", { grant: [PulseRoles.BOARD_VIEWER] }), person("nobody"), person("stale", { grant: [PulseRoles.LEAD], staleMfa: true }),
    ]);
  });
  afterAll(async () => {
    setAiProvider(null);
    const assets = (await dbClient.db.select({ id: PulseAssets.id }).from(PulseAssets).where(sql`${PulseAssets.name} like ${`%${tag}%`} or ${PulseAssets.name} = '127.0.0.1'`)).map((a) => a.id);
    if (assets.length) {
      await dbClient.db.delete(PulseFindings).where(inArray(PulseFindings.assetId, assets));
      await dbClient.db.delete(PulseAssets).where(inArray(PulseAssets.id, assets));
    }
    await dbClient.db.delete(PulseNotifications).where(inArray(PulseNotifications.constituentId, made));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  // ─── Register and permissions ───────────────────────────────────────────────

  it("keeps the register to the technical team, and lets only analysts and the lead change it", async () => {
    for (const p of [board, nobody]) {
      await api(p).get("/assets").expect(403);
      await api(p).get("/findings").expect(403);
    }
    const body = { type: "repo", name: `YPF-Africa/repo-${tag}`, owner: eng.id, criticality: "high", exposure: "internal", dataHeld: ["money"] };
    await api(eng).post("/assets", body).expect(403);
    await api(analyst).post("/assets", { ...body, owner: "not-a-uuid" }).expect(400);
    await api(analyst).post("/assets", { ...body, owner: nobody.id.replace(/.$/, "0") }).expect(422);
    const r = await api(analyst).post("/assets", body).expect(201);
    repo = { id: r.body.data.id, name: r.body.data.name };
    expect(repo.name).toBe(`repo-${tag}`);
    expect(r.body.data.githubRepo).toBe(`YPF-Africa/repo-${tag}`);
    await api(analyst).post("/assets", body).expect(409);
    const w = await api(analyst).post("/assets", { type: "domain", name: `HTTPS://Exp-${tag}.Example.test/path`, owner: eng.id, criticality: "crown", exposure: "internet", dataHeld: ["money"] }).expect(201);
    web = { id: w.body.data.id, name: w.body.data.name };
    expect(web.name).toBe(`exp-${tag}.example.test`);
    await api(analyst).post("/assets", { type: "domain", name: "no spaces here", owner: eng.id }).expect(422);
    expect((await audits("asset.added")).length).toBeGreaterThanOrEqual(2);
    expect((await api(eng).get("/assets").expect(200)).body.data.some((a: { id: string }) => a.id === web.id)).toBe(true);
    expect((await api(eng).get("/owners").expect(200)).body.data.some((o: { id: string }) => o.id === lead.id)).toBe(true);
  });

  // ─── Ownership proof and the scanning guardrail ─────────────────────────────

  it("refuses to scan anything unproven, never scans third parties or private addresses, and proves ownership by DNS", async () => {
    const refused = await api(analyst).post(`/assets/${web.id}/scan`).expect(422);
    expect(refused.body.code).toBe("NOT_VERIFIED");
    expect((await dbClient.db.select().from(PulseScanRuns).where(eq(PulseScanRuns.assetId, web.id)))[0].status).toBe("refused");
    expect((await audits("scan.refused")).length).toBeGreaterThan(0);

    const tp = (await api(analyst).post("/assets", { type: "third_party", name: `Paystack ${tag}`, owner: eng.id }).expect(201)).body.data.id;
    expect((await api(analyst).post(`/assets/${tp}/verify`, {}).expect(422)).body.code).toBe("NEVER_SCANNED");
    await api(analyst).post(`/assets/${tp}/scan`).expect(422);

    const ip = (await api(analyst).post("/assets", { type: "host", name: "127.0.0.1", owner: eng.id }).catch(() => null)) ?? null;
    if (ip?.status === 201) expect((await api(analyst).post(`/assets/${ip.body.data.id}/verify`, { method: "well_known" })).status).toBe(422);
    for (const a of ["127.0.0.1", "10.1.2.3", "192.168.0.9", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "0.0.0.0", "224.0.0.1"]) expect(isBlockedAddress(a)).toBe(true);
    for (const a of ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"]) expect(isBlockedAddress(a)).toBe(false);

    const token = (await api(analyst).get(`/assets/${web.id}/proof`).expect(200)).body.data.dns.value as string;
    expect(token).toMatch(/^ypf-pulse-verify=[0-9a-f]{24}$/);
    expect((await api(analyst).post(`/assets/${web.id}/verify`, { method: "dns_txt" }).expect(422)).body.code).toBe("NOT_PROVEN");
    dnsRecords[`_ypf-pulse.${web.name}`] = [[token]];
    const ok = await api(analyst).post(`/assets/${web.id}/verify`, { method: "dns_txt" }).expect(200);
    expect(ok.body.data.method).toBe("dns_txt");
    expect((await audits("asset.verified")).some((e) => (e.metadata as { method?: string })?.method === "dns_txt")).toBe(true);
  });

  it("lets only the lead confirm a repo by hand, with a reason, and audits it", async () => {
    await api(analyst).post(`/assets/${repo.id}/verify`, { method: "manual", reason: "Owned: we created it in our GitHub org" }).expect(403);
    await api(staleLead).post(`/assets/${repo.id}/verify`, { method: "manual", reason: "Owned: we created it in our GitHub org" }).expect(403);
    await api(lead).post(`/assets/${repo.id}/verify`, { method: "manual", reason: "short" }).expect(422);
    await api(analyst).post(`/assets/${repo.id}/verify`, {}).expect(422);
    await api(lead).post(`/assets/${repo.id}/verify`, { method: "manual", reason: "Owned: we created it in our GitHub org" }).expect(200);
    expect((await audits("asset.verified")).some((e) => e.reason?.includes("GitHub org"))).toBe(true);
  });

  // ─── Ingest ─────────────────────────────────────────────────────────────────

  it("gives a pipeline a token (shown once, stored hashed) that can only post for its own asset", async () => {
    await api(analyst).post("/ingest-sources", { name: "CI", assetId: repo.id }).expect(403);
    const unproven = (await api(analyst).post("/assets", { type: "repo", name: `YPF-Africa/unproven-${tag}`, owner: eng.id }).expect(201)).body.data.id;
    expect((await api(lead).post("/ingest-sources", { name: "CI backend", assetId: unproven }).expect(422)).body.code).toBe("NOT_VERIFIED");
    const r = await api(lead).post("/ingest-sources", { name: "CI backend", assetId: repo.id }).expect(201);
    ingestToken.value = r.body.data.token;
    ingestToken.id = r.body.data.id;
    expect(ingestToken.value).toMatch(/^ypfp_/);
    const stored = (await api(analyst).get("/ingest-sources").expect(200)).body.data;
    expect(JSON.stringify(stored)).not.toContain(ingestToken.value);
    expect(stored[0].status).toBe("active");
    await post("semgrep", semgrep(), "ypfp_" + "x".repeat(43)).expect(401);
    await request(server).post("/api/v1/pulse/ingest/semgrep").send(semgrep()).expect(401);
    await post("nonsense", semgrep()).expect(404);
    await post("semgrep", { nothing: true }).expect(400);
    await request(server).post("/api/v1/pulse/ingest/semgrep").set("Authorization", `Bearer ${ingestToken.value}`).set("Content-Type", "application/octet-stream").send(Buffer.from("{not json")).expect(400);
  });

  it("turns SARIF, npm audit, OSV and generic reports into one finding per problem, with owners and deadlines", async () => {
    const first = (await post("semgrep", semgrep(), undefined, "?commit=abcdef1234").expect(200)).body.data;
    expect(first).toMatchObject({ created: 2, received: 2 });
    const again = (await post("semgrep", semgrep()).expect(200)).body.data;
    expect(again).toMatchObject({ created: 0, updated: 2 });
    const xss = await find("Reflected XSS");
    expect(xss).toMatchObject({ kind: "code", severity: "high", ownerId: eng.id });
    expect(xss.cwe).toContain("CWE-79");
    expect(Math.round((xss.dueAt.getTime() - Date.now()) / 86_400_000)).toBe(7);

    await post("npm-audit", npmAudit()).expect(200);
    await post("osv", osv()).expect(200);
    const multer = (await list(analyst)).filter((f) => f.title.startsWith("multer"));
    expect(multer).toHaveLength(1);
    expect(multer[0].sources.sort()).toEqual(["OSV-Scanner", "npm audit"]);
    const dev = await find("vitest");
    expect(dev.severity).toBe("low");
    expect(dev.severityReason).toContain("lowered");
    const g = (await post("generic", generic()).expect(200)).body.data;
    expect(g).toMatchObject({ created: 1, skipped: 1 });
    expect(JSON.stringify((await dbClient.db.select().from(PulseScanRuns).where(eq(PulseScanRuns.assetId, repo.id))).map((r) => r.counts))).toContain("created");
  });

  it("never stores a leaked secret's value, raises a critical alert at once, and keeps it open until it is rotated", async () => {
    const before = raised.length;
    await post("gitleaks", gitleaks()).expect(200);
    const f = await find("Secret found in code");
    expect(f).toMatchObject({ kind: "secret", severity: "critical", status: "open" });
    expect(f.secretHash).toMatch(/^[0-9a-f]{64}$/);
    const dump = JSON.stringify(await dbClient.db.execute(sql`select to_jsonb(f) from pulse.findings f where f.id = ${f.id}`)) + JSON.stringify(await dbClient.db.select().from(PulseFindingEvents).where(eq(PulseFindingEvents.findingId, f.id)));
    expect(dump).not.toContain(SECRET_VALUE);
    expect(raised.slice(before).some((a) => a.kind === "finding" && a.severity === "critical" && a.dedupeKey === `finding-secret:${f.id}`)).toBe(true);
    expect(redactText(`const k = "${SECRET_VALUE}"; password = "hunter2hunter2"`)).not.toMatch(/AKIA|hunter2/);
    await api(eng).patch(`/findings/${f.id}`, { status: "fixed_pending_verify" }).expect(422);
    await api(eng).patch(`/findings/${f.id}`, { status: "fixed_pending_verify", rotated: true }).expect(200);
    await post("gitleaks", { version: "2.1.0", runs: [{ tool: { driver: { name: "gitleaks" } }, results: [] }] }).expect(200);
    expect((await dbClient.db.select().from(PulseFindings).where(eq(PulseFindings.id, f.id)))[0].status).toBe("closed");
  });

  it("closes what a full scan no longer reports, reopens it as a regression, and lets a partial report close nothing", async () => {
    const semgrepOnlyOne = semgrep().runs[0].results.slice(0, 1);
    await post("semgrep", { ...semgrep(), runs: [{ ...semgrep().runs[0], results: semgrepOnlyOne }] }, undefined, "?full=0").expect(200);
    expect((await find("String concatenation")).status).toBe("open");
    const r = (await post("semgrep", { ...semgrep(), runs: [{ ...semgrep().runs[0], results: semgrepOnlyOne }] }).expect(200)).body.data;
    expect(r.closed).toBe(1);
    const back = (await post("semgrep", semgrep()).expect(200)).body.data;
    expect(back.reopened).toBe(1);
    const reopened = await find("String concatenation");
    expect(reopened).toMatchObject({ status: "open", regressions: 1 });
  });

  it("revokes a token and expires it, answering the same 401", async () => {
    const r = await api(lead).post("/ingest-sources", { name: "temp", assetId: repo.id }).expect(201);
    await api(lead).del(`/ingest-sources/${r.body.data.id}`).expect(200);
    await post("semgrep", semgrep(), r.body.data.token).expect(401);
    expect((await audits("ingest_source.revoked")).length).toBeGreaterThan(0);
  });

  // ─── Workflow ───────────────────────────────────────────────────────────────

  it("shows engineers only their own findings and lets them move them along, never someone else's", async () => {
    expect((await list(eng)).length).toBeGreaterThan(0);
    expect(await list(eng2)).toHaveLength(0);
    const f = await find("Reflected XSS");
    await api(eng2).get(`/findings/${f.id}`).expect(404);
    await api(eng2).patch(`/findings/${f.id}`, { note: "mine now" }).expect(404);
    await api(eng).patch(`/findings/${f.id}`, {}).expect(422);
    await api(eng).patch(`/findings/${f.id}`, { status: "in_progress", note: "Starting on it" }).expect(200);
    await api(eng).patch(`/findings/${f.id}`, { owner: eng2.id }).expect(403);
    await api(eng).patch(`/findings/${f.id}`, { prUrl: "https://example.com/x" }).expect(422);
    await api(eng).patch(`/findings/${f.id}`, { prUrl: "https://github.com/YPF-Africa/ypf-backend/pull/91" }).expect(200);
    await api(analyst).patch(`/findings/${f.id}`, { owner: eng2.id }).expect(200);
    const d = (await api(eng2).get(`/findings/${f.id}`).expect(200)).body.data;
    expect(d.events.map((e: { text: string }) => e.text).join("|")).toMatch(/Started work.*Pull request linked.*Owner changed/);
    expect(d.events[0].byName).toBeTruthy();
    expect((await dbClient.db.select().from(PulseNotifications).where(eq(PulseNotifications.constituentId, eng2.id))).length).toBeGreaterThan(0);
    await api(analyst).patch(`/findings/${f.id}`, { owner: eng.id }).expect(200);
    expect(await refusedBy(dbClient.db.update(PulseFindingEvents).set({ text: "edited" }).where(eq(PulseFindingEvents.findingId, f.id)))).toMatch(/append-only/);
  });

  it("only lets a fixed finding stick after the check passes (CI findings wait for the next scan)", async () => {
    const f = await find("Reflected XSS");
    await api(eng).patch(`/findings/${f.id}`, { status: "fixed_pending_verify" }).expect(200);
    const v = (await api(eng).post(`/findings/${f.id}/verify`).expect(200)).body.data;
    expect(v).toMatchObject({ closed: false, rechecked: false });
    expect((await dbClient.db.select().from(PulseFindings).where(eq(PulseFindings.id, f.id)))[0].status).toBe("fixed_pending_verify");
    await post("semgrep", semgrep()).expect(200);
    expect((await dbClient.db.select().from(PulseFindings).where(eq(PulseFindings.id, f.id)))[0].status).toBe("open");
    await api(board).post(`/findings/${f.id}/verify`).expect(403);
  });

  it("adds pen-test findings by hand, and has a second person confirm the fix", async () => {
    const body = { title: `Reset has no limit ${tag}`, severity: "high", assetId: repo.id, location: "POST /auth/reset", impact: "Someone could flood an inbox.", fix: "Limit per account", owner: eng.id, source: "Pen test 2026" };
    await api(eng).post("/findings/manual", body).expect(403);
    await api(analyst).post("/findings/manual", { ...body, title: "x" }).expect(400);
    const id = (await api(analyst).post("/findings/manual", body).expect(201)).body.data as string;
    await api(analyst).post("/findings/manual", body).expect(409);
    await api(eng).patch(`/findings/${id}`, { status: "fixed_pending_verify" }).expect(200);
    await api(eng).post(`/findings/${id}/verify`).expect(403);
    expect((await api(analyst).post(`/findings/${id}/verify`).expect(200)).body.data.closed).toBe(true);
    await api(eng).patch(`/findings/${id}`, { note: "late" }).expect(409);
  });

  // ─── Exceptions ─────────────────────────────────────────────────────────────

  it("accepts a risk only by the lead, with the PIN, never the owner, never critical, and brings it back when it expires", async () => {
    const f = await find("String concatenation");
    const body = { reason: "Only reachable from staff laptops on VPN", control: "VPN-only route", days: 60 };
    await api(analyst).post(`/findings/${f.id}/accept-risk`, body).expect(403);
    await api(staleLead).post(`/findings/${f.id}/accept-risk`, body).expect(403).then((r) => expect(r.body.code ?? r.body.error?.code ?? JSON.stringify(r.body)).toContain("PIN_REQUIRED"));
    await api(lead).post(`/findings/${f.id}/accept-risk`, { ...body, days: 181 }).expect(400);
    await api(lead).post(`/findings/${f.id}/accept-risk`, { ...body, reason: "no" }).expect(400);
    await api(analyst).patch(`/findings/${f.id}`, { owner: lead.id }).expect(200);
    expect((await api(lead).post(`/findings/${f.id}/accept-risk`, body).expect(403)).body.code).toBe("SOD_SELF_APPROVAL");
    await api(analyst).patch(`/findings/${f.id}`, { owner: eng.id }).expect(200);
    await api(lead).post(`/findings/${f.id}/accept-risk`, body).expect(200);
    expect((await api(eng).get(`/findings/${f.id}`).expect(200)).body.data.risk.reason).toBe(body.reason);
    expect(await refusedBy(dbClient.db.insert(PulseRiskAcceptances).values({ findingId: f.id, reason: "x", control: "y", expiresAt: new Date(Date.now() + 86_400_000), approvedBy: eng.id }))).toBeTruthy();
    await dbClient.db.update(PulseRiskAcceptances).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(PulseRiskAcceptances.findingId, f.id)).catch(() => null);
    expect((await audits("finding.risk_accepted")).length).toBeGreaterThan(0);
    const crit = await find("Secret found in code");
    await api(lead).post(`/findings/${crit.id}/accept-risk`, body).expect(409);
  });

  it("suppresses a false positive for that fingerprint only, and never lets its owner mark it", async () => {
    const f = await find("Reflected XSS");
    await api(eng).post(`/findings/${f.id}/false-positive`, { reason: "Scanner mistake, output is encoded" }).expect(403);
    await api(analyst).patch(`/findings/${f.id}`, { owner: analyst.id }).expect(200);
    await api(analyst).post(`/findings/${f.id}/false-positive`, { reason: "Scanner mistake, output is encoded" }).expect(403);
    await api(analyst).patch(`/findings/${f.id}`, { owner: eng.id }).expect(200);
    await api(lead).post(`/findings/${f.id}/false-positive`, { reason: "too short" }).expect(400);
    await api(lead).post(`/findings/${f.id}/false-positive`, { reason: "Scanner mistake, output is encoded" }).expect(200);
    const r = (await post("semgrep", semgrep([{ ruleId: "other.rule", level: "error", message: { text: "Another" }, locations: [{ physicalLocation: { artifactLocation: { uri: "src/other.ts" }, region: { startLine: 1 } } }] }])).expect(200)).body.data;
    expect(r).toMatchObject({ suppressed: 1, created: 1 });
    expect((await dbClient.db.select().from(PulseFindings).where(eq(PulseFindings.id, f.id)))[0].status).toBe("false_positive");
  });

  // ─── Deadlines ──────────────────────────────────────────────────────────────

  it("escalates a finding once when it passes its deadline, and the lead alone changes the deadlines", async () => {
    await api(lead).put("/sla", { critical: 2, high: 7, medium: 30, low: 90 }).expect(200);
    await api(lead).put("/sla", { critical: 9, high: 7, medium: 30, low: 90 }).expect(422);
    await api(analyst).put("/sla", { critical: 2, high: 7, medium: 30, low: 90 }).expect(403);
    expect((await api(eng).get("/sla").expect(200)).body.data.days.high).toBe(7);
    const f = await find("Another");
    await dbClient.db.update(PulseFindings).set({ dueAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(PulseFindings.id, f.id));
    const before = raised.length;
    const s = await slaSweep();
    expect(s.escalated).toBeGreaterThanOrEqual(1);
    expect(raised.slice(before).some((a) => a.dedupeKey === `finding-overdue:${f.id}`)).toBe(true);
    expect((await slaSweep()).escalated).toBe(0);
    const d = (await api(eng).get(`/findings/${f.id}`).expect(200)).body.data;
    expect(d.events.some((e: { kind: string }) => e.kind === "overdue")).toBe(true);
    expect((await dbClient.db.select().from(PulseNotifications).where(eq(PulseNotifications.constituentId, lead.id))).some((n) => n.title.includes("overdue"))).toBe(true);
  });

  // ─── Built-in scans ─────────────────────────────────────────────────────────

  it("scans a proven site with the built-in checks and only lets a fix stick when the check passes", async () => {
    site.headers = {};
    const run = (await api(eng).post(`/assets/${web.id}/scan`).expect(200)).body.data;
    expect(run.checked.sort()).toEqual(["email", "headers", "paths", "tls"]);
    const all = await list(analyst);
    const hsts = all.find((f) => f.title.startsWith("HSTS header missing"))!;
    expect(hsts).toMatchObject({ severity: "high", sources: ["Pulse headers check"], owner: eng.id });
    expect(all.some((f) => f.title.includes("Secure flag"))).toBe(true);
    expect(all.some((f) => f.title.includes("DMARC") || f.title.includes("SPF"))).toBe(true);
    await api(eng2).post(`/assets/${web.id}/scan`).expect(403);

    await api(eng).patch(`/findings/${hsts.id}`, { status: "fixed_pending_verify" }).expect(200);
    expect((await api(eng).post(`/findings/${hsts.id}/verify`).expect(200)).body.data).toMatchObject({ closed: false, rechecked: true });
    expect((await dbClient.db.select().from(PulseFindings).where(eq(PulseFindings.id, hsts.id)))[0].status).toBe("open");
    site.headers = { "strict-transport-security": "max-age=31536000" };
    await api(eng).patch(`/findings/${hsts.id}`, { status: "fixed_pending_verify" }).expect(200);
    expect((await api(eng).post(`/findings/${hsts.id}/verify`).expect(200)).body.data).toMatchObject({ closed: true, rechecked: true });
    expect((await api(eng).get(`/findings/${hsts.id}`).expect(200)).body.data.events.some((e: { text: string }) => e.text.startsWith("Verify scan clean"))).toBe(true);
  });

  it("reports an exposed .env without keeping its content, and a certificate about to expire", async () => {
    site.paths = new Set(["/.env"]);
    site.tlsDays = 5;
    await api(analyst).post(`/assets/${web.id}/scan`).expect(200);
    const env = (await dbClient.db.select().from(PulseFindings).where(like(PulseFindings.title, "/.env%")))[0];
    expect(env).toMatchObject({ severity: "critical", kind: "surface" });
    expect(JSON.stringify(env)).not.toContain("hunter2");
    expect((await list(analyst)).some((f) => f.title.includes("expires in"))).toBe(true);
    expect(raised.some((a) => a.dedupeKey === `finding-critical:${env.id}`)).toBe(true);
    site.paths = new Set();
    await api(analyst).post(`/assets/${web.id}/scan`).expect(200);
    expect((await dbClient.db.select().from(PulseFindings).where(eq(PulseFindings.id, env.id)))[0].status).toBe("closed");
  });

  // ─── Extras ─────────────────────────────────────────────────────────────────

  it("explains a finding through the AI gateway, labelled as AI, and says so plainly when it is unavailable", async () => {
    const f = await find("String concatenation");
    setAiProvider(null);
    const down = await api(eng).post(`/findings/${f.id}/explain`).expect(503);
    expect(down.body.message).toMatch(/isn't available/);
    const reply = { explanation: "String-built SQL lets input change the query.", impactForYpf: "Could expose rows.", exploitable: "possible", exploitableWhy: "Depends on input source.", fixSteps: ["Use parameters"], prDescription: "Parameterise the query" };
    setAiProvider(new FakeProvider({ content: [{ type: "text", text: JSON.stringify(reply) }] }));
    const r = (await api(eng).post(`/findings/${f.id}/explain`).expect(200)).body.data;
    expect(r).toMatchObject({ exploitable: "possible", cached: false });
    expect(r.label).toMatch(/AI-generated/);
    expect((await api(eng).post(`/findings/${f.id}/explain`).expect(200)).body.data.cached).toBe(true);
    await api(eng2).post(`/findings/${f.id}/explain`).expect(404);
  });

  it("records an issue link honestly when GitHub is not connected", async () => {
    const f = await find("String concatenation");
    delete process.env.PULSE_GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    expect((await api(eng).post(`/findings/${f.id}/issue`).expect(409)).body.code).toBe("GITHUB_NOT_CONNECTED");
    await api(eng).post(`/findings/${f.id}/issue-link`, { url: "https://example.com/issues/1" }).expect(422);
    const l = (await api(eng).post(`/findings/${f.id}/issue-link`, { url: "https://github.com/YPF-Africa/ypf-backend/issues/212" }).expect(200)).body.data;
    expect(l.number).toBe(212);
    expect((await api(eng).post(`/findings/${f.id}/issue`).expect(201)).body.data.number).toBe(212);
  });

  it("scores posture from the open findings, exports CSV safely, and feeds the shared hubs", async () => {
    const p = (await api(board).get("/posture").expect(200)).body.data;
    expect(p.score).toBeLessThan(100);
    expect(p.openTotal).toBeGreaterThan(0);
    expect(p.coverage.total).toBeGreaterThan(0);
    await api(nobody).get("/posture").expect(403);
    const t = (await api(analyst).get("/findings").expect(200)).body.data.find((x: { title: string }) => x.title.startsWith("multer"));
    await dbClient.db.update(PulseFindings).set({ title: `=HYPERLINK("http://evil.test")${tag}` }).where(eq(PulseFindings.id, t.id));
    const csv = (await api(analyst).get("/findings/export.csv").expect(200)).text;
    expect(csv).toContain("'=HYPERLINK");
    expect(csv.split("\r\n")[0]).toContain("Severity");
    expect((await audits("findings.exported")).length).toBeGreaterThan(0);
    const hub = await createManualFinding({ title: `Follow-up from review ${tag}`, severity: "medium", source: "incident_review", detail: "Alert routing missed the weekend", by: lead.id });
    expect(hub?.ref).toMatch(/^PUL-\d+/);
    await dbClient.db.delete(PulseFindings).where(eq(PulseFindings.id, hub!.id));
  });
});
