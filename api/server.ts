/**
 * Vercel entrypoint. Vercel Functions accept WebSocket upgrades on Fluid compute and
 * invoke an exported Node HTTP server directly. vercel.json rewrites /api/* here.
 */
import { loadConfig } from "../src/config.js";
import { createContext } from "../src/context.js";
import { createServer } from "../src/create-server.js";

const ctx = await createContext(loadConfig(), { setupDb: false });
export default createServer(ctx).server;
