/**
 * Global search across what Pulse holds. Each area registers what it can find and what permission is needed to see it;
 * search only asks the sources the person is allowed to use, and each source must still limit rows to what that person may see.
 *
 * CONTRACT. `registerSearchSource(key, { kind, permission, find })`. `find` gets the text (2+ characters, already trimmed) and
 * the viewer and returns at most 8 hits: `href` is an app path, `ref` a short badge (severity, status, number).
 */
import logger from "@/configs/logger";
import type { Viewer } from "./respond/access";
import { holds } from "./respond/access";

export interface SearchHit {
  id: string;
  kind: string;
  title: string;
  ref: string | null;
  href: string;
}
interface SearchSource {
  kind: string;
  /** Any one of these lets the person search this source. */
  permission: string | string[];
  find: (q: string, v: Viewer) => Promise<SearchHit[]>;
}
const sources = new Map<string, SearchSource>();
export const registerSearchSource = (key: string, s: SearchSource): void => void sources.set(key, s);

export async function searchAll(q: string, v: Viewer): Promise<SearchHit[]> {
  const text = q.trim();
  if (text.length < 2) return [];
  const mine = [...sources.entries()].filter(([, s]) => [s.permission].flat().some((p) => holds(v.subject, p)));
  const results = await Promise.all(
    mine.map(async ([key, s]) => {
      try {
        return (await s.find(text, v)).slice(0, 8);
      } catch (e) {
        logger.warn({ err: e, source: key }, "Pulse search source failed");
        return [];
      }
    }),
  );
  return results.flat();
}
