/**
 * Per-transaction actor context for Postgres Row-Level Security.
 *
 * Module tables that enable RLS write policies against the SQL helpers from
 * migration 0028:
 *
 *   CREATE POLICY jl_scope ON fin.journal_lines
 *     USING (core.has_scope('entity', entity_id) OR core.has_scope('project', project_id));
 *
 * and run their queries through `withActorContext`, so the database enforces
 * the same scopes the policy engine computed (defence in depth). Settings use
 * set_config(..., true), which is transaction-local and can't leak to other
 * requests on a pooled connection.
 */
import { sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import type { Actor } from "../actor";
import type { Scope } from "../policy/engine";
import type { Tx } from "./types";

export async function setActorContext(tx: Tx, actor: Actor, scopes: Scope[]): Promise<void> {
  const actorId = actor.type === "USER" ? actor.constituentId : "";
  const actorLabel = actor.type === "USER" ? "user" : `system:${actor.name}`;
  const scopeJson = JSON.stringify(
    scopes.map((s) => (s.type === "global" ? { type: "global" } : { type: s.type, id: s.id })),
  );
  await tx.execute(sql`
    SELECT set_config('app.actor_id', ${actorId}, true),
           set_config('app.actor', ${actorLabel}, true),
           set_config('app.scopes', ${scopeJson}, true)
  `);
}

/** Runs `fn` in a transaction with the RLS context set for `actor`. */
export async function withActorContext<T>(
  actor: Actor,
  scopes: Scope[],
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return dbClient.db.transaction(async (tx) => {
    await setActorContext(tx, actor, scopes);
    return fn(tx);
  });
}
