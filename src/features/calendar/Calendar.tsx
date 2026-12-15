import { useEffect, useMemo, useRef, useState } from "react";
import { DateTime } from "luxon";
import { Clock, Hash, StickyNote, Play } from "lucide-react";
import type { Catalog, Entry, EntryInput } from "../../../shared/contracts";
import { daySegments, duration, clippedMs } from "../../../shared/time";
import { blankInput } from "../../lib/entry";
type Segment = ReturnType<typeof daySegments>[number] & {
  column: number;
  columns: number;
};
type Gesture = {
  entry: Entry;
  mode: "move" | "top" | "bottom";
  x: number;
  y: number;
  scroll: number;
  start: number;
  end: number | null;
  day: number;
  preview: Entry;
  moved: boolean;
};
function arrange(items: ReturnType<typeof daySegments>): Segment[] {
  const sorted = items.sort((a, b) => a.start - b.start || b.end - a.end),
    result: Segment[] = [];
  let group: Segment[] = [],
    ends: number[] = [];
  const flush = () => {
    for (const s of group) s.columns = ends.length;
    result.push(...group);
    group = [];
    ends = [];
  };
  for (const s of sorted) {
    if (group.length && Math.max(...ends) <= s.start) flush();
    let column = ends.findIndex((end) => end <= s.start);
    if (column < 0) column = ends.length;
    ends[column] = s.end;
    group.push({ ...s, column, columns: 1 });
  }
  flush();
  return result;
}
export function Calendar({
  entries,
  catalog,
  from,
  days,
  zoom,
  split,
  now,
  onEdit,
  onCreate,
  onChange,
  onResume,
}: {
  entries: Entry[];
  catalog: Catalog;
  from: DateTime;
  days: number;
  zoom: number;
  split: boolean;
  now: number;
  onEdit: (e: Entry) => void;
  onCreate: (e: EntryInput) => void;
  onChange: (e: Entry) => Promise<void>;
  onResume: (e: Entry) => void;
}) {
  const [horizontalScroll, setHorizontalScroll] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null),
    gridRef = useRef<HTMLDivElement>(null),
    gesture = useRef<Gesture | null>(null),
    [preview, setPreview] = useState<Entry | null>(null),
    [creating, setCreating] = useState<{
      day: number;
      kind: "logged" | "planned";
      start: number;
      end: number;
      x: number;
      y: number;
    } | null>(null),
    createRef = useRef<typeof creating>(null),
    createScroll = useRef(0);
  const dayList = Array.from({ length: days }, (_, i) =>
      from.plus({ days: i }),
    ),
    to = from.plus({ days }),
    snap = zoom >= 90 ? 5 : 15;
  const effective = useMemo(
    () => entries.map((e) => (preview?.id === e.id ? preview : e)),
    [entries, preview],
  );
  useEffect(() => {
    if (scrollRef.current)
      scrollRef.current.scrollTop =
        zoom *
        Math.max(
          0,
          DateTime.fromMillis(now, { zone: from.zoneName! }).hour - 3,
        );
  }, []);
  useEffect(() => {
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        gesture.current = null;
        setPreview(null);
        createRef.current = null;
        setCreating(null);
      }
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, []);
  const move = (ev: React.PointerEvent) => {
    const g = gesture.current;
    if (!g) return;
    const scroll = scrollRef.current!,
      rect = gridRef.current!.getBoundingClientRect();
    const view = scroll.getBoundingClientRect();
    if (ev.clientY < view.top + 35) scroll.scrollTop -= 12;
    if (ev.clientY > view.bottom - 35) scroll.scrollTop += 12;
    const delta =
      Math.round(
        ((ev.clientY - g.y + scroll.scrollTop - g.scroll) * 60) / zoom / snap,
      ) * snap;
    const dayDelta =
      g.mode === "move"
        ? Math.max(
            0,
            Math.min(
              days - 1,
              Math.floor((ev.clientX - rect.left) / (rect.width / days)),
            ),
          ) - g.day
        : 0;
    const snapped = (date: DateTime) =>
      date.startOf("hour").plus({
        minutes: Math.round((date.minute + date.second / 60) / snap) * snap,
      });
    const base = DateTime.fromMillis(g.start, { zone: from.zoneName! }),
      shifted =
        g.mode === "bottom"
          ? g.start
          : snapped(base.plus({ days: dayDelta, minutes: delta })).toMillis();
    let end =
      g.end === null
        ? null
        : g.mode === "move"
          ? shifted + (g.end - g.start)
          : g.mode === "bottom"
            ? snapped(
                DateTime.fromMillis(g.end, { zone: from.zoneName! }).plus({
                  minutes: delta,
                }),
              ).toMillis()
            : g.end;
    let start = shifted;
    if (g.mode === "top" && end !== null)
      start = Math.min(start, end - snap * 60000);
    if (g.mode === "bottom" && end !== null)
      end = Math.max(end, start + snap * 60000);
    if (end === null) start = Math.min(start, now - 1000);
    g.moved =
      g.moved || Math.abs(ev.clientX - g.x) + Math.abs(ev.clientY - g.y) > 4;
    g.preview = {
      ...g.entry,
      startTime: new Date(start).toISOString(),
      endTime: end === null ? null : new Date(end).toISOString(),
    };
    setPreview(g.preview);
  };
  const endGesture = () => {
    const g = gesture.current;
    gesture.current = null;
    setPreview(null);
    if (!g) return;
    if (g.moved) void onChange(g.preview);
    else if (g.mode === "move") onEdit(g.entry);
  };
  const begin = (
    ev: React.PointerEvent,
    entry: Entry,
    mode: Gesture["mode"],
    day: number,
  ) => {
    if (
      ev.button !== 0 ||
      (ev.target instanceof Element && ev.target.closest("button"))
    )
      return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.currentTarget.setPointerCapture(ev.pointerId);
    gesture.current = {
      entry,
      mode,
      x: ev.clientX,
      y: ev.clientY,
      scroll: scrollRef.current!.scrollTop,
      start: Date.parse(entry.startTime),
      end: entry.endTime ? Date.parse(entry.endTime) : null,
      day,
      preview: entry,
      moved: false,
    };
  };
  const createStart = (
    ev: React.PointerEvent,
    day: number,
    kind: "logged" | "planned",
  ) => {
    if (
      ev.pointerType === "touch" ||
      ev.target !== ev.currentTarget ||
      ev.button !== 0
    )
      return;
    const r = ev.currentTarget.getBoundingClientRect(),
      minute = Math.max(
        0,
        Math.min(
          1440 - snap,
          Math.floor(((ev.clientY - r.top) * 60) / zoom / snap) * snap,
        ),
      );
    const c = {
      day,
      kind,
      start: minute,
      end: Math.min(1440, minute + 30),
      x: ev.clientX,
      y: ev.clientY,
    };
    createRef.current = c;
    createScroll.current = scrollRef.current!.scrollTop;
    setCreating(c);
    ev.currentTarget.setPointerCapture(ev.pointerId);
  };
  const createMove = (ev: React.PointerEvent) => {
    const c = createRef.current;
    if (!c) return;
    const delta =
      Math.round(
        ((ev.clientY -
          c.y +
          scrollRef.current!.scrollTop -
          createScroll.current) *
          60) /
          zoom /
          snap,
      ) * snap;
    const next = { ...c, end: Math.max(0, Math.min(1440, c.start + delta)) };
    setCreating(next);
  };
  const createEnd = () => {
    const c = createRef.current,
      v = creating;
    createRef.current = null;
    setCreating(null);
    if (!c) return;
    let a = c.start,
      b = v?.end ?? c.end;
    if (a === b) b = Math.min(1440, a + 30);
    if (b < a) [a, b] = [b, a];
    const date = dayList[c.day];
    onCreate({
      ...blankInput(),
      kind: c.kind,
      startTime: date.startOf("day").plus({ minutes: a }).toUTC().toISO()!,
      endTime: date.startOf("day").plus({ minutes: b }).toUTC().toISO()!,
    });
  };
  return (
    <div className="calendar-shell">
      <div
        className="day-head"
        style={{ transform: `translateX(${-horizontalScroll}px)` }}
      >
        <div className="hour-head" />
        {dayList.map((day) => {
          const logged = entries
              .filter((e) => e.kind === "logged")
              .reduce(
                (sum, e) =>
                  sum +
                  clippedMs(
                    e,
                    day.toMillis(),
                    day.plus({ days: 1 }).toMillis(),
                    now,
                  ),
                0,
              ),
            planned = entries
              .filter((e) => e.kind === "planned")
              .reduce(
                (sum, e) =>
                  sum +
                  clippedMs(
                    e,
                    day.toMillis(),
                    day.plus({ days: 1 }).toMillis(),
                    now,
                  ),
                0,
              );
          return (
            <div
              key={day.toISODate()}
              className={
                "day-title " +
                (day.hasSame(
                  DateTime.fromMillis(now, { zone: from.zoneName! }),
                  "day",
                )
                  ? "today"
                  : "")
              }
            >
              <span className="day-number">{day.day}</span>
              <div>
                {day.toFormat("ccc")}
                <small>
                  {logged ? duration(logged) : "–"} /{" "}
                  {planned ? duration(planned) : "–"}
                </small>
              </div>
            </div>
          );
        })}
      </div>
      <div
        className="calendar-scroll"
        tabIndex={0}
        aria-label="Weekly calendar"
        ref={scrollRef}
        onScroll={(e) => setHorizontalScroll(e.currentTarget.scrollLeft)}
      >
        <div className="calendar-body" style={{ height: zoom * 24 }}>
          <div className="hours">
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} style={{ top: h * zoom }}>
                {DateTime.fromObject({ hour: h }).toFormat("h:mm a")}
              </span>
            ))}
          </div>
          <div className="days-grid" ref={gridRef}>
            {dayList.map((day, dayIndex) => {
              const segs = effective.flatMap((e) =>
                daySegments(e, day, day.plus({ days: 1 }), now),
              );
              const kinds = split
                ? (["logged", "planned"] as const)
                : (["both"] as const);
              return (
                <div key={day.toISODate()} className="calendar-day">
                  {kinds.map((kind) => {
                    const items = arrange(
                      segs.filter(
                        (s) => kind === "both" || s.entry.kind === kind,
                      ),
                    );
                    return (
                      <div
                        key={kind}
                        className="calendar-lane"
                        aria-label={`${day.toFormat("ccc dd")} ${kind}`}
                        style={{ backgroundSize: `100% ${zoom}px` }}
                        onPointerDown={(e) =>
                          createStart(
                            e,
                            dayIndex,
                            kind === "both" ? "logged" : kind,
                          )
                        }
                        onPointerMove={createMove}
                        onPointerUp={createEnd}
                        onPointerCancel={() => {
                          createRef.current = null;
                          setCreating(null);
                        }}
                      >
                        {split && (
                          <span className="lane-label">
                            <Clock size={10} />
                            {kind.toUpperCase()}
                          </span>
                        )}
                        {items.map((s) => {
                          const e = s.entry,
                            p = catalog.projects.find(
                              (p) => p.id === e.projectId,
                            ),
                            t = catalog.tasks.find((t) => t.id === e.taskId),
                            color = p?.color ?? "#9f9ba3";
                          return (
                            <div
                              key={e.id}
                              data-entry-id={e.id}
                              role="button"
                              tabIndex={0}
                              aria-label={`${e.description || t?.name || p?.name || "No description"}, ${duration(s.ms)} ${e.kind}`}
                              title={`${e.description || "(No description)"} · ${duration(s.ms)}${e.notes ? " · " + e.notes : ""}`}
                              className={
                                "time-block " +
                                (((s.end - s.start) * zoom) / 60 < 42
                                  ? "compact-block "
                                  : "") +
                                (!e.endTime ? "active-block" : "")
                              }
                              style={{
                                top: (s.start * zoom) / 60,
                                height: Math.max(
                                  18,
                                  ((s.end - s.start) * zoom) / 60 - 2,
                                ),
                                left: `${(s.column * 100) / s.columns}%`,
                                width: `${100 / s.columns}%`,
                                background: `color-mix(in srgb, ${color} 18%, #1c1a1c)`,
                                borderColor: `color-mix(in srgb, ${color} 55%, #222022)`,
                                color: p
                                  ? `color-mix(in srgb, ${color} 70%, white)`
                                  : "#c5c2c7",
                              }}
                              onPointerDown={(ev) =>
                                begin(ev, e, "move", dayIndex)
                              }
                              onPointerMove={move}
                              onPointerUp={endGesture}
                              onPointerCancel={() => {
                                gesture.current = null;
                                setPreview(null);
                              }}
                              onKeyDown={(ev) => {
                                if (ev.key === "Enter" || ev.key === " ") {
                                  ev.preventDefault();
                                  onEdit(e);
                                } else if (
                                  [
                                    "ArrowUp",
                                    "ArrowDown",
                                    "ArrowLeft",
                                    "ArrowRight",
                                  ].includes(ev.key)
                                ) {
                                  ev.preventDefault();
                                  const sign =
                                    ev.key === "ArrowUp" ||
                                    ev.key === "ArrowLeft"
                                      ? -1
                                      : 1;
                                  const start = DateTime.fromISO(
                                    e.startTime,
                                  ).setZone(day.zoneName!);
                                  const next =
                                    ev.key === "ArrowLeft" ||
                                    ev.key === "ArrowRight"
                                      ? start.plus({ days: sign })
                                      : start.plus({ minutes: sign * snap });
                                  const diff =
                                    next.toMillis() - start.toMillis();
                                  void onChange({
                                    ...e,
                                    startTime: ev.shiftKey
                                      ? e.startTime
                                      : next.toUTC().toISO()!,
                                    endTime: e.endTime
                                      ? new Date(
                                          Date.parse(e.endTime) + diff,
                                        ).toISOString()
                                      : null,
                                  });
                                }
                              }}
                            >
                              <div
                                className="resize-handle top"
                                aria-label="Resize start"
                                onPointerDown={(ev) =>
                                  begin(ev, e, "top", dayIndex)
                                }
                              />
                              <strong>
                                {e.description ||
                                  t?.name ||
                                  p?.name ||
                                  "(No description)"}
                              </strong>
                              {e.description && p && (
                                <small>
                                  {p.name}
                                  {t && ` / ${t.name}`}
                                </small>
                              )}
                              <div className="block-bottom">
                                <span>
                                  <Clock size={10} />
                                  {duration(s.ms)}
                                </span>
                                <span>
                                  {e.notes && <StickyNote size={12} />}{" "}
                                  {!!e.tagIds.length && <Hash size={12} />}
                                </span>
                              </div>
                              {e.endTime && (
                                <button
                                  className="block-play"
                                  aria-label={`Continue ${e.description || "time entry"}`}
                                  onPointerDown={(ev) => ev.stopPropagation()}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    onResume(e);
                                  }}
                                >
                                  <Play size={11} fill="currentColor" />
                                </button>
                              )}
                              <div
                                className="resize-handle bottom"
                                aria-label="Resize end"
                                onPointerDown={(ev) =>
                                  begin(ev, e, "bottom", dayIndex)
                                }
                              />
                            </div>
                          );
                        })}
                        {creating?.day === dayIndex &&
                          (kind === "both" || creating.kind === kind) && (
                            <div
                              className="creating-block"
                              style={{
                                top:
                                  (Math.min(creating.start, creating.end) *
                                    zoom) /
                                  60,
                                height:
                                  (Math.max(
                                    snap,
                                    Math.abs(creating.end - creating.start),
                                  ) *
                                    zoom) /
                                  60,
                              }}
                            >
                              New {creating.kind} entry
                            </div>
                          )}
                        {day.hasSame(
                          DateTime.fromMillis(now, { zone: day.zoneName! }),
                          "day",
                        ) && (
                          <div
                            className="now-line"
                            style={{
                              top:
                                ((DateTime.fromMillis(now, {
                                  zone: day.zoneName!,
                                }).hour *
                                  60 +
                                  DateTime.fromMillis(now, {
                                    zone: day.zoneName!,
                                  }).minute +
                                  DateTime.fromMillis(now, {
                                    zone: day.zoneName!,
                                  }).second /
                                    60) *
                                  zoom) /
                                60,
                            }}
                          >
                            <span />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <p className="calendar-hint">
        Click or drag an empty slot to add time. Drag entries to move; drag
        their edges to resize. Enter opens an entry; arrow keys move it, Shift +
        ↑/↓ adjusts its end.
      </p>
    </div>
  );
}
