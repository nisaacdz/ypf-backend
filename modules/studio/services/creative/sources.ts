/**
 * What this area puts in the shared inbox: brand-kit proposals waiting for the comms lead (the
 * "needs you" list), and, as notifications, comments on your designs and decisions on your proposals.
 */
import { and, desc, eq, gte, inArray, ne } from "drizzle-orm";
import dbClient from "@/configs/db";
import { StudioBrandProposals, StudioDesignComments, StudioDesigns } from "../../db/schema";
import { StudioRoles } from "../../policies";
import { registerNoteSource, registerTaskSource } from "../sources";

let registered = false;
export function registerCreativeSources(): void {
  if (registered) return;
  registered = true;

  registerTaskSource("creative.brand", async (v) => {
    if (!v.roles.includes(StudioRoles.COMMS_LEAD)) return [];
    const rows = await dbClient.db
      .select()
      .from(StudioBrandProposals)
      .where(and(eq(StudioBrandProposals.status, "PENDING"), ne(StudioBrandProposals.proposedBy, v.constituentId)))
      .orderBy(desc(StudioBrandProposals.createdAt))
      .limit(20);
    return rows.map((r) => ({ id: `brand-${r.id}`, kind: "BRAND" as const, title: "Brand kit change to decide", detail: r.reason.slice(0, 160), href: "/settings?tab=brand", at: r.createdAt.toISOString() }));
  });

  registerNoteSource("creative", async (v, since) => {
    const mine = await dbClient.db.select({ id: StudioDesigns.id, title: StudioDesigns.title }).from(StudioDesigns).where(eq(StudioDesigns.ownerId, v.constituentId));
    const titles = new Map(mine.map((d) => [d.id, d.title]));
    const comments = mine.length
      ? await dbClient.db
          .select()
          .from(StudioDesignComments)
          .where(and(inArray(StudioDesignComments.designId, mine.map((d) => d.id)), ne(StudioDesignComments.authorId, v.constituentId), gte(StudioDesignComments.createdAt, since)))
          .orderBy(desc(StudioDesignComments.createdAt))
          .limit(30)
      : [];
    const decided = await dbClient.db
      .select()
      .from(StudioBrandProposals)
      .where(and(eq(StudioBrandProposals.proposedBy, v.constituentId), inArray(StudioBrandProposals.status, ["APPROVED", "DECLINED"]), gte(StudioBrandProposals.decidedAt, since)));
    return [
      ...comments.map((c) => ({ id: `design-comment-${c.id}`, at: c.createdAt.toISOString(), title: `Comment on ${titles.get(c.designId) ?? "your design"}`, body: c.body.slice(0, 200), href: `/designs/${c.designId}`, tone: "info" as const })),
      ...decided.map((p) => ({
        id: `brand-decision-${p.id}`,
        at: (p.decidedAt ?? p.createdAt).toISOString(),
        title: p.status === "APPROVED" ? "Your brand kit change is live" : "Your brand kit change was declined",
        body: p.comment,
        href: "/settings?tab=brand",
        tone: p.status === "APPROVED" ? ("good" as const) : ("bad" as const),
      })),
    ];
  });
}
