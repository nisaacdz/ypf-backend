import {
  aliasedTable,
  eq,
  desc,
  count,
  and,
  ilike,
  or,
  isNull,
  gt,
  inArray,
} from "drizzle-orm";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import logger from "@/configs/logger";
import { ApiError } from "@/shared/types";
import { Paginated } from "@/shared/dtos";
import {
  YPFMembershipApplication,
  YPFMembershipApplicationDetail,
  YPFVolunteerApplication,
  YPFVolunteerApplicationDetail,
} from "@/features/api/v1/applications/dtos";
import { ApplicationStatus, Gender, NationalIdType } from "@/shared/utils";
import {
  generateSignedDocumentDownloadUrl,
  generateSignedDocumentPreviewUrl,
  generateSignedMediaUrl,
} from "@/shared/utils/files";
import { getDashboardUrl } from "@/shared/utils/appUrls";
import { sendMembershipApplicationAcknowledgementEmail } from "@/shared/utils/email";
import {
  notifyMembershipAccepted,
  notifyVolunteerAccepted,
} from "@/shared/utils/notify";
import {
  GetMembershipApplicationsQuerySchema,
  GetVolunteerApplicationsQuerySchema,
} from "@/features/api/v1/applications/schemas";
import z from "zod";
import { onboardConstituent } from "./constituentsService";

type Consents = Record<string, string>; // ISO timestamps keyed by consent name

type CreateVolunteerApplication = {
  constituent: {
    firstName: string;
    lastName: string;
    email: string;
    phone: string;
    whatsapp?: string;
    country?: string;
    region?: string;
    city?: string;
    occupation?: string;
    skills?: string[];
  };
  reason: string;
  experience?: string;
  availability?: string;
  consents?: Consents;
};

type MembershipApplicant = {
  firstName: string;
  lastName: string;
  preferredName?: string;
  email: string;
  phone: string;
  whatsapp?: string;
  dateOfBirth?: Date;
  gender?: Gender;
  occupation?: string;
  country?: string;
  region?: string;
  city?: string;
  campus?: string;
  emergencyContactName?: string;
  emergencyContactPhone?: string;
  linkedinProfile?: string;
  twitterHandle?: string;
  skills?: string[];
  previousVolunteerExperience?: string;
  nationalIdType?: NationalIdType;
  nationalIdDocumentId?: string;
  profilePhotoId: string;
  missionPillars?: string[];
};

type CreateMembershipApplication = {
  constituent: MembershipApplicant;
  cvDocumentId?: string;
  willingToServe: boolean;
  commitmentStatement: string;
  preferredChapterId?: string;
  preferredCommitteeId?: string;
  referralSource?: string;
  consents?: Consents;
};

/**
 * Most membership applicants are already in the constituents table — they
 * volunteered, ordered from the shop, were invited by an admin, or applied
 * before and were turned down. Every other public form reuses that record;
 * membership used to insert unconditionally, so the handler had to pre-empt
 * the unique violation with a blanket "Email already exists" 400 that locked
 * those people out of membership permanently. Refuse only when applying again
 * genuinely makes no sense: they're already a member, or an application is
 * still on an admin's desk.
 */
export async function assertCanApplyForMembership(applicant: {
  email: string;
}): Promise<void> {
  const existing = await findConstituentByEmail(dbClient.db, applicant.email);
  if (!existing) return;

  const [activeMembership] = await dbClient.db
    .select({ id: schema.Members.id })
    .from(schema.Members)
    .where(
      and(
        eq(schema.Members.constituentId, existing.id),
        or(
          isNull(schema.Members.endedAt),
          gt(schema.Members.endedAt, new Date()),
        ),
      ),
    )
    .limit(1);

  if (activeMembership) {
    throw new ApiError(
      "You are already a registered YPF Africa member. Sign in to the members' dashboard instead of applying again.",
      409,
    );
  }

  const [openApplication] = await dbClient.db
    .select({ status: schema.Applications.status })
    .from(schema.MembershipApplications)
    .innerJoin(
      schema.Applications,
      eq(schema.MembershipApplications.applicationId, schema.Applications.id),
    )
    .where(
      and(
        eq(schema.Applications.constituentId, existing.id),
        inArray(schema.Applications.status, ["PENDING", "ACCEPTED"]),
      ),
    )
    .limit(1);

  if (openApplication) {
    throw new ApiError(
      openApplication.status === "ACCEPTED"
        ? "Your membership application has already been approved. Check your email for your onboarding link."
        : "We already have a membership application under review for you. We'll be in touch within 48 hours.",
      409,
    );
  }
}

type Executor = Pick<typeof dbClient.db, "select" | "insert" | "update">;

/**
 * Email is the only identifier that actually asserts "this is me". Phone and
 * WhatsApp numbers get shared — one handset per household is normal here — so
 * a number collision means "someone else already has that number", never
 * "this is the same person".
 */
