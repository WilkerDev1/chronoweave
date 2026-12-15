import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "./schema.js";
export const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgresql://tracker:tracker_local@127.0.0.1:5447/tracker",
});
export const db = drizzle(pool, { schema });
