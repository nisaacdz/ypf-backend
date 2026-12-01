import { Paginated } from "@/shared/dtos";
import { YPFProject, YPFProjectDetail } from "@/features/api/v1/projects/dtos";
import dbClient from "@/configs/db";
import schema from "@/db/schema";
import {
  Projects,
  ProjectMedia,
  ProjectEnrollments,
} from "@/db/schema/activities";
import { Media, Chapters, Committees } from "@/db/schema/core";
import * as mediaUtils from "@/shared/utils/files";
import { eq, and, ne, ilike, count, asc, desc, isNull, isNotNull, sql } from "drizzle-orm";
import z from "zod";
import {
  GetProjectsQuerySchema,
  GetProjectMediaQuerySchema,
  CreateProjectSchema,
  UpdateProjectSchema,
} from "@/features/api/v1/projects/schemas";
import { ApiError } from "@/shared/types";
import { YPFEvent } from "@/features/api/v1/events/dtos";

export async function fetchProjects(
  query: z.infer<typeof GetProjectsQuerySchema>,
): Promise<Paginated<YPFProject>> {
  const { page, pageSize, search, filterStatus, status, chapterId } = query;
  const offset = (page - 1) * pageSize;

  // Build where conditions
  const conditions = [];

  if (search) {
    conditions.push(ilike(Projects.title, `%${search}%`));
  }

  // Accept both `filterStatus` (admin UI) and `status` (public site, plan §5)
  const effectiveStatus = filterStatus ?? status;
  if (effectiveStatus) {
    conditions.push(eq(Projects.status, effectiveStatus));
  }

  if (query.filterType) {
    conditions.push(eq(Projects.type, query.filterType));
  }

  if (chapterId) {
    conditions.push(eq(Projects.chapterId, chapterId));
  }

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

  const [projects, total] = await Promise.all([
    dbClient.db
      .select({
        id: Projects.id,
        publicId: Projects.publicId,
        title: Projects.title,
        abstract: Projects.abstract,
        type: Projects.type,
        category: Projects.category,
        location: Projects.location,
        scheduledStart: Projects.scheduledStart,
        scheduledEnd: Projects.scheduledEnd,
        status: Projects.status,
        budget: Projects.budget,
        targetVolunteers: Projects.targetVolunteers,
        // Use min() so multiple isFeatured rows (gallery bug) never produce
        // duplicate project rows — one project always = one result row.
        featuredMediumExternalId: sql<string | null>`min(${Media.externalId})`,
        chapterName: Chapters.name,
        committeeId: Committees.id,
        committeeName: Committees.name,
        enrollmentCount: sql<number>`count(distinct ${ProjectEnrollments.id})::int`,
      })
      .from(Projects)
      .leftJoin(Chapters, eq(Projects.chapterId, Chapters.id))
      .leftJoin(Committees, eq(Projects.committeeId, Committees.id))
      .leftJoin(
        ProjectMedia,
        and(
          eq(Projects.id, ProjectMedia.projectId),
          eq(ProjectMedia.isFeatured, true),
        ),
      )
      .leftJoin(Media, eq(ProjectMedia.mediumId, Media.id))
      .leftJoin(
        ProjectEnrollments,
        and(
          eq(Projects.id, ProjectEnrollments.projectId),
          isNull(ProjectEnrollments.unenrolledAt),
        ),
      )
      .where(whereClause)
      .orderBy(desc(Projects.scheduledStart))
      .limit(pageSize)
      .offset(offset)
      .groupBy(
        Projects.id,
        Projects.publicId,
        Projects.title,
        Projects.abstract,
        Projects.type,
        Projects.category,
        Projects.location,
        Projects.scheduledStart,
        Projects.scheduledEnd,
        Projects.status,
        Projects.budget,
        Projects.targetVolunteers,
        Chapters.name,
        Chapters.id,
        Committees.id,
        Committees.name,
      ),
    dbClient.db
      .select({ total: count() })
      .from(Projects)
      .where(whereClause)
      .then((res) => res[0].total),
  ]);

  const items: YPFProject[] = projects.map((project) => ({
    id: project.id,
    publicId: project.publicId,
    title: project.title,
    abstract: project.abstract || undefined,
    type: project.type,
    category: project.category || undefined,
    location: project.location || undefined,
    scheduledStart: project.scheduledStart,
    scheduledEnd: project.scheduledEnd,
    status: project.status,
    featuredMediumUrl: project.featuredMediumExternalId
      ? mediaUtils.generateSignedMediaUrl(project.featuredMediumExternalId, {
          resolution: 720,
          expireSeconds: 60 * 60 * 24,
        })
      : undefined,
    enrollmentCount: Number(project.enrollmentCount ?? 0),
    chapterName: project.chapterName || undefined,
    committee:
      project.committeeId && project.committeeName
        ? { id: project.committeeId, name: project.committeeName }
        : undefined,
    budget: project.budget != null ? Number(project.budget) : undefined,
    targetVolunteers: project.targetVolunteers ?? undefined,
  }));

  return {
    items,
    page,
    pageSize,
    total,
  };
}

