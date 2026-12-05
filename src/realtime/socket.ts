import type { Server as HttpServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import { Server, type Socket } from "socket.io";
import { z } from "zod";
import type { AppContext } from "../context.js";
import type { Author } from "../db/mongo.js";
import { verifyGuestToken } from "../lib/tokens.js";
import {
  MAX_MESSAGE_LENGTH,
  MessageError,
  REACTIONS,
  toPublicMessage,
} from "../services/messages.js";
import { toPublicRoom } from "../services/rooms.js";

export const SOCKET_PATH = "/api/socket.io";
const HEARTBEAT_MS = 20_000;
const TYPING_THROTTLE_MS = 1_000;

type SocketData = { guest: Author; rooms: Set<string>; lastTypingAt: number };
type AppSocket = Socket<
  Record<string, never>,
  Record<string, never>,
  Record<string, never>,
  SocketData
>;

export type Ack =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; retryAfterMs?: number } };

const channel = (slug: string) => `room:${slug}`;
const slug = z.string().regex(/^[0-9A-Za-z]{8}$/);

/**
 * Socket.IO server. The Redis adapter is what makes it horizontally scalable: on
 * Vercel (or any multi-instance deploy) the two people in a room are usually
 * connected to *different* instances, and `io.to(room).emit()` is published
 * through Redis so every instance delivers it to its own sockets.
 */
