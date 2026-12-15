import { migrate } from "drizzle-orm/node-postgres/migrator";
import { db, pool } from "./db/client.js";
try {
  await migrate(db, { migrationsFolder: "./server/db/migrations" });
  console.log("Local PostgreSQL migrations applied.");
} finally {
  await pool.end();
}
