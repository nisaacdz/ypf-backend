/**
 * The buttons under a design the assistant drafted: open, discard, refine, add sizes, save as a template, draft a post.
 * Every one goes through the Creative or Publishing service as the signed-in person, so the same permission, scope and
 * safeguarding checks apply as on the direct endpoints. The assistant drafts only: a post it makes is a draft in
 * the author's name, and nothing is ever submitted, approved or published from here.
 */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import type { ActionContext, ActionReply, AssistantCardRow } from "../ai/actions";
import { createDesign, deleteDesign, getDesign, saveDesign } from "../creative/designs";
import { sizeOf } from "../creative/formats";
import { templateFromDesign } from "../creative/templates";
import { readerOf } from "../publishing/access";
import { createPost, CreatePost } from "../publishing/posts";
import { actionBody, auditAssistant, MADE_WITH, nextVersion } from "./common";
import { composeScene, formatLabel, refineBrief, type DesignBrief } from "./brief";
import { pickMedia, scopeOf } from "./media";
import type { Caller } from "../creative/access";

interface Variant { format: string; scene: unknown[]; pages?: unknown[][] }
interface Snap { n: number; brief: DesignBrief; variants: Variant[]; note?: string; at: string }
export interface DesignCard extends AssistantCardRow { kind: "design"; designId: string; brief: DesignBrief; version: number; status: "draft" | "opened" | "discarded"; note?: string; versions?: Snap[] }

const snap = (n: number, brief: DesignBrief, variants: Variant[], note?: string): Snap => ({ n, brief, variants, note, at: new Date().toISOString() });

/** Makes the design for a brief, in the person's name, flagged as made with AI, and returns its card. */
export async function makeDesignCard(c: Caller, brief: DesignBrief): Promise<DesignCard> {
  const variants = [{ format: brief.format, scene: composeScene(brief, brief.format) }];
  const d = await createDesign(c, { title: brief.headline, variants }, MADE_WITH);
  await auditAssistant(c, "design_drafted", { type: "design", id: d.id }, { aiTouched: true, format: brief.format });
  return { kind: "design", designId: d.id, brief, version: 1, status: "draft", note: "First draft. Tell me what to change, or open it to edit.", versions: [snap(1, brief, variants as Variant[])] };
}

const Sizes = z.object({ formats: z.array(z.string().max(40).refine((f) => sizeOf(f) !== null, "Unknown size")).min(1).max(8) });
const Refine = z.object({ note: z.string().trim().max(500).default("") });
const Restore = z.object({ n: z.number().int().min(1).max(500) });
const Template = z.object({ name: z.string().trim().max(80).default("") });
const Draft = z.object({ channels: z.array(z.enum(["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp"])).min(1).max(4).default(["instagram"]) });

const formatsOf = (variants: Variant[]) => variants.map((v) => v.format);

