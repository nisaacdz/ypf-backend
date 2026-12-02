import type dbClient from "@/configs/db";

/** The root Drizzle database handle. */
export type Db = typeof dbClient.db;

/** A Drizzle transaction handle (the `tx` passed to `db.transaction`). */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** Anything that can run queries: the root handle or an open transaction. */
export type DbOrTx = Db | Tx;
