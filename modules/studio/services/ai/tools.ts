/**
 * What the Studio assistant can look at: read-only tools that run with the
 * caller's own rights. Every area adds its own through `registerAssistantTools`
 * (library: "which photos aren't cleared to post"; publishing: "what's scheduled";
 * work: "what's waiting for me") and only ever returns what that person may see.
 * Whatever a tool returns passes through `stripRestricted` first (no consent
 * evidence, no children's identifying fields), and the gateway redacts personal
 * identifiers and checks every figure in the answer against the tool results.
 *
 * A tool can also put rows, links and follow-up questions on the answer card
 * through `out`; those come from the server, so a link is never made up by the model.
 */
import { z } from "zod";
import type { AiTool } from "@/modules/core/public";
import { budgetFor, limitFor, monthOf, spentIn } from "./budget";
import { stripRestricted } from "./safeguards";

export interface AssistantViewer {
  constituentId: string;
}
export interface AnswerExtras {
  rows: [string, string][];
  links: { label: string; href: string }[];
  followUps: string[];
  /** Result cards (a plan to act on…). Built by the server from validated tool input, never copied from the model's text. */
  cards: { kind: string; [k: string]: unknown }[];
}
export type ToolFactory = (viewer: AssistantViewer, out: AnswerExtras) => AiTool<any>[]; // eslint-disable-line @typescript-eslint/no-explicit-any

const factories = new Map<string, ToolFactory>();
/** Keyed, so loading a module twice doesn't register twice. */
export const registerAssistantTools = (key: string, factory: ToolFactory) => void factories.set(key, factory);

export const emptyExtras = (): AnswerExtras => ({ rows: [], links: [], followUps: [], cards: [] });

const GUIDE: Record<string, { title: string; text: string; link: { label: string; href: string } }> = {
  vertical_video: {
    title: "Make a vertical video",
    text: "Open Videos and start a project from your footage. Press Subtitles, then Highlights for a short cut, tick 9:16 under Shapes and press Render. Studio follows the speaker when it reframes.",
    link: { label: "Videos", href: "/videos" },
  },
  design: {
    title: "Make a post or flyer",
    text: "Go to Designs, New design and pick a template (Event recap, Impact stat, Quote card). Drop in photos from the library and change the words. The logo, colours and fonts are locked. Then Resize for each channel, Write captions and Check.",
    link: { label: "Designs", href: "/designs" },
  },
  consent: {
    title: "Is a photo cleared to post?",
    text: "A photo can go on social media only when everyone who can be recognised in it has consent for that use, or their face is blurred. Under-18s need a parent or guardian's consent. The Library shows each item's status; filter by Needs consent. Older photos without forms are not for publication.",
    link: { label: "Library", href: "/library?consent=needs_consent" },
  },
  review: {
    title: "Review and publishing",
    text: "A post goes to review before it can be scheduled. A reviewer approves it, never its author, and sensitive posts need two different approvals. Any edit after approval sends it back to review. Consent is checked again when the post is scheduled and again when it publishes.",
    link: { label: "To review", href: "/review" },
  },
  requests: {
    title: "Ask the media team for something",
    text: "Other teams ask for a design, video or flyer on the Requests board with a brief and a deadline. The comms lead assigns it, and it moves from To do to Doing, Review and Done.",
    link: { label: "Requests", href: "/requests" },
  },
  ai_budget: {
    title: "The AI budget",
    text: "Every AI action has a price shown before you use it. Each use is added to the month's total. When YPF's total or a person's limit is reached, AI tools pause until the 1st or until the comms lead raises the limit. Everything else keeps working.",
    link: { label: "AI budget", href: "/settings?tab=ai" },
  },
  captions: {
    title: "Captions and hashtags",
    text: "Open a design and press Write captions. Studio drafts text, hashtags and alt text for each channel in YPF's tone, using only facts from the event. They are drafts: read them, edit them, and never add a child's name unless consent allows it.",
    link: { label: "Designs", href: "/designs" },
  },
};

function builtIn(viewer: AssistantViewer, out: AnswerExtras): AiTool<any>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    {
      name: "ai_budget",
      description: "YPF's AI spend this month against its limit, and this person's own spend against their limit (Ghana cedis).",
      input: z.object({}),
      async run() {
        const month = monthOf();
        const b = await budgetFor(month);
        const [total, mine, lim] = await Promise.all([spentIn(month), spentIn(month, viewer.constituentId), limitFor(viewer.constituentId, b.perUser)]);
        out.rows.push(["YPF this month", `GHS ${total} of GHS ${b.cap}`], ["You this month", `GHS ${mine} of GHS ${lim.limit}`]);
        out.links.push({ label: "AI budget", href: "/settings?tab=ai" });
        return { month, ypfSpentGhs: total, ypfLimitGhs: b.cap, yourSpentGhs: mine, yourLimitGhs: lim.limit };
      },
    },
    {
      name: "studio_guide",
      description: "Step-by-step help for how to do something in Studio.",
      input: z.object({ topic: z.enum(Object.keys(GUIDE) as [string, ...string[]]).describe("Which how-to") }),
      async run({ topic }: { topic: string }) {
        const g = GUIDE[topic];
        out.links.push(g.link);
        return { title: g.title, steps: g.text };
      },
    },
  ];
}

/** The tools for one request, each wrapped so restricted fields never get out. */
export function toolsFor(viewer: AssistantViewer, out: AnswerExtras): AiTool<any>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const all = [...builtIn(viewer, out), ...[...factories.values()].flatMap((f) => f(viewer, out))];
  return all.map((t) => ({ ...t, run: async (input: unknown, ctx: { actor: never }) => stripRestricted(await t.run(input, ctx)) }));
}