export async function designAction(ctx: ActionContext): Promise<ActionReply | void> {
  const c = ctx.caller;
  const card = ctx.card as DesignCard;
  const type = ctx.action.type;
  const save = (card2: DesignCard, text = ""): ActionReply => ({ text, card: card2 });

  if (type === "opened") return save({ ...card, status: "opened" });
  if (type === "discard") {
    if (z.uuid().safeParse(card.designId).success) await deleteDesign(c, card.designId);
    await auditAssistant(c, "design_discarded", { type: "design", id: card.designId });
    return save({ ...card, status: "discarded" });
  }
  if (!z.uuid().safeParse(card.designId).success) throw new ApiError("That design is no longer here.", 404);
  const design = await getDesign(c, card.designId).catch((e) => {
    if (e instanceof ApiError && e.statusCode === 404) throw new ApiError("That design was deleted.", 404);
    throw e;
  });
  const variants = design.variants as Variant[];

  if (type === "restore") {
    const { n } = actionBody(Restore, ctx);
    const s = card.versions?.find((v) => v.n === n);
    if (!s) throw new ApiError("That version isn't kept any more.", 404);
    await saveDesign(c, card.designId, { title: s.brief.headline, variants: s.variants }, MADE_WITH);
    await auditAssistant(c, "design_restored", { type: "design", id: card.designId }, { aiTouched: true, version: n });
    return save({ ...card, brief: s.brief, version: n, note: `Back to version ${n}.` }, `Restored version ${n}.`);
  }
  if (type === "refine") {
    const { note } = actionBody(Refine, ctx);
    const next = refineBrief(card.brief, note || "try another layout");
    let brief = next.brief;
    if (/\b(photo|picture|image)\b/i.test(note) && !/\b(text only|no photo|without)\b/i.test(note)) {
      const [p] = await pickMedia(await scopeOf(ctx.viewerId), "photo", note.replace(/\b(different|another|new|photo|picture|image)\b/gi, "") || brief.prompt);
      if (p) { brief = { ...brief, photoId: p.id, style: "band" }; next.changes.push("a photo"); }
    }
    const formats = brief.format !== card.brief.format ? [brief.format, ...formatsOf(variants).filter((f) => f !== brief.format)] : formatsOf(variants);
    const out = formats.map((format) => ({ format, scene: composeScene(brief, format) }));
    await saveDesign(c, card.designId, { title: brief.headline, variants: out }, MADE_WITH);
    const n = nextVersion(card);
    await auditAssistant(c, "design_refined", { type: "design", id: card.designId }, { aiTouched: true, version: n });
    return save({ ...card, brief, version: n, versions: [...(card.versions ?? []), snap(n, brief, out, next.changes.join(", "))].slice(-10), note: `Version ${n}: ${next.changes.join(", ")}.` });
  }
  if (type === "sizes") {
    const { formats } = actionBody(Sizes, ctx);
    const add = formats.filter((f) => !formatsOf(variants).includes(f));
    if (!add.length) return save(card, "Those sizes are already there.");
    if (variants.length + add.length > 12) throw new ApiError("A design can have up to 12 sizes.", 422);
    const out = [...variants, ...add.map((format) => ({ format, scene: composeScene(card.brief, format) }))];
    await saveDesign(c, card.designId, { variants: out }, MADE_WITH);
    await auditAssistant(c, "design_sizes_added", { type: "design", id: card.designId }, { aiTouched: true, formats: add });
    return save({ ...card, note: `Added ${add.length} size${add.length === 1 ? "" : "s"}: ${add.map(formatLabel).join(", ")}.`, versions: card.versions?.map((v) => (v.n === card.version ? { ...v, variants: out } : v)) });
  }
  if (type === "template") {
    const { name } = actionBody(Template, ctx);
    const t = await templateFromDesign(c, card.designId, { name: name || design.title, category: "Made with the assistant", description: card.brief.prompt.slice(0, 280), lockBrand: true });
    await auditAssistant(c, "template_saved", { type: "design", id: card.designId }, { aiTouched: true, templateId: t.id });
    return { text: `Saved **${t.name}** as a template. It stays a draft until the comms lead publishes it.`, cards: [{ kind: "template", templateId: t.id, name: t.name, designId: card.designId }] };
  }
  if (type === "post") {
    const { channels } = actionBody(Draft, ctx);
    const b = card.brief;
    const words = [b.headline, b.sub, b.cta].filter(Boolean).join("\n\n");
    const input = CreatePost.parse({
      title: b.headline,
      subject: { kind: "design", id: card.designId },
      channels: channels.map((platform) => ({ platform, caption: words.slice(0, 2000), altText: `Graphic with the words: ${b.headline}`.slice(0, 300) })),
      sensitive: [],
      campaign: null,
    });
    const id = await createPost(c, await readerOf(c.userId), input);
    await auditAssistant(c, "post_drafted", { type: "post", id }, { aiTouched: true, channels, designId: card.designId });
    return { text: "I drafted a post from this design. It's a draft in your name: read the words, check the consent line, then send it for review from the post page. I can't submit, approve or publish anything.", cards: [{ kind: "posts", postIds: [id], title: b.headline }] };
  }
  throw new ApiError("The assistant can't do that to a design.", 422, "UNKNOWN_ACTION");
}
