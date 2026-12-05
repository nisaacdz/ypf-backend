/**
 * Clocking in and out. Every member of staff clocks in once a day from any
 * YPF app with a selfie and (unless working from home) their location. The
 * server works out the nearest work site, the distance, lateness and any
 * warnings itself; nothing the browser says about those is trusted.
 */
import { and, asc, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import dbClient from "@/configs/db";
import { ApiError } from "@/shared/types";
import { recordAuditEvent, type Actor, type RequestContext } from "@/modules/core/public";
import { AttendancePolicy, ClockEntries, WorkSites, type ClockProofRecord, type ClockReview } from "../db/schema";

export const CLOCK_APPS = ["UMS", "FINANCE", "PEOPLE", "STUDIO", "PULSE"] as const;
export type ClockApp = (typeof CLOCK_APPS)[number];
export type Workplace = "OFFICE" | "FIELD" | "REMOTE";

export type Policy = typeof AttendancePolicy.$inferSelect;
export type Site = typeof WorkSites.$inferSelect;

/** What the apps show (same shape as their ClockEntry type). */
export type ClockProofDto = {
  photo: string | null;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  siteName: string | null;
  distanceM: number | null;
  device: string;
};
export type ClockEntryDto = {
  id: string;
  userId: string;
  app: string;
  date: string;
  in: string;
  out: string | null;
  site: Workplace;
  place: string;
  late: boolean;
  proofIn: ClockProofDto;
  proofOut?: ClockProofDto;
  flags: string[];
  review: ClockReview | null;
};

export type ClockInput = {
  photo: string | null;
  lat: number | null;
  lng: number | null;
  accuracy: number | null;
  device: string;
};

const MAX_PHOTO_BYTES = 400 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// ─── Pure helpers (unit-tested) ────────────────────────────────────────────

/** Great-circle distance in whole metres. */
export function metres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const R = 6_371_000;
  const rad = Math.PI / 180;
  const x =
    Math.sin(((bLat - aLat) * rad) / 2) ** 2 +
    Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(((bLng - aLng) * rad) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(x)));
}

/** Local date ("YYYY-MM-DD") and minutes past midnight in a timezone. */
export function localDayAndMinutes(at: Date, timeZone: string): { date: string; minutes: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function isLate(at: Date, policy: Pick<Policy, "lateAfter" | "timezone">): boolean {
  const [h, m] = policy.lateAfter.split(":").map(Number);
  return localDayAndMinutes(at, policy.timezone).minutes > h * 60 + m;
}

/** Decodes and checks a selfie sent as a data URL. */
export function decodePhoto(dataUrl: string | null): { bytes: Buffer; type: string } | null {
  if (!dataUrl) return null;
  const m = /^data:(image\/[a-z+]+);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
  if (!m || !PHOTO_TYPES.has(m[1])) throw new ApiError("The selfie must be a JPEG, PNG or WebP photo", 422, "PHOTO_INVALID");
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length === 0) throw new ApiError("The selfie is empty", 422, "PHOTO_INVALID");
  if (bytes.length > MAX_PHOTO_BYTES) throw new ApiError("The selfie is too large (400 KB at most)", 422, "PHOTO_TOO_LARGE");
  return { bytes, type: m[1] };
}

export function proofFor(input: ClockInput, sites: Site[], hasPhoto: boolean): ClockProofRecord {
  let siteId: string | null = null;
  let siteName: string | null = null;
  let distanceM: number | null = null;
  if (input.lat !== null && input.lng !== null) {
    const near = sites
      .filter((s) => s.active)
      .map((s) => ({ s, m: metres(input.lat!, input.lng!, s.lat, s.lng) }))
      .sort((a, b) => a.m - b.m)[0];
    if (near) {
      siteId = near.s.id;
      siteName = near.s.name;
      distanceM = near.m;
    }
  }
  return {
    lat: input.lat,
    lng: input.lng,
    accuracy: input.accuracy === null ? null : Math.round(input.accuracy),
    siteId,
    siteName,
    distanceM,
    device: input.device.slice(0, 120),
    hasPhoto,
  };
}

