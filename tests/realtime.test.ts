import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Socket } from "socket.io-client";
import type { MongoHandle } from "../src/db/mongo.js";
import type { PublicMessage } from "../src/services/messages.js";
import {
  api,
  ask,
  connectClient,
  createGuest,
  createMongo,
  createRoom,
  next,
  startInstance,
  type Instance,
} from "./helpers.js";

type MsgAck = { ok: boolean; message: PublicMessage; error?: { code: string; message: string } };

let mongo: MongoHandle;
let a: Instance;
let b: Instance;
const sockets: Socket[] = [];

beforeAll(async () => {
  mongo = await createMongo();
  // Two instances sharing MongoDB and Redis: like two Vercel Function instances.
  a = await startInstance(mongo);
  b = await startInstance(mongo);
});
afterEach(() => {
  sockets.splice(0).forEach((s) => s.close());
});
afterAll(async () => {
  await Promise.all([a.stop(), b.stop()]);
  await mongo.close();
});

async function joined(instance: Instance, slug: string, name = "Guest") {
  const { token, guest } = await createGuest(instance.url, name);
  const socket = await connectClient(instance.url, token);
  sockets.push(socket);
  const res = await ask(socket, "room:join", { slug });
  expect(res.ok).toBe(true);
  return { socket, guest };
}

const send = (s: Socket, slug: string, text: string, clientId: string = randomUUID()) =>
  ask<MsgAck>(s, "message:send", { slug, clientId, text });

describe("connection", () => {
  it("rejects connections without a valid guest token", async () => {
    await expect(connectClient(a.url, "forged.token")).rejects.toThrow("UNAUTHORIZED");
  });

  it("requires joining a room before posting to it", async () => {
    const { room } = await createRoom(a.url);
    const { token } = await createGuest(a.url);
    const s = await connectClient(a.url, token);
    sockets.push(s);
    const res = await send(s, room.slug, "hi");
    expect(res).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  });
});

describe("room membership", () => {
  it("answers joins to unknown rooms with NOT_FOUND", async () => {
    const { token } = await createGuest(a.url);
    const s = await connectClient(a.url, token);
    sockets.push(s);
    expect(await ask(s, "room:join", { slug: "ZZZZZZZZ" })).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(await ask(s, "room:join", { slug: "bad" })).toMatchObject({
      ok: false,
      error: { code: "INVALID" },
    });
  });

  it("updates presence when a guest leaves a room but stays connected", async () => {
    const { room } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const bob = await joined(b, room.slug, "Bob");
    // Presence broadcasts are fire-and-forget, so Bob's join update may still be in
    // flight: wait for the update that reflects the leave.
    const update = new Promise<string[]>((resolve) => {
      const onPresence = ({ online }: { online: { name: string }[] }) => {
        const names = online.map((g) => g.name);
        if (!names.includes("Bob")) {
          alice.socket.off("presence", onPresence);
          resolve(names);
        }
      };
      alice.socket.on("presence", onPresence);
    });
    expect((await ask(bob.socket, "room:leave", { slug: room.slug })).ok).toBe(true);
    expect(await update).toEqual(["Alice"]);
    // After leaving, posting is refused.
    expect((await send(bob.socket, room.slug, "hi")).ok).toBe(false);
  });

  it("returns NOT_FOUND for edits of unknown or deleted messages", async () => {
    const { room } = await createRoom(a.url);
    const { socket } = await joined(a, room.slug);
    const missing = await ask<MsgAck>(socket, "message:edit", {
      slug: room.slug,
      id: "nope",
      text: "x",
    });
    expect(missing.error?.code).toBe("NOT_FOUND");
    const { message } = await send(socket, room.slug, "soon gone");
    await ask(socket, "message:delete", { slug: room.slug, id: message.id });
    const edited = await ask<MsgAck>(socket, "message:edit", {
      slug: room.slug,
      id: message.id,
      text: "x",
    });
    expect(edited.error?.code).toBe("NOT_FOUND");
    const reacted = await ask<MsgAck>(socket, "reaction:toggle", {
      slug: room.slug,
      id: message.id,
      emoji: "👍",
    });
    expect(reacted.error?.code).toBe("NOT_FOUND");
  });
});

