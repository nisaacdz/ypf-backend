/**
 * Who is on the Studio team and what they can do.
 *
 *   GET    /studio/me                       my Studio roles and chapters
 *   GET    /studio/makers                   people a request can be assigned to
 *   GET    /studio/team                     everyone with a Studio role (comms lead, auditor and others read it)
 *   GET    /studio/chapters                 active UMS chapters [{ id, name }] for chapter pickers (any staff)
 *   GET    /studio/volunteers               volunteer grants (studio.volunteers.manage or studio.audit.read)
 *   POST   /studio/volunteers/invite        { email, chapters[], projects[], expiresAt } the end date is required, at most a year ahead
 *   DELETE /studio/volunteers/:id           remove their access now
 *   GET    /studio/roles/requests           role changes waiting for or decided by the UMS super admin
 *   POST   /studio/roles/requests           ask for a change (studio.roles.request)
 *   POST   /studio/roles/requests/:id/decide     { approve, comment }  UMS super admin (core.roles.approve)
 *   POST   /studio/roles/requests/:id/withdraw   the person who asked
 */
import { Router } from "express";
import { z } from "zod";
import { validateBody, validateParams } from "@/shared/middlewares/validate";
import { CorePermissions, getAuthState, requirePermission } from "@/modules/core/public";
import { StudioPermissions, StudioRoles } from "../../../policies";
import { requireStaffOrThrow } from "../../../services/work/access";
import * as roles from "../../../services/work/roleChanges";
import * as teamSvc from "../../../services/work/team";
import * as vol from "../../../services/work/volunteers";
import { ok, wrap } from "../../util";
import { activeChapters } from "../../../services/work/ums";
import { callerFor, day, IdParams, requireAal2, requireStaff, viewerOf } from "./common";

const router = Router();
router.use(requireAal2);

router.get("/me", wrap(async (req, res) => ok(res, await teamSvc.whoAmI(await viewerOf(req)))));
router.get("/makers", wrap(async (req, res) => { requireStaffOrThrow((await viewerOf(req)).subject); ok(res, await teamSvc.makers()); }));
router.get("/team", wrap(async (req, res) => { requireStaffOrThrow((await viewerOf(req)).subject); ok(res, await teamSvc.team()); }));

/** Active UMS chapters for pickers (names only). Anyone who works in a YPF app may read it. */
router.get("/chapters", requireStaff, wrap(async (_req, res) => ok(res, await activeChapters())));

router.get("/volunteers", wrap(async (req, res) => ok(res, await vol.listVolunteers(await viewerOf(req)))));

const Invite = z.object({
  /** Shown on the invite form; the UMS record decides the name. */
  name: z.string().trim().max(120).optional(),
  email: z.string().trim().toLowerCase().email().max(200),
  chapters: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  projects: z.array(z.uuid()).max(30).default([]),
  expiresAt: day,
});
router.post(
  "/volunteers/invite",
  requirePermission(StudioPermissions.VOLUNTEERS_MANAGE),
  validateBody(Invite),
  wrap(async (req, res) => {
    const b = req.Body as z.infer<typeof Invite>;
    const id = await vol.inviteVolunteer(await viewerOf(req), callerFor(req), b);
    ok(res, { id }, 201, "Volunteer invited");
  }),
);
router.delete(
  "/volunteers/:id",
  requirePermission(StudioPermissions.VOLUNTEERS_MANAGE),
  validateParams(IdParams, 404),
  wrap(async (req, res) => {
    await vol.revokeVolunteer(await viewerOf(req), callerFor(req), (req.Params as { id: string }).id);
    ok(res, null, 200, "Access removed");
  }),
);

router.get("/roles/requests", wrap(async (req, res) => ok(res, await roles.listRoleChanges(await viewerOf(req)))));

const Change = z.object({
  personId: z.uuid().nullable(),
  person: z.object({ name: z.string().trim().max(120), email: z.string().trim().max(200), title: z.string().trim().max(120) }).optional(),
  roles: z.array(z.enum(Object.values(StudioRoles) as [string, ...string[]])).max(7),
  chapters: z.array(z.string().trim().min(1).max(120)).max(30).default([]),
  reason: z.string().trim().min(5, "Say why (it goes to the UMS super admin)").max(500),
});
router.post(
  "/roles/requests",
  requirePermission(StudioPermissions.ROLES_REQUEST),
  validateBody(Change),
  wrap(async (req, res) => {
    const out = await roles.requestRoleChange(await viewerOf(req), callerFor(req), getAuthState(req), req.Body as z.infer<typeof Change>);
    ok(res, out, 201, "Sent to the UMS super admin for approval");
  }),
);
router.post(
  "/roles/requests/:id/decide",
  requirePermission(CorePermissions.ROLES_APPROVE),
  validateParams(IdParams, 404),
  validateBody(z.object({ approve: z.boolean(), comment: z.string().trim().max(500).default("") })),
  wrap(async (req, res) => {
    const b = req.Body as { approve: boolean; comment: string };
    ok(res, await roles.decideRoleChange(await viewerOf(req), callerFor(req), (req.Params as { id: string }).id, b.approve, b.comment), 200, b.approve ? "Approved and applied" : "Declined");
  }),
);
router.post(
  "/roles/requests/:id/withdraw",
  validateParams(IdParams, 404),
  wrap(async (req, res) => {
    await roles.withdrawRoleChange(await viewerOf(req), callerFor(req), (req.Params as { id: string }).id);
    ok(res, null, 200, "Withdrawn");
  }),
);

export default router;
