import { zValidator } from "@hono/zod-validator";
import { Hono, type Context } from "hono";
import { secureHeaders } from "hono/secure-headers";
import { z } from "zod";
import type { AppContext } from "../context.js";
import { issueGuestToken } from "../lib/tokens.js";
import { MessageError, toPublicMessage } from "../services/messages.js";
import { toPublicRoom } from "../services/rooms.js";

export type Broadcaster = (slug: string, event: string, payload: unknown) => void;

const fail = (c: Context, status: 400 | 401 | 403 | 404 | 429, code: string, message: string) =>
  c.json({ error: { code, message } }, status);

/** Zod validation errors in the shared error shape. */
const validate = <T extends z.ZodType>(target: "json" | "query" | "param", schema: T) =>
  zValidator(target, schema, (result, c) => {
    if (!result.success) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: result.error.issues[0]?.message ?? "Invalid request",
            details: result.error.issues.map((i) => ({
              path: i.path.join("."),
              message: i.message,
            })),
          },
        },
        400,
      );
    }
  });

const name = (max: number) =>
  z.string().trim().min(1, "Required").max(max, `At most ${max} characters`);
const slugParam = z.object({ slug: z.string().regex(/^[0-9A-Za-z]{8}$/) });

/** Behind Vercel the first X-Forwarded-For entry is the client; locally there is none. */
const clientIp = (c: Context) => c.req.header("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";

export function createHttpApp(ctx: AppContext, broadcast: Broadcaster) {
  const app = new Hono().basePath("/api");
  app.use(secureHeaders());

  app.onError((err, c) => {
    if (err instanceof MessageError)
      return fail(c, err.code === "INVALID" ? 400 : 404, err.code, err.message);
    ctx.log.error("unhandled error", err);
    return c.json({ error: { code: "INTERNAL_ERROR", message: "Something went wrong" } }, 500);
  });
  app.notFound((c) => fail(c, 404, "NOT_FOUND", "Not found"));

  app.get("/health", async (c) => {
    const [mongo, redis] = await Promise.allSettled([
      ctx.mongo.db.command({ ping: 1 }),
      ctx.redis.redis.ping(),
    ]);
    const ok = mongo.status === "fulfilled" && redis.status === "fulfilled";
    return c.json(
      {
        status: ok ? "ok" : "error",
        mongo: mongo.status === "fulfilled",
        redis: redis.status === "fulfilled",
      },
      ok ? 200 : 503,
    );
  });

  /** A guest identity is just a signed name + color; no account, no password. */
  app.post("/guests", validate("json", z.object({ name: name(32) })), (c) => {
    return c.json(issueGuestToken(c.req.valid("json").name, ctx.config.TOKEN_SECRET), 201);
  });

  app.post("/rooms", validate("json", z.object({ name: name(80) })), async (c) => {
    const limit = await ctx.roomLimiter.take(clientIp(c));
    if (!limit.allowed) {
      c.header("Retry-After", String(Math.ceil(limit.retryAfterMs / 1000)));
      return fail(c, 429, "RATE_LIMITED", "Too many rooms created. Try again later.");
    }
    const { room, ownerKey } = await ctx.rooms.create(c.req.valid("json").name);
    // The owner key is shown once; only its hash is stored.
    return c.json({ room: toPublicRoom(room), ownerKey }, 201);
  });

  app.get("/rooms/:slug", validate("param", slugParam), async (c) => {
    const { slug } = c.req.valid("param");
    const room = await ctx.rooms.findBySlug(slug);
    if (!room) return fail(c, 404, "NOT_FOUND", "Room not found (it may have expired)");
    return c.json({ room: toPublicRoom(room), online: await ctx.presence.online(slug) });
  });

  app.patch(
    "/rooms/:slug",
    validate("param", slugParam),
    validate("json", z.object({ name: name(80) })),
    async (c) => {
      const { slug } = c.req.valid("param");
      const room = await ctx.rooms.findBySlug(slug);
      if (!room) return fail(c, 404, "NOT_FOUND", "Room not found");
      if (!ctx.rooms.isOwner(room, c.req.header("x-owner-key"))) {
        return fail(c, 403, "FORBIDDEN", "Only the room owner can do that");
      }
      const updated = (await ctx.rooms.rename(room, c.req.valid("json").name))!;
      broadcast(slug, "room:updated", toPublicRoom(updated));
      return c.json({ room: toPublicRoom(updated) });
    },
  );

  app.get(
    "/rooms/:slug/messages",
    validate("param", slugParam),
    validate(
      "query",
      z.object({
        before: z.string().optional(),
        after: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      }),
    ),
    async (c) => {
      const room = await ctx.rooms.findBySlug(c.req.valid("param").slug);
      if (!room) return fail(c, 404, "NOT_FOUND", "Room not found");
      const { messages, hasMore } = await ctx.messages.history(room._id, c.req.valid("query"));
      return c.json({ messages: messages.map(toPublicMessage), hasMore });
    },
  );

  app.get("/rooms/:slug/stats", validate("param", slugParam), async (c) => {
    const room = await ctx.rooms.findBySlug(c.req.valid("param").slug);
    if (!room) return fail(c, 404, "NOT_FOUND", "Room not found");
    return c.json(await ctx.messages.stats(room._id));
  });

  return app;
}
