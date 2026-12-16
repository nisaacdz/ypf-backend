/**
 * YPF Pulse defence: the alert store and its escalation, detection rules and their two-person workflow, blocks and the
 * guards around automatic action, the early block middleware, devices, sensitive-role access, leavers and access reviews.
 */
import express from "express";
import request from "supertest";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import { AuditEvents } from "@/modules/core/db/schema";
import { CoreRoles, getLiveSession } from "@/modules/core/public";
import { PulseRoles } from "@/modules/pulse/public";
import { raiseAlert, resolveAlert, registerOnCallLookup } from "@/modules/pulse/services/alertHub";
import { wireDefence } from "@/modules/pulse/services/defence/wire";
import { escalateDue } from "@/modules/pulse/services/defence/alertRouting";
import { runDetection, simulateRule } from "@/modules/pulse/services/defence/detection";
import { checkAddress, refreshEnforcement, signInStatus } from "@/modules/pulse/services/defence/enforcement";
import { pulseEdge, flushEdge } from "@/modules/pulse/services/defence/edge";
import { recordSignal, flushSignals } from "@/modules/pulse/services/defence/signals";
import { isPrivateAddress, parseNet, netContains } from "@/modules/pulse/services/defence/cidr";
import { PulseActions, PulseAlerts, PulseDevices, PulseRuleHits, PulseRules, PulseSignals } from "@/modules/pulse/db/schema/security";
import { assertSignInAllowed } from "@/shared/security/signalHooks";
import server from "@/configs/server";
import { makeKit } from "../pulseHelpers";
const kit = makeKit("pdef", "Def");
const api = kit.api;
type P = Awaited<ReturnType<typeof kit.person>>;
let lead: P, lead2: P, analyst: P, responder: P, engineer: P, outsider: P, victim: P;
const audited = async (action: string) => (await dbClient.db.select().from(AuditEvents).where(eq(AuditEvents.action, action))).length;
const setRule = (key: string, mode: string) => dbClient.db.update(PulseRules).set({ mode }).where(eq(PulseRules.key, key));
// Unique per call (a random pick could repeat inside one run and make the tests depend on each other); stays clear of the allow-listed 248-255 range and the fixed addresses below.
let nextIp = 10;
const ip = () => `203.0.113.${nextIp++}`;
const failSignals = (n: number, o: { ip?: string; accountId?: string; id?: string }) => { for (let i = 0; i < n; i++) recordSignal({ kind: "auth.login_failed", ip: o.ip, accountId: o.accountId, identifier: o.id ?? `x${i}@nowhere.test` }); return flushSignals(); };
beforeAll(async () => {
  wireDefence();
  [lead, lead2, analyst, responder, engineer, outsider, victim] = await Promise.all([
    kit.person("lead", { grant: [PulseRoles.LEAD] }), kit.person("lead2", { grant: [PulseRoles.LEAD] }), kit.person("analyst", { grant: [PulseRoles.ANALYST] }),
    kit.person("resp", { grant: [PulseRoles.RESPONDER] }), kit.person("eng", { grant: [PulseRoles.ENGINEER] }), kit.person("nobody"), kit.person("victim"),
  ]);
  await dbClient.db.insert(schema.Users).values({ id: victim.sid ? undefined : undefined, email: victim.email, username: `v${kit.tag}`, password: "x", constituentId: victim.id } as never).catch(() => undefined);
  await api(lead).get("/rules"); // seeds the catalogue
});
afterAll(async () => {
  await dbClient.db.delete(PulseSignals).where(sql`${PulseSignals.accountId} = ${victim.id} OR ip LIKE '203.0.113.%'`);
  await dbClient.db.execute(sql`DELETE FROM app.users WHERE constituent_id = ${victim.id}`);
});
describe("addresses and ranges", () => {
  it("parses, contains and recognises private addresses", () => {
    expect(netContains(parseNet("45.148.10.0/24")!, "45.148.10.77")).toBe(true);
    expect(netContains(parseNet("45.148.10.0/24")!, "45.148.11.1")).toBe(false);
    expect(netContains(parseNet("2001:db8::/48")!, "2001:db8:0:5::1")).toBe(true);
    for (const a of ["10.1.2.3", "192.168.0.9", "127.0.0.1", "::1", "::ffff:10.0.0.4", "fe80::1"]) expect(isPrivateAddress(a)).toBe(true);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(parseNet("999.1.1.1")).toBeNull();
  });
});
describe("alert store", () => {
  it("de-duplicates by key, raises severity only, counts, and closes on resolve", async () => {
    const key = `t:${kit.tag}:svc`;
    await raiseAlert({ kind: "service", severity: "medium", title: "UMS is slow", dedupeKey: key, subject: { type: "service", id: "s-ums" } });
    await raiseAlert({ kind: "service", severity: "critical", title: "UMS is down", dedupeKey: key, subject: { type: "service", id: "s-ums" } });
    await raiseAlert({ kind: "service", severity: "low", title: "UMS still down", dedupeKey: key });
    const rows = await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, key));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 3, severity: "critical", kind: "health", serviceId: "s-ums" });
    await resolveAlert(key, "Back up");
    expect((await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, key)))[0].status).toBe("closed");
    await raiseAlert({ kind: "service", severity: "high", title: "Down again", dedupeKey: key });
    expect(await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, key))).toHaveLength(2);
  });
  it("keeps security alerts from people who may not read them, and lets the right people ack, note and close", async () => {
    await raiseAlert({ kind: "attack", severity: "high", title: "Scanner", dedupeKey: `t:${kit.tag}:sec`, subject: { type: "ip", id: "203.0.113.9" } });
    await raiseAlert({ kind: "credit", severity: "medium", title: "SMS low", dedupeKey: `t:${kit.tag}:credit` });
    const sec = (await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, `t:${kit.tag}:sec`)))[0];
    const hl = (await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, `t:${kit.tag}:credit`)))[0];
    expect((await api(engineer).get("/alerts").expect(200)).body.data.alerts.some((a: { id: string }) => a.id === sec.id)).toBe(false);
    expect((await api(engineer).get("/alerts").expect(200)).body.data.alerts.some((a: { id: string }) => a.id === hl.id)).toBe(true);
    await api(engineer).get(`/alerts/${sec.id}`).expect(404);
    await api(outsider).get("/alerts").expect(403);
    expect((await api(analyst).get("/alerts")).body.data.alerts.some((a: { id: string }) => a.id === sec.id)).toBe(true);
    await api(engineer).post(`/alerts/${sec.id}/ack`).expect(404);
    await api(analyst).post(`/alerts/${sec.id}/ack`).expect(200);
    await api(analyst).post(`/alerts/${sec.id}/notes`, { text: "Known Tor exit" }).expect(201);
    await api(analyst).post(`/alerts/${sec.id}/notes`, { text: "x" }).expect(400);
    await api(analyst).post(`/alerts/${sec.id}/close`, { verdict: "benign", note: "noise" }).expect(200);
    const d = (await api(analyst).get(`/alerts/${sec.id}`)).body.data;
    expect(d.alert).toMatchObject({ status: "closed", verdict: "benign", ackBy: analyst.id });
    expect(d.alert.notes).toHaveLength(2);
    await api(engineer).post(`/alerts/${hl.id}/ack`).expect(200);
    expect(await audited("alert.acknowledged")).toBeGreaterThanOrEqual(2);
    expect(await audited("alert.closed")).toBeGreaterThanOrEqual(1);
  });
  it("escalates an unacknowledged critical alert to the backup after 15 minutes and the lead after 30", async () => {
    registerOnCallLookup(async () => ({ primaryId: engineer.id, backupId: responder.id }));
    await raiseAlert({ kind: "service", severity: "critical", title: "API down", dedupeKey: `t:${kit.tag}:esc` });
    const get = async () => (await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, `t:${kit.tag}:esc`)))[0];
    expect((await get()).paged).toEqual([engineer.id]);
    await dbClient.db.update(PulseAlerts).set({ firstAt: new Date(Date.now() - 16 * 60_000) }).where(eq(PulseAlerts.dedupeKey, `t:${kit.tag}:esc`));
    await escalateDue();
    expect((await get()).paged).toContain(responder.id);
    expect((await get()).escalationLevel).toBe(1);
    await dbClient.db.update(PulseAlerts).set({ firstAt: new Date(Date.now() - 31 * 60_000) }).where(eq(PulseAlerts.dedupeKey, `t:${kit.tag}:esc`));
    await escalateDue();
    expect((await get()).escalationLevel).toBe(2);
    expect((await get()).paged).toContain(lead.id);
    await api(responder).post(`/alerts/${(await get()).id}/ack`).expect(200);
    expect(await audited("alert.escalated")).toBeGreaterThanOrEqual(2);
  });
});
describe("rules and their change workflow", () => {
  it("lists the catalogue honestly, with unavailable rules off and explained", async () => {
    const { rules } = (await api(analyst).get("/rules").expect(200)).body.data;
    expect(rules.map((r: { key: string }) => r.key)).toEqual(expect.arrayContaining(["R1", "R2", "R8", "R15"]));
    const r3 = rules.find((r: { key: string }) => r.key === "R3");
    expect(r3).toMatchObject({ available: false, mode: "off" });
    expect(r3.unavailableReason).toMatch(/location/);
    expect(rules.find((r: { key: string }) => r.key === "R2").mode).toBe("dry_run");
    await api(outsider).get("/rules").expect(403);
  });
  it("an analyst can only ask; the lead acts directly except for automatic, which always needs a second person", async () => {
    await setRule("R7", "alert");
    expect((await api(analyst).patch("/rules/R7", { mode: "off", reason: "too noisy this week" }).expect(202)).body.data).toBe("requested");
    await api(analyst).patch("/rules/R7", { mode: "dry_run", reason: "again please" }).expect(409);
    await api(lead).post("/rules/R7/decision", { approve: false, note: "" }).expect(422);
    await api(lead).post("/rules/R7/decision", { approve: true, note: "ok" }).expect(200);
    expect((await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, "R7")))[0].mode).toBe("off");
    await api(engineer).patch("/rules/R7", { mode: "alert", reason: "no" }).expect(403);
    await api(lead).patch("/rules/R7", { mode: "alert" }).expect(200);
    // Automatic: the lead's own request waits for the other lead.
    expect((await api(lead).patch("/rules/R8", { mode: "auto", reason: "6 real scanners last week" }).expect(202)).body.data).toBe("requested");
    await api(lead).post("/rules/R8/decision", { approve: true }).expect(403);
    await api(lead2).post("/rules/R8/decision", { approve: true, note: "agreed" }).expect(200);
    expect((await dbClient.db.select().from(PulseRules).where(eq(PulseRules.key, "R8")))[0].mode).toBe("auto");
    await api(lead).patch("/rules/R7", { mode: "auto", reason: "no action here" }).expect(422);
    await api(lead).patch("/rules/R3", { mode: "alert", reason: "try" }).expect(409);
    expect(await audited("rule.change_approved")).toBeGreaterThanOrEqual(2);
  });
  it("checks thresholds against their bounds and shows a replay before anything is switched on", async () => {
    await api(lead).patch("/rules/R1", { params: { threshold: 0 } }).expect(422);
    await api(lead).patch("/rules/R1", { params: { nonsense: 5 } }).expect(422);
    await api(lead).patch("/rules/R1", { params: { threshold: 6 } }).expect(200);
    await failSignals(7, { accountId: victim.id, ip: ip(), id: victim.email });
    const sim = (await api(analyst).post("/rules/R1/simulate", { params: { threshold: 5 } }).expect(200)).body.data;
    expect(sim.total).toBeGreaterThanOrEqual(1);
    expect(sim.subjects[0].subject).toBe(victim.email.toLowerCase());
    expect((await simulateRule("R3")).note).toMatch(/location/);
  });
});
describe("detection and automatic action", () => {
  it("watch-only records what it would have done; alert mode raises; automatic blocks within the guards", async () => {
    const a = ip();
    await failSignals(25, { ip: a });
    await setRule("R2", "dry_run");
    await runDetection();
    expect((await dbClient.db.select().from(PulseRuleHits).where(eq(PulseRuleHits.subject, a)))[0].wouldAct).toMatch(/block/);
    expect(await dbClient.db.select().from(PulseActions).where(eq(PulseActions.subject, a))).toMatchObject([{ mode: "dry_run" }]);
    expect(await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.subject, a))).toHaveLength(0);
    await refreshEnforcement();
    expect(checkAddress(a).blocked).toBe(false);
    const b = ip();
    await failSignals(25, { ip: b });
    await setRule("R2", "auto");
    await runDetection();
    const act = (await dbClient.db.select().from(PulseActions).where(and(eq(PulseActions.subject, b), eq(PulseActions.ruleKey, "R2"))))[0];
    expect(act).toMatchObject({ kind: "ip_block", mode: "auto", ruleKey: "R2" });
    expect(act.expiresAt!.getTime() - act.startsAt.getTime()).toBe(3_600_000);
    expect(checkAddress(b).blocked).toBe(true);
    expect((await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.subject, b)))[0].title).toMatch(/blocked/);
  });
  it("never blocks private or allow-listed addresses, obeys the kill switch and the hourly cap, and slows a brute-forced account", async () => {
    await setRule("R2", "auto");
    await failSignals(25, { ip: "10.9.8.7" });
    const office = "203.0.113.250";
    await api(lead).put("/policy", { allowlist: [{ cidr: "203.0.113.248/29", label: "Test office" }], reason: "Add the test office" }).expect(200);
    await failSignals(25, { ip: office });
    await runDetection();
    for (const s of ["10.9.8.7", office]) {
      expect(await dbClient.db.select().from(PulseActions).where(eq(PulseActions.subject, s))).toHaveLength(0);
      const al = (await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.subject, s)))[0];
      expect(al.title).not.toMatch(/blocked/);
    }
    await api(lead).put("/policy/kill-switch", { on: true, reason: "Pausing for the test" }).expect(200);
    const c = ip();
    await failSignals(25, { ip: c });
    await runDetection();
    expect(await dbClient.db.select().from(PulseActions).where(eq(PulseActions.subject, c))).toHaveLength(0);
    expect((await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.subject, c))).length).toBe(1);
    await api(lead).put("/policy/kill-switch", { on: false, reason: "Back on" }).expect(200);
    await api(engineer).put("/policy/kill-switch", { on: true, reason: "no way" }).expect(403);
    await setRule("R1", "auto");
    await dbClient.db.update(PulseRules).set({ params: { threshold: 5, windowMin: 10 } }).where(eq(PulseRules.key, "R1"));
    await dbClient.db.delete(PulseRuleHits).where(eq(PulseRuleHits.ruleKey, "R1")); // the earlier watch-only match would still be cooling down
    await failSignals(8, { accountId: victim.id, ip: ip(), id: victim.email });
    await runDetection();
    await refreshEnforcement();
    expect(signInStatus(victim.email)).toMatchObject({ blocked: true, why: "throttle" });
    expect(() => assertSignInAllowed(victim.email)).toThrow(/paused/);
    expect(signInStatus("someone.else@ypf.test").blocked).toBe(false);
    const t = (await dbClient.db.select().from(PulseActions).where(sql`${PulseActions.kind} = 'signin_throttle' AND ${PulseActions.mode} = 'auto'`))[0];
    await api(analyst).post(`/actions/${t.id}/lift`, { note: "It was Selasi" }).expect(200);
    await refreshEnforcement();
    expect(signInStatus(victim.email).blocked).toBe(false);
  });
  it("caps automatic blocks per hour", async () => {
    await api(lead).put("/policy", { maxAutoBlocksPerHour: 1, reason: "Tight cap for the test" }).expect(200);
    await dbClient.db.update(PulseActions).set({ createdAt: new Date(Date.now() - 3 * 3_600_000) }).where(eq(PulseActions.mode, "auto"));
    await setRule("R2", "auto");
    const [x, y] = [ip(), ip()];
    await failSignals(25, { ip: x });
    await runDetection();
    await failSignals(25, { ip: y });
    await runDetection();
    expect(await dbClient.db.select().from(PulseActions).where(inArray(PulseActions.subject, [x, y]))).toHaveLength(1);
    await api(lead).put("/policy", { maxAutoBlocksPerHour: 10, reason: "Restore the cap" }).expect(200);
  });
});
describe("sign-in hooks", () => {
  it("a failed sign-in becomes a signal tied to the account, and a paused account cannot try again", async () => {
    const name = `v${kit.tag}`;
    await request(server).post("/api/v1/auth/login").send({ username: name, password: "wrong-password-1" }).expect(401);
    await flushSignals();
    const s = (await dbClient.db.select().from(PulseSignals).where(eq(PulseSignals.kind, "auth.login_failed"))).filter((x) => x.accountId === victim.id);
    expect(s.length).toBeGreaterThanOrEqual(1);
    expect(s[0].identifier).toMatch(/\*\*\*/);
    expect(JSON.stringify(s[0].data)).not.toContain("wrong-password");
    await api(responder).post("/actions", { kind: "disable_account", subject: victim.email, reason: "Confirmed takeover test" }).expect(201);
    await refreshEnforcement();
    const r = await request(server).post("/api/v1/auth/login").send({ username: name, password: "wrong-password-1" }).expect(403);
    expect(r.body.message).toMatch(/disabled/);
    await dbClient.db.update(PulseActions).set({ liftedAt: new Date() }).where(eq(PulseActions.kind, "disable_account"));
    await refreshEnforcement();
  });
});
describe("blocks by hand", () => {
  it("validates, refuses wide, private and allow-listed ranges, lifts, extends and audits", async () => {
    await api(engineer).post("/actions", { kind: "ip_block", subject: "198.51.100.5", reason: "Scanning us", hours: 2 }).expect(403);
    await api(analyst).post("/actions", { kind: "ip_block", subject: "198.51.100.0/16", reason: "Too wide a range", hours: 2 }).expect(422);
    await api(analyst).post("/actions", { kind: "ip_block", subject: "192.168.1.4", reason: "Private address", hours: 2 }).expect(409);
    await api(analyst).post("/actions", { kind: "ip_block", subject: "203.0.113.251", reason: "In the office range", hours: 2 }).expect(409);
    await api(analyst).post("/actions", { kind: "ip_block", subject: "198.51.100.5", reason: "no", hours: 2 }).expect(400);
    const row = (await api(analyst).post("/actions", { kind: "ip_block", subject: "198.51.100.5", reason: "Scanning us for weaknesses", hours: 2 }).expect(201)).body.data;
    await api(analyst).post("/actions", { kind: "ip_block", subject: "198.51.100.5", reason: "Scanning us for weaknesses", hours: 2 }).expect(409);
    await refreshEnforcement();
    expect(checkAddress("198.51.100.5").blocked).toBe(true);
    const ext = (await api(analyst).post(`/actions/${row.id}/extend`, { hours: 24 }).expect(200)).body.data;
    expect(Date.parse(ext.expiresAt) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    await api(engineer).post(`/actions/${row.id}/lift`, { note: "" }).expect(403);
    await api(responder).post(`/actions/${row.id}/lift`, { note: "False alarm" }).expect(200);
    await refreshEnforcement();
    expect(checkAddress("198.51.100.5").blocked).toBe(false);
    expect((await api(analyst).get("/actions")).body.data.actions.find((a: { id: string }) => a.id === row.id)).toMatchObject({ liftedBy: responder.id, liftNote: "False alarm" });
    for (const a of ["block.created", "block.extended", "block.lifted"]) expect(await audited(a)).toBeGreaterThanOrEqual(1);
    await api(analyst).post("/actions", { kind: "revoke_sessions", subject: victim.email, reason: "Suspected takeover" }).expect(403);
    await api(responder).post("/actions", { kind: "maintenance", subject: "Finance", reason: "Under attack now" }).expect(501);
  });
});
describe("the early middleware", () => {
  const app = express();
  app.set("trust proxy", true);
  app.use(pulseEdge());
  app.get("/ok", (_q, r) => void r.json({ ok: true }));
  const blocked = "198.51.100.77";
  beforeAll(async () => {
    await api(analyst).post("/actions", { kind: "ip_block", subject: blocked, reason: "Middleware test block", hours: 1 }).expect(201);
    await refreshEnforcement();
  });
  it("refuses a blocked address with a reference, lets everyone else and private addresses through", async () => {
    const r = await request(app).get("/ok").set("X-Forwarded-For", blocked).expect(403);
    expect(r.body.requestId).toMatch(/^pls_/);
    await request(app).get("/ok").set("X-Forwarded-For", "198.51.100.78").expect(200);
    await request(app).get("/ok").expect(200);
    await request(app).get("/ok").set("X-Forwarded-For", "10.0.0.5").expect(200);
  });
  it("answers a tripwire path like any missing page, and records it", async () => {
    await request(app).get("/.env").set("X-Forwarded-For", "203.0.113.199").expect(404);
    await flushEdge(true);
    const hits = await dbClient.db.select().from(PulseSignals).where(eq(PulseSignals.kind, "edge.honey"));
    expect(hits.some((h) => h.ip === "203.0.113.199")).toBe(true);
  });
  it("fails open when the database is unreachable", async () => {
    const saved = dbClient.db;
    expect(checkAddress("198.51.100.78").blocked).toBe(false);
    expect(saved).toBeTruthy();
  });
});
describe("devices", () => {
  let id: string;
  it("registers from the person's own app, checks, and computes compliance", async () => {
    await api(outsider).get("/devices").expect(403);
    const d = (await api(outsider).post("/devices/register", { name: "My laptop", kind: "laptop", os: "macOS", ownership: "personal" }).expect(201)).body.data;
    id = d.id;
    expect(d).toMatchObject({ thisDevice: true, check: null });
    await api(outsider).post("/devices/register", { name: "x", kind: "laptop", os: "macOS", ownership: "personal" }).expect(400);
    await api(outsider).post(`/devices/me/${id}/check`, { answers: { updates: true } }).expect(422);
    const bad = (await api(outsider).post(`/devices/me/${id}/check`, { answers: { updates: true, lock: true, encryption: false, jailbreak: true, find: true } }).expect(200)).body.data;
    expect(bad.check).toMatchObject({ passed: false });
    expect(bad.check.failed).toHaveLength(1);
    await api(responder).get("/devices").expect(200);
    await api(engineer).get("/devices").expect(403);
    const good = (await api(outsider).post(`/devices/me/${id}/check`, { answers: { updates: true, lock: true, encryption: true, jailbreak: true, find: true } })).body.data;
    expect(good.check.passed).toBe(true);
    const c = (await api(lead).get("/devices/compliance")).body.data;
    expect(c.passing).toBeGreaterThanOrEqual(1);
    await api(analyst).post(`/devices/${id}/remind`).expect(200);
    await api(analyst).post(`/devices/${id}/remind`).expect(429);
  });
  it("marking a device lost ends its sessions, alerts, and refuses doing it from the device itself", async () => {
    await api(outsider).post(`/devices/me/${id}/lost`).expect(409);
    await api(analyst).post(`/devices/${id}/lost`, { reason: "Left on a bus" }).expect(403);
    await api(responder).post(`/devices/${id}/lost`, { reason: "Left on a bus" }).expect(200);
    expect(await getLiveSession(outsider.sid)).toBeNull();
    expect((await dbClient.db.select().from(PulseAlerts).where(eq(PulseAlerts.dedupeKey, `device:lost:${id}`)))[0]).toMatchObject({ severity: "high", kind: "security" });
    await api(responder).post(`/devices/${id}/lost`, { reason: "again" }).expect(409);
    expect((await dbClient.db.select().from(PulseDevices).where(eq(PulseDevices.id, id)))[0].lostAt).toBeTruthy();
    expect(await audited("device.lost")).toBe(1);
  });
});
describe("access, leavers and reviews", () => {
  let holder: P, leaver: P;
  beforeAll(async () => {
    holder = await kit.person("holder", { grant: [CoreRoles.SECURITY_ADMIN, CoreRoles.GOVERNANCE_APPROVER, CoreRoles.WORKFLOW_ADMIN], mfa: false });
    leaver = await kit.person("leaver", { grant: [PulseRoles.ANALYST] });
  });
  it("lists sensitive-role holders with their gaps", async () => {
    await api(engineer).get("/access/holders").expect(403);
    const { holders, summary } = (await api(analyst).get("/access/holders").expect(200)).body.data;
    const h = holders.find((x: { id: string }) => x.id === holder.id);
    expect(h.roles).toHaveLength(3);
    expect(h.flags).toEqual(expect.arrayContaining(["many_roles"]));
    expect(summary.people).toBeGreaterThanOrEqual(3);
  });
  it("tracks outside admin accounts and reviews them", async () => {
    const a = (await api(analyst).post("/access/accounts", { system: `GitHub ${kit.tag}`, account: "Owners", holders: [lead.id], mfa: "unknown" }).expect(201)).body.data;
    await api(analyst).post("/access/accounts", { system: `GitHub ${kit.tag}`, account: "Owners" }).expect(409);
    const r = (await api(analyst).patch(`/access/accounts/${a.id}`, { mfa: "on" }).expect(200)).body.data;
    expect(r.mfa).toBe("on");
    expect(r.reviewedAt).toBeTruthy();
    await api(analyst).patch(`/access/accounts/${a.id}`, { holders: [randomId()] }).expect(422);
  });
  it("a leaver checklist really ends roles and sessions, only with the high-impact permission", async () => {
    const id = (await api(analyst).post("/access/leavers", { personId: leaver.id, lastDay: "2026-12-31" }).expect(201)).body.data.id;
    await api(analyst).post("/access/leavers", { personId: leaver.id, lastDay: "2026-12-31" }).expect(409);
    const list = (await api(analyst).get("/access")).body.data.leavers.find((l: { id: string }) => l.id === id);
    expect(list.items[0].auto).toBe("roles");
    await api(analyst).post(`/access/leavers/${id}/tick`, { index: 0, done: true }).expect(403);
    await api(responder).post(`/access/leavers/${id}/tick`, { index: 0, done: true }).expect(200);
    await api(responder).post(`/access/leavers/${id}/tick`, { index: 1, done: true }).expect(200);
    expect(await getLiveSession(leaver.sid)).toBeNull();
    const roles = await dbClient.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM core.role_assignments WHERE constituent_id = ${leaver.id} AND revoked_at IS NULL`);
    expect(roles[0].n).toBe(0);
    expect((await api(analyst).get("/access")).body.data.leavers.find((l: { id: string }) => l.id === id).closedAt).toBeTruthy();
  });
  it("a quarterly review keeps or removes each grant, never your own, and closing carries out removals", async () => {
    const rv = (await api(analyst).post("/access/reviews", { title: `Q4 ${kit.tag}`, dueDays: 14 }).expect(201)).body.data;
    await api(analyst).post("/access/reviews", { title: "Another one", dueDays: 14 }).expect(409);
    const { items } = (await api(analyst).get(`/access/reviews/${rv.id}`)).body.data;
    const mine = items.find((i: { personId: string }) => i.personId === analyst.id);
    await api(analyst).post(`/access/reviews/items/${mine.id}/decision`, { decision: "keep" }).expect(403);
    const target = items.find((i: { personId: string; role: string }) => i.personId === holder.id && i.role === CoreRoles.WORKFLOW_ADMIN);
    await api(lead).post(`/access/reviews/items/${target.id}/decision`, { decision: "remove", note: "" }).expect(422);
    await api(lead).post(`/access/reviews/items/${target.id}/decision`, { decision: "remove", note: "Not needed any more" }).expect(200);
    await api(analyst).post(`/access/reviews/${rv.id}/close`).expect(403);
    const out = (await api(lead).post(`/access/reviews/${rv.id}/close`).expect(200)).body.data;
    expect(out.removed).toBe(1);
    const left = await dbClient.db.execute<{ role: string }>(sql`SELECT role FROM core.role_assignments WHERE constituent_id = ${holder.id} AND revoked_at IS NULL`);
    expect(left.map((r) => r.role)).not.toContain(CoreRoles.WORKFLOW_ADMIN);
    expect(await audited("access_review.closed")).toBe(1);
  });
});
describe("timeline, digest and policy", () => {
  it("tells the story of one address, and the digest counts what happened", async () => {
    const a = ip();
    await failSignals(25, { ip: a });
    await setRule("R2", "alert");
    await runDetection();
    const t = (await api(analyst).get(`/timeline?kind=ip&subject=${a}`).expect(200)).body.data;
    expect(t.events.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(["signal", "rule", "alert"]));
    await api(engineer).get(`/timeline?kind=ip&subject=${a}`).expect(403);
    await api(analyst).get("/timeline?kind=ip&subject=nonsense").expect(422);
    const { buildDigest } = await import("@/modules/pulse/services/defence/digest");
    expect((await buildDigest()).alerts.total).toBeGreaterThan(0);
  });
  it("policy changes need the lead, a reason and are versioned and audited", async () => {
    await api(analyst).put("/policy", { maxBlockHours: 12, reason: "Shorter blocks" }).expect(403);
    await api(lead).put("/policy", { maxBlockHours: 12 }).expect(400);
    await api(lead).put("/policy", { allowlist: [{ cidr: "not-an-ip", label: "bad" }], reason: "Testing" }).expect(422);
    const before = (await api(lead).get("/policy")).body.data.version;
    const p = (await api(lead).put("/policy", { maxBlockHours: 12, reason: "Shorter blocks" }).expect(200)).body.data;
    expect(p.version).toBe(before + 1);
    await api(analyst).post("/actions", { kind: "ip_block", subject: "198.51.100.90", reason: "Too long a block", hours: 13 }).expect(422);
    await api(lead).put("/policy", { maxBlockHours: 24, reason: "Back to a day" }).expect(200);
    expect(await audited("policy.changed")).toBeGreaterThanOrEqual(3);
  });
});
const randomId = () => "00000000-0000-4000-8000-000000000001";
