/** Local entrypoint: a long-running server (the Vite dev server proxies /api to it). */
import { loadConfig } from "./config.js";
import { createContext } from "./context.js";
import { createServer } from "./create-server.js";

const config = loadConfig();
const ctx = await createContext(config);
const { server, close } = createServer(ctx);

server.listen(config.PORT, () => {
  ctx.log.info(`parley api on http://localhost:${config.PORT}`);
  if (!config.MONGODB_URL) ctx.log.info("using in-memory MongoDB (data resets on restart)");
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void close()
      .then(() => Promise.all([ctx.mongo.close(), ctx.redis.close()]))
      .then(() => process.exit(0));
  });
}
