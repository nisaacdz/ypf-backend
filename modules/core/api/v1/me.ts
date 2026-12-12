/**
 * GET /api/v1/core/me: who is signed in, how strongly, and what they may use
 * in each YPF app. Every app (UMS, Finance, People, Studio, Pulse) calls this
 * once after sign-in instead of keeping its own role table.
 *
 * An app is open to someone when they hold at least one role in its module
 * (UMS: any member or admin). `roles` are the role keys the apps already use
 * (e.g. "hr.manager"); `permissions` are what those roles grant, for showing
 * and hiding controls. The backend still checks every action itself.
 */
import { eq } from "drizzle-orm";
import { Router, type Request, type Response, type NextFunction } from "express";
import dbClient from "@/configs/db";
import { Constituents, Media } from "@/db/schema/core";
import { generatePublicMediaUrl } from "@/shared/utils/files";
import type { ApiResponse } from "@/shared/types";
import { getUmsPermissions } from "@/shared/services/umsAccessService";
import { getMfaStatus } from "../../identity/mfa";
import { getAuthState } from "../../identity/sessions";
import { getRequestSubject } from "../../policy/middleware";
import { isActive } from "../../policy/engine";
import { getPermission, getRole } from "../../policy/registry";

export const SUITE_APPS = ["ums", "finance", "people", "studio", "pulse"] as const;
export type SuiteAppId = (typeof SUITE_APPS)[number];

/** Which backend module each app's roles live in. */
const APP_MODULE: Record<Exclude<SuiteAppId, "ums">, string> = {
  finance: "finance",
  people: "hr",
  studio: "studio",
  pulse: "pulse",
};

export type AppAccess = { access: boolean; roles: string[]; permissions: string[] };

export type MeResponse = {
  constituentId: string;
  fullName: string;
  email: string;
  /** The person's profile photo, when they have one (the same picture the UMS shows). */
  photoUrl: string | null;
  session: { aal: 1 | 2; mfaVerifiedAt: Date | null };
  mfa: { enrolled: boolean };
  apps: Record<SuiteAppId, AppAccess>;
};

const meRouter = Router();

meRouter.get("/me", (req: Request, res: Response, next: NextFunction) => {
  void (async () => {
    const user = req.User!;
    const [subject, mfa, umsPermissions] = await Promise.all([
      getRequestSubject(req),
      getMfaStatus(user.constituentId),
      getUmsPermissions(user),
    ]);

    const [photo] = await dbClient.db
      .select({ externalId: Media.externalId })
      .from(Constituents)
      .innerJoin(Media, eq(Media.id, Constituents.profilePhotoId))
      .where(eq(Constituents.id, user.constituentId))
      .limit(1);

    const now = new Date();
    const byModule = new Map<string, { roles: Set<string>; permissions: Set<string> }>();
    for (const grant of subject.grants) {
      if (!isActive(grant, now)) continue;
      const role = getRole(grant.role);
      if (!role) continue;
      // A role counts toward every app whose permissions it carries: its own
      // module, plus apps that extended it (e.g. Finance adds its read-only
      // rights to the board and oversight roles, so they can open Finance).
      for (const p of role.permissions) {
        const module = getPermission(p)?.module ?? role.module;
        const entry = byModule.get(module) ?? { roles: new Set(), permissions: new Set() };
        entry.roles.add(role.key);
        entry.permissions.add(p);
        byModule.set(module, entry);
      }
    }

    const fromModule = (module: string): AppAccess => {
      const entry = byModule.get(module);
      return {
        access: !!entry && entry.roles.size > 0,
        roles: entry ? [...entry.roles].sort() : [],
        permissions: entry ? [...entry.permissions].sort() : [],
      };
    };
    const apps: Record<SuiteAppId, AppAccess> = {
      ums: {
        access: user.profiles.includes("MEMBER") || user.profiles.includes("ADMIN"),
        roles: [],
        permissions: [...umsPermissions],
      },
      finance: fromModule(APP_MODULE.finance),
      people: fromModule(APP_MODULE.people),
      studio: fromModule(APP_MODULE.studio),
      pulse: fromModule(APP_MODULE.pulse),
    };

    const auth = getAuthState(req);
    const data: MeResponse = {
      constituentId: user.constituentId,
      fullName: user.fullName,
      email: user.email,
      photoUrl: photo ? generatePublicMediaUrl(photo.externalId, { resolution: 360 }) : null,
      session: { aal: auth.aal, mfaVerifiedAt: auth.mfaVerifiedAt },
      mfa: { enrolled: mfa.enrolled },
      apps,
    };
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ success: true, data } satisfies ApiResponse<MeResponse>);
  })().catch(next);
});

export default meRouter;
