/**
 * Natural-language search turned into the library's filters. A deterministic keyword reader:
 * it never builds SQL and never calls a model, so it's free and can't be talked into anything.
 * (An AI-assisted reader would go through the AI gateway with guardAiSpend/recordAiSpend.)
 */
import { StudioPermissions as P } from "../../policies";
import { listEvents } from "./events";
import { accessFor, type Viewer } from "./access";

export interface SearchFilters {
  text: string;
  kind: "photo" | "video" | null;
  eventId: string | null;
  consent: "clear" | null;
  orientation: "portrait" | "landscape" | null;
}

const NOISE = /\b(photos?|pictures?|images?|videos?|clips?|footage|of|the|with|from|in|at|and|a|an|for|can|we|post|publish|use|safe|to|ready|cleared|vertical|portrait|story|wide|landscape|banner)\b/g;

export async function interpretSearch(v: Viewer, q: string): Promise<SearchFilters> {
  const access = accessFor(v, P.LIBRARY_READ);
  const t = q.toLowerCase().slice(0, 200);
  const events = await listEvents(access);
  const word = (s: string) => s.toLowerCase().split(/\s+/)[0];
  const event = events.find((e) => (word(e.name).length > 3 && t.includes(word(e.name))) || (e.programme && word(e.programme).length > 3 && t.includes(word(e.programme))));
  return {
    text: t.replace(NOISE, " ").replace(/\s+/g, " ").trim(),
    kind: /video|clip|footage/.test(t) ? "video" : /photo|picture|image/.test(t) ? "photo" : null,
    eventId: event?.id ?? null,
    consent: /can (we )?(post|publish|use)|cleared|safe to post|ready/.test(t) ? "clear" : null,
    orientation: /vertical|portrait|story/.test(t) ? "portrait" : /wide|landscape|banner/.test(t) ? "landscape" : null,
  };
}
