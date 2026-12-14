import crypto from "node:crypto";
import express, { Express } from "express";
import http from "http";
import path from "path";
import morgan from "morgan";
import { redactLogUrl } from "@/shared/utils/redactLogUrl";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";
import swaggerUi from "swagger-ui-express";
import { errorHandler } from "@/shared/middlewares/errorHandler";
import { studioJsonBody } from "@/modules/studio/routes";
import { pulseEdge } from "@/modules/pulse/public";
import variables from "@/configs/env";
// import { filter } from "@/shared/middlewares";
import apiRouter from "@/features/api/v1";
import { swaggerSpec, swaggerUiOptions } from "@/configs/docs";
import { rateLimit } from "@/shared/middlewares/rateLimit";
import { Server as SocketIOServer } from "socket.io";
import ws from "./ws";
import { registerNotificationNamespace } from "@/features/notifications";
import registerChatNamespace from "@/features/chat/v1";
import { socketAuth } from "@/shared/middlewares/socket";
import * as Sentry from "@sentry/node";

const app: Express = express();

// We sit behind one or more reverse proxies in every deployment target we
// care about (Vercel, Render, fly.io, Cloudflare, Nginx). Without trust proxy
// set, Express reports `req.ip` as the proxy's IP — which means every
// rate-limited endpoint treats the entire internet as a single IP. Enable in
// production only; in dev we want the literal localhost address.
if (variables.app.isProduction) {
  app.set("trust proxy", 1);
}

// Content-Security-Policy: tight allow-list of script + frame origins. We
// only need our own assets, ImageKit (CDN), Azure Blob (raw media URLs in
// admin tools), Paystack (checkout iframe + JS callback), and Sentry (error
// ingest endpoint). Inline scripts are allowed for the swagger UI page;
// anything outside this list is blocked by the browser.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'unsafe-inline'", "https://js.paystack.co"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: [
          "'self'",
          "data:",
          "https://ik.imagekit.io",
          "https://*.blob.core.windows.net",
        ],
        connectSrc: [
          "'self'",
          "https://api.paystack.co",
          "https://sms.arkesel.com",
          "https://*.ingest.sentry.io",
        ],
        frameSrc: ["https://checkout.paystack.com"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'", "https://checkout.paystack.com"],
        frameAncestors: ["'none'"],
      },
    },
  }),
);

// YPF Pulse: refuses blocked addresses and springs the tripwire before anything else runs (fails open; never blocks private or allow-listed addresses).
app.use(pulseEdge());

app.use(
  cors({
    origin: variables.security.allowedOrigins,
    optionsSuccessStatus: 200,
    credentials: true,
  }),
);

// app.use((req, res, next) => {
//   filter(req, next);
// });
// The "dev" format with one change: link tokens in the path of the public Studio pages are never written to the log.
morgan.token("url", (req) => redactLogUrl((req as { originalUrl?: string }).originalUrl ?? req.url));
app.use(morgan("dev"));
// Studio saves whole designs and video edit lists (capped at 1 MB by the service), so signed-in people get a larger
// JSON limit there. Parsed here first; the general parser below skips a body that is already read.
app.use("/api/v1/studio", studioJsonBody);
app.use(
  express.json({
    // Webhook signatures are computed over the exact bytes sent, so keep them
    // (only for webhook routes) for the signature check.
    verify: (req, _res, buf) => {
      if (req.url?.startsWith("/api/v1/webhooks/") || req.url?.startsWith("/api/v1/pulse-public/deploys")) req.rawBody = Buffer.from(buf);
    },
  }),
);
app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));

// Global abuse ceiling, per client IP. This used to be 99 / 15 min, which a
// single UMS dashboard session (many parallel API calls per page) exhausts in
// minutes — worse for users sharing a campus/office NAT IP. Sensitive routes
// (auth, donations, contact, shop) keep their own much tighter limiters.
// Payment-provider webhooks and health probes are exempt: they're
// signature-verified / side-effect free, and throttling a webhook would drop
// payment confirmations.
const RATE_LIMIT_EXEMPT_PREFIXES = ["/api/v1/webhooks/", "/health"];
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000,
    maxRequests: 1500,
    skip: (req) =>
      RATE_LIMIT_EXEMPT_PREFIXES.some((prefix) => req.path.startsWith(prefix)),
  }),
);

// Serve static files and developer homepage
app.use(express.static(path.join(process.cwd(), "public")));
app.get("/", (req, res) => {
  res.sendFile(path.join(process.cwd(), "public", "home.html"));
});

// Cheap liveness probe — every container orchestrator's default check.
// Just confirms the process is up and the Express loop is responsive.
// A person opening it in a browser gets the live status page instead; a
// monitor or script (Accept: */*, application/json or none) still gets JSON.
app.get("/health", (req, res) => {
  if (req.accepts(["json", "html"]) === "html") {
    res.setHeader("Cache-Control", "no-store");
    return res.sendFile(path.join(process.cwd(), "public", "health.html"));
  }
  res.status(200).json({
    success: true,
    data: {
      status: "healthy",
      timestamp: new Date().toISOString(),
    },
  });
});

// Deep readiness probe — pings each external dependency so an alerting
// monitor can distinguish "process alive" from "process useless". Each
// check has its own short timeout so a slow vendor can't hang the route.
// Returns 200 only when every dep is OK; 503 when any check fails so
// uptime monitors flip red immediately.
app.get("/healthz", async (req, res) => {
  const { runReadinessChecks, jobHeartbeats } = await import("@/shared/services/healthService");
  const result = await runReadinessChecks();
  // With YPF Pulse's token, also report background-job heartbeats. Overdue
  // jobs are listed but don't turn the probe red (uptime is about serving).
  const token = variables.security.healthToken;
  const given = req.get("x-health-token");
  const trusted =
    !!token && !!given && given.length === token.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(token));
  const jobs = trusted ? await jobHeartbeats().catch(() => null) : undefined;
  res.setHeader("Cache-Control", "no-store");
  res.status(result.ok ? 200 : 503).json({
    success: result.ok,
    data: jobs === undefined ? result : { ...result, jobs, jobsOk: !!jobs && jobs.every((j) => !j.overdue) },
  });
});

app.use("/docs", swaggerUi.serve, swaggerUi.setup(swaggerSpec, swaggerUiOptions));
app.use("/api/v1", apiRouter);

const server = http.createServer(app);

const io = new SocketIOServer(server, {
  cors: {
    origin: variables.security.allowedOrigins,
    methods: ["GET", "POST"],
    credentials: true,
  },
});

io.engine.use(cookieParser());
io.engine.use(socketAuth);

registerNotificationNamespace(io);
registerChatNamespace(io);

ws.initialize(io);

// Sentry must intercept errors BEFORE our errorHandler turns them into
// well-formed responses. setupExpressErrorHandler also attaches a fall-back
// 500 handler internally; our own errorHandler runs after and shapes the
// JSON body. A no-op when Sentry isn't initialised.
Sentry.setupExpressErrorHandler(app);

app.use(errorHandler);

app.use((req, res) => {
  res.status(404).json({ success: false, message: "Resource not found" });
});

export default server;
