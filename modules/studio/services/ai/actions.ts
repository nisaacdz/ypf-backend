/**
 * The buttons under an assistant result (open, refine, add sizes, save as template, add to the board…).
 *
 * A card's actions belong to the area that makes it: designs and videos to creative, requests to work,
 * posts to publishing. Each area registers a handler for its card kind with `registerAssistantAction`.
 * Until an area has, the server says so honestly (501 NOT_CONNECTED) instead of pretending.
 */
import { ApiError } from "@/shared/types";
import type { Caller } from "../creative/access";

export interface AssistantCardRow {
  kind: string;
  [k: string]: unknown;
}
export interface ActionContext {
  viewerId: string;
  /** The signed-in person with their session, exactly as the direct endpoints see them: every service checks their rights. */
  caller: Caller;
  chatId: string;
  card: AssistantCardRow;
  action: { type: string; [k: string]: unknown };
}
export interface ActionReply {
  text: string;
  /** New cards shown under the reply. */
  cards?: AssistantCardRow[];
  /** The card that was acted on, as it should be kept (its status, what was added…). */
  card?: AssistantCardRow;
  followUps?: string[];
}
export type ActionHandler = (ctx: ActionContext) => Promise<ActionReply | void>;

const handlers = new Map<string, ActionHandler>();
export const registerAssistantAction = (cardKind: string, handler: ActionHandler) => void handlers.set(cardKind, handler);

const AREAS: Record<string, string> = {
  design: "Designs",
  video: "Videos",
  template: "Designs",
  plan: "Requests",
  posts: "Calendar",
  requests: "Requests",
};

export async function runAssistantAction(ctx: ActionContext): Promise<ActionReply | void> {
  const h = handlers.get(ctx.card.kind);
  if (h) return h(ctx);
  if (ctx.card.kind === "rows") throw new ApiError("That result has no buttons.", 422, "NO_ACTIONS");
  throw new ApiError(
    `Making and changing ${AREAS[ctx.card.kind] ? AREAS[ctx.card.kind].toLowerCase() : "that"} from the assistant isn't connected yet. Open ${AREAS[ctx.card.kind] ?? "the right screen"} to do it.`,
    501,
    "NOT_CONNECTED",
  );
}
