/**
 * Access.
 *   GET  /access                         admin accounts + leaver checklists
 *   GET  /access/holders                 everyone holding a sensitive role, with two-step sign-in, dormancy, SoD
 *   POST /access/accounts   PATCH /access/accounts/:id   DELETE /access/accounts/:id
 *   POST /access/leavers   POST /access/leavers/:id/tick
 *   GET  /access/reviews   POST /access/reviews   GET /access/reviews/:id   POST /access/reviews/items/:id/decision   POST /access/reviews/:id/close
 */
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "@/modules/core/public";
import { PulsePermissions as P } from "../../../policies";
import { callerOf, ok, wrap } from "../../util";
import { accessOverview, addAdminAccount, listAdminAccounts, removeAdminAccount, reviewAdminAccount } from "../../../services/defence/access";
import { addLeaver, listLeavers, tickLeaver } from "../../../services/defence/leavers";
import { closeReview, decideItem, listReviews, openReview, reviewDetail } from "../../../services/defence/accessReview";
import { anyOf, holds } from "./guard";

const router = Router();
const Id = z.object({ id: z.uuid() });
const Mfa = z.enum(["on", "off", "unknown"]);
const read = anyOf(P.ACCESS_MANAGE, P.ACTIONS_HIGH);

router.get("/access", read, wrap(async (_req, res) => {
  const [a, l] = await Promise.all([listAdminAccounts(), listLeavers()]);
  ok(res, { accounts: a.accounts, leavers: l.leavers, people: { ...a.people, ...l.people } });
}));
router.get("/access/holders", requirePermission(P.ACCESS_MANAGE), wrap(async (_req, res) => ok(res, await accessOverview())));

router.post("/access/accounts", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => {
  const b = z.object({ system: z.string().trim().min(2).max(80), account: z.string().trim().min(2).max(80), holders: z.array(z.uuid()).max(20).default([]), mfa: Mfa.default("unknown") }).parse(req.body);
  ok(res, await addAdminAccount(callerOf(req).actor, b, callerOf(req).request), 201);
}));
router.patch("/access/accounts/:id", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => {
  const b = z.object({ mfa: Mfa.optional(), holders: z.array(z.uuid()).max(20).optional() }).parse(req.body);
  ok(res, await reviewAdminAccount(callerOf(req).actor, Id.parse(req.params).id, b, callerOf(req).request));
}));
router.delete("/access/accounts/:id", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => {
  await removeAdminAccount(callerOf(req).actor, Id.parse(req.params).id, callerOf(req).request);
  ok(res, null);
}));

router.post("/access/leavers", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => {
  const b = z.object({ personId: z.uuid(), lastDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).parse(req.body);
  const c = callerOf(req);
  const row = await addLeaver(c.actor, b, "manual", c.request);
  ok(res, { id: row.id }, 201);
}));
router.post("/access/leavers/:id/tick", read, wrap(async (req, res) => {
  const b = z.object({ index: z.number().int().min(0).max(100), done: z.boolean() }).parse(req.body);
  const c = callerOf(req);
  // Ending someone's access is a high-impact action: it takes the PIN, the same as signing someone out everywhere.
  const high = await holds(req, P.ACTIONS_HIGH);
  await tickLeaver(c.actor, Id.parse(req.params).id, b.index, b.done, high, c.request);
  ok(res, null);
}));

router.get("/access/reviews", requirePermission(P.ACCESS_MANAGE), wrap(async (_req, res) => ok(res, await listReviews())));
router.post("/access/reviews", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => {
  const b = z.object({ title: z.string().trim().min(4).max(120), dueDays: z.number().int().min(1).max(60).default(14) }).parse(req.body);
  ok(res, await openReview(callerOf(req).actor, b, callerOf(req).request), 201);
}));
router.get("/access/reviews/:id", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => ok(res, await reviewDetail(Id.parse(req.params).id))));
router.post("/access/reviews/items/:id/decision", requirePermission(P.ACCESS_MANAGE), wrap(async (req, res) => {
  const b = z.object({ decision: z.enum(["keep", "remove"]), note: z.string().trim().max(500).default("") }).parse(req.body);
  await decideItem(callerOf(req).actor, Id.parse(req.params).id, b.decision, b.note, callerOf(req).request);
  ok(res, null);
}));
router.post("/access/reviews/:id/close", requirePermission(P.ACTIONS_HIGH), wrap(async (req, res) => ok(res, await closeReview(callerOf(req).actor, Id.parse(req.params).id, callerOf(req).request))));

export default router;
