/** Creates collections, validators and indexes on MONGODB_URL. Idempotent; run on deploy. */
import { loadConfig } from "../src/config.js";
import { connectMongo, setupDatabase } from "../src/db/mongo.js";

const config = loadConfig();
if (!config.MONGODB_URL) throw new Error("MONGODB_URL is required");
const mongo = await connectMongo(config.MONGODB_URL, config.MONGODB_DB);
try {
  await setupDatabase(mongo.db);
  console.log("Database ready: validators and indexes applied.");
} finally {
  await mongo.close();
}
