import { describe, expect, it } from "vitest";
import {
  decodePhoto,
  flagsFor,
  isLate,
  localDayAndMinutes,
  metres,
  proofFor,
  type Policy,
  type Site,
} from "@/modules/hr/services/clock";
import { expectedEveryMinutes, isOverdue } from "@/shared/services/healthService";

const policy = {
  id: 1,
  requirePhoto: true,
  requireLocation: true,
  officeRadiusM: 150,
  maxAccuracyM: 100,
  keepPhotosDays: 30,
  lateAfter: "09:15",
  timezone: "Africa/Accra",
  updatedBy: null,
  updatedAt: new Date(),
} satisfies Policy;

const site = (name: string, kind: "OFFICE" | "PARTNER", lat: number, lng: number): Site => ({
  id: name,
  name,
  kind,
  lat,
  lng,
  radiusM: 150,
  active: true,
  createdAt: new Date(),
  updatedAt: new Date(),
});
const sites = [site("Office", "OFFICE", 5.6357, -0.1612), site("Legon", "PARTNER", 5.6506, -0.1869)];
const JPEG = "data:image/jpeg;base64," + Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64");

describe("clock-in rules", () => {
  it("measures distance in metres", () => {
    expect(metres(5.6357, -0.1612, 5.6357, -0.1612)).toBe(0);
    const d = metres(5.6357, -0.1612, 5.6506, -0.1869);
    expect(d).toBeGreaterThan(3000);
    expect(d).toBeLessThan(3500);
  });

  it("works out the local day and lateness in Accra", () => {
    expect(localDayAndMinutes(new Date("2026-12-03T23:30:00Z"), "Africa/Accra")).toEqual({ date: "2026-12-03", minutes: 23 * 60 + 30 });
    expect(isLate(new Date("2026-12-03T09:15:00Z"), policy)).toBe(false);
    expect(isLate(new Date("2026-12-03T09:16:00Z"), policy)).toBe(true);
  });

  it("accepts small images only", () => {
    expect(decodePhoto(null)).toBeNull();
    expect(decodePhoto(JPEG)).toMatchObject({ type: "image/jpeg" });
    expect(() => decodePhoto("data:text/html;base64,PGgxPg==")).toThrow(/JPEG, PNG or WebP/);
    expect(() => decodePhoto("data:image/jpeg;base64," + "A".repeat(600_000))).toThrow(/too large/);
  });

  it("matches the nearest active site and flags what HR should check", () => {
    const near = proofFor({ photo: JPEG, lat: 5.6358, lng: -0.1613, accuracy: 12.4, device: "Phone" }, sites, true);
    expect(near).toMatchObject({ siteName: "Office", accuracy: 12, hasPhoto: true });
    expect(flagsFor("OFFICE", near, policy, sites)).toEqual([]);

    const far = proofFor({ photo: null, lat: 5.6506, lng: -0.1869, accuracy: 250, device: "Phone" }, sites, false);
    expect(far.siteName).toBe("Legon");
    expect(flagsFor("OFFICE", far, policy, sites)).toEqual([
      "No selfie",
      "Location is rough (±250 m)",
      expect.stringMatching(/km from the office when clocking in as 'Office'$/),
    ]);

    const remote = proofFor({ photo: JPEG, lat: null, lng: null, accuracy: null, device: "Laptop" }, sites, true);
    expect(flagsFor("REMOTE", remote, policy, sites)).toEqual([]);
    expect(flagsFor("FIELD", remote, policy, sites)).toEqual(["No location shared"]);
  });
});

describe("job heartbeats", () => {
  it("reads how often a cron should succeed", () => {
    expect(expectedEveryMinutes("*/5 * * * *")).toBe(5);
    expect(expectedEveryMinutes("0 * * * *")).toBe(60);
    expect(expectedEveryMinutes("0 7 * * *")).toBe(24 * 60);
    expect(expectedEveryMinutes("0 2 1 * *")).toBe(31 * 24 * 60);
  });

  it("calls a job overdue after twice its gap", () => {
    const now = new Date("2026-12-03T12:00:00Z");
    const since = new Date("2026-11-01T00:00:00Z");
    expect(isOverdue(new Date("2026-12-03T11:50:00Z"), since, 5, now)).toBe(false);
    expect(isOverdue(new Date("2026-12-03T11:30:00Z"), since, 5, now)).toBe(true);
    expect(isOverdue(null, new Date("2026-12-03T11:58:00Z"), 5, now)).toBe(false);
  });
});
