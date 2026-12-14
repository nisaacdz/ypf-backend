/**
 * Incidents: run a serious problem from start to finish.
 *
 *   GET    /pulse/incidents?status=open|closed|<stage>&q=      list (engineers see only incidents they command or have a task in)
 *   POST   /pulse/incidents                                    open (pulse.incidents.manage; Sev 1 only by the lead or an on-call responder)
 *   POST   /pulse/incidents/game-day  { playbook }             a harmless practice incident
 *   GET    /pulse/incidents/:id                                detail: timeline, links, tasks, review
 *   PATCH  /pulse/incidents/:id                                title, summary, severity, commander, services, personal data, start time
 *   POST   /pulse/incidents/:id/status  { to, note? }          detect → triage → contain → recover → review → closed
 *   POST   /pulse/incidents/:id/notes | /links | /tasks | /playbooks | /comms     timeline, links, tasks, playbook, updates (optionally to the status page)
 *   DELETE /pulse/incidents/:id/links/:linkId
 *   PATCH  /pulse/incidents/:id/tasks/:taskId                  done, owner, due
 *   PUT    /pulse/incidents/:id/review · POST /review/draft · POST /review/publish
 *   GET    /pulse/incidents/:id/export                         { filename, markdown }
 */
import { Router } from "express";
import { z } from "zod";
import { idempotent, requirePermission } from "@/modules/core/public";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { PulsePermissions } from "../../../policies";
import { requireTechnical } from "../../../services/respond/access";
import { postComms } from "../../../services/respond/incidents/comms";
import { incidentDetail, listIncidents, STAGES, type IncidentDetail } from "../../../services/respond/incidents/dto";
import { incidentMarkdown } from "../../../services/respond/incidents/export";
import { startGameDay } from "../../../services/respond/incidents/gameDay";
import { moveStatus, openIncident, updateIncident } from "../../../services/respond/incidents/lifecycle";
import { draftReview, publishReview, saveReview } from "../../../services/respond/incidents/review";
import { addTask, attachPlaybook, updateTask } from "../../../services/respond/incidents/tasks";
import { addLink, addNote, removeLink } from "../../../services/respond/incidents/timeline";
import { ok, wrap } from "../../util";
import { callerFor, IdParams, requireAal2, viewerOf } from "./common";

const router = Router();
router.use("/incidents", requireAal2);

const Sev = z.enum(["sev1", "sev2", "sev3"]);
const Category = z.enum(["security", "outage", "data", "other"]);
const text = (min: number, max: number, msg: string) => z.string().trim().min(min, msg).max(max);
const when = z.iso.datetime({ offset: true }).nullable();
const Link = z.object({
  kind: z.enum(["alert", "finding", "deploy", "service", "status_post", "asset", "other"]),
  refId: text(1, 120, "Say what to link"),
  label: text(1, 200, "Give the link a name"),
  href: z.string().max(300).regex(/^\/(?![/\\])/, "Links stay inside the app").nullish(),
  alertKind: z.string().max(30).optional(),
});
const Open = z.object({
  title: text(4, 160, "Give the incident a short title"),
  summary: z.string().trim().max(4000).default(""),
  severity: Sev,
  category: Category.default("security"),
  commanderId: z.uuid().nullish(),
  services: z.array(z.string().trim().min(1).max(80)).max(20).default([]),
  personalData: z.boolean().default(false),
  startedAt: when.optional(),
  links: z.array(Link).max(20).default([]),
  playbook: z.string().max(60).nullish(),
});
const Patch = Open.pick({ title: true, summary: true, severity: true, category: true, commanderId: true, services: true, personalData: true, startedAt: true }).partial();
const ListQuery = z.object({ status: z.enum(["open", "closed", ...STAGES]).optional(), q: z.string().trim().max(80).optional() });
const TaskBody = z.object({ title: text(3, 200, "Say what needs doing"), detail: z.string().trim().max(1000).optional(), ownerId: z.uuid().nullish(), dueAt: when.optional() });
const TaskPatch = z.object({ done: z.boolean(), ownerId: z.uuid().nullable(), dueAt: when, title: text(3, 200, "Say what needs doing") }).partial().refine((p) => Object.keys(p).length > 0, "Nothing to change");
const Review = z.object({
  whatHappened: z.string().trim().max(4000), impact: z.string().trim().max(3000), wentWell: z.string().trim().max(3000), toChange: z.string().trim().max(3000),
  followUps: z.array(z.object({ title: text(3, 160, "Say what the follow-up is"), kind: z.enum(["task", "finding"]), ownerId: z.uuid().nullish() })).max(10).default([]),
  aiDrafted: z.boolean().optional(),
});
const Params = IdParams;
const id = (req: { Params?: unknown }) => (req.Params as { id: string }).id;
const asBody = <T>(req: { Body?: unknown }) => req.Body as T;

router.get("/incidents", validateQuery(ListQuery), wrap(async (req, res) => {
  const v = await viewerOf(req);
  requireTechnical(v.subject);
  const q = req.Query as z.infer<typeof ListQuery>;
  ok(res, await listIncidents(v, { status: q.status, q: q.q }));
}));

