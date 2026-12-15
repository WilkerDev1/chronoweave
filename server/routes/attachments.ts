import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { db } from "../db/client.js";
import { attachments, timeEntries } from "../db/schema.js";
import {
  MAX_ATTACHMENT_BYTES,
  attachmentPreviewKind,
} from "../../shared/attachments.js";
import type { Attachment } from "../../shared/attachments.js";

export type AttachmentTx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const attachmentColumns = {
  id: attachments.id,
  entryId: attachments.entryId,
  name: attachments.name,
  mimeType: attachments.mimeType,
  size: attachments.size,
  sha256: attachments.sha256,
  createdAt: attachments.createdAt,
  deletedAt: attachments.deletedAt,
};
export function attachmentMetadata(
  row:
    | typeof attachments.$inferSelect
    | Omit<typeof attachments.$inferSelect, "data">,
): Attachment {
  return {
    id: row.id,
    entryId: row.entryId,
    name: row.name,
    mimeType: row.mimeType,
    size: row.size,
    sha256: row.sha256,
    createdAt: new Date(row.createdAt).toISOString(),
    deletedAt: row.deletedAt ? new Date(row.deletedAt).toISOString() : null,
  };
}
const bad = (message: string) => new HTTPException(400, { message });
const missing = () =>
  new HTTPException(404, { message: "Attachment or time entry not found." });
const uuid = (value: string) => z.uuid().parse(value);

