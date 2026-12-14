/**
 * Game day: a harmless practice incident. It is a real incident record with the chosen playbook's steps as tasks, flagged as a
 * drill, so the team can rehearse (open, move through the stages, post a practice update, write a review) without waking anyone,
 * posting to the status page, reaching the board, or counting in the numbers.
 */
import { ApiError } from "@/shared/types";
import { getPlaybook } from "./playbooks";
import type { Caller, Viewer } from "../access";
import { openIncident } from "./lifecycle";

export async function startGameDay(c: Caller, v: Viewer, playbookKey: string) {
  const pb = await getPlaybook(playbookKey);
  if (!pb) throw new ApiError("Choose a playbook to practise.", 400);
  return openIncident(c, v, {
    title: `Game day: ${pb.title}`,
    summary: `A practice run of the "${pb.title}" playbook. Nothing here is real: no alerts were raised, nothing will be posted to the status page, and it is left out of the monthly numbers.`,
    severity: "sev3",
    category: "other",
    drill: true,
    playbook: playbookKey,
  });
}
