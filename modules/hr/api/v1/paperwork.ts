/**
 * /api/v1/hr paperwork (mounted from ./index.ts): documents, probation,
 * contracts, the compliance calendar and HR letters. Same rule as the
 * records routes: two-step sign-in, and who sees what is decided in the
 * services from the person's People roles.
 *
 *   POST /hr/files                          multipart "file": PDF or photo, up to 8 MB
 *   GET  /hr/documents ?employeeId          someone's documents (HR, no id: everyone's)
 *   POST /hr/documents                      { employeeId?, category, name, fileId, expiresAt }
 *   GET  /hr/documents/:id/link             short-lived link to open the file
 *   POST /hr/documents/:id/check            { ok, note }                                (HR)
 *   GET  /hr/probations
 *   POST /hr/probations/:id/checkin         { day, rating, notes }        (manager or HR)
 *   POST /hr/probations/:id/decide          { outcome, note, extendTo? }  (HR Manager; PIN to end)
 *   GET  /hr/contracts
 *   GET  /hr/compliance | POST /hr/compliance/:itemId  { done }
 *   GET  /hr/letters ?employeeId            someone's letters (HR, no id: the queue)
 *   POST /hr/letters                        { employeeId?, type, addressee, purpose }
 *   POST /hr/letters/:id/draft
 *   POST /hr/letters/:id/issue              { body }                      (salary: HR Manager + PIN)
 *   POST /hr/letters/:id/decline            { note }
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import { z } from "zod";
import { validateBody, validateParams, validateQuery } from "@/shared/middlewares/validate";
import { ApiError, type ApiResponse } from "@/shared/types";
import { actorFromRequest, requestContextFrom } from "@/modules/core/public";
import { getAuthState } from "@/modules/core/identity/sessions";
import { viewerFor } from "../../services/records";
import * as D from "../../services/documents";
import * as P from "../../services/probation";
import * as L from "../../services/letters";

const paperworkRouter = Router();

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);
const ok = <T>(res: Response, data: T, status = 200, message?: string) => {
  res.setHeader("Cache-Control", "no-store");
  return res.status(status).json({ success: true, data, message } satisfies ApiResponse<T>);
};

const PATHS = /^\/(files|documents|probations|contracts|compliance|letters)(\/|$)/;
paperworkRouter.use((req, _res, next) => {
  if (!PATHS.test(req.path)) return next();
  if (getAuthState(req).aal < 2) return next(new ApiError("Sign in with two-step verification to use YPF People", 403, "MFA_REQUIRED"));
  next();
});

const viewer = (req: Request) => viewerFor(req.User!.constituentId, req.User!.roles);
const ctx = (req: Request) => ({ actor: actorFromRequest(req), auth: getAuthState(req), request: requestContextFrom(req) });
const Id = z.object({ id: z.uuid() });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const ForEmployee = z.object({ employeeId: z.uuid().optional() });

// ─── Files and documents ────────────────────────────────────────────────────

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: D.MAX_FILE_BYTES, files: 1 } }).single("file");
paperworkRouter.post(
  "/files",
  (req, res, next) =>
    upload(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) return next(new ApiError(err.code === "LIMIT_FILE_SIZE" ? "Files can be up to 8 MB" : "Upload one file in the 'file' field", 400));
      next(err);
    }),
  wrap(async (req, res) => {
    if (!req.file) throw new ApiError("Choose a file to upload", 400);
    const c = ctx(req);
    ok(res, await D.uploadPeopleFile(await viewer(req), { buffer: req.file.buffer, originalname: req.file.originalname }, c.actor, c.request), 201);
  }),
);

paperworkRouter.get(
  "/documents",
  validateQuery(ForEmployee),
  wrap(async (req, res) => ok(res, await D.listDocuments(await viewer(req), (req.Query as { employeeId?: string }).employeeId))),
);

paperworkRouter.post(
  "/documents",
  validateBody(
    z.object({
      employeeId: z.uuid().optional(),
      category: z.enum(["CONTRACT", "ID", "CERTIFICATE", "STATUTORY", "MEDICAL", "LETTER", "OTHER"]),
      name: z.string().trim().min(2).max(160),
      fileId: z.uuid(),
      expiresAt: date.nullable().default(null),
    }),
  ),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await D.addDocument(await viewer(req), req.Body, c.actor, c.request), 201, "Document added");
  }),
);

paperworkRouter.get(
  "/documents/:id/link",
  validateParams(Id, 404),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await D.documentLink(await viewer(req), req.params.id as string, c.actor, c.request));
  }),
);

paperworkRouter.post(
  "/documents/:id/check",
  validateParams(Id, 404),
  validateBody(z.object({ ok: z.boolean(), note: z.string().max(500).default("") })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await D.checkDocument(await viewer(req), req.params.id as string, req.Body.ok, req.Body.note, c.actor, c.request);
    ok(res, null, 200, req.Body.ok ? "Marked as checked" : "Sent back");
  }),
);

// ─── Probation ──────────────────────────────────────────────────────────────

paperworkRouter.get("/probations", wrap(async (req, res) => ok(res, await P.listProbations(await viewer(req)))));

paperworkRouter.post(
  "/probations/:id/checkin",
  validateParams(Id, 404),
  validateBody(z.object({ day: z.union([z.literal(30), z.literal(60), z.literal(90)]), rating: z.number().int().min(1).max(5), notes: z.string().max(2000) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await P.saveCheckin(await viewer(req), req.params.id as string, req.Body.day, req.Body.rating, req.Body.notes, c.actor, c.request);
    ok(res, null, 200, "Check-in saved");
  }),
);

paperworkRouter.post(
  "/probations/:id/decide",
  validateParams(Id, 404),
  validateBody(z.object({ outcome: z.enum(["CONFIRMED", "EXTENDED", "ENDED"]), note: z.string().max(2000), extendTo: date.optional() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await P.decideProbation(await viewer(req), req.params.id as string, req.Body.outcome, req.Body.note, req.Body.extendTo, c.actor, c.auth, c.request));
  }),
);

// ─── Contracts and compliance ───────────────────────────────────────────────

paperworkRouter.get("/contracts", wrap(async (req, res) => ok(res, await P.listContracts(await viewer(req)))));
paperworkRouter.get("/compliance", wrap(async (req, res) => ok(res, await P.complianceCalendar(await viewer(req)))));
paperworkRouter.post(
  "/compliance/:itemId",
  validateParams(z.object({ itemId: z.string().regex(/^[a-z0-9-]{3,120}$/i) }), 404),
  validateBody(z.object({ done: z.boolean() })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await P.markCompliance(await viewer(req), req.params.itemId as string, req.Body.done, c.actor, c.request);
    ok(res, null);
  }),
);

// ─── Letters ────────────────────────────────────────────────────────────────

paperworkRouter.get(
  "/letters",
  validateQuery(ForEmployee),
  wrap(async (req, res) => ok(res, await L.listLetters(await viewer(req), (req.Query as { employeeId?: string }).employeeId))),
);

paperworkRouter.post(
  "/letters",
  validateBody(z.object({ employeeId: z.uuid().optional(), type: z.enum(L.LETTER_TYPES), addressee: z.string().max(200).default(""), purpose: z.string().max(500) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await L.requestLetter(await viewer(req), req.Body, c.actor, c.request), 201, "Letter requested");
  }),
);

paperworkRouter.post("/letters/:id/draft", validateParams(Id, 404), wrap(async (req, res) => ok(res, await L.draftLetter(await viewer(req), req.params.id as string))));

paperworkRouter.post(
  "/letters/:id/issue",
  validateParams(Id, 404),
  validateBody(z.object({ body: z.string().max(20_000) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    ok(res, await L.issueLetter(await viewer(req), req.params.id as string, req.Body.body, c.actor, c.auth, c.request), 200, "Letter issued");
  }),
);

paperworkRouter.post(
  "/letters/:id/decline",
  validateParams(Id, 404),
  validateBody(z.object({ note: z.string().max(500) })),
  wrap(async (req, res) => {
    const c = ctx(req);
    await L.declineLetter(await viewer(req), req.params.id as string, req.Body.note, c.actor, c.request);
    ok(res, null, 200, "Letter declined");
  }),
);

export default paperworkRouter;