/** Never trust a browser-supplied MIME type for active-document preview. */
export function detectAttachmentMime(data: Buffer, name: string): string {
  if (
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (data[0] === 255 && data[1] === 216 && data[2] === 255)
    return "image/jpeg";
  if (["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("ascii")))
    return "image/gif";
  if (
    data.subarray(0, 4).toString("ascii") === "RIFF" &&
    data.subarray(8, 12).toString("ascii") === "WEBP"
  )
    return "image/webp";
  if (
    data.subarray(4, 8).toString("ascii") === "ftyp" &&
    ["avif", "avis"].includes(data.subarray(8, 12).toString("ascii"))
  )
    return "image/avif";
  if (data.subarray(0, 5).toString("ascii") === "%PDF-")
    return "application/pdf";
  // XML/SVG/HTML attachments remain downloadable, including renamed files.
  if (/\.(html?|svg|xml|xhtml|js|mjs)$/i.test(name))
    return "application/octet-stream";
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data);
    if (
      !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text) &&
      !/^\s*(?:<!doctype\s+html|<html\b|<svg\b|<\?xml\b)/i.test(text)
    )
      return "text/plain";
  } catch {
    /* Binary attachment: download only. */
  }
  return "application/octet-stream";
}
function safeName(name: string): string {
  const cleaned = name
    .normalize("NFC")
    .replace(/[\x00-\x1f\x7f\\/]/g, "_")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .trim();
  return Array.from(cleaned || "attachment")
    .slice(0, 240)
    .join("");
}
function disposition(name: string, inline: boolean) {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}
async function boundedMultipart(request: Request): Promise<FormData> {
  if (
    !/^multipart\/form-data;\s*boundary=/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    throw bad("Choose a file to upload.");
  const cap = MAX_ATTACHMENT_BYTES + 64 * 1024;
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > cap)
    throw new HTTPException(413, {
      message: "Files must be no larger than 25 MiB.",
    });
  if (!request.body) throw bad("Choose a file to upload.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      length += chunk.value.byteLength;
      if (length > cap) {
        await reader.cancel();
        throw new HTTPException(413, {
          message: "Files must be no larger than 25 MiB.",
        });
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return await new Response(Buffer.concat(chunks, length), {
      headers: { "Content-Type": request.headers.get("content-type")! },
    }).formData();
  } catch {
    throw bad("Invalid file upload. Retry with one file.");
  }
}
async function lockEntry(tx: AttachmentTx, id: string) {
  const [entry] = await tx
    .select({ id: timeEntries.id })
    .from(timeEntries)
    .where(and(eq(timeEntries.id, id), isNull(timeEntries.deletedAt)))
    .for("update");
  if (!entry) throw missing();
}

export function mountAttachmentRoutes(
  app: Hono,
  notify: (tx: AttachmentTx) => Promise<void>,
) {
  const routes = new Hono();
  routes.onError((error, c) => {
    if (error instanceof HTTPException)
      return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError)
      return c.json({ error: "Invalid attachment or entry ID." }, 400);
    console.error(error);
    return c.json(
      {
        error:
          "Could not save or read the attachment. Retry when local storage is available.",
      },
      503,
    );
  });
  const list = async (entryId?: string, projectId?: string) => {
    const rows = await db
      .select(attachmentColumns)
      .from(attachments)
      .innerJoin(timeEntries, eq(timeEntries.id, attachments.entryId))
      .where(
        and(
          isNull(attachments.deletedAt),
          isNull(timeEntries.deletedAt),
          entryId ? eq(attachments.entryId, entryId) : undefined,
          projectId ? eq(timeEntries.projectId, projectId) : undefined,
        ),
      )
      .orderBy(asc(attachments.createdAt), asc(attachments.id));
    return rows.map(attachmentMetadata);
  };
  routes.get("/api/attachments", async (c) => {
    const entryId = c.req.query("entryId"),
      projectId = c.req.query("projectId");
    return c.json(
      await list(
        entryId ? uuid(entryId) : undefined,
        projectId ? uuid(projectId) : undefined,
      ),
    );
  });
  routes.get("/api/entries/:id/attachments", async (c) => {
    const id = uuid(c.req.param("id"));
    const [entry] = await db
      .select({ id: timeEntries.id })
      .from(timeEntries)
      .where(and(eq(timeEntries.id, id), isNull(timeEntries.deletedAt)));
    if (!entry) throw missing();
    return c.json(await list(id));
  });
  routes.post("/api/entries/:id/attachments", async (c) => {
    const id = uuid(c.req.param("id"));
    const form = await boundedMultipart(c.req.raw);
    const files = form.getAll("file");
    if (
      files.length !== 1 ||
      typeof files[0] === "string" ||
      Array.from(form.keys()).some((key) => key !== "file")
    )
      throw bad("Upload exactly one file per request.");
    const file = files[0];
    if (!file.size) throw bad("Empty files cannot be attached.");
    if (file.size > MAX_ATTACHMENT_BYTES)
      throw new HTTPException(413, {
        message: "Files must be no larger than 25 MiB.",
      });
    const data = Buffer.from(await file.arrayBuffer()),
      name = safeName(file.name);
    const row = await db.transaction(async (tx) => {
      await lockEntry(tx, id);
      const [saved] = await tx
        .insert(attachments)
        .values({
          entryId: id,
          name,
          data,
          size: data.byteLength,
          mimeType: detectAttachmentMime(data, name),
          sha256: createHash("sha256").update(data).digest("hex"),
        })
        .returning(attachmentColumns);
      await notify(tx);
      return saved;
    });
    return c.json(attachmentMetadata(row), 201);
  });
  routes.get("/api/attachments/:id/content", async (c) => {
    const [row] = await db
      .select({ attachment: attachments })
      .from(attachments)
      .innerJoin(timeEntries, eq(timeEntries.id, attachments.entryId))
      .where(
        and(
          eq(attachments.id, uuid(c.req.param("id"))),
          isNull(attachments.deletedAt),
          isNull(timeEntries.deletedAt),
        ),
      );
    if (!row) throw missing();
    const attachment = row.attachment;
    const inline =
      c.req.query("download") !== "1" &&
      attachmentPreviewKind(attachment.mimeType) !== "download";
    return new Response(new Uint8Array(attachment.data), {
      headers: {
        "Content-Type":
          attachment.mimeType +
          (attachment.mimeType === "text/plain" ? "; charset=utf-8" : ""),
        "Content-Length": String(attachment.size),
        "Content-Disposition": disposition(attachment.name, inline),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "sandbox; default-src 'none'; frame-ancestors 'self'",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "no-store",
      },
    });
  });
  for (const action of ["delete", "restore"] as const) {
    const handler = async (id: string) =>
      db.transaction(async (tx) => {
        // Read metadata only; mutations never materialize the binary payload.
        const [attachment] = await tx
          .select(attachmentColumns)
          .from(attachments)
          .where(eq(attachments.id, id));
        if (!attachment) throw missing();
        await lockEntry(tx, attachment.entryId);
        const [saved] = await tx
          .update(attachments)
          .set({ deletedAt: action === "delete" ? sql`now()` : null })
          .where(eq(attachments.id, id))
          .returning(attachmentColumns);
        await notify(tx);
        return attachmentMetadata(saved);
      });
    if (action === "delete")
      routes.delete("/api/attachments/:id", async (c) =>
        c.json(await handler(uuid(c.req.param("id")))),
      );
    else
      routes.post("/api/attachments/:id/restore", async (c) =>
        c.json(await handler(uuid(c.req.param("id")))),
      );
  }
  app.route("/", routes);
}
