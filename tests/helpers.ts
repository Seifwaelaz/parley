import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { io as connect, type Socket } from "socket.io-client";
import { loadConfig } from "../src/config.js";
import { createContext, type AppContext } from "../src/context.js";
import { createServer } from "../src/create-server.js";
import { connectMongo, setupDatabase, type MongoHandle } from "../src/db/mongo.js";
import { SOCKET_PATH } from "../src/realtime/socket.js";

/**
 * Test infrastructure:
 * - MongoDB: TEST_MONGODB_URL (CI: real mongo:8) or a real in-memory mongod per file
 * - Redis:   TEST_REDIS_URL (CI: real redis:7) or the emulator
 * Several app instances can share one Mongo + Redis to simulate a multi-instance deploy.
 */
export async function createMongo(): Promise<MongoHandle> {
  const mongo = await connectMongo(
    process.env.TEST_MONGODB_URL,
    `test_${randomUUID().slice(0, 8)}`,
  );
  await setupDatabase(mongo.db);
  return mongo;
}

export async function startInstance(
  mongo: MongoHandle,
  env: Record<string, string> = {},
  keyPrefix = "",
) {
  const config = loadConfig({
    LOG_LEVEL: "silent",
    MESSAGE_BURST: "1000",
    ROOMS_PER_HOUR: "1000",
    ...(process.env.TEST_REDIS_URL ? { REDIS_URL: process.env.TEST_REDIS_URL } : {}),
    ...env,
  });
  const ctx = await createContext(config, { mongo, setupDb: false, keyPrefix });
  const srv = createServer(ctx);
  await new Promise<void>((resolve) => srv.server.listen(0, resolve));
  const port = (srv.server.address() as AddressInfo).port;
  return {
    ctx,
    ...srv,
    url: `http://localhost:${port}`,
    stop: async () => {
      await srv.close();
      await ctx.redis.close();
    },
  };
}
export type Instance = Awaited<ReturnType<typeof startInstance>>;

export async function api<T = unknown>(
  base: string,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(base + path, {
    method: init.method ?? (init.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", ...init.headers },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  return { status: res.status, body: (await res.json()) as T };
}

export type Guest = { guest: { id: string; name: string; color: string }; token: string };

export const createGuest = async (base: string, name = "Ada") =>
  (await api<Guest>(base, "/api/guests", { body: { name } })).body;

export const createRoom = async (base: string, name = "Test room") =>
  (
    await api<{ room: { slug: string; name: string }; ownerKey: string }>(base, "/api/rooms", {
      body: { name },
    })
  ).body;

export async function connectClient(base: string, token: string): Promise<Socket> {
  const socket = connect(base, {
    path: SOCKET_PATH,
    transports: ["websocket"],
    auth: { token },
    reconnection: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("connect_error", reject);
  });
  return socket;
}

/** emitWithAck with a typed response. */
export const ask = <T = { ok: boolean; [k: string]: unknown }>(
  socket: Socket,
  event: string,
  payload: unknown,
) => socket.timeout(5000).emitWithAck(event, payload) as Promise<T>;

/** Resolves with the next `event` payload, or rejects after `ms`. */
export function next<T = unknown>(socket: Socket, event: string, ms = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for "${event}"`)), ms);
    socket.once(event, (data: T) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

export type { AppContext };

/**
 * Resolves with the first "presence" update whose online names satisfy `match`.
 * Presence broadcasts are fire-and-forget, so an earlier update (e.g. your own join)
 * can still arrive after you start listening; waiting for the expected state avoids races.
 */
export function presenceUntil(socket: Socket, match: (names: string[]) => boolean, ms = 5000) {
  return new Promise<string[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("presence", onPresence);
      reject(new Error("timed out waiting for expected presence"));
    }, ms);
    const onPresence = ({ online }: { online: { name: string }[] }) => {
      const names = online.map((g) => g.name).sort();
      if (match(names)) {
        clearTimeout(timer);
        socket.off("presence", onPresence);
        resolve(names);
      }
    };
    socket.on("presence", onPresence);
  });
}
