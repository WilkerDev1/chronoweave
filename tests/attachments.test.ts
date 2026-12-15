import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Hono } from "hono";

const url = process.env.TEST_DATABASE_URL;
test(
  "attachments store bytes with their log, safe previews, bounded uploads and reversible deletion",
  { skip: !url },
  async () => {
    process.env.DATABASE_URL = url;
    const { db, pool } = await import("../server/db/client.js");
    const { timeEntries, projects } = await import("../server/db/schema.js");
    const { mountAttachmentRoutes, detectAttachmentMime } =
      await import("../server/routes/attachments.js");
    const app = new Hono();
    let notifications = 0;
    mountAttachmentRoutes(app, async () => {
      notifications++;
    });
    const get = async (path: string, status = 200) => {
      const response = await app.request(path);
      assert.equal(response.status, status);
      return response;
    };
    const upload = async (
      id: string,
      bytes: Uint8Array | string,
      name: string,
      type = "application/octet-stream",
      status = 201,
    ) => {
      const form = new FormData();
      form.append(
        "file",
        new Blob([typeof bytes === "string" ? bytes : new Uint8Array(bytes)], {
          type,
        }),
        name,
      );
      const response = await app.request(`/api/entries/${id}/attachments`, {
        method: "POST",
        body: form,
      });
      const body = (await response.json()) as any;
      assert.equal(response.status, status, JSON.stringify(body));
      return body;
    };
    let projectId: string | undefined, entryId: string | undefined;
    try {
      const [project] = await db
        .insert(projects)
        .values({ name: "[TEST] attachment " + crypto.randomUUID() })
        .returning();
      projectId = project.id;
      const [entry] = await db
        .insert(timeEntries)
        .values({
          projectId,
          description: "[TEST] progress log",
          notes: "Detailed progress",
          startTime: "2026-10-13T13:00:00Z",
          endTime: "2026-10-13T14:00:00Z",
        })
        .returning();
      entryId = entry.id;
      const bytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7TkAAAAASUVORK5CYII=",
        "base64",
      );
      const saved = await upload(entry.id, bytes, "Avance ①.png", "text/html");
      assert.equal(saved.entryId, entry.id);
      assert.equal(saved.mimeType, "image/png");
      assert.equal(
        saved.sha256,
        createHash("sha256").update(bytes).digest("hex"),
      );
      assert.equal(saved.size, bytes.length);
      assert.equal(saved.data, undefined);
      assert.equal(saved.deletedAt, null);
      assert.ok(saved.createdAt.endsWith("Z"));
      assert.equal(notifications, 1);
      let content = await get(`/api/attachments/${saved.id}/content`);
      assert.equal(content.headers.get("content-type"), "image/png");
      assert.match(
        content.headers.get("content-disposition")!,
        /^inline;.*filename\*=UTF-8''/,
      );
      assert.equal(content.headers.get("x-content-type-options"), "nosniff");
      assert.match(content.headers.get("content-security-policy")!, /sandbox/);
      assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes);
      content = await get(`/api/attachments/${saved.id}/content?download=1`);
      assert.match(content.headers.get("content-disposition")!, /^attachment;/);
      const inProject = (await (
        await get(`/api/attachments?projectId=${project.id}`)
      ).json()) as any[];
      assert.ok(
        inProject.some((a) => a.id === saved.id && a.entryId === entry.id),
      );
      assert.equal(
        (
          (await (
            await get(`/api/attachments?projectId=${crypto.randomUUID()}`)
          ).json()) as any[]
        ).length,
        0,
      );
      assert.equal(
        (
          (await (
            await get(`/api/entries/${entry.id}/attachments`)
          ).json()) as any[]
        )[0].id,
        saved.id,
      );

      const html = await upload(
        entry.id,
        "<!doctype html><script>alert(1)</script>",
        "unsafe.html",
        "image/png",
      );
      assert.equal(html.mimeType, "application/octet-stream");
      content = await get(`/api/attachments/${html.id}/content`);
      assert.match(content.headers.get("content-disposition")!, /^attachment;/);
      assert.equal(
        content.headers.get("content-type"),
        "application/octet-stream",
      );
      const svg = await upload(
        entry.id,
        '<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>',
        "renamed.txt",
        "image/svg+xml",
      );
      assert.equal(svg.mimeType, "application/octet-stream");
      const text = await upload(
        entry.id,
        "Progreso: diseñé el calendario\nSegunda línea",
        'log\r\n".txt',
        "text/html",
      );
      assert.equal(text.mimeType, "text/plain");
      assert.equal(text.name.includes("\r"), false);
      assert.equal(text.name.includes("\n"), false);
      const pdf = await upload(entry.id, "%PDF-1.7\n%%EOF", "plan.pdf");
      assert.equal(pdf.mimeType, "application/pdf");
      assert.equal(
        detectAttachmentMime(Buffer.from([0, 1, 2]), "bytes.bin"),
        "application/octet-stream",
      );
      await upload(entry.id, "", "empty.txt", "text/plain", 400);
      await upload(
        crypto.randomUUID(),
        "hello",
        "missing.txt",
        "text/plain",
        404,
      );
      const multiple = new FormData();
      multiple.append("file", new Blob(["a"]), "a.txt");
      multiple.append("file", new Blob(["b"]), "b.txt");
      assert.equal(
        (
          await app.request(`/api/entries/${entry.id}/attachments`, {
            method: "POST",
            body: multiple,
          })
        ).status,
        400,
      );
      assert.equal(
        (
          await app.request(`/api/entries/${entry.id}/attachments`, {
            method: "POST",
            headers: {
              "Content-Type": "multipart/form-data; boundary=x",
              "Content-Length": "30000000",
            },
            body: "ignored",
          })
        ).status,
        413,
      );
      // No Content-Length: the actual stream is capped before multipart parsing.
      let cancelled = false,
        produced = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          produced++;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      });
      const request = new Request(
        `http://localhost/api/entries/${entry.id}/attachments`,
        {
          method: "POST",
          headers: { "Content-Type": "multipart/form-data; boundary=x" },
          body: stream,
          duplex: "half",
        } as RequestInit & { duplex: "half" },
      );
      assert.equal((await app.request(request)).status, 413);
      assert.equal(cancelled, true);
      assert.ok(produced < 30);
      await upload(
        entry.id,
        new Uint8Array(25 * 1024 * 1024 + 1),
        "too-large.bin",
        "application/octet-stream",
        413,
      );

      const removed = await app.request(`/api/attachments/${saved.id}`, {
        method: "DELETE",
      });
      assert.equal(removed.status, 200);
      await get(`/api/attachments/${saved.id}/content`, 404);
      assert.equal(
        (
          (await (
            await get(`/api/entries/${entry.id}/attachments`)
          ).json()) as any[]
        ).some((a) => a.id === saved.id),
        false,
      );
      assert.equal(
        (
          await app.request(`/api/attachments/${saved.id}/restore`, {
            method: "POST",
          })
        ).status,
        200,
      );
      await get(`/api/attachments/${saved.id}/content`);
      // A normal database backup includes bytes even after reversible log deletion.
      await pool.query("UPDATE time_entries SET deleted_at=now() WHERE id=$1", [
        entry.id,
      ]);
      await get(`/api/entries/${entry.id}/attachments`, 404);
      await get(`/api/attachments/${saved.id}/content`, 404);
      assert.equal(
        (
          (await (
            await get(`/api/attachments?projectId=${project.id}`)
          ).json()) as any[]
        ).length,
        0,
      );
      await upload(entry.id, "cannot attach", "deleted.txt", "text/plain", 404);
      await pool.query("UPDATE time_entries SET deleted_at=NULL WHERE id=$1", [
        entry.id,
      ]);
      content = await get(`/api/attachments/${saved.id}/content`);
      assert.deepEqual(Buffer.from(await content.arrayBuffer()), bytes);
      const persisted = await pool.query(
        "SELECT encode(data,'hex') bytes, size, sha256 FROM attachments WHERE id=$1",
        [saved.id],
      );
      assert.equal(persisted.rows[0].bytes, bytes.toString("hex"));
      assert.equal(persisted.rows[0].size, bytes.length);
    } finally {
      if (entryId) {
        await pool.query("DELETE FROM attachments WHERE entry_id=$1", [
          entryId,
        ]);
        await pool.query("DELETE FROM time_entries WHERE id=$1", [entryId]);
      }
      if (projectId)
        await pool.query("DELETE FROM projects WHERE id=$1", [projectId]);
      await pool.end();
    }
  },
);