async function findConstituentByEmail(executor: Executor, email: string) {
  const [existing] = await executor
    .select({ id: schema.Constituents.id })
    .from(schema.Constituents)
    .where(eq(schema.Constituents.email, email))
    .limit(1);

  return existing ?? null;
}

/** Which of these numbers are already spoken for by a *different* row. */
async function findTakenNumbers(
  executor: Executor,
  applicant: { phone: string; whatsapp?: string },
  excludeConstituentId?: string,
): Promise<Set<string>> {
  const rows = await executor
    .select({
      id: schema.Constituents.id,
      phone: schema.Constituents.phone,
      whatsapp: schema.Constituents.whatsapp,
    })
    .from(schema.Constituents)
    .where(
      or(
        eq(schema.Constituents.phone, applicant.phone),
        applicant.whatsapp
          ? eq(schema.Constituents.whatsapp, applicant.whatsapp)
          : undefined,
      ),
    );

  const taken = new Set<string>();
  for (const row of rows) {
    if (row.id === excludeConstituentId) continue;
    if (row.phone) taken.add(row.phone);
    if (row.whatsapp) taken.add(row.whatsapp);
  }
  return taken;
}

async function resolveApplicantConstituent(
  tx: Executor,
  applicant: MembershipApplicant,
): Promise<string> {
  const existing = await findConstituentByEmail(tx, applicant.email);
  const takenNumbers = await findTakenNumbers(tx, applicant, existing?.id);

  // `phone` and `whatsapp` are unique columns, so writing a number another
  // constituent already holds fails the whole application. The shop checkout
  // has always dropped the conflicting number and carried on — do the same
  // here rather than turning a shared family line into a dead end.
  const phone = takenNumbers.has(applicant.phone) ? undefined : applicant.phone;
  const whatsapp =
    applicant.whatsapp && takenNumbers.has(applicant.whatsapp)
      ? undefined
      : applicant.whatsapp;

  if (!existing) {
    const [created] = await tx
      .insert(schema.Constituents)
      .values({ ...applicant, phone, whatsapp })
      .returning({ id: schema.Constituents.id });
    return created.id;
  }

  // Same person, new details — refresh the profile with what they just told
  // us. Drizzle skips undefined keys, so blank optional answers never wipe
  // data we already had.
  await tx
    .update(schema.Constituents)
    .set({
      ...applicant,
      phone,
      whatsapp,
      updatedAt: new Date(),
    })
    .where(eq(schema.Constituents.id, existing.id));

  return existing.id;
}

/** Governance bodies: members are appointed to these, not applied into. */
export const COMMITTEES_NOT_OPEN_TO_APPLICANTS = new Set([
  "executives",
  "management_board",
  "advisory_board",
]);

/**
 * The chapter and committee an applicant picks must exist and be open. An
 * unknown id used to surface as a 500 from the foreign key.
 */
export async function assertPreferencesOpen(chapterId?: string, committeeId?: string) {
  if (chapterId) {
    const [chapter] = await dbClient.db
      .select({ archivedAt: schema.Chapters.archivedAt })
      .from(schema.Chapters)
      .where(eq(schema.Chapters.id, chapterId))
      .limit(1);
    if (!chapter || chapter.archivedAt) {
      throw new ApiError("The chapter you picked is no longer available. Please choose another.", 400);
    }
  }
  if (committeeId) {
    const [committee] = await dbClient.db
      .select({ alias: schema.Committees.alias, archivedAt: schema.Committees.archivedAt })
      .from(schema.Committees)
      .where(eq(schema.Committees.id, committeeId))
      .limit(1);
    if (!committee || committee.archivedAt || COMMITTEES_NOT_OPEN_TO_APPLICANTS.has(committee.alias)) {
      throw new ApiError("The committee you picked isn't open to applicants. Please choose another.", 400);
    }
  }
}

export async function createMembershipApplication(
  data: CreateMembershipApplication,
) {
  const { constituent: constituentData, ...remApplicationData } = data;
  await assertPreferencesOpen(
    remApplicationData.preferredChapterId,
    remApplicationData.preferredCommitteeId,
  );
  const result = await dbClient.db.transaction(async (tx) => {
    const constituentId = await resolveApplicantConstituent(
      tx,
      constituentData,
    );

    // Create base application record
    const [baseApplication] = await tx
      .insert(schema.Applications)
      .values({
        constituentId,
      })
      .returning({
        id: schema.Applications.id,
        trackingNumber: schema.Applications.trackingNumber,
      });

    // Create membership-specific application record
    const [membershipApplication] = await tx
      .insert(schema.MembershipApplications)
      .values({
        applicationId: baseApplication.id,
        commitmentStatement: remApplicationData.commitmentStatement,
        willingToServe: remApplicationData.willingToServe,
        preferredChapterId: remApplicationData.preferredChapterId,
        preferredCommitteeId: remApplicationData.preferredCommitteeId,
        cvDocumentId: remApplicationData.cvDocumentId,
        referralSource: remApplicationData.referralSource,
        consents: remApplicationData.consents,
      })
      .returning({
        id: schema.MembershipApplications.id,
      });

    return {
      id: membershipApplication.id,
      trackingNumber: baseApplication.trackingNumber,
    };
  });

  // Send acknowledgement email (fire and forget)
  sendMembershipApplicationAcknowledgementEmail({
    email: constituentData.email,
    name: `${constituentData.firstName} ${constituentData.lastName}`,
    trackingNumber: result.trackingNumber,
  }).catch((error) => {
    logger.error("Failed to send application acknowledgement email", error);
  });

  return result;
}

