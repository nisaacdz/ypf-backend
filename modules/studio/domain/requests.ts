/** Media request rules that don't touch the database. */

export const REQUEST_TYPES = ["post", "story", "flyer", "video", "photos"] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

/** Social platforms Studio publishes to, plus the channels other teams ask for. */
export const REQUEST_CHANNELS = ["instagram", "facebook", "linkedin", "x", "tiktok", "youtube", "whatsapp", "print", "email"] as const;

export const REQUEST_STATUSES = ["todo", "doing", "review", "done", "declined", "cancelled"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];
/** The columns of the board. Declined and cancelled are reached by their own actions, with a reason. */
export const BOARD_STATUSES = ["todo", "doing", "review", "done"] as const;
export const CLOSED: RequestStatus[] = ["done", "declined", "cancelled"];

/** Working days the media team needs before a deadline, by type. */
export const LEAD_DAYS: Record<RequestType, number> = { post: 3, story: 3, flyer: 5, video: 7, photos: 5 };

const DAY = 86_400_000;
export const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Working days (Monday to Friday) from today until a date (YYYY-MM-DD), counted in UTC like Accra. */
export function workingDaysUntil(dateIso: string, from = new Date()): number {
  const end = Date.parse(`${dateIso}T00:00:00Z`);
  let d = Date.parse(`${isoDay(from)}T00:00:00Z`);
  let n = 0;
  while (d < end) {
    d += DAY;
    const dow = new Date(d).getUTCDay();
    if (dow !== 0 && dow !== 6) n++;
  }
  return n;
}

export const addDays = (dateIso: string, days: number) => isoDay(new Date(Date.parse(`${dateIso}T00:00:00Z`) + days * DAY));
