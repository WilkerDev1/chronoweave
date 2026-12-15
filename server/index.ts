import { serve } from "@hono/node-server";
import pg from "pg";
import { app, changes } from "./app.js";
import { pool } from "./db/client.js";
// Dedicated LISTEN connection. Reconnect + client snapshot covers notification gaps.
let listener: pg.Client | undefined,
  stopped = false;
async function listen() {
  if (stopped) return;
  const client = new pg.Client({
    connectionString:
      process.env.DATABASE_URL ??
      "postgresql://tracker:tracker_local@127.0.0.1:5447/tracker",
  });
  listener = client;
  let retried = false;
  const retry = () => {
    if (retried) return;
    retried = true;
    void client.end().catch(() => {});
    if (!stopped) setTimeout(() => void listen(), 2000);
  };
  client.on("error", retry);
  client.on("notification", () => changes.emit("change"));
  try {
    await client.connect();
    await client.query("LISTEN tracker_changes");
    changes.emit("change");
  } catch {
    retry();
  }
}
void listen();
const server = serve({
  fetch: app.fetch,
  hostname: "127.0.0.1",
  port: Number(process.env.API_PORT ?? 4311),
});
console.log(
  "Local Tracker: http://127.0.0.1:" + Number(process.env.API_PORT ?? 4311),
);
async function stop() {
  stopped = true;
  server.close();
  await listener?.end().catch(() => {});
  await pool.end();
  process.exit(0);
}
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
