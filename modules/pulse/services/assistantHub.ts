/**
 * What the Pulse assistant (GTAI) can look at: read-only tools that run with the caller's own rights. Each area
 * registers its own and returns only what that person may see. Tools never change anything.
 *
 * CONTRACT. `registerAssistantTools(key, factory)`; the factory gets the viewer and an `out` object it can put rows,
 * links and follow-up questions on (so a link on the answer is never made up by the model).
 */
import type { AiTool } from "@/modules/core/public";
import type { Viewer } from "./respond/access";

export interface AnswerExtras {
  rows: [string, string][];
  links: { label: string; href: string }[];
  followUps: string[];
}
export type ToolFactory = (viewer: Viewer, out: AnswerExtras) => AiTool<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any
const factories = new Map<string, ToolFactory>();
export const registerAssistantTools = (key: string, f: ToolFactory): void => void factories.set(key, f);
export const emptyExtras = (): AnswerExtras => ({ rows: [], links: [], followUps: [] });
export const toolsFor = (v: Viewer, out: AnswerExtras): AiTool<any>[] => [...factories.values()].flatMap((f) => f(v, out)); // eslint-disable-line @typescript-eslint/no-explicit-any