router.post("/incidents", requirePermission(PulsePermissions.INCIDENTS_MANAGE), idempotent({ required: false }), validateBody(Open), wrap(async (req, res) => {
  const row = await openIncident(callerFor(req), await viewerOf(req), asBody<z.infer<typeof Open>>(req));
  ok(res, { id: row.id }, 201, "Incident opened");
}));

router.post("/incidents/game-day", requirePermission(PulsePermissions.INCIDENTS_MANAGE), idempotent({ required: false }), validateBody(z.object({ playbook: z.string().min(2).max(60) })), wrap(async (req, res) => {
  const row = await startGameDay(callerFor(req), await viewerOf(req), asBody<{ playbook: string }>(req).playbook);
  ok(res, { id: row.id }, 201, "Game day started");
}));

router.get("/incidents/:id", validateParams(Params, 404), wrap(async (req, res) => {
  const v = await viewerOf(req);
  requireTechnical(v.subject);
  ok(res, await incidentDetail(v, id(req)));
}));

router.get("/incidents/:id/export", validateParams(Params, 404), wrap(async (req, res) => {
  const v = await viewerOf(req);
  requireTechnical(v.subject);
  const d: IncidentDetail = await incidentDetail(v, id(req));
  ok(res, incidentMarkdown(d));
}));

router.patch("/incidents/:id", validateParams(Params, 404), validateBody(Patch), wrap(async (req, res) => {
  await updateIncident(callerFor(req), await viewerOf(req), id(req), asBody<z.infer<typeof Patch>>(req));
  ok(res, null, 200, "Saved");
}));

router.post("/incidents/:id/status", validateParams(Params, 404), idempotent({ required: false }), validateBody(z.object({ to: z.enum(STAGES), note: z.string().trim().max(1000).optional() })), wrap(async (req, res) => {
  const b = asBody<{ to: (typeof STAGES)[number]; note?: string }>(req);
  await moveStatus(callerFor(req), await viewerOf(req), id(req), b.to, b.note);
  ok(res, null, 200, "Updated");
}));

router.post("/incidents/:id/notes", validateParams(Params, 404), validateBody(z.object({ text: text(2, 2000, "Write a note") })), wrap(async (req, res) => {
  await addNote(callerFor(req), await viewerOf(req), id(req), asBody<{ text: string }>(req).text);
  ok(res, null, 201, "Note added");
}));

router.post("/incidents/:id/links", validateParams(Params, 404), validateBody(Link), wrap(async (req, res) => {
  await addLink(callerFor(req), await viewerOf(req), id(req), asBody<z.infer<typeof Link>>(req));
  ok(res, null, 201, "Linked");
}));
router.delete("/incidents/:id/links/:linkId", validateParams(z.object({ id: z.uuid(), linkId: z.uuid() }), 404), wrap(async (req, res) => {
  const p = req.Params as { id: string; linkId: string };
  await removeLink(callerFor(req), await viewerOf(req), p.id, p.linkId);
  ok(res, null, 200, "Unlinked");
}));

router.post("/incidents/:id/tasks", validateParams(Params, 404), validateBody(TaskBody), wrap(async (req, res) => {
  const taskId = await addTask(callerFor(req), await viewerOf(req), id(req), asBody<z.infer<typeof TaskBody>>(req));
  ok(res, { id: taskId }, 201, "Task added");
}));
router.patch("/incidents/:id/tasks/:taskId", validateParams(z.object({ id: z.uuid(), taskId: z.uuid() }), 404), validateBody(TaskPatch), wrap(async (req, res) => {
  const p = req.Params as { id: string; taskId: string };
  await updateTask(callerFor(req), await viewerOf(req), p.id, p.taskId, asBody<z.infer<typeof TaskPatch>>(req));
  ok(res, null, 200, "Saved");
}));
router.post("/incidents/:id/playbooks", validateParams(Params, 404), validateBody(z.object({ key: z.string().min(2).max(60) })), wrap(async (req, res) => {
  const n = await attachPlaybook(callerFor(req), await viewerOf(req), id(req), asBody<{ key: string }>(req).key);
  ok(res, { steps: n }, 201, "Playbook started");
}));

router.post("/incidents/:id/comms", validateParams(Params, 404), idempotent({ required: false }), validateBody(z.object({ state: z.enum(["investigating", "identified", "monitoring", "resolved"]), body: z.string().trim().min(10, "Write a short update people can understand").max(1000), post: z.boolean().default(false), title: z.string().trim().max(120).optional() })), wrap(async (req, res) => {
  const r = await postComms(callerFor(req), await viewerOf(req), id(req), asBody<Parameters<typeof postComms>[3]>(req));
  ok(res, r, 201, r.posted ? "Posted to the status page" : "Update recorded");
}));

router.put("/incidents/:id/review", validateParams(Params, 404), validateBody(Review), wrap(async (req, res) => {
  await saveReview(callerFor(req), await viewerOf(req), id(req), asBody<z.infer<typeof Review>>(req));
  ok(res, null, 200, "Review saved");
}));
router.post("/incidents/:id/review/draft", validateParams(Params, 404), wrap(async (req, res) => ok(res, await draftReview(callerFor(req), await viewerOf(req), id(req)))));
router.post("/incidents/:id/review/publish", validateParams(Params, 404), idempotent({ required: false }), wrap(async (req, res) => {
  await publishReview(callerFor(req), await viewerOf(req), id(req));
  ok(res, null, 200, "Review published");
}));

export default router;
