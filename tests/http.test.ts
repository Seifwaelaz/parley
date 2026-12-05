import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MongoHandle } from "../src/db/mongo.js";
import { verifyGuestToken } from "../src/lib/tokens.js";
import {
  api,
  createGuest,
  createMongo,
  createRoom,
  startInstance,
  type Instance,
} from "./helpers.js";

let mongo: MongoHandle;
let app: Instance;

beforeAll(async () => {
  mongo = await createMongo();
  app = await startInstance(mongo);
});
afterAll(async () => {
  await app.stop();
  await mongo.close();
});

describe("guests", () => {
  it("issues a signed token that can't be tampered with", async () => {
    const { guest, token } = await createGuest(app.url, "  Grace  ");
    expect(guest.name).toBe("Grace");
    const secret = app.ctx.config.TOKEN_SECRET;
    expect(verifyGuestToken(token, secret)).toEqual(guest);

    // Change the name inside the payload but keep the signature: rejected.
    const [body, sig] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(body!, "base64url").toString()), name: "Admin" }),
    ).toString("base64url");
    expect(verifyGuestToken(`${forged}.${sig}`, secret)).toBeNull();
    expect(verifyGuestToken(token, "another-secret-another-secret-12345")).toBeNull();
  });

  it("validates names", async () => {
    const res = await api<{ error: { code: string } }>(app.url, "/api/guests", {
      body: { name: "   " },
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("rooms", () => {
  it("creates a room with an owner key returned once", async () => {
    const { room, ownerKey } = await createRoom(app.url, "Book club");
    expect(room.slug).toMatch(/^[0-9A-Za-z]{8}$/);
    expect(ownerKey.length).toBeGreaterThan(20);

    const stored = await mongo.collections.rooms.findOne({ slug: room.slug });
    expect(stored?.ownerKeyHash).not.toBe(ownerKey); // only the hash is stored
    expect(stored!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });

  it("looks up rooms and 404s unknown ones", async () => {
    const { room } = await createRoom(app.url);
    expect((await api(app.url, `/api/rooms/${room.slug}`)).status).toBe(200);
    expect((await api(app.url, "/api/rooms/zzzzzzzz")).status).toBe(404);
    expect((await api(app.url, "/api/rooms/bad!")).status).toBe(400);
  });

  it("only lets the owner rename a room", async () => {
    const { room, ownerKey } = await createRoom(app.url);
    const denied = await api(app.url, `/api/rooms/${room.slug}`, {
      method: "PATCH",
      body: { name: "Hijacked" },
      headers: { "x-owner-key": "wrong" },
    });
    expect(denied.status).toBe(403);
    const ok = await api<{ room: { name: string } }>(app.url, `/api/rooms/${room.slug}`, {
      method: "PATCH",
      body: { name: "Renamed" },
      headers: { "x-owner-key": ownerKey },
    });
    expect(ok.body.room.name).toBe("Renamed");
  });

  it("rate-limits room creation per IP", async () => {
    const limited = await startInstance(mongo, { ROOMS_PER_HOUR: "2" }, "rl-test:");
    const make = () =>
      api(limited.url, "/api/rooms", {
        body: { name: "x" },
        headers: { "x-forwarded-for": "203.0.113.9" },
      });
    expect((await make()).status).toBe(201);
    expect((await make()).status).toBe(201);
    expect((await make()).status).toBe(429);
    await limited.stop();
  });

  it("reports health", async () => {
    expect((await api(app.url, "/api/health")).body).toEqual({
      status: "ok",
      mongo: true,
      redis: true,
    });
  });
});

describe("database guarantees", () => {
  it("rejects invalid documents at the database level (JSON Schema validator)", async () => {
    await expect(
      mongo.collections.rooms.insertOne({ slug: "lowercase-and-long", name: "" } as never),
    ).rejects.toThrow(/validation/i);
  });

  it("has the indexes queries rely on, including TTL", async () => {
    const msgIdx = await mongo.collections.messages.indexes();
    expect(msgIdx.map((i) => i.name)).toEqual(
      expect.arrayContaining(["room_history", "dedupe", "ttl"]),
    );
    expect(msgIdx.find((i) => i.name === "ttl")?.expireAfterSeconds).toBe(0);

    // The history query is served by the index (no collection scan).
    const plan = await mongo.collections.messages
      .find({ roomId: (await mongo.collections.rooms.findOne())!._id })
      .sort({ _id: -1 })
      .limit(50)
      .explain("queryPlanner");
    expect(JSON.stringify(plan)).toContain("room_history");
    expect(JSON.stringify(plan)).not.toContain("COLLSCAN");
  });
});
