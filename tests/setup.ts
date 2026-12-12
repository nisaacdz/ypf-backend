import http from "http";
import { beforeAll, afterAll } from "vitest";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import dbClient from "@/configs/db";
import emailer from "@/configs/emailer";
import logger from "@/configs/logger";
import variables from "@/configs/env";

variables.app.environment = "test";

/**
 * supertest starts the app with `listen(0)`, which binds every address on a port the OS picks without
 * knowing which ports other programs on this machine hold on 127.0.0.1 only (editors, dev tools, other
 * test runs). When the two collide, a request goes to that other program: a 404 from a foreign server,
 * a response meant for another request, "socket hang up". supertest also starts and stops the app for
 * every single request, so over a few hundred requests a collision is only a matter of time.
 *
 * So every HTTP server the test file creates is bound once, to 127.0.0.1 only (the OS then picks a port
 * nobody holds there), before the first test, and closed after the last. supertest uses a server that is
 * already listening as it is.
 */
const createdServers: http.Server[] = [];
const realCreateServer = http.createServer;
http.createServer = ((...args: unknown[]) => {
  const created = (realCreateServer as (...a: unknown[]) => http.Server)(
    ...args,
  );
  createdServers.push(created);
  return created;
}) as typeof http.createServer;

const listenOnLoopback = (s: http.Server) =>
  new Promise<void>((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      s.off("error", reject);
      resolve();
    });
  });

beforeAll(async () => {
  await Promise.all(
    createdServers.filter((s) => !s.listening).map(listenOnLoopback),
  );
  await dbClient.initialize();
  // configs/db.ts only auto-migrates in production. Tests need the
  // schema to match the code that's about to query it, so apply any
  // pending migrations explicitly here. Drizzle's migrator is
  // idempotent — it records applied migrations in
  // `drizzle.__drizzle_migrations` and skips ones already in there.
  logger.info("Applying database migrations for the test suite…");
  await migrate(dbClient.db, { migrationsFolder: "./db/migrations" });
  logger.info("Test database schema is up to date.");
  await Promise.all([emailer.initialize()]);
});

afterAll(async () => {
  http.createServer = realCreateServer;
  await Promise.all(
    createdServers
      .filter((s) => s.listening)
      .map(
        (s) =>
          new Promise<void>((resolve) => {
            s.close(() => resolve());
            s.closeAllConnections();
          }),
      ),
  );
  // Each test file gets its own pool; close it so the suite doesn't exhaust
  // Postgres's connection limit as the number of test files grows.
  await dbClient.pool.end({ timeout: 5 });
  dbClient.reset();
  logger.info("Database pool closed.");
});