describe("messaging across instances", () => {
  it("delivers a message sent on instance A to a client on instance B (Redis pub/sub)", async () => {
    const { room } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const bob = await joined(b, room.slug, "Bob");

    const received = next<PublicMessage>(bob.socket, "message:new");
    const ack = await send(alice.socket, room.slug, "  hello from A  ");
    expect(ack.ok).toBe(true);
    const msg = await received;
    expect(msg).toMatchObject({ text: "hello from A", author: { name: "Alice" } });
    expect(msg.id).toBe(ack.message.id);
  });

  it("deduplicates retries with the same clientId", async () => {
    const { room } = await createRoom(a.url);
    const { socket } = await joined(a, room.slug);
    const clientId = randomUUID();
    const first = await send(socket, room.slug, "once", clientId);
    const retry = await send(socket, room.slug, "once", clientId);
    expect(retry.message.id).toBe(first.message.id);
    const history = await api<{ messages: PublicMessage[] }>(
      a.url,
      `/api/rooms/${room.slug}/messages`,
    );
    expect(history.body.messages).toHaveLength(1);
  });

  it("rate-limits bursts per guest with a token bucket", async () => {
    const limited = await startInstance(
      mongo,
      { MESSAGE_BURST: "3", MESSAGE_REFILL_PER_SEC: "0.1" },
      "rl-msg:",
    );
    const { room } = await createRoom(limited.url);
    const { socket } = await joined(limited, room.slug);
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await send(socket, room.slug, `m${i}`));
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false, false]);
    expect(results[3]!.error?.code).toBe("RATE_LIMITED");
    socket.close();
    await limited.stop();
  });

  it("validates payloads", async () => {
    const { room } = await createRoom(a.url);
    const { socket } = await joined(a, room.slug);
    expect((await send(socket, room.slug, "   ")).ok).toBe(false);
    expect((await send(socket, room.slug, "x".repeat(2001))).ok).toBe(false);
  });
});

describe("edits, deletes, reactions", () => {
  it("lets authors edit and delete only their own messages; owners moderate anything", async () => {
    const { room, ownerKey } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const bob = await joined(b, room.slug, "Bob");
    const { message } = await send(alice.socket, room.slug, "original");

    const bobEdit = await ask<MsgAck>(bob.socket, "message:edit", {
      slug: room.slug,
      id: message.id,
      text: "hacked",
    });
    expect(bobEdit).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    const updated = next<PublicMessage>(bob.socket, "message:updated");
    const edit = await ask<MsgAck>(alice.socket, "message:edit", {
      slug: room.slug,
      id: message.id,
      text: "edited",
    });
    expect(edit.message.editedAt).not.toBeNull();
    expect((await updated).text).toBe("edited");

    expect(
      (await ask<MsgAck>(bob.socket, "message:delete", { slug: room.slug, id: message.id })).ok,
    ).toBe(false);
    const del = await ask<MsgAck>(bob.socket, "message:delete", {
      slug: room.slug,
      id: message.id,
      ownerKey,
    });
    expect(del.message).toMatchObject({ deleted: true, text: "" });
  });

  it("toggles reactions atomically, even under concurrent clicks", async () => {
    const { room } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const bob = await joined(b, room.slug, "Bob");
    const { message } = await send(alice.socket, room.slug, "react to me");
    const toggle = (s: Socket) =>
      ask<MsgAck>(s, "reaction:toggle", { slug: room.slug, id: message.id, emoji: "🎉" });

    await Promise.all([toggle(alice.socket), toggle(bob.socket)]);
    let doc = await mongo.collections.messages.findOne({ clientId: message.clientId });
    expect(doc?.reactions["🎉"]?.sort()).toEqual([alice.guest.id, bob.guest.id].sort());

    // Double click: on then off, never stuck or duplicated.
    await Promise.all([toggle(alice.socket), toggle(alice.socket)]);
    doc = await mongo.collections.messages.findOne({ clientId: message.clientId });
    expect(doc?.reactions["🎉"]?.filter((id) => id === alice.guest.id).length).toBeLessThanOrEqual(
      1,
    );

    const bad = await ask(alice.socket, "reaction:toggle", {
      slug: room.slug,
      id: message.id,
      emoji: "💩",
    });
    expect(bad.ok).toBe(false);
  });
});

