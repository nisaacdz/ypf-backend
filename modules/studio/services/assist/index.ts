/**
 * The assistant's reach into the other Studio areas: lookups in the person's own scope (tools.ts) and the buttons on
 * the cards it makes (plan, design, video). Importing this registers them with services/ai (tools.ts, actions.ts).
 * Everything runs as the signed-in person through the Creative, Work and Publishing services, and the assistant never
 * submits, approves or publishes.
 */
import { ApiError } from "@/shared/types";
import { registerAssistantAction } from "../ai/actions";
import { designAction } from "./design";
import { planAction } from "./plan";
import "./tools";
import { videoAction } from "./video";

registerAssistantAction("plan", planAction);
registerAssistantAction("design", designAction);
registerAssistantAction("video", videoAction);
// Result cards that only link to a screen have no buttons.
for (const kind of ["template", "posts", "requests"]) {
  registerAssistantAction(kind, async () => {
    throw new ApiError("That result has no buttons. Open it from its link.", 422, "NO_ACTIONS");
  });
}
