import { DateTime } from "luxon";
import type { Entry } from "./contracts";
export const duration = (ms: number, seconds = false) => {
  const s = Math.max(0, Math.floor(ms / 1000)),
    h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return seconds
    ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
    : `${h ? `${h}h ` : ""}${m ? `${m}m` : h ? "" : "0m"}`.trim();
};
export function parseDuration(s: string): number | null {
  if (/^\d+:\d{1,2}(:\d{1,2})?$/.test(s)) {
    const p = s.split(":").map(Number);
    if (p[1] > 59 || (p[2] ?? 0) > 59) return null;
    return (p[0] * 3600 + p[1] * 60 + (p[2] ?? 0)) * 1000;
  }
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 3600000;
  const matches = [...s.toLowerCase().matchAll(/(\d+(?:\.\d+)?)\s*(h|m|s)/g)];
  if (!matches.length || s.replace(/(\d+(?:\.\d+)?)\s*(h|m|s)/gi, "").trim())
    return null;
  return matches.reduce(
    (sum, m) =>
      sum + Number(m[1]) * ({ h: 3600000, m: 60000, s: 1000 }[m[2]] ?? 0),
    0,
  );
}
export function clippedMs(e: Entry, from: number, to: number, now: number) {
  return Math.max(
    0,
    Math.min(Date.parse(e.endTime ?? new Date(now).toISOString()), to) -
      Math.max(Date.parse(e.startTime), from),
  );
}
export function daySegments(
  e: Entry,
  from: DateTime,
  to: DateTime,
  now: number,
) {
  const segments: {
    entry: Entry;
    day: string;
    start: number;
    end: number;
    ms: number;
  }[] = [];
  let day = from.startOf("day");
  while (day < to) {
    const next = day.plus({ days: 1 }),
      a = Math.max(Date.parse(e.startTime), day.toMillis(), from.toMillis()),
      b = Math.min(
        e.endTime ? Date.parse(e.endTime) : now,
        next.toMillis(),
        to.toMillis(),
      );
    if (b > a) {
      const start = DateTime.fromMillis(a, { zone: day.zoneName! }),
        end = DateTime.fromMillis(b, { zone: day.zoneName! });
      segments.push({
        entry: e,
        day: day.toISODate()!,
        start: start.hour * 60 + start.minute + start.second / 60,
        end:
          b === next.toMillis()
            ? 1440
            : end.hour * 60 + end.minute + end.second / 60,
        ms: b - a,
      });
    }
    day = next;
  }
  return segments;
}