export async function getMembershipApplications(
  query: z.infer<typeof GetMembershipApplicationsQuerySchema>,
): Promise<Paginated<YPFMembershipApplication>> {
  const { page, pageSize, status, search } = query;
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (status) conditions.push(eq(schema.Applications.status, status));

  const baseQuery = dbClient.db
    .select({
      id: schema.MembershipApplications.id,
      trackingNumber: schema.Applications.trackingNumber,
      status: schema.Applications.status,
      createdAt: schema.Applications.createdAt,
      constituent: {
        id: schema.Constituents.id,
        publicId: schema.Constituents.publicId,
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        email: schema.Constituents.email,
        phone: schema.Constituents.phone,
        occupation: schema.Constituents.occupation,
        skills: schema.Constituents.skills,
      },
      profilePhoto: {
        externalId: schema.Media.externalId,
      },
      preferredChapter: {
        name: schema.Chapters.name,
      },
      preferredCommittee: {
        name: schema.Committees.name,
      },
      user: {
        id: schema.Users.id,
        password: schema.Users.password,
        googleId: schema.Users.googleId,
        appleId: schema.Users.appleId,
        facebookId: schema.Users.facebookId,
      },
    })
    .from(schema.MembershipApplications)
    .innerJoin(
      schema.Applications,
      eq(schema.MembershipApplications.applicationId, schema.Applications.id),
    )
    .innerJoin(
      schema.Constituents,
      eq(schema.Applications.constituentId, schema.Constituents.id),
    )
    .leftJoin(
      schema.Media,
      eq(schema.Constituents.profilePhotoId, schema.Media.id),
    )
    .leftJoin(
      schema.Chapters,
      eq(schema.MembershipApplications.preferredChapterId, schema.Chapters.id),
    )
    .leftJoin(
      schema.Committees,
      eq(
        schema.MembershipApplications.preferredCommitteeId,
        schema.Committees.id,
      ),
    )
    .leftJoin(
      schema.Users,
      eq(schema.Users.constituentId, schema.Constituents.id),
    );

  if (search) {
    conditions.push(
      or(
        ilike(schema.Constituents.email, `%${search}%`),
        ilike(schema.Constituents.firstName, `%${search}%`),
        ilike(schema.Constituents.lastName, `%${search}%`),
      ),
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  // Execute
  const [items, totalResult] = await Promise.all([
    baseQuery
      .where(whereClause)
      .limit(pageSize)
      .offset(offset)
      .orderBy(desc(schema.Applications.createdAt)),
    dbClient.db
      .select({ count: count() })
      .from(schema.MembershipApplications)
      .innerJoin(
        schema.Applications,
        eq(schema.MembershipApplications.applicationId, schema.Applications.id),
      )
      .innerJoin(
        schema.Constituents,
        eq(schema.Applications.constituentId, schema.Constituents.id),
      )
      .where(whereClause),
  ]);

  return {
    items: items.map((it) => {
      return {
        id: it.id,
        trackingNumber: it.trackingNumber,
        createdAt: it.createdAt,
        status: it.status,
        applicant: {
          id: it.constituent.id,
          publicId: it.constituent.publicId,
          fullName: `${it.constituent.firstName} ${it.constituent.lastName}`,
          email: it.constituent.email ?? undefined,
          phone: it.constituent.phone ?? undefined,
          occupation: it.constituent.occupation ?? undefined,
          skills: it.constituent.skills ?? undefined,
          profilePhotoUrl: it.profilePhoto?.externalId
            ? generateSignedMediaUrl(it.profilePhoto.externalId, {
                expireSeconds: 60 * 60,
              })
            : undefined,
        },
        preferredChapterName: it.preferredChapter?.name,
        preferredCommitteeName: it.preferredCommittee?.name,
        onboarding: {
          userId: it.user?.id ?? undefined,
          hasAccount: Boolean(it.user?.id),
          completed: Boolean(
            it.user?.password ||
              it.user?.googleId ||
              it.user?.appleId ||
              it.user?.facebookId,
          ),
        },
      };
    }),
    total: Number(totalResult[0]?.count || 0),
    page,
    pageSize,
  };
}

export async function getMembershipApplicationById(
  id: string,
): Promise<YPFMembershipApplicationDetail | null> {
  // 1. Create an alias for the second join
  const NationalIdDocs = aliasedTable(schema.Documents, "national_id_docs");

  const [application] = await dbClient.db
    .select({
      id: schema.MembershipApplications.id,
      trackingNumber: schema.Applications.trackingNumber,
      status: schema.Applications.status,
      commitmentStatement: schema.MembershipApplications.commitmentStatement,
      willingToServe: schema.MembershipApplications.willingToServe,
      referralSource: schema.MembershipApplications.referralSource,
      declinedReason: schema.MembershipApplications.declinedReason,
      consents: schema.MembershipApplications.consents,
      createdAt: schema.Applications.createdAt,
      updatedAt: schema.Applications.updatedAt,
      approvedAt: schema.MembershipApplications.approvedAt,
      constituent: {
        id: schema.Constituents.id,
        publicId: schema.Constituents.publicId,
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        email: schema.Constituents.email,
        phone: schema.Constituents.phone,
        whatsapp: schema.Constituents.whatsapp,
        occupation: schema.Constituents.occupation,
        country: schema.Constituents.country,
        region: schema.Constituents.region,
        city: schema.Constituents.city,
        campus: schema.Constituents.campus,
        skills: schema.Constituents.skills,
        previousVolunteerExperience:
          schema.Constituents.previousVolunteerExperience,
        nationalIdDocumentId: schema.Constituents.nationalIdDocumentId,
        // Additional fields the admin needs at approval time. All of
        // these are collected by the public membership form, stored on
        // the constituent row, but were never surfaced to the admin
        // review screen — so admins were approving people without ever
        // seeing their DOB, gender, mission pillars, etc.
        dateOfBirth: schema.Constituents.dateOfBirth,
        gender: schema.Constituents.gender,
        nationalIdType: schema.Constituents.nationalIdType,
        linkedinProfile: schema.Constituents.linkedinProfile,
        twitterHandle: schema.Constituents.twitterHandle,
        emergencyContactName: schema.Constituents.emergencyContactName,
        emergencyContactPhone: schema.Constituents.emergencyContactPhone,
        missionPillars: schema.Constituents.missionPillars,
      },
      profilePhoto: {
        externalId: schema.Media.externalId,
        width: schema.Media.width,
        height: schema.Media.height,
        size: schema.Media.size,
      },
      preferredChapter: {
        id: schema.Chapters.id,
        name: schema.Chapters.name,
      },
      preferredCommittee: {
        id: schema.Committees.id,
        name: schema.Committees.name,
      },
      // 2. This selects from the standard join (CV)
      cvDocument: {
        id: schema.Documents.id,
        externalId: schema.Documents.externalId,
      },
      // 3. This selects from the ALIASED join (National ID)
      nationalIdDocument: {
        id: NationalIdDocs.id,
        externalId: NationalIdDocs.externalId,
      },
      user: {
        id: schema.Users.id,
        password: schema.Users.password,
        googleId: schema.Users.googleId,
        appleId: schema.Users.appleId,
        facebookId: schema.Users.facebookId,
      },
    })
    .from(schema.MembershipApplications)
    .innerJoin(
      schema.Applications,
      eq(schema.MembershipApplications.applicationId, schema.Applications.id),
    )
    .innerJoin(
      schema.Constituents,
      eq(schema.Applications.constituentId, schema.Constituents.id),
    )
    .leftJoin(
      schema.Chapters,
      eq(schema.MembershipApplications.preferredChapterId, schema.Chapters.id),
    )
    .leftJoin(
      schema.Committees,
      eq(
        schema.MembershipApplications.preferredCommitteeId,
        schema.Committees.id,
      ),
    )
    // Join 1: For CV (standard schema.Documents)
    .leftJoin(
      schema.Documents,
      eq(schema.MembershipApplications.cvDocumentId, schema.Documents.id),
    )
    // Join 2: For National ID (using the alias)
    // Note: referencing Constituents.nationalIdDocumentId
    .leftJoin(
      NationalIdDocs,
      eq(schema.Constituents.nationalIdDocumentId, NationalIdDocs.id),
    )
    .leftJoin(
      schema.Media,
      eq(schema.Constituents.profilePhotoId, schema.Media.id),
    )
    .leftJoin(
      schema.Users,
      eq(schema.Users.constituentId, schema.Constituents.id),
    )
    .where(eq(schema.MembershipApplications.id, id))
    .limit(1);

  if (!application) return null;

  const detail: YPFMembershipApplicationDetail = {
    id: application.id,
    trackingNumber: application.trackingNumber,
    status: application.status,
    commitmentStatement: application.commitmentStatement ?? undefined,
    willingToServe: application.willingToServe ?? undefined,
    referralSource: application.referralSource ?? undefined,
    declinedReason: application.declinedReason ?? undefined,
    createdAt: application.createdAt,
    updatedAt: application.updatedAt,
    approvedAt: application.approvedAt ?? undefined,
    consents: application.consents
      ? {
          termsAgreedAt:
            (application.consents as Record<string, string>).termsAgreedAt ??
            undefined,
          privacyAgreedAt:
            (application.consents as Record<string, string>).privacyAgreedAt ??
            undefined,
          declarationAgreedAt:
            (application.consents as Record<string, string>)
              .declarationAgreedAt ?? undefined,
        }
      : undefined,
    applicant: {
      id: application.constituent.id,
      publicId: application.constituent.publicId,
      firstName: application.constituent.firstName,
      lastName: application.constituent.lastName,
      email: application.constituent.email ?? undefined,
      phone: application.constituent.phone ?? undefined,
      whatsapp: application.constituent.whatsapp ?? undefined,
      occupation: application.constituent.occupation ?? undefined,
      country: application.constituent.country ?? undefined,
      region: application.constituent.region ?? undefined,
      city: application.constituent.city ?? undefined,
      campus: application.constituent.campus ?? undefined,
      skills: application.constituent.skills ?? undefined,
      previousVolunteerExperience:
        application.constituent.previousVolunteerExperience ?? undefined,
      // Demographics + identity context the admin reviewer needs.
      // `dateOfBirth` is a Date in the DB; serialise as ISO so the
      // wire format is consistent with every other timestamp field.
      dateOfBirth: application.constituent.dateOfBirth
        ? application.constituent.dateOfBirth instanceof Date
          ? application.constituent.dateOfBirth.toISOString().slice(0, 10)
          : String(application.constituent.dateOfBirth)
        : undefined,
      gender: application.constituent.gender ?? undefined,
      nationalIdType: application.constituent.nationalIdType ?? undefined,
      linkedinProfile: application.constituent.linkedinProfile ?? undefined,
      twitterHandle: application.constituent.twitterHandle ?? undefined,
      emergencyContactName:
        application.constituent.emergencyContactName ?? undefined,
      emergencyContactPhone:
        application.constituent.emergencyContactPhone ?? undefined,
      missionPillars: application.constituent.missionPillars ?? undefined,
      profilePhoto: application.profilePhoto?.externalId
        ? {
            url: generateSignedMediaUrl(application.profilePhoto.externalId, {
              expireSeconds: 60 * 60,
            }),
            dimensions: {
              width: application.profilePhoto.width,
              height: application.profilePhoto.height,
            },
            size: application.profilePhoto.size,
          }
        : undefined,
    },
    preferredChapter: application.preferredChapter
      ? {
          id: application.preferredChapter.id,
          name: application.preferredChapter.name,
        }
      : undefined,
    preferredCommittee: application.preferredCommittee
      ? {
          id: application.preferredCommittee.id,
          name: application.preferredCommittee.name,
        }
      : undefined,
    cvDocument: application.cvDocument
      ? {
          id: application.cvDocument.id,
          url: await generateSignedDocumentPreviewUrl(
            application.cvDocument.externalId,
            {
              expireSeconds: 60 * 60,
            },
          ),
          downloadUrl: await generateSignedDocumentDownloadUrl(
            application.cvDocument.externalId,
            {
              expireSeconds: 60 * 60,
            },
          ),
        }
      : undefined,
    nationalIdDocument: application.nationalIdDocument
      ? {
          id: application.nationalIdDocument.id,
          url: await generateSignedDocumentPreviewUrl(
            application.nationalIdDocument.externalId,
            {
              expireSeconds: 60 * 60,
            },
          ),
          downloadUrl: await generateSignedDocumentDownloadUrl(
            application.nationalIdDocument.externalId,
            {
              expireSeconds: 60 * 60,
            },
          ),
      }
      : undefined,
    onboarding: {
      userId: application.user?.id ?? undefined,
      hasAccount: Boolean(application.user?.id),
      completed: Boolean(
        application.user?.password ||
          application.user?.googleId ||
          application.user?.appleId ||
          application.user?.facebookId,
      ),
    },
  };

  return detail;
}

/**
 * On approval, puts the new member in the chapter they picked on the form.
 * Skipped when they chose none, the chapter has since been archived, or they
 * already belong to a chapter (e.g. a returning member). The committee they
 * picked stays a preference: joining a committee means a committee title and
 * workspace access, which the committee assigns itself.
 */
async function placeInPreferredChapter(
  tx: Executor,
  membershipApplicationId: string,
  memberId: string,
) {
  const now = new Date();
  const [pref] = await tx
    .select({
      chapterId: schema.MembershipApplications.preferredChapterId,
      archivedAt: schema.Chapters.archivedAt,
    })
    .from(schema.MembershipApplications)
    .innerJoin(
      schema.Chapters,
      eq(schema.MembershipApplications.preferredChapterId, schema.Chapters.id),
    )
    .where(eq(schema.MembershipApplications.id, membershipApplicationId))
    .limit(1);
  if (!pref?.chapterId || pref.archivedAt) return;

  const [current] = await tx
    .select({ id: schema.ChapterMemberships.id })
    .from(schema.ChapterMemberships)
    .where(
      and(
        eq(schema.ChapterMemberships.memberId, memberId),
        or(
          isNull(schema.ChapterMemberships.endedAt),
          gt(schema.ChapterMemberships.endedAt, now),
        ),
      ),
    )
    .limit(1);
  if (current) return;

  await tx.insert(schema.ChapterMemberships).values({
    memberId,
    chapterId: pref.chapterId,
    startedAt: now,
  });
}

export async function updateMembershipApplicationStatus(
  id: string,
  newStatus: ApplicationStatus,
  adminId: string,
  declinedReason?: string,
) {
  // Perform all database operations in a transaction
  const result = await dbClient.db.transaction(async (tx) => {
    // First get the applicationId from MembershipApplications
    const [membershipApp] = await tx
      .select({
        applicationId: schema.MembershipApplications.applicationId,
      })
      .from(schema.MembershipApplications)
      .where(eq(schema.MembershipApplications.id, id))
      .limit(1);

    if (!membershipApp) throw new ApiError("Application not found", 404);

    // Update base application status
    const [updatedBase] = await tx
      .update(schema.Applications)
      .set({
        status: newStatus,
        updatedAt: new Date(),
      })
      .where(eq(schema.Applications.id, membershipApp.applicationId))
      .returning({
        constituentId: schema.Applications.constituentId,
        trackingNumber: schema.Applications.trackingNumber,
      });

    if (!updatedBase) {
      throw new ApiError("Failed to update application status", 500);
    }

    const [reviewerAdmin] =
      newStatus === "ACCEPTED"
        ? await tx
            .select({ id: schema.Admins.id })
            .from(schema.Admins)
            .innerJoin(
              schema.Users,
              eq(schema.Admins.constituentId, schema.Users.constituentId),
            )
            .where(
              and(
                eq(schema.Users.id, adminId),
                or(
                  isNull(schema.Admins.endedAt),
                  gt(schema.Admins.endedAt, new Date()),
                ),
              ),
            )
            .limit(1)
        : [];

    // Update membership-specific fields
    await tx
      .update(schema.MembershipApplications)
      .set({
        declinedReason: newStatus === "REJECTED" ? declinedReason : null,
        approvedAt: newStatus === "ACCEPTED" ? new Date() : null,
        approvedBy: newStatus === "ACCEPTED" ? reviewerAdmin?.id ?? null : null,
      })
      .where(eq(schema.MembershipApplications.id, id));

    // If accepted, create membership record for the constituent
    if (newStatus === "ACCEPTED") {
      const [activeMember] = await tx
        .select({ id: schema.Members.id })
        .from(schema.Members)
        .where(
          and(
            eq(schema.Members.constituentId, updatedBase.constituentId),
            or(isNull(schema.Members.endedAt), gt(schema.Members.endedAt, new Date())),
          ),
        )
        .limit(1);

      const memberId =
        activeMember?.id ??
        (
          await tx
            .insert(schema.Members)
            .values({
              constituentId: updatedBase.constituentId,
              startedAt: new Date(),
            })
            .returning({ id: schema.Members.id })
        )[0].id;

      await placeInPreferredChapter(tx, id, memberId);
    }

    return updatedBase;
  });

  // Send acceptance email after transaction commits
  if (newStatus === "ACCEPTED") {
    const dashboardUrl = getDashboardUrl();
    onboardConstituent(result.constituentId, dashboardUrl).catch((err) => {
      logger.error(err, "Failed to create or resend onboarding account for accepted member");
    });

    // Fetch constituent for email + SMS contact
    const [constituent] = await dbClient.db
      .select({
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        email: schema.Constituents.email,
        phone: schema.Constituents.phone,
        whatsapp: schema.Constituents.whatsapp,
      })
      .from(schema.Constituents)
      .where(eq(schema.Constituents.id, result.constituentId))
      .limit(1);

    if (constituent && constituent.email) {
      notifyMembershipAccepted({
        email: constituent.email,
        name: `${constituent.firstName} ${constituent.lastName}`,
        phone: constituent.phone ?? constituent.whatsapp ?? null,
        trackingNumber: result.trackingNumber,
      }).catch((err) => {
        logger.error("Failed to send acceptance notification", err);
      });
    }
  }

  return { id, status: newStatus };
}

export async function getMembershipApplicationStats() {
  const stats = await dbClient.db
    .select({
      status: schema.Applications.status,
      count: count(),
    })
    .from(schema.MembershipApplications)
    .innerJoin(
      schema.Applications,
      eq(schema.MembershipApplications.applicationId, schema.Applications.id),
    )
    .groupBy(schema.Applications.status);

  return stats;
}

// Volunteer Application Service Methods

export async function createVolunteerApplication(
  data: CreateVolunteerApplication,
) {
  const { constituent: constituentData, ...remApplicationData } = data;
  const result = await dbClient.db.transaction(async (tx) => {
    // Check if constituent exists
    let constituentId: string;
    const [existingConstituent] = await tx
      .select({ id: schema.Constituents.id })
      .from(schema.Constituents)
      .where(eq(schema.Constituents.email, constituentData.email))
      .limit(1);

    if (existingConstituent) {
      constituentId = existingConstituent.id;
    } else {
      const [newConstituent] = await tx
        .insert(schema.Constituents)
        .values({
          ...constituentData,
        })
        .returning({
          id: schema.Constituents.id,
        });
      constituentId = newConstituent.id;
    }

    // Create base application record
    const [baseApplication] = await tx
      .insert(schema.Applications)
      .values({
        constituentId,
      })
      .returning({
        id: schema.Applications.id,
        trackingNumber: schema.Applications.trackingNumber,
      });

    // Create volunteer-specific application record
    const [volunteerApplication] = await tx
      .insert(schema.VolunteerApplications)
      .values({
        applicationId: baseApplication.id,
        reason: remApplicationData.reason,
        experience: remApplicationData.experience,
        availability: remApplicationData.availability,
        consents: remApplicationData.consents,
      })
      .returning({
        id: schema.VolunteerApplications.id,
      });

    return {
      id: volunteerApplication.id,
      trackingNumber: baseApplication.trackingNumber,
    };
  });

  return result;
}

export async function getVolunteerApplications(
  query: z.infer<typeof GetVolunteerApplicationsQuerySchema>,
): Promise<Paginated<YPFVolunteerApplication>> {
  const { page, pageSize, status, search } = query;
  const offset = (page - 1) * pageSize;

  const conditions = [];
  if (status) conditions.push(eq(schema.Applications.status, status));

  const baseQuery = dbClient.db
    .select({
      id: schema.VolunteerApplications.id,
      trackingNumber: schema.Applications.trackingNumber,
      status: schema.Applications.status,
      createdAt: schema.Applications.createdAt,
      constituent: {
        id: schema.Constituents.id,
        publicId: schema.Constituents.publicId,
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        email: schema.Constituents.email,
        phone: schema.Constituents.phone,
        occupation: schema.Constituents.occupation,
        skills: schema.Constituents.skills,
      },
    })
    .from(schema.VolunteerApplications)
    .innerJoin(
      schema.Applications,
      eq(schema.VolunteerApplications.applicationId, schema.Applications.id),
    )
    .innerJoin(
      schema.Constituents,
      eq(schema.Applications.constituentId, schema.Constituents.id),
    );

  if (search) {
    conditions.push(
      or(
        ilike(schema.Constituents.email, `%${search}%`),
        ilike(schema.Constituents.firstName, `%${search}%`),
        ilike(schema.Constituents.lastName, `%${search}%`),
      ),
    );
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [items, totalResult] = await Promise.all([
    baseQuery
      .where(whereClause)
      .limit(pageSize)
      .offset(offset)
      .orderBy(desc(schema.Applications.createdAt)),
    dbClient.db
      .select({ count: count() })
      .from(schema.VolunteerApplications)
      .innerJoin(
        schema.Applications,
        eq(schema.VolunteerApplications.applicationId, schema.Applications.id),
      )
      .innerJoin(
        schema.Constituents,
        eq(schema.Applications.constituentId, schema.Constituents.id),
      )
      .where(whereClause),
  ]);

  return {
    items: items.map((it) => ({
      id: it.id,
      trackingNumber: it.trackingNumber,
      status: it.status,
      createdAt: it.createdAt,
      applicant: {
        id: it.constituent.id,
        publicId: it.constituent.publicId,
        fullName: `${it.constituent.firstName} ${it.constituent.lastName}`,
        email: it.constituent.email ?? undefined,
        phone: it.constituent.phone ?? undefined,
        occupation: it.constituent.occupation ?? undefined,
        skills: it.constituent.skills ?? undefined,
      },
    })),
    total: Number(totalResult[0]?.count || 0),
    page,
    pageSize,
  };
}

export async function getVolunteerApplicationById(
  id: string,
): Promise<YPFVolunteerApplicationDetail | null> {
  const [application] = await dbClient.db
    .select({
      id: schema.VolunteerApplications.id,
      trackingNumber: schema.Applications.trackingNumber,
      status: schema.Applications.status,
      reason: schema.VolunteerApplications.reason,
      notes: schema.VolunteerApplications.notes,
      createdAt: schema.Applications.createdAt,
      updatedAt: schema.Applications.updatedAt,
      constituent: {
        id: schema.Constituents.id,
        publicId: schema.Constituents.publicId,
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        email: schema.Constituents.email,
        phone: schema.Constituents.phone,
        whatsapp: schema.Constituents.whatsapp,
        occupation: schema.Constituents.occupation,
        country: schema.Constituents.country,
        region: schema.Constituents.region,
        city: schema.Constituents.city,
        skills: schema.Constituents.skills,
      },
    })
    .from(schema.VolunteerApplications)
    .innerJoin(
      schema.Applications,
      eq(schema.VolunteerApplications.applicationId, schema.Applications.id),
    )
    .innerJoin(
      schema.Constituents,
      eq(schema.Applications.constituentId, schema.Constituents.id),
    )
    .where(eq(schema.VolunteerApplications.id, id))
    .limit(1);

  if (!application) return null;

  return {
    id: application.id,
    trackingNumber: application.trackingNumber,
    status: application.status,
    reason: application.reason ?? undefined,
    notes: application.notes ?? undefined,
    createdAt: application.createdAt,
    updatedAt: application.updatedAt,
    applicant: {
      id: application.constituent.id,
      publicId: application.constituent.publicId,
      firstName: application.constituent.firstName,
      lastName: application.constituent.lastName,
      email: application.constituent.email ?? undefined,
      phone: application.constituent.phone ?? undefined,
      whatsapp: application.constituent.whatsapp ?? undefined,
      occupation: application.constituent.occupation ?? undefined,
      country: application.constituent.country ?? undefined,
      region: application.constituent.region ?? undefined,
      city: application.constituent.city ?? undefined,
      skills: application.constituent.skills ?? undefined,
    },
  };
}

export async function updateVolunteerApplicationStatus(
  id: string,
  newStatus: ApplicationStatus,
  notes?: string,
) {
  const result = await dbClient.db.transaction(async (tx) => {
    const [volunteerApp] = await tx
      .select({ applicationId: schema.VolunteerApplications.applicationId })
      .from(schema.VolunteerApplications)
      .where(eq(schema.VolunteerApplications.id, id))
      .limit(1);

    if (!volunteerApp) throw new ApiError("Volunteer application not found", 404);

    const [updatedBase] = await tx
      .update(schema.Applications)
      .set({ status: newStatus, updatedAt: new Date() })
      .where(eq(schema.Applications.id, volunteerApp.applicationId))
      .returning({
        constituentId: schema.Applications.constituentId,
        trackingNumber: schema.Applications.trackingNumber,
      });

    if (!updatedBase) throw new ApiError("Failed to update application status", 500);

    await tx
      .update(schema.VolunteerApplications)
      .set({ notes })
      .where(eq(schema.VolunteerApplications.id, id));

    if (newStatus === "ACCEPTED") {
      const [activeVolunteer] = await tx
        .select({ id: schema.Volunteers.id })
        .from(schema.Volunteers)
        .where(
          and(
            eq(schema.Volunteers.constituentId, updatedBase.constituentId),
            or(
              isNull(schema.Volunteers.endedAt),
              gt(schema.Volunteers.endedAt, new Date()),
            ),
          ),
        )
        .limit(1);

      if (!activeVolunteer) {
        await tx.insert(schema.Volunteers).values({
          constituentId: updatedBase.constituentId,
          startedAt: new Date(),
        });
      }
    }

    return updatedBase;
  });

  // Send acceptance email (with the volunteers' WhatsApp group link) after the
  // transaction commits. Best-effort — a mail failure must not fail the approval.
  if (newStatus === "ACCEPTED") {
    const [constituent] = await dbClient.db
      .select({
        firstName: schema.Constituents.firstName,
        lastName: schema.Constituents.lastName,
        email: schema.Constituents.email,
        phone: schema.Constituents.phone,
        whatsapp: schema.Constituents.whatsapp,
      })
      .from(schema.Constituents)
      .where(eq(schema.Constituents.id, result.constituentId))
      .limit(1);

    if (constituent && constituent.email) {
      notifyVolunteerAccepted({
        email: constituent.email,
        name: `${constituent.firstName} ${constituent.lastName}`,
        phone: constituent.phone ?? constituent.whatsapp ?? null,
        trackingNumber: result.trackingNumber,
      }).catch((err) => {
        logger.error(err, "Failed to send volunteer acceptance notification");
      });
    }
  }

  return { id, status: newStatus, constituentId: result.constituentId };
}
