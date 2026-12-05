import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { and, eq, inArray, isNull } from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import * as svc from "@/shared/services/applicationsService";

// No emails, SMS or account set-up from these tests.
vi.mock("@/shared/utils/email", async (orig) => ({
  ...(await orig<object>()),
  sendMembershipApplicationAcknowledgementEmail: vi.fn(async () => undefined),
}));
vi.mock("@/shared/utils/notify", async (orig) => ({
  ...(await orig<object>()),
  notifyMembershipAccepted: vi.fn(async () => undefined),
}));
vi.mock("@/shared/services/constituentsService", async (orig) => ({
  ...(await orig<object>()),
  onboardConstituent: vi.fn(async () => undefined),
}));


/**
 * The chapter and committee picked on the website's membership form: stored
 * with the application, checked for being open, and on approval the new
 * member is placed in the chapter they picked.
 */
describe("Membership application: chapter and committee preferences", () => {
  const tag = `mpref-${Date.now()}`;
  const emails: string[] = [];
  let photoId = "";
  let chapterId = "";
  let archivedChapterId = "";
  let committeeId = "";
  let boardId = "";
  const createdCommittees: string[] = [];

  const apply = (n: number, prefs: { chapter?: string; committee?: string }) => {
    const email = `${tag}-${n}@example.com`;
    emails.push(email);
    return svc.createMembershipApplication({
      constituent: {
        firstName: "Pref",
        lastName: `Test${n}`,
        email,
        phone: "0240000000",
        dateOfBirth: new Date("2000-01-01"),
        profilePhotoId: photoId,
      },
      commitmentStatement: "Test",
      willingToServe: true,
      preferredChapterId: prefs.chapter,
      preferredCommitteeId: prefs.committee,
    });
  };

  beforeAll(async () => {
    const [photo] = await dbClient.db
      .insert(schema.Media)
      .values({ externalId: `${tag}-photo`, type: "PICTURE", width: 1, height: 1, size: 1 })
      .returning({ id: schema.Media.id });
    photoId = photo.id;

    const [ch] = await dbClient.db
      .insert(schema.Chapters)
      .values({ name: `${tag} chapter`, country: "Ghana" })
      .returning({ id: schema.Chapters.id });
    chapterId = ch.id;
    const [arch] = await dbClient.db
      .insert(schema.Chapters)
      .values({ name: `${tag} old chapter`, country: "Ghana", archivedAt: new Date() })
      .returning({ id: schema.Chapters.id });
    archivedChapterId = arch.id;

    const [co] = await dbClient.db
      .insert(schema.Committees)
      .values({ name: `${tag} committee`, alias: `${tag}_committee` })
      .returning({ id: schema.Committees.id });
    committeeId = co.id;
    createdCommittees.push(co.id);

    const [board] = await dbClient.db
      .select({ id: schema.Committees.id })
      .from(schema.Committees)
      .where(eq(schema.Committees.alias, "management_board"))
      .limit(1);
    if (board) boardId = board.id;
    else {
      const [b] = await dbClient.db
        .insert(schema.Committees)
        .values({ name: `${tag} board`, alias: "management_board" })
        .returning({ id: schema.Committees.id });
      boardId = b.id;
      createdCommittees.push(b.id);
    }
  });

  afterAll(async () => {
    const people = emails.length
      ? await dbClient.db
          .select({ id: schema.Constituents.id })
          .from(schema.Constituents)
          .where(inArray(schema.Constituents.email, emails))
      : [];
    if (people.length) {
      await dbClient.db.delete(schema.Constituents).where(
        inArray(schema.Constituents.id, people.map((p) => p.id)),
      );
    }
    await dbClient.db.delete(schema.Media).where(eq(schema.Media.id, photoId));
    await dbClient.db.delete(schema.Chapters).where(inArray(schema.Chapters.id, [chapterId, archivedChapterId]));
    if (createdCommittees.length) {
      await dbClient.db.delete(schema.Committees).where(inArray(schema.Committees.id, createdCommittees));
    }
  });

  it("stores the picked chapter and committee and shows them to HR", async () => {
    const app = await apply(1, { chapter: chapterId, committee: committeeId });
    const detail = await svc.getMembershipApplicationById(app.id);
    expect(detail?.preferredChapter?.id).toBe(chapterId);
    expect(detail?.preferredCommittee?.id).toBe(committeeId);
  });

  it("places the member in the picked chapter on approval, not in the committee", async () => {
    const app = await apply(2, { chapter: chapterId, committee: committeeId });
    await svc.updateMembershipApplicationStatus(app.id, "ACCEPTED", "00000000-0000-0000-0000-000000000000");

    const [person] = await dbClient.db
      .select({ id: schema.Constituents.id })
      .from(schema.Constituents)
      .where(eq(schema.Constituents.email, emails[1]));
    const [member] = await dbClient.db
      .select({ id: schema.Members.id })
      .from(schema.Members)
      .where(and(eq(schema.Members.constituentId, person.id), isNull(schema.Members.endedAt)));
    expect(member).toBeTruthy();

    const chapters = await dbClient.db
      .select({ chapterId: schema.ChapterMemberships.chapterId })
      .from(schema.ChapterMemberships)
      .where(eq(schema.ChapterMemberships.memberId, member.id));
    expect(chapters.map((c) => c.chapterId)).toEqual([chapterId]);

    const committees = await dbClient.db
      .select({ id: schema.CommitteeMemberships.id })
      .from(schema.CommitteeMemberships)
      .where(eq(schema.CommitteeMemberships.memberId, member.id));
    expect(committees).toHaveLength(0);
  });

  it("approves without a chapter when none was picked", async () => {
    const app = await apply(3, {});
    await svc.updateMembershipApplicationStatus(app.id, "ACCEPTED", "00000000-0000-0000-0000-000000000000");
    const rows = await dbClient.db
      .select({ id: schema.ChapterMemberships.id })
      .from(schema.ChapterMemberships)
      .innerJoin(schema.Members, eq(schema.ChapterMemberships.memberId, schema.Members.id))
      .innerJoin(schema.Constituents, eq(schema.Members.constituentId, schema.Constituents.id))
      .where(eq(schema.Constituents.email, emails[2]));
    expect(rows).toHaveLength(0);
  });

  it("refuses governance bodies, archived chapters and unknown ids with a 400", async () => {
    await expect(apply(4, { committee: boardId })).rejects.toMatchObject({ statusCode: 400 });
    await expect(apply(5, { chapter: archivedChapterId })).rejects.toMatchObject({ statusCode: 400 });
    await expect(apply(6, { chapter: "11111111-1111-4111-8111-111111111111" })).rejects.toMatchObject({ statusCode: 400 });
  });
});
