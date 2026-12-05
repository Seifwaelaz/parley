/**
 * Creates collections, validators and indexes on MONGODB_URL. Idempotent.
 * Runs as part of the Vercel build (which can read sensitive env vars), so every
 * deploy guarantees the schema. `--if-configured` skips quietly when no database is
 * set (e.g. preview builds without their own database).
 */
import { loadConfig } from "../src/config.js";
import { connectMongo, setupDatabase } from "../src/db/mongo.js";

const config = loadConfig({ ...process.env, VERCEL: "" }); // don't enforce runtime-only checks at build time
if (!config.MONGODB_URL) {
  if (process.argv.includes("--if-configured")) {
    console.log("MONGODB_URL not set; skipping database setup.");
    process.exit(0);
  }
  throw new Error("MONGODB_URL is required");
}
const mongo = await connectMongo(config.MONGODB_URL, config.MONGODB_DB);
try {
  const { changed } = await setupDatabase(mongo.db);
  console.log(
    `Database ready (${changed.length ? `created/updated: ${changed.join(", ")}` : "no schema changes"}).`,
  );
} finally {
  await mongo.close();
}