/** Warnings HR sees beside a clock-in. Same wording as the apps. */
export function flagsFor(workplace: Workplace, p: ClockProofRecord, policy: Policy, sites: Site[]): string[] {
  const flags: string[] = [];
  if (!p.hasPhoto) flags.push("No selfie");
  if (p.lat === null && workplace !== "REMOTE") flags.push("No location shared");
  if (p.accuracy !== null && p.accuracy > policy.maxAccuracyM) flags.push(`Location is rough (±${p.accuracy} m)`);
  const office = sites.find((s) => s.active && s.kind === "OFFICE");
  if (workplace === "OFFICE" && office && p.lat !== null && p.lng !== null) {
    const m = metres(p.lat, p.lng, office.lat, office.lng);
    if (m > policy.officeRadiusM) {
      flags.push(`${m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${m} m`} from the office when clocking in as 'Office'`);
    }
  }
  return flags;
}

// ─── Data access ───────────────────────────────────────────────────────────

export async function getPolicy(): Promise<Policy> {
  const [row] = await dbClient.db.select().from(AttendancePolicy).where(eq(AttendancePolicy.id, 1));
  if (row) return row;
  const [created] = await dbClient.db.insert(AttendancePolicy).values({ id: 1 }).onConflictDoNothing().returning();
  return created ?? (await dbClient.db.select().from(AttendancePolicy).where(eq(AttendancePolicy.id, 1)))[0];
}

export function listSites(includeInactive = false): Promise<Site[]> {
  const q = dbClient.db.select().from(WorkSites);
  return (includeInactive ? q : q.where(eq(WorkSites.active, true))).orderBy(asc(WorkSites.kind), asc(WorkSites.name));
}

const toDataUrl = (bytes: Buffer | null, type: string | null) =>
  bytes && type ? `data:${type};base64,${bytes.toString("base64")}` : null;

function toProofDto(p: ClockProofRecord, photo: string | null): ClockProofDto {
  return { photo, lat: p.lat, lng: p.lng, accuracy: p.accuracy, siteName: p.siteName, distanceM: p.distanceM, device: p.device };
}

type EntryRow = typeof ClockEntries.$inferSelect;

export function toEntryDto(row: EntryRow, withPhotos: boolean): ClockEntryDto {
  return {
    id: row.id,
    userId: row.constituentId,
    app: row.app,
    date: row.workDate,
    in: row.clockInAt.toISOString(),
    out: row.clockOutAt?.toISOString() ?? null,
    site: row.workplace,
    place: row.place,
    late: row.late,
    proofIn: toProofDto(row.proofIn, withPhotos ? toDataUrl(row.photoIn, row.photoInType) : null),
    ...(row.proofOut ? { proofOut: toProofDto(row.proofOut, withPhotos ? toDataUrl(row.photoOut, row.photoOutType) : null) } : {}),
    flags: row.flags,
    review: row.review ?? null,
  };
}

/** Columns without the selfie bytes, for lists. */
export const listColumnsForReview = {
  id: ClockEntries.id,
  constituentId: ClockEntries.constituentId,
  app: ClockEntries.app,
  workDate: ClockEntries.workDate,
  workplace: ClockEntries.workplace,
  place: ClockEntries.place,
  clockInAt: ClockEntries.clockInAt,
  clockOutAt: ClockEntries.clockOutAt,
  late: ClockEntries.late,
  flags: ClockEntries.flags,
  proofIn: ClockEntries.proofIn,
  proofOut: ClockEntries.proofOut,
  review: ClockEntries.review,
  createdAt: ClockEntries.createdAt,
};
const withoutPhotos = (r: Omit<EntryRow, "photoIn" | "photoInType" | "photoOut" | "photoOutType">): EntryRow => ({
  ...r,
  photoIn: null,
  photoInType: null,
  photoOut: null,
  photoOutType: null,
});

/** Today's entry (with selfies), the last two weeks, and the rules and sites. */
export async function myClock(constituentId: string, now = new Date()) {
  const [policy, sites] = await Promise.all([getPolicy(), listSites()]);
  const { date } = localDayAndMinutes(now, policy.timezone);
  const [todayRow] = await dbClient.db
    .select()
    .from(ClockEntries)
    .where(and(eq(ClockEntries.constituentId, constituentId), eq(ClockEntries.workDate, date)));
  const recent = await dbClient.db
    .select(listColumnsForReview)
    .from(ClockEntries)
    .where(eq(ClockEntries.constituentId, constituentId))
    .orderBy(desc(ClockEntries.workDate))
    .limit(14);
  return {
    today: todayRow ? toEntryDto(todayRow, true) : null,
    recent: recent.map((r) => toEntryDto(withoutPhotos(r), false)),
    sites: sites.map(siteDto),
    policy: policyDto(policy),
  };
}

export const siteDto = (s: Site) => ({ id: s.id, name: s.name, lat: s.lat, lng: s.lng, radiusM: s.radiusM, kind: s.kind, active: s.active });
export const policyDto = (p: Policy) => ({
  requirePhoto: p.requirePhoto,
  requireLocation: p.requireLocation,
  officeRadiusM: p.officeRadiusM,
  maxAccuracyM: p.maxAccuracyM,
  keepPhotosDays: p.keepPhotosDays,
  lateAfter: p.lateAfter,
  timezone: p.timezone,
});

export async function clockIn(
  actor: Actor & { type: "USER" },
  input: ClockInput & { app: ClockApp; workplace: Workplace; place: string },
  request?: RequestContext,
  now = new Date(),
): Promise<ClockEntryDto> {
  const [policy, sites] = await Promise.all([getPolicy(), listSites()]);
  const photo = decodePhoto(input.photo);
  if (policy.requirePhoto && !photo) throw new ApiError("Take a selfie to clock in", 422, "PHOTO_REQUIRED");
  if (policy.requireLocation && input.workplace !== "REMOTE" && (input.lat === null || input.lng === null)) {
    throw new ApiError("Allow location so we can confirm where you are", 422, "LOCATION_REQUIRED");
  }
  if (input.workplace === "FIELD" && input.place.trim().length < 3) {
    throw new ApiError("Say where you're working", 422, "PLACE_REQUIRED");
  }

  const proof = proofFor(input, sites, !!photo);
  const { date } = localDayAndMinutes(now, policy.timezone);
  const place =
    input.place.trim() ||
    (input.workplace === "OFFICE" ? proof.siteName ?? "YPF office" : input.workplace === "REMOTE" ? "Working from home" : "Field");

  return dbClient.db.transaction(async (tx) => {
    const [row] = await tx
      .insert(ClockEntries)
      .values({
        constituentId: actor.constituentId,
        app: input.app,
        workDate: date,
        workplace: input.workplace,
        place: place.slice(0, 120),
        clockInAt: now,
        late: isLate(now, policy),
        flags: flagsFor(input.workplace, proof, policy, sites),
        proofIn: proof,
        photoIn: photo?.bytes ?? null,
        photoInType: photo?.type ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) throw new ApiError("You've already clocked in today", 409, "ALREADY_CLOCKED_IN");
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: "clock.in",
      resource: { type: "clock_entry", id: row.id },
      after: { app: row.app, workplace: row.workplace, place: row.place, late: row.late, flags: row.flags },
      request,
    });
    return toEntryDto(row, true);
  });
}

export async function clockOut(
  actor: Actor & { type: "USER" },
  input: ClockInput,
  request?: RequestContext,
  now = new Date(),
): Promise<ClockEntryDto> {
  const [policy, sites] = await Promise.all([getPolicy(), listSites()]);
  const { date } = localDayAndMinutes(now, policy.timezone);
  return dbClient.db.transaction(async (tx) => {
    const [open] = await tx
      .select()
      .from(ClockEntries)
      .where(and(eq(ClockEntries.constituentId, actor.constituentId), eq(ClockEntries.workDate, date)))
      .for("update");
    if (!open || open.clockOutAt) throw new ApiError("Clock in first", 409, "NOT_CLOCKED_IN");
    if (policy.requireLocation && open.workplace !== "REMOTE" && (input.lat === null || input.lng === null)) {
      throw new ApiError("Allow location so we can confirm where you are", 422, "LOCATION_REQUIRED");
    }
    const photo = decodePhoto(input.photo);
    const proof = proofFor(input, sites, !!photo);
    const outFlags = flagsFor(open.workplace, proof, policy, sites)
      .filter((f) => f !== "No selfie" || policy.requirePhoto)
      .map((f) => `On clock-out: ${f}`);
    const [row] = await tx
      .update(ClockEntries)
      .set({
        clockOutAt: now,
        proofOut: proof,
        photoOut: photo?.bytes ?? null,
        photoOutType: photo?.type ?? null,
        flags: [...open.flags, ...outFlags],
      })
      .where(eq(ClockEntries.id, open.id))
      .returning();
    await recordAuditEvent(tx, {
      actor,
      module: "hr",
      action: "clock.out",
      resource: { type: "clock_entry", id: row.id },
      after: { flags: row.flags },
      request,
    });
    return toEntryDto(row, true);
  });
}

/** Everyone's clock-ins for a date range (HR). No selfies; fetch them one by one. */
export async function listEntries(filter: { from: string; to: string; constituentId?: string }) {
  const conds = [gte(ClockEntries.workDate, filter.from), lte(ClockEntries.workDate, filter.to)];
  if (filter.constituentId) conds.push(eq(ClockEntries.constituentId, filter.constituentId));
  const rows = await dbClient.db
    .select(listColumnsForReview)
    .from(ClockEntries)
    .where(and(...conds))
    .orderBy(desc(ClockEntries.workDate), asc(ClockEntries.clockInAt))
    .limit(5000);
  return rows.map((r) => toEntryDto(withoutPhotos(r), false));
}

export async function getEntryPhoto(id: string, which: "in" | "out") {
  const [row] = await dbClient.db
    .select({
      constituentId: ClockEntries.constituentId,
      photo: which === "in" ? ClockEntries.photoIn : ClockEntries.photoOut,
      type: which === "in" ? ClockEntries.photoInType : ClockEntries.photoOutType,
    })
    .from(ClockEntries)
    .where(eq(ClockEntries.id, id));
  return row ?? null;
}

/** Deletes selfies older than the policy allows. Returns how many entries were cleared. */
export async function purgeOldPhotos(now = new Date()): Promise<number> {
  const policy = await getPolicy();
  const cutoff = new Date(now.getTime() - policy.keepPhotosDays * 86_400_000);
  const cleared = await dbClient.db
    .update(ClockEntries)
    .set({ photoIn: null, photoInType: null, photoOut: null, photoOutType: null })
    .where(
      and(
        lt(ClockEntries.clockInAt, cutoff),
        sql`(${ClockEntries.photoIn} IS NOT NULL OR ${ClockEntries.photoOut} IS NOT NULL)`,
      ),
    )
    .returning({ id: ClockEntries.id });
  return cleared.length;
}

// ─── HR settings ────────────────────────────────────────────────────────────

export async function updatePolicy(
  actor: Actor & { type: "USER" },
  patch: Partial<Pick<Policy, "requirePhoto" | "requireLocation" | "officeRadiusM" | "maxAccuracyM" | "keepPhotosDays" | "lateAfter">>,
  request?: RequestContext,
) {
  const before = await getPolicy();
  return dbClient.db.transaction(async (tx) => {
    const [after] = await tx
      .update(AttendancePolicy)
      .set({ ...patch, updatedBy: actor.constituentId, updatedAt: new Date() })
      .where(eq(AttendancePolicy.id, 1))
      .returning();
    await recordAuditEvent(tx, { actor, module: "hr", action: "attendance_policy.updated", before: policyDto(before), after: policyDto(after), request });
    return policyDto(after);
  });
}

export async function saveSite(
  actor: Actor & { type: "USER" },
  site: { id?: string; name: string; kind: "OFFICE" | "PARTNER"; lat: number; lng: number; radiusM: number; active: boolean },
  request?: RequestContext,
) {
  return dbClient.db.transaction(async (tx) => {
    let row: Site | undefined;
    if (site.id) {
      [row] = await tx
        .update(WorkSites)
        .set({ name: site.name, kind: site.kind, lat: site.lat, lng: site.lng, radiusM: site.radiusM, active: site.active, updatedAt: new Date() })
        .where(eq(WorkSites.id, site.id))
        .returning();
      if (!row) throw new ApiError("Work site not found", 404);
    } else {
      [row] = await tx.insert(WorkSites).values({ name: site.name, kind: site.kind, lat: site.lat, lng: site.lng, radiusM: site.radiusM, active: site.active }).returning();
    }
    await recordAuditEvent(tx, { actor, module: "hr", action: site.id ? "work_site.updated" : "work_site.created", resource: { type: "work_site", id: row.id }, after: siteDto(row), request });
    return siteDto(row);
  });
}

/** Entries still open from a past day (forgot to clock out), for HR follow-up. */
export async function openPastEntries(now = new Date()) {
  const policy = await getPolicy();
  const { date } = localDayAndMinutes(now, policy.timezone);
  return dbClient.db
    .select(listColumnsForReview)
    .from(ClockEntries)
    .where(and(lt(ClockEntries.workDate, date), sql`${ClockEntries.clockOutAt} IS NULL`))
    .orderBy(desc(ClockEntries.workDate))
    .then((rows) => rows.map((r) => toEntryDto(withoutPhotos(r), false)));
}

