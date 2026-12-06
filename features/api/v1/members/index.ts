import { Request, Response, NextFunction } from "express";
import { Router } from "express";
import redisClient from "@/configs/redis";
import { redisCacheEarlyReturn } from "@/shared/middlewares/redisCache";
import {
  authenticateLax,
  authenticate,
  authorize,
} from "@/shared/middlewares/auth";
import {
  validateQuery,
  validateParams,
  validateBody,
} from "@/shared/middlewares/validate";
import * as membersHandler from "./membersHandler";
import {
  GetMembersQuerySchema,
  EnrollMemberSchema,
  UnenrollMemberSchema,
  ChangeMemberStatusSchema,
  EnrollRoleSchema,
  UnenrollRoleSchema,
  GetRolesQuerySchema,
  GetLeadershipQuerySchema,
  RenewMembershipsSchema,
} from "./schemas";
import * as renewalService from "@/shared/services/membershipRenewalService";
import { UMS_ACCESS } from "@/shared/services/umsAccessService";
import { actorFromRequest, requestContextFrom } from "@/modules/core/public";
import { Visitors, ADMIN, MEMBER, anyOf } from "@/configs/authorizer";
import z from "zod";
import logger from "@/configs/logger";
import { cacheKeyOf, limitMember, limitMemberDetail, seesPersonalDetails } from "./visibility";

/** A cached response (without the cache's timestamp), or null. */
async function cached(key: string): Promise<unknown | null> {
  try {
    const hit = (await redisClient.getCache(key)) as ({ timestamp?: number } & Record<string, unknown>) | null;
    if (!hit) return null;
    const { timestamp: _t, ...response } = hit;
    return response;
  } catch (err) {
    logger.warn(err, "Error while reading from redis");
    return null;
  }
}

const membersRouter = Router();

membersRouter.get(
  "/",
  authenticateLax,
  authorize(Visitors.hasProfile("MEMBER", "ADMIN")),
  validateQuery(GetMembersQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const full = await seesPersonalDetails(req);
      // Ordinary members see active members only and can't filter by card state (see ./visibility).
      if (!full) {
        (req.Query as { status?: string; card?: string }).status = "ACTIVE";
        delete (req.Query as { card?: string }).card;
      }
      // The full answer is cached once per query and trimmed per caller.
      const key = cacheKeyOf(req);
      let response = (await cached(key)) as Awaited<ReturnType<typeof membersHandler.getMembers>> | null;
      if (!response) {
        response = await membersHandler.getMembers(req.Query);
        redisClient.setResponseCache(key, response, 60).catch((err) => {
          logger.error(err, `Failed to set cache for ${key}`);
        });
      }
      res.status(200).json(full || !response.data ? response : { ...response, data: { ...response.data, items: response.data.items.map(limitMember) } });
    } catch (error) {
      next(error);
    }
  },
);

// IMPORTANT: static routes (/stats, /export.csv, /roles, /leadership) MUST
// be declared BEFORE the catch-all /:constituentId — otherwise Express
// matches them as a UUID param, validateParams rejects them as not-a-UUID,
// and the request 404s. The People page's /members/stats fetch failed
// exactly this way before the reorder.

// Whole-org KPI snapshot for the People page. Drawn off the entire dataset
// so the dashboard cards stay accurate regardless of pagination or search.
membersRouter.get(
  "/stats",
  authenticate,
  authorize(Visitors.hasProfile("MEMBER", "ADMIN")),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.getMemberStats();
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

// CSV export of the current members list. Honors the same query filters as
// GET /members so admins can "Export what I'm seeing." Streams direct to
// the response — never materialises the full list in memory.
membersRouter.get(
  "/export.csv",
  authenticate,
  authorize(Visitors.hasProfile("ADMIN")),
  validateQuery(GetMembersQuerySchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await membersHandler.exportMembersCsv(req.Query, res);
    } catch (err) {
      next(err);
    }
  },
);