describe("history & catch-up", () => {
  it("paginates history with an _id cursor and catches up after a reconnect", async () => {
    const { room } = await createRoom(a.url);
    const { socket } = await joined(a, room.slug);
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await send(socket, room.slug, `m${i}`)).message.id);

    const page1 = await api<{ messages: PublicMessage[]; hasMore: boolean }>(
      a.url,
      `/api/rooms/${room.slug}/messages?limit=3`,
    );
    expect(page1.body.messages.map((m) => m.text)).toEqual(["m4", "m5", "m6"]);
    expect(page1.body.hasMore).toBe(true);

    const page2 = await api<{ messages: PublicMessage[] }>(
      a.url,
      `/api/rooms/${room.slug}/messages?limit=3&before=${ids[4]}`,
    );
    expect(page2.body.messages.map((m) => m.text)).toEqual(["m1", "m2", "m3"]);

    // A client that last saw m2 asks for what it missed while disconnected.
    const missed = await api<{ messages: PublicMessage[] }>(
      a.url,
      `/api/rooms/${room.slug}/messages?after=${ids[2]}`,
    );
    expect(missed.body.messages.map((m) => m.text)).toEqual(["m3", "m4", "m5", "m6"]);

    expect((await api(a.url, `/api/rooms/${room.slug}/messages?before=nope`)).status).toBe(400);
  });

  it("computes room stats with an aggregation pipeline", async () => {
    const { room } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const bob = await joined(b, room.slug, "Bob");
    const m = (await send(alice.socket, room.slug, "1")).message;
    await send(alice.socket, room.slug, "2");
    await send(bob.socket, room.slug, "3");
    await ask(bob.socket, "reaction:toggle", { slug: room.slug, id: m.id, emoji: "👍" });

    const { body } = await api<{
      perHour: { count: number }[];
      topAuthors: { name: string; count: number }[];
      reactions: { emoji: string; count: number }[];
      totals: { messages: number; participants: number };
    }>(a.url, `/api/rooms/${room.slug}/stats`);
    expect(body.totals).toEqual({ messages: 3, participants: 2 });
    expect(body.topAuthors[0]).toMatchObject({ name: "Alice", count: 2 });
    expect(body.reactions).toEqual([{ emoji: "👍", count: 1 }]);
    expect(body.perHour).toHaveLength(24);
    expect(body.perHour.at(-1)!.count).toBe(3);
  });
});

describe("presence & typing", () => {
  it("tracks who's online across instances and drops guests who leave", async () => {
    const { room } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const presence = next<{ online: { name: string }[] }>(alice.socket, "presence");
    const bob = await joined(b, room.slug, "Bob");
    expect((await presence).online.map((g) => g.name).sort()).toEqual(["Alice", "Bob"]);

    const afterLeave = next<{ online: { name: string }[] }>(alice.socket, "presence");
    bob.socket.close();
    expect((await afterLeave).online.map((g) => g.name)).toEqual(["Alice"]);
  });

  it("ages out sockets of a crashed instance", async () => {
    const p = a.ctx.presence;
    const guest = { id: "g1", name: "Ghost", color: "#000" };
    await p.join("ZZZZZZZZ", "dead-socket", guest, Date.now() - 120_000);
    expect(await p.online("ZZZZZZZZ")).toEqual([]);
  });

  it("relays typing to others, throttled", async () => {
    const { room } = await createRoom(a.url);
    const alice = await joined(a, room.slug, "Alice");
    const bob = await joined(b, room.slug, "Bob");
    const typing = next<{ guest: { name: string } }>(bob.socket, "typing");
    alice.socket.emit("typing", { slug: room.slug });
    expect((await typing).guest.name).toBe("Alice");
  });
});
