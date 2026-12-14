/**
 * The early Express middleware: refuses blocked addresses, springs the tripwire, and counts what each client does
 * (404s, 429s, 401/403s, downloads, per-account volume) in memory, writing one summary row per client per minute.
 * It never reads the database while a request waits, and any failure here lets the request through.
 */
import { randomBytes } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import logger from "@/configs/logger";
import { normaliseIp } from "./cidr";
import { checkAddress, refreshEnforcement } from "./enforcement";
import { SIGNAL_KINDS, flushSignals, recordSignal, startSignalCollector } from "./signals";

/** Paths no YPF client ever calls. Anyone asking for them is probing: scanners look for exactly these. */
export const TRIPWIRE_PATHS = ["/.env", "/.git/config", "/wp-login.php", "/wp-admin", "/xmlrpc.php", "/phpmyadmin", "/server-status", "/actuator/env", "/api/v1/internal/backup.sql", "/admin/config.json"];
const isTripwire = (path: string): boolean => TRIPWIRE_PATHS.some((p) => path === p || path.startsWith(`${p}/`));

type Hit = (ip: string, path: string) => void;
let onTripwire: Hit = () => undefined;
/** Detection registers what to do on a tripwire hit (raise an alert, block for a day) without a circular import. */
export const registerTripwireHandler = (fn: Hit): void => void (onTripwire = fn);

interface Bucket {
  kind: string;
  ip: string | null;
  accountId: string | null;
  minute: number;
  count: number;
  paths: Set<string>;
}
const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 5_000;
const minuteOf = (t = Date.now()) => Math.floor(t / 60_000);

function bump(kind: string, ip: string | null, accountId: string | null, path?: string): void {
  const minute = minuteOf();
  const key = `${kind}|${ip ?? ""}|${accountId ?? ""}|${minute}`;
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= MAX_BUCKETS) return;
    b = { kind, ip, accountId, minute, count: 0, paths: new Set() };
    buckets.set(key, b);
  }
  b.count++;
  if (path && b.paths.size < 500) b.paths.add(path);
}

/** Moves finished minutes into the signal buffer (and the current one too when `all`), then writes them. */
export async function flushEdge(all = false): Promise<void> {
  const current = minuteOf();
  for (const [key, b] of buckets) {
    if (!all && b.minute >= current) continue;
    buckets.delete(key);
    // Only keep what detection can use: noise below these floors is not worth a row.
    const keep = b.kind === SIGNAL_KINDS.NOT_FOUND ? b.paths.size >= 8 : b.kind === SIGNAL_KINDS.VOLUME ? b.count >= 120 : b.kind === SIGNAL_KINDS.DENIED ? b.count >= 15 : true;
    if (!keep) continue;
    recordSignal({ kind: b.kind, ip: b.ip, accountId: b.accountId, at: new Date(b.minute * 60_000), data: { count: b.count, distinct: b.paths.size, sample: [...b.paths].slice(0, 5) } });
  }
  await flushSignals();
}

let sweeper: NodeJS.Timeout | null = null;

/** `app.use(pulseEdge())` before routing. */
export function pulseEdge() {
  startSignalCollector();
  void refreshEnforcement();
  if (!sweeper) {
    sweeper = setInterval(() => void flushEdge().catch((err) => logger.warn({ err }, "Pulse edge flush failed")), 20_000);
    sweeper.unref();
  }
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const ip = req.ip ? normaliseIp(req.ip) : null;
      const path = req.path.length > 200 ? req.path.slice(0, 200) : req.path;
      if (ip && isTripwire(path.toLowerCase())) {
        bump(SIGNAL_KINDS.HONEY, ip, null, path);
        onTripwire(ip, path);
        // Looks like any other missing page: the visitor learns nothing.
        res.status(404).json({ success: false, message: "Resource not found" });
        return;
      }
      const decision = checkAddress(ip);
      if (decision.blocked) {
        const ref = `pls_${randomBytes(5).toString("hex")}`;
        logger.info({ ip, ref, blockId: decision.blockId }, "Pulse refused a request from a blocked address");
        res.status(403).json({ success: false, message: `Requests from your network address are paused for a short time. If you work at YPF, tell the technical team this reference: ${ref}`, requestId: ref });
        return;
      }
      res.on("finish", () => {
        try {
          const code = res.statusCode;
          const account = req.User?.constituentId ?? null;
          if (code === 404 && ip) bump(SIGNAL_KINDS.NOT_FOUND, ip, null, path);
          else if (code === 429 && ip) bump(SIGNAL_KINDS.RATE_LIMITED, ip, null, path);
          else if ((code === 401 || code === 403) && ip) bump(SIGNAL_KINDS.DENIED, ip, null, path);
          if (account) {
            bump(SIGNAL_KINDS.VOLUME, null, account);
            if (/attachment/i.test(String(res.getHeader("content-disposition") ?? ""))) bump(SIGNAL_KINDS.DOWNLOAD, ip, account, path);
          }
        } catch {
          /* counting must never affect a response */
        }
      });
    } catch (err) {
      logger.warn({ err }, "Pulse edge guard failed; letting the request through");
    }
    next();
  };
}