membersRouter.get(
  "/:constituentId",
  authenticateLax,
  authorize(Visitors.hasProfile("MEMBER", "ADMIN")),
  validateParams(z.object({ constituentId: z.uuid("Member not found") }), 404),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const key = cacheKeyOf(req);
      let response = (await cached(key)) as Awaited<ReturnType<typeof membersHandler.getMember>> | null;
      if (!response) {
        response = await membersHandler.getMember(req.Params.constituentId);
        redisClient.setResponseCache(key, response, 60).catch((err) => {
          logger.error(err, `Failed to set cache for ${key}`);
        });
      }
      const own = req.User?.constituentId === req.Params.constituentId;
      const full = own || (await seesPersonalDetails(req));
      res.status(200).json(full || !response.data ? response : { ...response, data: limitMemberDetail(response.data) });
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.post(
  "/enroll",
  authenticate,
  authorize(Visitors.hasRole(ADMIN.SUPER)),
  validateBody(EnrollMemberSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.enrollMember(req.Body);
      // Clear member list cache
      await redisClient.delCachePrefix("/api/v1/members");
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

// Membership card renewal: super admins and the membership team (HR) renew
// one or many members for a year; a member can ask for it from 30 days before
// their card runs out.
membersRouter.post(
  "/renew",
  authenticate,
  authorize(UMS_ACCESS["ums.members.renew"]),
  validateBody(RenewMembershipsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await renewalService.renewMemberships({
        constituentIds: req.Body.constituentIds,
        renewedBy: req.User!.constituentId,
        actor: actorFromRequest(req),
        request: requestContextFrom(req),
      });
      await redisClient.delCachePrefix("/api/v1/members");
      const n = result.renewed.length;
      res.status(200).json({
        success: true,
        message: n === 1 ? "1 membership renewed" : `${n} memberships renewed`,
        data: result,
      });
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.post(
  "/me/renewal-request",
  authenticate,
  authorize(Visitors.hasProfile("MEMBER", "ADMIN")),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const data = await renewalService.requestRenewal(req.User!.constituentId);
      await redisClient.delCachePrefix("/api/v1/members");
      res.status(200).json({ success: true, message: "Renewal requested", data });
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.get(
  "/:constituentId/renewals",
  authenticate,
  authorize(UMS_ACCESS["ums.members.renew"]),
  validateParams(z.object({ constituentId: z.uuid("Member not found") }), 404),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json({ success: true, data: await renewalService.getRenewalHistory(req.Params.constituentId) });
    } catch (error) {
      next(error);
    }
  },
);

// Membership status (active / inactive / alumni / suspended) with history.
membersRouter.patch(
  "/:constituentId/status",
  authenticate,
  authorize(Visitors.hasRole(ADMIN.SUPER)),
  validateParams(z.object({ constituentId: z.uuid("Member not found") }), 404),
  validateBody(ChangeMemberStatusSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.changeMemberStatus({
        constituentId: req.Params.constituentId,
        status: req.Body.status,
        reason: req.Body.reason,
        changedBy: req.User!.constituentId,
      });
      await redisClient.delCachePrefix("/api/v1/members");
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.get(
  "/:constituentId/status-history",
  authenticate,
  authorize(Visitors.hasRole(ADMIN.SUPER)),
  validateParams(z.object({ constituentId: z.uuid("Member not found") }), 404),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.status(200).json(await membersHandler.getMemberStatusHistory(req.Params.constituentId));
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.patch(
  "/unenroll",
  authenticate,
  authorize(Visitors.hasRole(ADMIN.SUPER)),
  validateBody(UnenrollMemberSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.unenrollMember(req.Body);
      await redisClient.delCachePrefix("/api/v1/members");
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.get(
  "/roles",
  authenticate,
  authorize(
    anyOf(Visitors.hasProfile("ADMIN"), Visitors.hasRole(MEMBER.LEADER)),
  ),
  validateQuery(GetRolesQuerySchema),
  redisCacheEarlyReturn,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.getRoles(req.Query);

      redisClient
        .setResponseCache(req.CacheKey, response, 60 * 60)
        .catch((err) => {
          logger.error(err, `Failed to set cache for ${req.CacheKey}`);
        });

      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.get(
  "/leadership",
  authenticate,
  authorize(
    anyOf(Visitors.hasProfile("ADMIN"), Visitors.hasRole(MEMBER.LEADER)),
  ),
  validateQuery(GetLeadershipQuerySchema),
  redisCacheEarlyReturn,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.getLeadership(req.Query);
      redisClient.setResponseCache(req.CacheKey, response, 60).catch((err) => {
        logger.error(err, `Failed to set cache for ${req.CacheKey}`);
      });
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.post(
  "/roles/:id/enroll",
  authenticate,
  authorize(Visitors.hasRole(ADMIN.SUPER)),
  validateParams(z.object({ id: z.uuid("Invalid role ID") })),
  validateBody(EnrollRoleSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.enrollRole(req.Params.id, req.Body);
      await redisClient.delCache(`/api/v1/members/${req.Body.constituentId}`);
      await redisClient.delCache("/api/v1/members/leadership");
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

membersRouter.patch(
  "/roles/:id/unenroll",
  authenticate,
  authorize(Visitors.hasRole(ADMIN.SUPER)),
  validateParams(z.object({ id: z.uuid("Invalid role ID") })),
  validateBody(UnenrollRoleSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const response = await membersHandler.unenrollRole(
        req.Params.id,
        req.Body,
      );
      await redisClient.delCache(`/api/v1/members/${req.Body.constituentId}`);
      await redisClient.delCache("/api/v1/members/leadership");
      res.status(200).json(response);
    } catch (error) {
      next(error);
    }
  },
);

export default membersRouter;
