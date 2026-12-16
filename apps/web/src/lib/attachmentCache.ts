// In-memory cache of attachment bytes (Fable audit Med 7).
//
// Bounded LRU: at most MAX_BLOBS entries and MAX_BYTES in total, so browsing a
// long Bitácora never keeps every photo and recording in memory. Object URLs made
// for them are tracked, and `clearAttachmentCache()` (sign-out) revokes them all.
import { api } from './api'

export const MAX_BLOBS = 8
export const MAX_BYTES = 20 * 1024 * 1024

interface Slot {
  promise: Promise<Blob>
  size: number
}

const cache = new Map<string, Slot>()
const liveUrls = new Set<string>()
/** Bumped on clear: fetches started before a sign-out never repopulate the cache. */
let generation = 0

function totalBytes(): number {
  let n = 0
  for (const s of cache.values()) n += s.size
  return n
}

/** Drops the least recently used blobs (never `keep`) until both limits hold. */
function evict(keep?: string) {
  for (const id of cache.keys()) {
    if (cache.size <= MAX_BLOBS && totalBytes() <= MAX_BYTES) return
    if (id !== keep) cache.delete(id)
  }
  // A single blob larger than the budget is handed out but not kept.
  if (keep && cache.size === 1 && totalBytes() > MAX_BYTES) cache.delete(keep)
}

/** Authenticated original bytes of an attachment, fetched on demand and cached (LRU). */
export function getAttachmentBlob(id: string): Promise<Blob> {
  const hit = cache.get(id)
  if (hit) {
    cache.delete(id)
    cache.set(id, hit)
    return hit.promise
  }
  const gen = generation
  const promise = api.attachmentBlob(id)
  const slot: Slot = { promise, size: 0 }
  cache.set(id, slot)
  promise.then(
    (blob) => {
      if (gen !== generation || cache.get(id) !== slot) return
      slot.size = blob.size
      evict(id)
    },
    () => {
      if (cache.get(id) === slot) cache.delete(id)
    },
  )
  evict(id)
  return promise
}

/** `URL.createObjectURL` that `clearAttachmentCache()` can revoke later. */
export function createTrackedUrl(blob: Blob): string {
  const url = URL.createObjectURL(blob)
  liveUrls.add(url)
  return url
}

export function revokeTrackedUrl(url: string | null | undefined) {
  if (!url) return
  liveUrls.delete(url)
  try {
    URL.revokeObjectURL(url)
  } catch {
    /* already gone */
  }
}

/** Forgets every cached attachment and revokes every object URL made for one (sign-out). */
export function clearAttachmentCache() {
  generation++
  cache.clear()
  for (const url of liveUrls) {
    try {
      URL.revokeObjectURL(url)
    } catch {
      /* already gone */
    }
  }
  liveUrls.clear()
}

/** Test/diagnostic view of the cache. */
export function attachmentCacheStats() {
  return { count: cache.size, bytes: totalBytes(), urls: liveUrls.size }
}