export async function fetchProjectMedia(
  projectId: string,
  query: z.infer<typeof GetProjectMediaQuerySchema>,
) {
  const { page, pageSize } = query;

  const [itemsItems, total] = await Promise.all([
    dbClient.db
      .select({
        id: ProjectMedia.id,
        caption: ProjectMedia.caption,
        isFeatured: ProjectMedia.isFeatured,
        medium: {
          id: Media.id,
          externalId: Media.externalId,
          type: Media.type,
          width: Media.width,
          height: Media.height,
          size: Media.size,
          uploadedAt: Media.uploadedAt,
        },
      })
      .from(ProjectMedia)
      .innerJoin(Media, eq(ProjectMedia.mediumId, Media.id))
      .where(eq(ProjectMedia.projectId, projectId))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    dbClient.db
      .select({ count: count() })
      .from(ProjectMedia)
      .where(eq(ProjectMedia.projectId, projectId))
      .then((res) => res[0].count),
  ]);

  const items = itemsItems.map((m) => ({
    ...m,
    caption: m.caption || undefined,
    medium: {
      id: m.medium.id,
      type: m.medium.type,
      size: m.medium.size,
      uploadedAt: m.medium.uploadedAt,
      url: mediaUtils.generateSignedMediaUrl(m.medium.externalId, {
        resolution: 480,
        expireSeconds: 60 * 60 * 24,
      }),
      dimensions: {
        width: m.medium.width,
        height: m.medium.height,
      },
    },
  }));

  return {
    items,
    page,
    pageSize,
    total,
  };
}

