import { createAdaptorServer } from "@hono/node-server";
import type { Server as HttpServer } from "node:http";
import type { AppContext } from "./context.js";
import { createHttpApp } from "./http/app.js";
import { createRealtime } from "./realtime/socket.js";

/**
 * One Node HTTP server serving both the REST API (Hono) and WebSockets (Socket.IO).
 * Exported as-is from api/server.ts for Vercel, and `listen()`ed locally.
 */
export function createServer(ctx: AppContext) {
  let broadcast: (slug: string, event: string, payload: unknown) => void = () => {};
  const app = createHttpApp(ctx, (...args) => broadcast(...args));
  const server = createAdaptorServer({ fetch: app.fetch }) as HttpServer;
  const realtime = createRealtime(server, ctx);
  broadcast = realtime.broadcast;

  return {
    app,
    server,
    io: realtime.io,
    close: async () => {
      await realtime.close(); // also closes the HTTP server
    },
  };
}
