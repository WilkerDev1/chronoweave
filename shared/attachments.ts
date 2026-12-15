export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export type Attachment = {
  id: string;
  entryId: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  createdAt: string;
  deletedAt: string | null;
};
export function attachmentPreviewKind(
  mimeType: string,
): "image" | "pdf" | "text" | "download" {
  if (
    [
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
      "image/avif",
    ].includes(mimeType)
  )
    return "image";
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType === "text/plain") return "text";
  return "download";
}