export async function fetchProjectById(
  projectId: string,
): Promise<YPFProjectDetail> {
  const [ypfProject] = await dbClient.db
    .select({
      id: Projects.id,
      publicId: Projects.publicId,
      title: Projects.title,
      type: Projects.type,
      category: Projects.category,
      abstract: Projects.abstract,
      description: Projects.description,
      location: Projects.location,
      objectives: Projects.objectives,
      impact: Projects.impact,
      scheduledStart: Projects.scheduledStart,
      scheduledEnd: Projects.scheduledEnd,
      status: Projects.status,
      budget: Projects.budget,
      targetVolunteers: Projects.targetVolunteers,
      chapterId: Chapters.id,
      chapterName: Chapters.name,
      committeeId: Committees.id,
      committeeName: Committees.name,
    })
    .from(Projects)
    .leftJoin(Chapters, eq(Projects.chapterId, Chapters.id))
    .leftJoin(Committees, eq(Projects.committeeId, Committees.id))
    .where(eq(Projects.id, projectId));

  if (!ypfProject) {
    throw new ApiError("Project not found", 404);
  }

  const [featuredMedia, enrollmentCountRow] = await Promise.all([
    dbClient.db
      .select({
        caption: ProjectMedia.caption,
        medium: {
          id: Media.id,
          externalId: Media.externalId,
          type: Media.type,
          width: Media.width,
          height: Media.height,
          size: Media.size,
          uploadedAt: Media.uploadedAt,
        },
      })
      .from(ProjectMedia)
      .innerJoin(Media, eq(ProjectMedia.mediumId, Media.id))
      // Every photo for the project's gallery, cover photo first, then in
      // upload order. (Previously only isFeatured rows were returned, so
      // extra photos never reached the public gallery.)
      .where(eq(ProjectMedia.projectId, projectId))
      .orderBy(desc(ProjectMedia.isFeatured), asc(Media.uploadedAt)),
    dbClient.db
      .select({ n: count() })
      .from(ProjectEnrollments)
      .where(
        and(
          eq(ProjectEnrollments.projectId, projectId),
          isNull(ProjectEnrollments.unenrolledAt),
        ),
      ),
  ]);

  return {
    id: ypfProject.id,
    publicId: ypfProject.publicId,
    title: ypfProject.title,
    type: ypfProject.type,
    category: ypfProject.category || undefined,
    abstract: ypfProject.abstract || undefined,
    description: ypfProject.description || undefined,
    location: ypfProject.location || undefined,
    objectives:
      (ypfProject.objectives as string[] | null | undefined) ?? undefined,
    impact: ypfProject.impact || undefined,
    scheduledStart: ypfProject.scheduledStart,
    scheduledEnd: ypfProject.scheduledEnd,
    status: ypfProject.status,
    featuredMedia: featuredMedia.length
      ? featuredMedia.map((fm) => ({
          caption: fm.caption || undefined,
          medium: {
            id: fm.medium.id,
            type: fm.medium.type,
            size: fm.medium.size,
            uploadedAt: fm.medium.uploadedAt,
            url: mediaUtils.generateSignedMediaUrl(fm.medium.externalId, {
              resolution: 1080,
              expireSeconds: 60 * 60 * 24,
            }),
            dimensions: {
              width: fm.medium.width,
              height: fm.medium.height,
            },
          },
        }))
      : undefined,
    enrollmentCount: Number(enrollmentCountRow[0]?.n ?? 0),
    budget: ypfProject.budget != null ? Number(ypfProject.budget) : undefined,
    targetVolunteers: ypfProject.targetVolunteers ?? undefined,
    committee:
      ypfProject.committeeId && ypfProject.committeeName
        ? { id: ypfProject.committeeId, name: ypfProject.committeeName }
        : undefined,
    chapter:
      ypfProject.chapterId && ypfProject.chapterName
        ? {
            id: ypfProject.chapterId,
            name: ypfProject.chapterName,
          }
        : undefined,
  };
}

export async function createProject(
  data: z.infer<typeof CreateProjectSchema>,
): Promise<string> {
  // `budget` is a numeric column — Drizzle expects it as a string.
  const { budget, ...rest } = data;
  const [project] = await dbClient.db
    .insert(Projects)
    .values({ ...rest, ...(budget != null ? { budget: String(budget) } : {}) })
    .returning({ id: Projects.id });

  if (!project) {
    throw new ApiError("Failed to create project", 500);
  }

  return project.id;
}

export async function updateProject(
  projectId: string,
  data: z.infer<typeof UpdateProjectSchema>,
): Promise<void> {
  const { budget, ...rest } = data;
  const [updatedProject] = await dbClient.db
    .update(Projects)
    .set({ ...rest, ...(budget != null ? { budget: String(budget) } : {}) })
    .where(eq(Projects.id, projectId))
    .returning({ id: Projects.id });

  if (!updatedProject) {
    throw new ApiError("Project not found", 404);
  }
}

export async function deleteProject(projectId: string): Promise<void> {
  const [deletedProject] = await dbClient.db
    .delete(Projects)
    .where(eq(Projects.id, projectId))
    .returning({ id: Projects.id });

  if (!deletedProject) {
    throw new ApiError("Project not found", 404);
  }
}