export function createRealtime(httpServer: HttpServer, ctx: AppContext) {
  const io = new Server(httpServer, {
    path: SOCKET_PATH,
    transports: ["websocket"], // Vercel Functions need the WebSocket transport (no long-polling)
    // Pub/sub channel names are namespaced too (channels ignore ioredis key prefixes).
    adapter: createAdapter(ctx.redis.pub, ctx.redis.sub, {
      key: `${ctx.config.REDIS_KEY_PREFIX}socket.io`,
    }),
    cors: ctx.config.ALLOWED_ORIGIN ? { origin: ctx.config.ALLOWED_ORIGIN } : undefined,
    maxHttpBufferSize: 16_384, // no reason for a chat frame to be bigger than this
  });

  // Every connection must present a valid signed guest token.
  io.use((socket, next) => {
    const guest = verifyGuestToken(
      (socket.handshake.auth as { token?: unknown }).token,
      ctx.config.TOKEN_SECRET,
    );
    if (!guest) return next(new Error("UNAUTHORIZED"));
    Object.assign(socket.data, {
      guest,
      rooms: new Set<string>(),
      lastTypingAt: 0,
    } satisfies SocketData);
    next();
  });

  /**
   * Fire-and-forget work (presence updates, heartbeats) must never throw unhandled:
   * an unhandled rejection from a Redis hiccup could take the whole process down.
   */
  const background = (what: string, work: Promise<unknown>) => {
    work.catch((err: unknown) => ctx.log.warn(`${what} failed`, err));
  };

  const broadcastPresence = async (s: string) => {
    io.to(channel(s)).emit("presence", { online: await ctx.presence.online(s) });
  };

  io.on("connection", (raw) => {
    const socket = raw as unknown as AppSocket;
    const { guest } = socket.data;

    /** Validates the payload, runs the handler, always answers the ack (even on errors). */
    const on = <T extends z.ZodType>(
      event: string,
      schema: T,
      handler: (data: z.infer<T>) => Promise<Ack | void> | Ack | void,
    ) => {
      socket.on(
        event as never,
        (async (payload: unknown, ack?: (res: Ack) => void) => {
          const reply = typeof ack === "function" ? ack : () => {};
          const parsed = schema.safeParse(payload);
          if (!parsed.success) {
            return reply({
              ok: false,
              error: {
                code: "INVALID",
                message: parsed.error.issues[0]?.message ?? "Invalid payload",
              },
            });
          }
          try {
            reply((await handler(parsed.data)) ?? { ok: true });
          } catch (err) {
            if (err instanceof MessageError)
              return reply({ ok: false, error: { code: err.code, message: err.message } });
            ctx.log.error(`socket event ${event} failed`, err);
            reply({
              ok: false,
              error: { code: "INTERNAL_ERROR", message: "Something went wrong" },
            });
          }
        }) as never,
      );
    };

    const roomFor = async (s: string) => {
      if (!socket.data.rooms.has(s)) throw new MessageError("FORBIDDEN", "Join the room first");
      const room = await ctx.rooms.findBySlug(s);
      if (!room) throw new MessageError("NOT_FOUND", "Room not found");
      return room;
    };

    on("room:join", z.object({ slug }), async ({ slug: s }) => {
      const room = await ctx.rooms.findBySlug(s);
      if (!room)
        return {
          ok: false,
          error: { code: "NOT_FOUND", message: "Room not found (it may have expired)" },
        };
      await socket.join(channel(s));
      socket.data.rooms.add(s);
      await ctx.presence.join(s, socket.id, guest);
      background("presence broadcast", broadcastPresence(s));
      return { ok: true, room: toPublicRoom(room) };
    });

    on("room:leave", z.object({ slug }), async ({ slug: s }) => {
      await socket.leave(channel(s));
      socket.data.rooms.delete(s);
      await ctx.presence.leave(s, socket.id);
      background("presence broadcast", broadcastPresence(s));
    });

    on(
      "message:send",
      z.object({
        slug,
        clientId: z.string().min(8).max(64),
        text: z
          .string()
          .trim()
          .min(1, "Message is empty")
          .max(MAX_MESSAGE_LENGTH, "Message is too long"),
      }),
      async ({ slug: s, clientId, text }) => {
        const room = await roomFor(s);
        const limit = await ctx.messageLimiter.take(guest.id);
        if (!limit.allowed) {
          return {
            ok: false,
            error: {
              code: "RATE_LIMITED",
              message: "Slow down a little",
              retryAfterMs: limit.retryAfterMs,
            },
          };
        }
        const { message, created } = await ctx.messages.send(room, guest, clientId, text);
        const pub = toPublicMessage(message);
        if (created) {
          await ctx.rooms.touch(room._id, 1);
          io.to(channel(s)).emit("message:new", pub);
        }
        return { ok: true, message: pub };
      },
    );

    on(
      "message:edit",
      z.object({ slug, id: z.string(), text: z.string().trim().min(1).max(MAX_MESSAGE_LENGTH) }),
      async ({ slug: s, id, text }) => {
        const room = await roomFor(s);
        const msg = toPublicMessage(await ctx.messages.edit(room, guest, id, text));
        io.to(channel(s)).emit("message:updated", msg);
        return { ok: true, message: msg };
      },
    );

    on(
      "message:delete",
      z.object({ slug, id: z.string(), ownerKey: z.string().optional() }),
      async ({ slug: s, id, ownerKey }) => {
        const room = await roomFor(s);
        const msg = toPublicMessage(
          await ctx.messages.delete(room, guest, id, ctx.rooms.isOwner(room, ownerKey)),
        );
        io.to(channel(s)).emit("message:updated", msg);
        return { ok: true, message: msg };
      },
    );

    on(
      "reaction:toggle",
      z.object({ slug, id: z.string(), emoji: z.enum(REACTIONS) }),
      async ({ slug: s, id, emoji }) => {
        const room = await roomFor(s);
        const msg = toPublicMessage(await ctx.messages.toggleReaction(room, guest, id, emoji));
        io.to(channel(s)).emit("message:updated", msg);
        return { ok: true, message: msg };
      },
    );

    // Ephemeral: never stored, throttled, and `volatile` (dropped rather than queued
    // if a client is momentarily unreachable, since a stale "typing…" is useless).
    on("typing", z.object({ slug }), ({ slug: s }) => {
      if (!socket.data.rooms.has(s)) return;
      const now = Date.now();
      if (now - socket.data.lastTypingAt < TYPING_THROTTLE_MS) return;
      socket.data.lastTypingAt = now;
      socket.to(channel(s)).volatile.emit("typing", { guest });
    });

    socket.on("disconnecting", () => {
      for (const s of socket.data.rooms) {
        background(
          "presence leave",
          ctx.presence.leave(s, socket.id).then(() => broadcastPresence(s)),
        );
      }
    });
  });

  // Keep this instance's sockets fresh in the shared presence set.
  const heartbeat = setInterval(() => {
    for (const socket of io.of("/").sockets.values()) {
      for (const s of (socket.data as SocketData).rooms ?? [])
        background("presence heartbeat", ctx.presence.heartbeat(s, socket.id));
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    io,
    broadcast: (s: string, event: string, payload: unknown) => {
      io.to(channel(s)).emit(event, payload);
    },
    close: async () => {
      clearInterval(heartbeat);
      await io.close();
    },
  };
}
