/**
 * /health: monitors and scripts get the same JSON as always; a person opening
 * it in a browser gets the live status page.
 */
import { describe, it, expect } from "vitest";
import request from "supertest";
import server from "@/configs/server";

describe("health check", () => {
  it("answers monitors with JSON, whatever Accept they send", async () => {
    for (const accept of [undefined, "*/*", "application/json", "application/json, text/html"]) {
      const req = request(server).get("/health");
      if (accept) req.set("Accept", accept);
      const res = await req.expect(200);
      expect(res.headers["content-type"]).toMatch(/application\/json/);
      expect(res.body).toMatchObject({ success: true, data: { status: "healthy" } });
    }
  });

  it("shows browsers the status page", async () => {
    const res = await request(server)
      .get("/health")
      .set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
      .expect(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.text).toContain("Service status");
  });
});