export async function updateProjectMedium(
  projectId: string,
  mediumId: string,
  data: { caption?: string; isFeatured?: boolean },
): Promise<void> {
  const updatedData = await dbClient.db.transaction(async (tx) => {
    // A project has exactly one cover photo: making this one the cover
    // un-features the others, so the card and hero always agree.
    if (data.isFeatured) {
      await tx
        .update(ProjectMedia)
        .set({ isFeatured: false })
        .where(
          and(
            eq(ProjectMedia.projectId, projectId),
            ne(ProjectMedia.mediumId, mediumId),
          ),
        );
    }
    const [row] = await tx
      .update(ProjectMedia)
      .set(data)
      .where(
        and(
          eq(ProjectMedia.projectId, projectId),
          eq(ProjectMedia.mediumId, mediumId),
        ),
      )
      .returning({ id: ProjectMedia.id });
    return row;
  });

  if (!updatedData) {
    throw new ApiError("Project medium not found", 404);
  }
}

/**
 * Removes a photo/video from a project: the media row (which cascades the
 * project link) and the stored file. If it was the cover, the oldest
 * remaining photo becomes the cover.
 */
export async function deleteProjectMedium(
  projectId: string,
  mediumId: string,
): Promise<void> {
  const externalId = await dbClient.db.transaction(async (tx) => {
    const [link] = await tx
      .select({
        isFeatured: ProjectMedia.isFeatured,
        externalId: Media.externalId,
      })
      .from(ProjectMedia)
      .innerJoin(Media, eq(ProjectMedia.mediumId, Media.id))
      .where(
        and(
          eq(ProjectMedia.projectId, projectId),
          eq(ProjectMedia.mediumId, mediumId),
        ),
      )
      .limit(1);

    if (!link) {
      throw new ApiError("Project medium not found", 404);
    }

    await tx.delete(Media).where(eq(Media.id, mediumId));

    if (link.isFeatured) {
      const [next] = await tx
        .select({ id: ProjectMedia.id })
        .from(ProjectMedia)
        .innerJoin(Media, eq(ProjectMedia.mediumId, Media.id))
        .where(eq(ProjectMedia.projectId, projectId))
        .orderBy(asc(Media.uploadedAt))
        .limit(1);
      if (next) {
        await tx
          .update(ProjectMedia)
          .set({ isFeatured: true })
          .where(eq(ProjectMedia.id, next.id));
      }
    }
    return link.externalId;
  });

  // Best effort: the database is the source of truth; an orphaned file in
  // storage is harmless and is logged by the util.
  await mediaUtils.deleteMediumFile(externalId);
}

export async function fetchProjectEvents(
  projectId: string,
  query: { page?: number; pageSize?: number } = {},
): Promise<Paginated<YPFEvent>> {
  const { page = 1, pageSize = 10 } = query;
  const offset = (page - 1) * pageSize;

  const [events, [{ total }]] = await Promise.all([
    dbClient.db
      .select({
        id: schema.Events.id,
        name: schema.Events.name,
        scheduledStart: schema.Events.scheduledStart,
        scheduledEnd: schema.Events.scheduledEnd,
        location: schema.Events.location,
        meetingLink: schema.Events.meetingLink,
        type: schema.Events.type,
        status: schema.Events.status,
        featuredMediumExternalId: schema.Media.externalId,
        attendeeCount: sql<number>`(
          SELECT COUNT(*)::int
          FROM ${schema.EventAttendees}
          WHERE ${schema.EventAttendees.eventId} = ${schema.Events.id}
        )`,
      })
      .from(schema.Events)
      .leftJoin(
        schema.EventMedia,
        and(
          eq(schema.Events.id, schema.EventMedia.eventId),
          eq(schema.EventMedia.isFeatured, true),
        ),
      )
      .leftJoin(schema.Media, eq(schema.EventMedia.mediumId, schema.Media.id))
      .where(eq(schema.Events.projectId, projectId))
      .orderBy(desc(schema.Events.scheduledStart))
      .limit(pageSize)
      .offset(offset),
    dbClient.db
      .select({ total: count() })
      .from(schema.Events)
      .where(eq(schema.Events.projectId, projectId)),
  ]);

  const items: YPFEvent[] = events.map((event) => ({
    id: event.id,
    name: event.name,
    scheduledStart: event.scheduledStart,
    scheduledEnd: event.scheduledEnd,
    location: event.location || undefined,
    isVirtual: Boolean(event.meetingLink),
    type: event.type,
    status: event.status,
    attendeeCount: Number(event.attendeeCount ?? 0),
    featuredMediumUrl: event.featuredMediumExternalId
      ? mediaUtils.generateSignedMediaUrl(event.featuredMediumExternalId, {
          resolution: 720,
          expireSeconds: 60 * 60 * 24,
        })
      : undefined,
  }));

  return {
    items,
    page,
    pageSize,
    total,
  };
}

