/**
 * Photo edit operations and the responsible-AI rules (studio-management/06 §3), enforced here
 * on the server whatever the app's buttons allow.
 *
 * Allowed: crop, exposure/colour, presets, background removal, upscale, enhance, removing a small
 * stray object, and blurring faces. Blocked: generating or altering any real person's face, body,
 * clothing or expression; adding people or objects to a real event photo; masks over a face (AI
 * tools only; blur is how someone is hidden). Pixels are edited in the browser; the server keeps
 * the op stack, checks it, and records AI use.
 */
import { z } from "zod";
import { ApiError } from "@/shared/types";

const pct = z.number().min(0).max(100);
export const BoxSchema = z.object({ x: pct, y: pct, w: z.number().min(0.1).max(100), h: z.number().min(0.1).max(100) }).refine((b) => b.x + b.w <= 100.001 && b.y + b.h <= 100.001, "The box must stay inside the picture");

export const PhotoOpSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("crop"), format: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal("adjust"), exposure: z.number().min(-100).max(100), contrast: z.number().min(-100).max(100), saturation: z.number().min(-100).max(100), warmth: z.number().min(-100).max(100) }),
  z.object({ type: z.literal("preset"), name: z.string().trim().min(1).max(40) }),
  z.object({ type: z.literal("enhance") }),
  z.object({ type: z.literal("remove_bg") }),
  z.object({ type: z.literal("upscale"), factor: z.union([z.literal(2), z.literal(4)]) }),
  z.object({ type: z.literal("erase"), box: BoxSchema }),
  z.object({ type: z.literal("blur"), faceIds: z.array(z.uuid()).min(1).max(200) }),
]);
export type PhotoOp = z.infer<typeof PhotoOpSchema>;

/** What each AI-assisted op is billed and labelled as. */
export const AI_FEATURE: Partial<Record<PhotoOp["type"], string>> = {
  enhance: "studio.enhance",
  remove_bg: "studio.remove_bg",
  upscale: "studio.upscale",
  erase: "studio.erase",
};

/** Operations that are never allowed, by name, so the refusal says why instead of "invalid". */
const BLOCKED: Record<string, string> = {
  generate_person: "Studio never generates people.",
  generate_face: "Studio never generates or changes a real person's face.",
  alter_face: "Studio never generates or changes a real person's face.",
  swap_face: "Studio never swaps or changes a real person's face.",
  alter_body: "Studio never changes a real person's body or clothing.",
  change_expression: "Studio never changes a real person's expression.",
  insert_person: "Studio never adds people to a real event photo.",
  insert_object: "Studio never adds objects to a real event photo, because that changes what happened.",
  generative_fill: "Generative fill isn't available on photos of real events.",
  remove_logo: "Studio never removes YPF's or a partner's logo from someone else's content.",
};

export const REFUSED = "AI_OPERATION_BLOCKED";
/** An erase may remove a stray bin or sign, not a large part of the scene. */
export const MAX_ERASE_PERCENT = 20;

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export interface PhotoContext {
  faces: { id: string; box: { x: number; y: number; w: number; h: number } }[];
  facesChecked: boolean;
}

/** Throws ApiError (422) for anything blocked or malformed; returns the parsed ops. */
export function checkPhotoOps(raw: unknown, ctx: PhotoContext): PhotoOp[] {
  if (!Array.isArray(raw)) throw new ApiError("Send the edits as a list.", 400);
  if (raw.length > 60) throw new ApiError("That's more edits than one version can hold. Save, then continue.", 400);
  for (const op of raw) {
    const t = typeof op === "object" && op !== null ? (op as { type?: unknown }).type : undefined;
    if (typeof t === "string" && BLOCKED[t]) throw new ApiError(BLOCKED[t], 422, REFUSED);
  }
  const parsed = z.array(PhotoOpSchema).safeParse(raw);
  if (!parsed.success) throw new ApiError(parsed.error.issues[0]?.message ?? "One of the edits isn't valid.", 400);
  const ops = parsed.data;

  const known = new Set(ctx.faces.map((f) => f.id));
  for (const op of ops) {
    if (op.type === "erase") {
      if (!ctx.facesChecked) throw new ApiError("Mark the faces in this photo first, so AI can't touch a person.", 422, REFUSED);
      if (ctx.faces.some((f) => overlaps(op.box, f.box))) throw new ApiError("AI can't remove or change people. To hide someone, blur their face instead.", 422, "AI_FACE_BLOCKED");
      if ((op.box.w * op.box.h) / 100 > MAX_ERASE_PERCENT) throw new ApiError("That's too much of the picture to remove. AI is for small stray objects only, so it can't change what happened.", 422, REFUSED);
    }
    if (op.type === "blur") {
      const stray = op.faceIds.find((id) => !known.has(id));
      if (stray) throw new ApiError("One of the faces to blur isn't in this photo.", 422);
    }
  }
  return ops;
}

/** The AI features a stack uses (each once). */
export const aiFeaturesOf = (ops: readonly PhotoOp[]): string[] => [...new Set(ops.map((o) => AI_FEATURE[o.type]).filter((f): f is string => !!f))];
