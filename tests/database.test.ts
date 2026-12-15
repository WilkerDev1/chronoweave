import { test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
const url = process.env.TEST_DATABASE_URL;
test(
  "PostgreSQL enforces relationships, active singleton, colors and periods",
  { skip: !url },
  async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query("BEGIN");
    async function rejected(sql: string, code: string) {
      await client.query("SAVEPOINT invalid_input");
      await assert.rejects(
        client.query(sql),
        (e: { code: string }) => e.code === code,
      );
      await client.query("ROLLBACK TO SAVEPOINT invalid_input");
    }
    try {
      const p = (
        await client.query(
          "INSERT INTO projects(name) VALUES ('[TEST] A'),('[TEST] B') RETURNING id",
        )
      ).rows;
      const t = (
        await client.query(
          "INSERT INTO tasks(name,project_id) VALUES ($1,$2) RETURNING id",
          ["[TEST] task", p[0].id],
        )
      ).rows[0];
      await rejected(
        "INSERT INTO projects(name,color) VALUES ('[TEST] color','bad')",
        "23514",
      );
      await rejected(
        `INSERT INTO time_entries(project_id,task_id,start_time,end_time) VALUES ('${p[1].id}','${t.id}','2026-10-12T12:00Z','2026-10-12T13:00Z')`,
        "23503",
      );
      await rejected(
        "INSERT INTO time_entries(kind,start_time) VALUES ('planned',now())",
        "23514",
      );
      await rejected(
        "INSERT INTO time_entries(start_time,end_time) VALUES ('2026-10-12T13:00Z','2026-10-12T12:00Z')",
        "23514",
      );
      await client.query("INSERT INTO time_entries(start_time) VALUES (now())");
      await rejected(
        "INSERT INTO time_entries(start_time) VALUES (now())",
        "23505",
      );
      await client.query(
        "UPDATE time_entries SET deleted_at=now() WHERE end_time IS NULL AND deleted_at IS NULL",
      );
      await client.query("INSERT INTO time_entries(start_time) VALUES (now())");
      const rows = (
        await client.query(
          "SELECT count(*)::int AS n FROM time_entries WHERE end_time IS NULL AND deleted_at IS NULL",
        )
      ).rows;
      assert.equal(rows[0].n, 1);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
    }
  },
);
