/**
 * The buttons under a content plan: add the items to the Requests board, or draft them (designs from the library's
 * cleared photos, videos from cleared footage). Requests go through Work's createRequest as the signed-in person
 * (staff of any app may ask; lead times apply), designs and videos through Creative. Nothing is assigned,
 * approved or published. Items already done are remembered on the card so a second press doesn't repeat them.
 */
import { z } from "zod";
import { ApiError } from "@/shared/types";
import type { ActionContext, ActionReply, AssistantCardRow } from "../ai/actions";
import { addDays } from "../../domain/requests";
import { createRequest } from "../work/requests";
import { workCaller } from "../publishing/access";
import { actionBody, auditAssistant } from "./common";
import { newBrief } from "./brief";
import { makeDesignCard } from "./design";
import { pickMedia, scopeOf } from "./media";
import { makeVideoCard } from "./video";

interface PlanItem { id: string; date: string; time: string; channels: string[]; type: "post" | "story" | "video" | "flyer"; title: string; idea: string; format: string }
interface PlanCard extends AssistantCardRow { kind: "plan"; items: PlanItem[]; added: string[]; drafted: string[]; topic: string | null }

const Ids = z.object({ ids: z.array(z.string().max(20)).min(1).max(12) });
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const message = (e: unknown) => (e instanceof ApiError ? e.message : "something went wrong");

export async function planAction(ctx: ActionContext): Promise<ActionReply | void> {
  const c = ctx.caller;
  const card = ctx.card as PlanCard;
  const type = ctx.action.type;
  if (type !== "plan-requests" && type !== "plan-draft") throw new ApiError("The assistant can't do that to a plan.", 422, "UNKNOWN_ACTION");
  const { ids } = actionBody(Ids, ctx);
  const picked = card.items.filter((i) => ids.includes(i.id));
  if (!picked.length) throw new ApiError("Pick at least one item from the plan.", 422, "NOTHING_PICKED");

  if (type === "plan-requests") {
    const made: string[] = [];
    const done: string[] = [];
    const skipped: string[] = [];
    for (const it of picked.filter((i) => !card.added.includes(i.id))) {
      try {
        const id = await createRequest(workCaller(c), {
          type: it.type,
          title: it.title,
          brief: `${it.idea} Goes out ${it.date} at ${it.time} on ${it.channels.join(", ")}.`,
          channels: it.channels,
          deadline: addDays(it.date, -2),
          eventId: null,
        });
        made.push(id);
        done.push(it.id);
      } catch (e) {
        if (e instanceof ApiError && e.statusCode === 403) throw e; // not allowed is an answer, not a skipped item
        skipped.push(`${it.title} (${message(e)})`);
      }
    }
    if (!made.length && skipped.length) throw new ApiError(`Nothing was added: ${skipped.join("; ")}`, 422, "PLAN_NOT_ADDED");
    if (made.length) await auditAssistant(c, "plan_requests_created", { type: "design_request", id: made[0] }, { aiTouched: true, count: made.length, requestIds: made });
    return {
      text: `Added ${plural(made.length, "item")} to the Requests board, each due two days before it goes out. Assign them there, or ask me to draft the designs.${skipped.length ? ` Not added: ${skipped.join("; ")}.` : ""}`,
      card: { ...card, added: [...card.added, ...done] },
      cards: made.length ? [{ kind: "requests", requestIds: made }] : undefined,
      followUps: ["Draft designs for the first week", "What's going out this week?"],
    };
  }

  const scope = await scopeOf(ctx.viewerId);
  const cards: AssistantCardRow[] = [];
  const done: string[] = [];
  const skipped: string[] = [];
  for (const it of picked.filter((i) => !card.drafted.includes(i.id)).slice(0, 6)) {
    try {
      if (it.type === "video") {
        const r = await makeVideoCard(c, scope, it.title, it.idea);
        if ("skipped" in r) { skipped.push(`${it.title}: ${r.skipped}`); continue; }
        cards.push(r.card);
      } else {
        const [photo] = it.type === "flyer" ? [] : await pickMedia(scope, "photo", `${it.title} ${it.idea}`);
        cards.push(await makeDesignCard(c, newBrief({ prompt: `${it.title}. ${it.idea}`, headline: it.title, sub: clip(it.idea, 100), format: it.format, photoId: photo?.id ?? null })));
      }
      done.push(it.id);
    } catch (e) {
      if (e instanceof ApiError && e.statusCode === 403) throw e;
      skipped.push(`${it.title}: ${message(e)}`);
    }
  }
  return {
    text: cards.length
      ? `Here ${cards.length === 1 ? "is 1 first draft" : `are ${cards.length} first drafts`}, one per plan item, in your name. Open any to edit, tell me what to change, or discard the ones you don't want.${skipped.length ? ` Not drafted: ${skipped.join("; ")}.` : ""}`
      : skipped.length ? `I couldn't draft those: ${skipped.join("; ")}.` : "Those are already drafted.",
    card: { ...card, drafted: [...card.drafted, ...done] },
    cards: cards.length ? cards : undefined,
  };
}
