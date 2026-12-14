/**
 * YPF Pulse respond: incidents (lifecycle, rules, timeline, tasks, playbooks, comms, review, game day), tasks and notifications,
 * audit, search, the assistant, posture and the board summary, and outside (responsible-disclosure) reports.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { moduleAuditEvents, setAiProvider } from "@/modules/core/public";
import { FakeProvider } from "@/modules/core/ai/providers/fake";
import { AuthSessions, RoleAssignments } from "@/modules/core/db/schema";
import { Constituents } from "@/db/schema/core";
import { PulseRoles } from "@/modules/pulse/policies";
import { PulseBoardSummaries, PulseDisclosures, PulseIncidentEvents, PulseIncidents, PulseNotifications } from "@/modules/pulse/db/schema";
import { registerStatusSink } from "@/modules/pulse/services/statusHub";
import { registerPostureSource } from "@/modules/pulse/services/postureHub";
import { sendWeeklyDigest } from "@/modules/pulse/services/respond/digest";
import { notifyPerson } from "@/modules/pulse/services/respond/notify";
import { makeKit, refusedBy, type TestPerson } from "../pulseHelpers";

const { tag, made, person, api, pub } = makeKit("presp", "Resp");
const audit = async (action: string) => (await moduleAuditEvents("pulse", 500)).filter((e) => e.action === action);
const text = (t: string) => [{ type: "text" as const, text: t }];

describe("YPF Pulse respond", () => {
  let lead: TestPerson, analyst: TestPerson, engineer: TestPerson, responder: TestPerson, board: TestPerson, nobody: TestPerson;
  const incidentIds: string[] = [];
  const open = async (p: TestPerson, body: object = {}) => {
    const r = await api(p).post("/incidents", { title: `Test incident ${tag}`, severity: "sev2", ...body });
    if (r.status === 201) incidentIds.push(r.body.data.id);
    return r;
  };

  beforeAll(async () => {
    [lead, analyst, engineer, responder, board, nobody] = await Promise.all([
      person("lead", { grant: [PulseRoles.LEAD] }), person("analyst", { grant: [PulseRoles.ANALYST] }), person("eng", { grant: [PulseRoles.ENGINEER] }),
      person("resp", { grant: [PulseRoles.RESPONDER] }), person("board", { grant: [PulseRoles.BOARD_VIEWER] }), person("nobody"),
    ]);
  });
  afterAll(async () => {
    setAiProvider(null);
    await dbClient.db.execute(sql`alter table pulse.board_summaries disable trigger board_summaries_immutable`);
    await dbClient.db.delete(PulseBoardSummaries).where(inArray(PulseBoardSummaries.publishedBy, made));
    await dbClient.db.execute(sql`alter table pulse.board_summaries enable trigger board_summaries_immutable`);
    await dbClient.db.delete(PulseDisclosures).where(sql`${PulseDisclosures.subject} like ${`%${tag}%`}`);
    await dbClient.db.delete(PulseIncidents).where(inArray(PulseIncidents.id, incidentIds));
    await dbClient.db.delete(PulseNotifications).where(inArray(PulseNotifications.constituentId, made));
    await dbClient.db.delete(RoleAssignments).where(inArray(RoleAssignments.constituentId, made));
  });

  // ─── Permissions and rules ──────────────────────────────────────────────────

  it("keeps incidents to the people who run them, and shows an engineer only the incidents they are part of", async () => {
    await api(board).get("/incidents").expect(403);
    await api(nobody).get("/incidents").expect(403);
    await api(engineer).post("/incidents", { title: "Engineers can't open", severity: "sev3" }).expect(403);
    await api(analyst).post("/incidents", { title: "No", severity: "sev3" }).expect(400);
    await api(analyst).post("/incidents", { title: "Analyst opens a sev1", severity: "sev1" }).expect(403);
    await api(analyst).post("/incidents", { title: "A commander who is not on the team", severity: "sev3", commanderId: nobody.id }).expect(422);
    const a = await open(analyst, { commanderId: analyst.id });
    expect(a.status).toBe(201);
    const list = (await api(engineer).get("/incidents").expect(200)).body.data;
    expect(list.map((i: { id: string }) => i.id)).not.toContain(a.body.data.id);
    await api(engineer).get(`/incidents/${a.body.data.id}`).expect(404);
    await api(analyst).post(`/incidents/${a.body.data.id}/tasks`, { title: "Look at the sign-in logs", ownerId: engineer.id }).expect(201);
    expect((await api(engineer).get("/incidents").expect(200)).body.data.map((i: { id: string }) => i.id)).toContain(a.body.data.id);
    expect((await audit("incident.opened")).length).toBeGreaterThan(0);
    await open(responder, { title: "Responder opens a sev1", severity: "sev1" }).then((r) => expect(r.status).toBe(201));
  });

  it("moves through the stages in order, needs a reason to go back, and closes a Sev 2 only after its review is published", async () => {
    const id = (await open(analyst, { commanderId: analyst.id, services: ["People"], startedAt: new Date(Date.now() - 3_600_000).toISOString() })).body.data.id;
    await api(analyst).post(`/incidents/${id}/status`, { to: "contain" }).expect(200);
    const d1 = (await api(analyst).get(`/incidents/${id}`)).body.data;
    expect(d1.status).toBe("contain");
    expect(d1.triagedAt && d1.containedAt).toBeTruthy();
    await api(analyst).post(`/incidents/${id}/status`, { to: "triage" }).expect(422);
    await api(analyst).post(`/incidents/${id}/status`, { to: "triage", note: "More accounts are affected" }).expect(200);
    await api(analyst).post(`/incidents/${id}/status`, { to: "recover" }).expect(200);
    await api(analyst).post(`/incidents/${id}/status`, { to: "closed" }).expect(409).then((r) => expect(r.body.code).toBe("REVIEW_REQUIRED"));
    await api(engineer).post(`/incidents/${id}/status`, { to: "review" }).expect(403);

    // Review: draft by GTAI (nothing saved), edit, save, publish; follow-ups become tasks.
    const fake = new FakeProvider();
    setAiProvider(fake);
    fake.enqueue({ content: text(JSON.stringify({ whatHappened: "Sign-ins from an unknown device were found and the account was locked.", impact: "One account for a short time.", wentWell: "The alert fired quickly.", toChange: "Check new devices earlier.", followUps: [{ title: "Add a new-device alert", kind: "task" }] })) });
    const draft = (await api(analyst).post(`/incidents/${id}/review/draft`).expect(200)).body.data;
    expect(draft.followUps[0].title).toBe("Add a new-device alert");
    expect(fake.requests[0].system).toMatch(/blameless/i);
    expect((await api(analyst).get(`/incidents/${id}`)).body.data.review).toBeNull();
    await api(analyst).post(`/incidents/${id}/review/publish`).expect(409);
    await api(analyst).put(`/incidents/${id}/review`, { ...draft, aiDrafted: true, followUps: [...draft.followUps, { title: "Raise a finding for the weak reset flow", kind: "finding" }] }).expect(200);
    await api(analyst).post(`/incidents/${id}/review/publish`).expect(200);
    const d2 = (await api(analyst).get(`/incidents/${id}`)).body.data;
    expect(d2.review.publishedAt).toBeTruthy();
    expect(d2.status).toBe("review");
    // The task follow-up becomes a task; the finding follow-up becomes a real finding in the exposure area.
    expect(d2.taskList.filter((t: { source: string }) => t.source === "review")).toHaveLength(1);
    expect(d2.review.followUps.map((f: { createdRef: string }) => f.createdRef)).toEqual(["task", expect.stringMatching(/^PUL-/)]);
    await api(analyst).put(`/incidents/${id}/review`, draft).expect(409);
    expect(await refusedBy(dbClient.db.execute(sql`update pulse.incident_reviews set impact = 'x' where incident_id = ${id}`))).toMatch(/published record/);
    await api(analyst).post(`/incidents/${id}/status`, { to: "closed", note: "Done" }).expect(200);
    await api(analyst).post(`/incidents/${id}/notes`, { text: "A late note" }).expect(201);
    await api(analyst).post(`/incidents/${id}/tasks`, { title: "Too late for this" }).expect(409);
    await api(analyst).post(`/incidents/${id}/status`, { to: "review", note: "Reopen" }).expect(403);
    await api(lead).post(`/incidents/${id}/status`, { to: "review" }).expect(422);
    await api(lead).post(`/incidents/${id}/status`, { to: "review", note: "New evidence" }).expect(200);
    expect((await audit("incident.closed")).length).toBeGreaterThan(0);
  });

  it("keeps the timeline append-only and exports the incident", async () => {
    const id = (await open(lead, { title: `Export me ${tag}` })).body.data.id;
    await api(lead).post(`/incidents/${id}/notes`, { text: "Saw the problem at 09:14" }).expect(201);
    await api(lead).post(`/incidents/${id}/links`, { kind: "alert", refId: "al-1", label: "Repeated sign-in failures", href: "/alerts/al-1", alertKind: "account" }).expect(201);
    await api(lead).post(`/incidents/${id}/links`, { kind: "alert", refId: "al-1", label: "Again" }).expect(409);
    await api(lead).post(`/incidents/${id}/links`, { kind: "alert", refId: "al-2", label: "Outside link", href: "//evil.example" }).expect(400);
    const d = (await api(lead).get(`/incidents/${id}`)).body.data;
    expect(d.events.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(["opened", "note", "link"]));
    const ev = await dbClient.db.select().from(PulseIncidentEvents).where(eq(PulseIncidentEvents.incidentId, id));
    expect(await refusedBy(dbClient.db.update(PulseIncidentEvents).set({ text: "edited" }).where(eq(PulseIncidentEvents.id, ev[0].id)))).toMatch(/append-only/);
    // A person being removed blanks the actor on their entries; the timeline itself stays.
    const ghost = await person("ghost", { grant: [PulseRoles.ANALYST] });
    await api(ghost).post(`/incidents/${id}/notes`, { text: "Noted by someone who later left" }).expect(201);
    await dbClient.db.delete(RoleAssignments).where(eq(RoleAssignments.constituentId, ghost.id));
    await dbClient.db.delete(AuthSessions).where(eq(AuthSessions.constituentId, ghost.id));
    await dbClient.db.delete(Constituents).where(eq(Constituents.id, ghost.id));
    const after = (await api(lead).get(`/incidents/${id}`)).body.data.events.find((e: { text: string }) => e.text.includes("who later left"));
    expect(after.by).toBe("Pulse");
    const md = (await api(lead).get(`/incidents/${id}/export`).expect(200)).body.data;
    expect(md.filename).toMatch(/^INC-\d{4}\.md$/);
    expect(md.markdown).toContain("Saw the problem at 09:14");
  });

  it("runs a playbook as tasks, audits each step done, and lets an owner tick only their own", async () => {
    const id = (await open(lead, { title: `Account takeover ${tag}`, category: "security", links: [{ kind: "alert", refId: "al-9", label: "Impossible travel", alertKind: "account" }] })).body.data.id;
    const pbs = (await api(lead).get("/playbooks").expect(200)).body.data;
    expect(pbs.map((p: { key: string }) => p.key)).toEqual(expect.arrayContaining(["account-takeover", "leaked-secret", "data-exposure", "ransomware", "lost-device", "malicious-insider"]));
    const n = (await api(lead).post(`/incidents/${id}/playbooks`, { key: "account-takeover" }).expect(201)).body.data.steps;
    await api(lead).post(`/incidents/${id}/playbooks`, { key: "account-takeover" }).expect(409);
    await api(lead).post(`/incidents/${id}/playbooks`, { key: "nope" }).expect(404);
    const d = (await api(lead).get(`/incidents/${id}`)).body.data;
    expect(d.taskList).toHaveLength(n);
    expect(d.taskList.some((t: { needsPin: boolean }) => t.needsPin)).toBe(true);
    const task = d.taskList[0];
    await api(lead).patch(`/incidents/${id}/tasks/${task.id}`, { ownerId: engineer.id }).expect(200);
    await api(engineer).patch(`/incidents/${id}/tasks/${task.id}`, { ownerId: lead.id }).expect(403);
    await api(engineer).patch(`/incidents/${id}/tasks/${task.id}`, { done: true }).expect(200);
    await api(engineer).patch(`/incidents/${id}/tasks/${d.taskList[1].id}`, { done: true }).expect(403);
    await api(lead).patch(`/incidents/${id}/tasks/${task.id}`, { ownerId: nobody.id }).expect(422);
    expect((await audit("incident.task_done")).some((e) => e.actorId === engineer.id)).toBe(true);
    await api(engineer).post(`/incidents/${id}/notes`, { text: "Locked the account" }).expect(201);
    const step = { text: "Check the thing", owner: "anyone", needsPin: false };
    await api(analyst).put("/playbooks/test-guide", { title: "Test guide", steps: [step] }).expect(200);
    await api(engineer).put("/playbooks/test-guide", { title: "Test guide", steps: [step] }).expect(403);
    await api(analyst).put("/playbooks/test-guide", { title: "Test guide", steps: [] }).expect(400);
  });

  it("posts incident updates to the status page through the run area's contract, and never from a game day", async () => {
    const id = (await open(lead, { title: `Outage ${tag}`, category: "outage", services: ["UMS"] })).body.data.id;
    await api(lead).post(`/incidents/${id}/comms`, { state: "investigating", body: "Sign-in is failing on postgres at 10.0.0.4:5432", post: true }).expect(422);
    // The run area's own sink registers when its jobs start; here a stand-in with the same contract records what was posted.
    const sent: { incident: string; body: string }[] = [];
    registerStatusSink(async (i) => { sent.push({ incident: i.incidentId, body: i.body }); return { id: `post-${i.incidentId}`, href: "/status" }; });
    const posts = async (incident: string) => sent.filter((x) => x.incident === incident).length;
    const first = (await api(lead).post(`/incidents/${id}/comms`, { state: "investigating", body: "Some people can't sign in. We're looking into it.", post: true }).expect(201)).body.data;
    expect(first.posted).toBe(true);
    await api(analyst).post(`/incidents/${id}/comms`, { state: "monitoring", body: "A fix is in and we're watching it.", post: true }).expect(201).then((r) => expect(r.body.data.posted).toBe(true));
    expect(await posts(id)).toBe(2);
    const inc = (await api(lead).get(`/incidents/${id}`)).body.data;
    expect(inc.links.some((l: { kind: string }) => l.kind === "status_post")).toBe(true);
    expect(inc.events.filter((e: { kind: string }) => e.kind === "comms")).toHaveLength(2);
    await api(lead).post(`/incidents/${id}/comms`, { state: "monitoring", body: "Staff note only, not for the public page.", post: false }).expect(201).then((r) => expect(r.body.data.posted).toBe(false));
    await api(engineer).post(`/incidents/${id}/comms`, { state: "resolved", body: "All good now, thanks for waiting.", post: true }).expect(403);

    const drill = (await api(lead).post("/incidents/game-day", { playbook: "service-outage" }).expect(201)).body.data.id;
    incidentIds.push(drill);
    const dd = (await api(lead).get(`/incidents/${drill}`)).body.data;
    expect(dd.drill).toBe(true);
    expect(dd.taskList.length).toBeGreaterThan(0);
    await api(lead).post(`/incidents/${drill}/comms`, { state: "investigating", body: "Practice: nothing is really wrong.", post: true }).expect(201).then((r) => expect(r.body.data.posted).toBe(false));
    expect(await posts(drill)).toBe(0);
    const notes = await dbClient.db.select().from(PulseNotifications).where(and(inArray(PulseNotifications.constituentId, made), sql`${PulseNotifications.title} ilike '%game day%'`));
    expect(notes).toHaveLength(0);
  });

  // ─── Inbox, audit, search, assistant ───────────────────────────────────────

  it("serves tasks and notifications, keeps them per person, and honours 'tell me when'", async () => {
    await api(lead).get("/tasks").expect(200).then((r) => expect(r.body.data.some((t: { kind: string }) => t.kind === "INCIDENT")).toBe(true));
    await api(nobody).get("/notifications").expect(200);
    expect(await notifyPerson(engineer.id, { title: "Credit is low", href: "/credits", tone: "warn", dedupeKey: `low-${tag}` })).toBe(true);
    expect(await notifyPerson(engineer.id, { title: "Credit is low", href: "https://evil.example", dedupeKey: `low-${tag}` })).toBe(false);
    const mine = (await api(engineer).get("/notifications").expect(200)).body.data;
    const low = mine.find((n: { title: string }) => n.title === "Credit is low");
    expect(low).toMatchObject({ read: false, href: "/credits", tone: "warn" });
    expect((await api(analyst).get("/notifications")).body.data.some((n: { title: string }) => n.title === "Credit is low")).toBe(false);
    await api(engineer).post("/notifications/read", { ids: [low.id] }).expect(200);
    expect((await api(engineer).get("/notifications")).body.data.find((n: { id: string }) => n.id === low.id).read).toBe(true);
    await api(engineer).put("/notify-prefs", { alerts: { inApp: false } }).expect(200);
    expect((await api(engineer).get("/notifications")).body.data.some((n: { id: string }) => n.id === low.id)).toBe(false);
    await api(engineer).put("/notify-prefs", { unknown_kind: { inApp: false } }).expect(400);
  });

  it("shows the audit trail to those who may read it, searches only what a person may see, and sends one digest a week", async () => {
    await api(engineer).get("/audit").expect(403);
    const a = (await api(analyst).get("/audit").expect(200)).body.data;
    expect(a.intact).toBe(true);
    expect(a.events.map((e: { action: string }) => e.action)).toContain("pulse.incident.opened");
    const s1 = (await api(analyst).get("/search").query({ q: "Export me" }).expect(200)).body.data;
    expect(s1.some((h: { kind: string; title: string }) => h.kind === "incident" && h.title.includes("Export me"))).toBe(true);
    expect((await api(engineer).get("/search").query({ q: "Export me" }).expect(200)).body.data.some((h: { kind: string }) => h.kind === "incident")).toBe(false);
    expect((await api(analyst).get("/search").query({ q: "x" }).expect(200)).body.data).toEqual([]);
    await api(board).get("/search").query({ q: "Export" }).expect(403);
    const first = await sendWeeklyDigest();
    expect(first.sent).toBeGreaterThanOrEqual(4);
    expect((await sendWeeklyDigest()).sent).toBe(0);
    expect((await api(lead).get("/notifications")).body.data.some((n: { title: string }) => n.title.startsWith("Your week in Pulse"))).toBe(true);
  });

  it("answers GTAI from tools, refuses to change anything, and says plainly when AI is off", async () => {
    await api(board).post("/gtai/ask", { question: "What is open?" }).expect(403);
    const none = new FakeProvider();
    setAiProvider(none);
    const blocked = (await api(lead).post("/gtai/ask", { question: "Please block the IP 10.2.3.4 right now" }).expect(200)).body.data;
    expect(blocked.text).toMatch(/can't change anything/);
    expect(none.requests).toHaveLength(0);
    expect((await audit("gtai.request_blocked")).length).toBeGreaterThan(0);
    const fake = new FakeProvider();
    setAiProvider(fake);
    fake.enqueue({ content: [{ type: "tool_use", id: "t1", name: "incidents", input: { which: "open" } }] }, { content: text("There are open incidents; the screen lists them.") });
    const a = (await api(lead).post("/gtai/ask", { question: "What incidents are open?" }).expect(200)).body.data;
    expect(a.text).toMatch(/open incidents/);
    expect(a.links).toEqual(expect.arrayContaining([{ label: "Incidents", href: "/incidents" }]));
    setAiProvider(null);
    const off = await api(lead).post("/gtai/ask", { question: "What is open?" }).expect(503);
    expect(off.body.code).toBe("AI_UNAVAILABLE");
  });

  // ─── Posture and the board summary ─────────────────────────────────────────

  it("labels every posture fact with its source and says when a source can't be read", async () => {
    // Stand-ins for the exposure and run areas' sources (same keys, so theirs are replaced for this test).
    registerPostureSource("exposure", { area: "Test", label: "Test scans", facts: async () => [{ key: "open_critical", label: "Critical weaknesses", value: 2, status: "bad" }, { key: "open_high", label: "High weaknesses", value: 1, status: "warn" }] });
    registerPostureSource("run", { area: "Test", label: "Test checks", facts: async () => [{ key: "uptime_30d", label: "Uptime", value: 99.9, unit: "%", status: "good" }] });
    registerPostureSource("test-broken", { area: "Test", label: "Broken source", facts: async () => { throw new Error("boom"); } });
    await api(board).get("/posture/facts").expect(403);
    const p = (await api(engineer).get("/posture/facts").expect(200)).body.data;
    expect(p.facts.find((f: { key: string }) => f.key === "open_critical").source).toBe("Test scans");
    expect(p.facts.some((f: { source: string }) => f.source === "Incidents")).toBe(true);
    expect(p.sources.find((s: { key: string }) => s.key === "test-broken")).toMatchObject({ connected: false, error: expect.any(String) });
  });

  it("drafts the board summary from real numbers, lets only the lead publish it once, and shows the board only what is published", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const cur = (await api(analyst).get("/summaries").expect(200)).body.data.current;
    expect(cur.draft).toBe(true);
    expect(cur.metrics.criticalOpen).toBe(2);
    expect(cur.metrics.devices).toBe("Not measured");
    expect(cur.riskLevel).toBe("High");
    expect(cur.text).toMatch(/2 critical and 1 high-risk/);
    expect(cur.notMeasured).toContain("Devices passing checks");
    expect((await api(board).get("/summaries").expect(200)).body.data.current).toBeNull();
    // AI wording that adds a number is dropped; honest wording is kept.
    const fake = new FakeProvider();
    setAiProvider(fake);
    fake.enqueue({ content: text(JSON.stringify({ text: "We had 2 critical weaknesses and 41 attacks this month, and we want the board to know about it. ".repeat(2) })) });
    const bad = (await api(analyst).post(`/summaries/${month}/draft`, { useAi: true }).expect(200)).body.data;
    expect(bad.aiNote).toMatch(/isn't in the data/);
    expect(bad.aiDrafted).toBe(false);
    fake.enqueue({ content: text(JSON.stringify({ text: "Two things matter this month. 2 critical and 1 high-risk weaknesses are open, so our risk level is High. Nothing else was measured, and we say so plainly here." })) });
    const good = (await api(analyst).post(`/summaries/${month}/draft`, { useAi: true }).expect(200)).body.data;
    expect(good.aiDrafted).toBe(true);
    setAiProvider(null);
    await api(analyst).post(`/summaries/${month}/draft`, { useAi: true }).expect(200).then((r) => expect(r.body.data.aiNote).toMatch(/isn't available/));
    await api(analyst).post(`/summaries/${month}/publish`, { text: good.text }).expect(403);
    await api(lead).post(`/summaries/${month}/publish`, { text: "Too short" }).expect(422);
    await api(lead).post("/summaries/2020-01/publish", { text: good.text.repeat(2) }).expect(422);
    const pubd = (await api(lead).post(`/summaries/${month}/publish`, { text: good.text }).expect(200)).body.data;
    expect(pubd.publishedAt).toBeTruthy();
    await api(lead).post(`/summaries/${month}/publish`, { text: good.text }).expect(409);
    await api(analyst).post(`/summaries/${month}/draft`, { useAi: false }).expect(409);
    expect(await refusedBy(dbClient.db.update(PulseBoardSummaries).set({ text: "changed" }).where(eq(PulseBoardSummaries.month, month)))).toMatch(/published record/);
    const seen = (await api(board).get("/summaries").expect(200)).body.data;
    expect(seen.current).toMatchObject({ month, riskLevel: "High", draft: false });
    expect((await audit("summary.published")).length).toBeGreaterThan(0);
  });

  // ─── Outside reports ───────────────────────────────────────────────────────

  it("takes a weakness report from anyone, stops floods, keeps no address, and lets an analyst decide", async () => {
    const subject = `Open redirect on the login page ${tag}`;
    await pub.post("/disclosure", { subject: "x", description: "too short" }).expect(400);
    const bot = await pub.post("/disclosure", { subject, description: "A long enough description of a bot report.", website: "http://spam.example" }).expect(201);
    expect(bot.body.data.reference).toBeNull();
    const r = await pub.post("/disclosure", { subject, description: "The next= parameter on the sign-in page sends people to any site.", affected: "ypfafrica.org/login", contact: "reporter@example.org" }).expect(201);
    expect(r.body.data.reference).toMatch(/^VD-\d{4}$/);
    expect(Object.keys(r.body.data)).toEqual(["reference"]);
    const row = (await dbClient.db.select().from(PulseDisclosures).where(eq(PulseDisclosures.subject, subject)))[0];
    expect(row.senderHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toMatch(/127\.0\.0\.1/);
    await pub.post("/disclosure", { subject: `${subject} two`, description: "A second long enough description here." }).expect(201);
    await pub.post("/disclosure", { subject: `${subject} three`, description: "A third long enough description here." }).expect(201);
    await pub.post("/disclosure", { subject: `${subject} four`, description: "A fourth long enough description here." }).expect(429);
    const txt = await pub.get("/security.txt").expect(200);
    expect(txt.headers["content-type"]).toMatch(/text\/plain/);
    expect(txt.text).toMatch(/^Contact: mailto:.+\nExpires: \d{4}-/);
    await api(engineer).get("/disclosures").expect(403);
    expect((await api(analyst).get("/disclosures").expect(200)).body.data.some((d: { id: string }) => d.id === row.id)).toBe(true);
    const made = (await api(analyst).patch(`/disclosures/${row.id}`, { action: "finding", note: "Confirmed" }).expect(200)).body.data;
    expect(made.status).toBe("finding");
    expect(made.findingRef).toMatch(/^PUL-/);
    await api(analyst).patch(`/disclosures/${row.id}`, { action: "dismiss" }).expect(409);
    expect((await audit("disclosure.finding")).length).toBeGreaterThan(0);
  });
});