// ─── Project enrollments roster (Audit I6) ──────────────────────────────────

export type ProjectEnrollmentRow = {
  id: string;
  role: "guest" | "member";
  name: string | null;
  email: string | null;
  phone: string | null;
  enrolledAt: Date;
  unenrolledAt: Date | null;
  guestProfile: unknown | null;
};

/**
 * Paginated list of who's registered for a given project. Unifies guest
 * enrollments (constituent_id NULL, guest_* fields populated) with
 * authenticated-member enrollments (joined to Constituents).
 *
 * Filter: role=guest|member|all. Default 'all'.
 */
export async function fetchProjectEnrollments(
  projectId: string,
  query: {
    page?: number;
    pageSize?: number;
    role?: "guest" | "member" | "all";
  },
): Promise<Paginated<ProjectEnrollmentRow>> {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? 20;
  const offset = (page - 1) * pageSize;
  const role = query.role ?? "all";

  const conds = [eq(schema.ProjectEnrollments.projectId, projectId)];
  if (role === "guest") {
    conds.push(isNull(schema.ProjectEnrollments.constituentId));
  } else if (role === "member") {
    conds.push(isNotNull(schema.ProjectEnrollments.constituentId));
  }
  const whereClause = and(...conds);

  const [rows, totalRow] = await Promise.all([
    dbClient.db
      .select({
        id: schema.ProjectEnrollments.id,
        constituentId: schema.ProjectEnrollments.constituentId,
        guestName: schema.ProjectEnrollments.guestName,
        guestEmail: schema.ProjectEnrollments.guestEmail,
        guestPhone: schema.ProjectEnrollments.guestPhone,
        guestProfile: schema.ProjectEnrollments.guestProfile,
        enrolledAt: schema.ProjectEnrollments.enrolledAt,
        unenrolledAt: schema.ProjectEnrollments.unenrolledAt,
        memberFirstName: schema.Constituents.firstName,
        memberLastName: schema.Constituents.lastName,
        memberEmail: schema.Constituents.email,
        memberPhone: schema.Constituents.phone,
      })
      .from(schema.ProjectEnrollments)
      .leftJoin(
        schema.Constituents,
        eq(
          schema.ProjectEnrollments.constituentId,
          schema.Constituents.id,
        ),
      )
      .where(whereClause)
      .orderBy(desc(schema.ProjectEnrollments.enrolledAt))
      .limit(pageSize)
      .offset(offset),
    dbClient.db
      .select({ n: count() })
      .from(schema.ProjectEnrollments)
      .where(whereClause)
      .then((res) => res[0].n),
  ]);

  const items: ProjectEnrollmentRow[] = rows.map((r) => {
    const isGuest = r.constituentId === null;
    return {
      id: r.id,
      role: isGuest ? "guest" : "member",
      name: isGuest
        ? r.guestName
        : [r.memberFirstName, r.memberLastName].filter(Boolean).join(" ") ||
          null,
      email: isGuest ? r.guestEmail : r.memberEmail,
      phone: isGuest ? r.guestPhone : r.memberPhone,
      enrolledAt: r.enrolledAt,
      unenrolledAt: r.unenrolledAt,
      guestProfile: isGuest ? r.guestProfile : null,
    };
  });

  return {
    items,
    page,
    pageSize,
    total: Number(totalRow ?? 0),
  };
}
