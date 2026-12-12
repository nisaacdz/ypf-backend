/**
 * Brand and safety check. Deterministic rules over the saved design, so it costs nothing and
 * gives the same answer every time (no AI is involved, and the design is not marked AI-touched):
 * banned words, colours and fonts against the brand kit, the logo, text size and contrast,
 * alt text, and (when the library is connected) consent and names near pictures of children.
 * The result is stored for the exact content it checked; any later edit makes it stale.
 */
import dbClient from "@/configs/db";
import { StudioBrandChecks, StudioFonts, type CheckItemJson, type SceneJson, type VariantJson } from "../../db/schema";
import { StudioPermissions as P } from "../../policies";
import type { Caller } from "./access";
import { getBrandKit } from "./brandKit";
import { assetIdsOf, loadDesign, visibleTo, type DesignRow } from "./designAccess";
import { contrast, isHex, sizeOf } from "./formats";
import { factsFor } from "./hooks";
import { ApiError } from "@/shared/types";

/** Tints of the brand colours the built-in templates use, plus plain white and black. */
const ALLOWED_EXTRA = new Set(["#ffffff", "#000000", "#e9ddf7", "#cdb8ea", "#bfe3de"]);
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown, d: number): number => (typeof v === "number" ? v : d);

const flat = (variants: VariantJson[]) => variants.flatMap((v) => [v.scene, ...(v.pages ?? [])].flat().map((el) => ({ el })));

/** The flat colour behind a text element: the topmost solid rectangle under its centre. */
function backgroundOf(scene: SceneJson[], index: number): string | null {
  const t = scene[index];
  const cx = num(t.x, 0) + num(t.w, 0) / 2;
  const cy = num(t.y, 0) + num(t.h, 0) / 2;
  for (let i = index - 1; i >= 0; i--) {
    const e = scene[i];
    const covers = cx >= num(e.x, 0) && cx <= num(e.x, 0) + num(e.w, 0) && cy >= num(e.y, 0) && cy <= num(e.y, 0) + num(e.h, 0);
    if (!covers || e.hidden === true) continue;
    if (e.type === "image") return null; // a photo: can't know
    if (e.type === "rect" && isHex(e.fill) && num(e.opacity, 1) >= 0.95 && !e.gradient) return str(e.fill);
  }
  return null;
}

export async function runChecks(d: DesignRow): Promise<CheckItemJson[]> {
  const [kit, fonts] = await Promise.all([getBrandKit(), dbClient.db.select({ name: StudioFonts.name }).from(StudioFonts)]);
  const items: CheckItemJson[] = [];
  const all = flat(d.variants);
  const els = all.map((x) => x.el);

  const palette = new Set([...kit.colors.map((c) => c.hex.toLowerCase()), ...ALLOWED_EXTRA]);
  const off = els.filter((e) => (isHex(e.color) && !palette.has(e.color.toLowerCase())) || (e.type === "rect" && isHex(e.fill) && !palette.has(e.fill.toLowerCase())));
  items.push(off.length ? { level: "warn", message: `${off.length} colour${off.length === 1 ? " isn't" : "s aren't"} in the brand kit` } : { level: "pass", message: "Colours are from the brand kit" });

  const brandFonts = new Set([...kit.fonts.map((f) => f.family.toLowerCase()), ...fonts.map((f) => f.name.toLowerCase())]);
  const wrongFont = els.filter((e) => e.type === "text" && str(e.fontFamily) && !brandFonts.has(str(e.fontFamily).toLowerCase()));
  items.push(wrongFont.length ? { level: "warn", message: `${wrongFont.length} text${wrongFont.length === 1 ? " uses a font" : "s use fonts"} that isn't a brand font` } : { level: "pass", message: "Fonts are brand fonts" });

  const logos = d.variants.filter((v) => [v.scene, ...(v.pages ?? [])][0].some((e) => e.type === "logo"));
  if (!logos.length) items.push({ level: "fail", message: "The YPF logo is missing" });
  else if (logos.length < d.variants.length) items.push({ level: "warn", message: "The YPF logo is missing from some sizes" });
  else if (els.filter((e) => e.type === "logo").some((e) => num(e.w, 100) < 5)) items.push({ level: "warn", message: "The YPF logo is very small: keep it readable with its clear space" });
  else items.push({ level: "pass", message: "YPF logo present" });

  const words = els.map((e) => str(e.text)).filter(Boolean).join("\n");
  const banned = kit.banned.filter((w) => w && new RegExp(`(^|[^\\p{L}])${escape(w)}($|[^\\p{L}])`, "iu").test(words));
  items.push(banned.length ? { level: "fail", message: `Avoid: ${banned.join(", ")} (see the tone guide)` } : { level: "pass", message: "Words match YPF's tone guide" });

  const tiny = els.filter((e) => e.type === "text" && num(e.size, 3) < 1.4);
  items.push(tiny.length ? { level: "warn", message: "Some text may be too small to read on a phone" } : { level: "pass", message: "Text is large enough on phones" });

  let low = 0;
  for (const v of d.variants) {
    const width = sizeOf(v.format)?.[0] ?? 1080;
    for (const scene of [v.scene, ...(v.pages ?? [])]) {
      scene.forEach((e, i) => {
        if (e.type !== "text" || !isHex(e.color)) return;
        const bg = backgroundOf(scene, i);
        if (!bg) return;
        const large = (num(e.size, 3) / 100) * width >= 24;
        if (contrast(e.color, bg) < (large ? 3 : 4.5)) low++;
      });
    }
  }
  items.push(low ? { level: "warn", message: `${low} text${low === 1 ? " has" : "s have"} low contrast against the colour behind (WCAG AA)` } : { level: "pass", message: "Text contrast passes WCAG AA over flat colours" });

  const hasPhoto = els.some((e) => e.type === "image" && !e.locked && (str(e.assetId) || str(e.src)));
  if (hasPhoto && (!d.copy.length || d.copy.some((c) => !c.altText.trim()))) items.push({ level: "warn", message: "Add alt text for the photos before this is published (Captions writes a draft)" });
  else if (hasPhoto) items.push({ level: "pass", message: "Alt text is written for each channel" });

  const ids = assetIdsOf(d.variants);
  if (ids.length) {
    const facts = await factsFor(ids);
    if (!facts) items.push({ level: "warn", message: "Consent and names near children's pictures can't be checked until the media library is connected" });
    else {
      let kidWithName = false;
      for (const a of facts) {
        const ok = a.consentStatus === "clear";
        if (a.consentStatus) items.push(ok ? { level: "pass", message: `Consent clear: ${a.title}` } : { level: "fail", message: `Consent: ${a.title} ${a.consentStatus === "needs_blur" ? "has faces to blur" : "can't be published without consent"}. It can't be published like this.` });
        if (a.possibleMinor && /\b[A-Z][a-z]+ [A-Z][a-z]+\b/.test(words)) kidWithName = true;
      }
      if (kidWithName) items.push({ level: "warn", message: "A child appears with a full name in the text: check the guardian agreed" });
    }
  }
  return items;
}

export async function brandCheckDesign(c: Caller, id: string): Promise<CheckItemJson[]> {
  c.need(P.LIBRARY_READ);
  c.refuseReadOnly();
  const d = await loadDesign(id);
  if (!(await visibleTo(c, d))) throw new ApiError("Design not found", 404);
  const results = await runChecks(d);
  await dbClient.db.insert(StudioBrandChecks).values({ subjectKind: "design", subjectId: id, subjectHash: d.contentHash, results, checkedBy: c.userId });
  return results;
}
