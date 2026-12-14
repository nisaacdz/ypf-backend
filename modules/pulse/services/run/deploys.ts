/**
 * Deploy log. CI posts each release to POST /pulse-public/deploys, signed (HMAC-SHA256) with a secret that belongs to
 * one app and environment. Secrets are stored encrypted, shown once, and can be rotated. A signed notice is
 * accepted once (the same app, environment, version and commit is a no-op), and only within 5 minutes of its timestamp.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { getFieldEncryptor } from "@/modules/core/public";
import { emitSecuritySignal } from "@/shared/security/signalHooks";
import { PulseDeployHooks, PulseDeploys } from "../../db/schema";
import { auditPulse, MIN, type Caller } from "./common";
import { APPS } from "./registry";

const CTX = "pulse.deploy_hooks.secret";
export const ENVS = ["production", "staging"] as const;

export const HookInput = z.object({ app: z.enum(APPS), env: z.enum(ENVS) });
/** Makes or rotates the secret for one app and environment. Returned once. */
export async function createDeployHook(caller: Caller, input: z.infer<typeof HookInput>): Promise<{ app: string; env: string; secret: string; rotated: boolean }> {
  const secret = `pdh_${randomBytes(32).toString("base64url")}`;
  const enc = await getFieldEncryptor().encrypt(secret, CTX);
  const [cur] = await dbClient.db.select({ id: PulseDeployHooks.id }).from(PulseDeployHooks).where(and(eq(PulseDeployHooks.app, input.app), eq(PulseDeployHooks.env, input.env)));
  await dbClient.db.transaction(async (tx) => {
    if (cur) await tx.update(PulseDeployHooks).set({ secretEnc: enc, rotatedAt: new Date() }).where(eq(PulseDeployHooks.id, cur.id));
    else await tx.insert(PulseDeployHooks).values({ app: input.app, env: input.env, secretEnc: enc, createdBy: caller.constituentId ?? null });
    await auditPulse(tx, caller, cur ? "deploy_hook.rotated" : "deploy_hook.created", { type: "deploy_hook", id: `${input.app}:${input.env}` }, { app: input.app, env: input.env });
  });
  return { ...input, secret, rotated: !!cur };
}

export async function listDeployHooks() {
  return (await dbClient.db.select().from(PulseDeployHooks).orderBy(PulseDeployHooks.app, PulseDeployHooks.env)).map((h) => ({ app: h.app, env: h.env, createdAt: h.createdAt.toISOString(), rotatedAt: h.rotatedAt?.toISOString() ?? null, lastUsedAt: h.lastUsedAt?.toISOString() ?? null }));
}

export const DeployBody = z.object({
  app: z.enum(APPS), env: z.enum(ENVS).default("production"),
  version: z.string().trim().min(1).max(80), commit: z.string().trim().regex(/^[0-9a-f]{7,64}$/i, "A commit hash"),
  actor: z.string().trim().min(1).max(80), note: z.string().trim().max(300).default(""),
  status: z.enum(["success", "failed"]).default("success"), at: z.iso.datetime().optional(),
});

/** Expected signature: "sha256=" + HMAC-SHA256(secret, `${timestamp}.${rawBody}`). */
export function sign(secret: string, timestamp: string, raw: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest("hex")}`;
}

export async function ingestDeploy(input: { raw: Buffer; body: unknown; timestamp: string | undefined; signature: string | undefined; ip?: string | null }): Promise<{ recorded: boolean }> {
  const deny = (reason: string): never => { emitSecuritySignal({ kind: "webhook.signature_failed", ip: input.ip ?? null, identifier: "pulse-deploys", data: { reason } }); throw new ApiError("Not allowed.", 401, "BAD_SIGNATURE"); };
  const body = DeployBody.safeParse(input.body);
  if (!body.success) throw new ApiError(body.error.issues[0]?.message ?? "That deploy notice isn't valid.", 400, "INVALID_BODY");
  const ts = Number(input.timestamp);
  if (!input.timestamp || !input.signature || !Number.isFinite(ts)) return deny("missing");
  if (Math.abs(Date.now() - ts * 1000) > 5 * MIN) return deny("stale");
  const [hook] = await dbClient.db.select().from(PulseDeployHooks).where(and(eq(PulseDeployHooks.app, body.data.app), eq(PulseDeployHooks.env, body.data.env)));
  if (!hook) return deny("no_hook");
  const secret = await getFieldEncryptor().decrypt(hook.secretEnc, CTX);
  const want = Buffer.from(sign(secret, input.timestamp, input.raw));
  const got = Buffer.from(input.signature);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return deny("mismatch");
  const d = body.data;
  const [row] = await dbClient.db.insert(PulseDeploys).values({ app: d.app, env: d.env, version: d.version, commitSha: d.commit.toLowerCase(), actor: d.actor, note: d.note, status: d.status, at: d.at ? new Date(d.at) : new Date() }).onConflictDoNothing().returning({ id: PulseDeploys.id });
  await dbClient.db.update(PulseDeployHooks).set({ lastUsedAt: new Date() }).where(eq(PulseDeployHooks.id, hook.id));
  if (row) await auditPulse(dbClient.db, { actor: { type: "SYSTEM", name: "ci-deploy-webhook" } }, "deploy.recorded", { type: "deploy", id: row.id }, { app: d.app, env: d.env, version: d.version, commit: d.commit.slice(0, 7) });
  return { recorded: !!row };
}
