import { useEffect, useMemo, useRef, useState } from "react";
import { DateTime } from "luxon";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Paperclip,
  Plus,
} from "lucide-react";
import type { Catalog, Entry } from "../../../shared/contracts";
import { clippedMs, duration } from "../../../shared/time";
import {
  csvCell,
  neutralColor,
  reportBreakdown,
  reportDays,
  type Breakdown,
  type ReportGroup,
} from "../../../shared/report";
import { download } from "../../lib/api";
import { useDisplay } from "../../lib/display";
import "./reports.css";

const groupLabels: Record<ReportGroup, string> = {
  project: "Project",
  task: "Task",
  client: "Client",
  description: "Activity",
  tag: "Tag",
};
type Sort = "date" | "description" | "duration" | "project" | "task" | "client";
const percent = (ms: number, total: number) =>
  total ? `${((ms / total) * 100).toFixed(1)}%` : "0%";
const shortDuration = (ms: number) =>
  ms > 0 && ms < 60000 ? `${Math.floor(ms / 1000)}s` : duration(ms);
export function Reports({
  entries,
  catalog,
  from,
  to,
  now,
  zone,
  onEdit,
  onAdd,
  loading = false,
}: {
  entries: Entry[];
  catalog: Catalog;
  from: DateTime;
  to: DateTime;
  now: number;
  zone: string;
  onEdit: (e: Entry) => void;
  onAdd?: () => void;
  loading?: boolean;
}) {
  const { duration, date, settings: displaySettings } = useDisplay();
  const formatTime = (d: DateTime) =>
    d.toFormat(displaySettings.timeFormat === "24h" ? "HH:mm:ss" : "h:mm:ss a");
  const [tab, setTab] = useState<"summary" | "logs">("summary");
  const [kind, setKind] = useState<"logged" | "planned">("logged");
  const [group, setGroup] = useState<ReportGroup>("project");
  const [secondary, setSecondary] = useState<ReportGroup>("task");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [breakSort, setBreakSort] = useState<"name" | "duration">("duration");
  const [breakAscending, setBreakAscending] = useState(false);
  const [sort, setSort] = useState<Sort>("date");
  const [ascending, setAscending] = useState(false);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const fromMs = from.toMillis(),
    toMs = to.toMillis();
  const selected = useMemo(
    () =>
      entries.filter(
        (e) => e.kind === kind && clippedMs(e, fromMs, toMs, now) > 0,
      ),
    [entries, kind, fromMs, toMs, now],
  );
  const logged = entries.filter((e) => e.kind === "logged");
  const planned = entries.filter((e) => e.kind === "planned");
  const elapsed = (e: Entry) => clippedMs(e, fromMs, toMs, now);
  const sum = (rows: Entry[]) => rows.reduce((n, e) => n + elapsed(e), 0);
  const total = sum(selected);
  const days = useMemo(
    () => reportDays(selected, from.setZone(zone), to.setZone(zone), now),
    [selected, fromMs, toMs, now, zone],
  );
  const activeDays = days.filter((d) => d.ms > 0).length;
  const groups = useMemo(
    () => reportBreakdown(selected, catalog, group, fromMs, toMs, now),
    [selected, catalog, group, fromMs, toMs, now],
  );
  const projects = useMemo(
    () => reportBreakdown(selected, catalog, "project", fromMs, toMs, now),
    [selected, catalog, fromMs, toMs, now],
  );
  const project = (e: Entry) =>
    catalog.projects.find((p) => p.id === e.projectId);
  const task = (e: Entry) => catalog.tasks.find((t) => t.id === e.taskId);
  const client = (e: Entry) =>
    catalog.clients.find((c) => c.id === project(e)?.clientId);
  const value = (e: Entry, key: Sort) =>
    key === "duration"
      ? elapsed(e)
      : key === "date"
        ? Date.parse(e.startTime)
        : key === "project"
          ? (project(e)?.name ?? "")
          : key === "task"
            ? (task(e)?.name ?? "")
            : key === "client"
              ? (client(e)?.name ?? "")
              : e.description;
  const sortRows = (rows: Entry[]) =>
    [...rows].sort((a, b) => {
      const av = value(a, sort),
        bv = value(b, sort);
      const comparison =
        typeof av === "number" && typeof bv === "number"
          ? av - bv
          : String(av).localeCompare(String(bv));
      return comparison * (ascending ? 1 : -1) || a.id.localeCompare(b.id);
    });
  const sorted = sortRows(selected);
  const pages = Math.max(1, Math.ceil(sorted.length / pageSize));
  const currentPage = Math.min(page, pages - 1);
  const visible = sorted.slice(
    currentPage * pageSize,
    (currentPage + 1) * pageSize,
  );
  const checkedRows = selected.filter((e) => checked.has(e.id));
  useEffect(() => {
    setPage(0);
    setChecked(new Set());
  }, [fromMs, toMs, kind]);
  useEffect(() => {
    setExpanded(new Set());
  }, [group, secondary]);
  const exportCsv = (rows = selected) => {
    const data = [
      [
        "Description",
        "Notes",
        "Project",
        "Task",
        "Client",
        "Tags",
        "Type",
        "Billable",
        "Start",
        "End",
        "Seconds in range",
      ],
      ...rows.map((e) => [
        e.description,
        e.notes,
        project(e)?.name ?? "",
        task(e)?.name ?? "",
        client(e)?.name ?? "",
        e.tagIds
          .map((id) => catalog.tags.find((t) => t.id === id)?.name ?? "")
          .join("; "),
        e.kind,
        String(e.billable),
        e.startTime,
        e.endTime ?? "",
        String(Math.round(elapsed(e) / 1000)),
      ]),
    ];
    download(
      `time-report-${from.toISODate()}.csv`,
      data.map((row) => row.map(csvCell).join(",")).join("\r\n"),
      "text/csv;charset=utf-8",
    );
  };
  const sortLogs = (key: Sort) => {
    setAscending(
      sort === key ? !ascending : key !== "date" && key !== "duration",
    );
    setSort(key);
    setPage(0);
  };
  const sortBreakdown = (key: "name" | "duration") => {
    setBreakAscending(breakSort === key ? !breakAscending : key === "name");
    setBreakSort(key);
  };
  const sortGroups = (rows: Breakdown[]) =>
    [...rows].sort(
      (a, b) =>
        (breakSort === "name" ? a.name.localeCompare(b.name) : a.ms - b.ms) *
        (breakAscending ? 1 : -1),
    );
  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const toggleChecked = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  const fileCount = (e: Entry) => e.attachments?.length ?? 0;
  const header = (label: string, key: Sort) => (
    <th
      aria-sort={
        sort === key ? (ascending ? "ascending" : "descending") : "none"
      }
    >
      <button onClick={() => sortLogs(key)}>
        {label}
        {sort === key ? (
          ascending ? (
            <ArrowUp size={12} />
          ) : (
            <ArrowDown size={12} />
          )
        ) : (
          <span className="reports-sort-hint">↕</span>
        )}
      </button>
    </th>
  );
  const tableEntries = (rows: Entry[], compact = false) => (
    <div className="reports-table-scroll">
      <table
        className={`reports-log-table ${compact ? "reports-compact-table" : ""}`}
      >
        <thead>
          <tr>
            {!compact && (
              <th className="reports-check">
                <input
                  type="checkbox"
                  aria-label="Select all entries on this page"
                  checked={
                    rows.length > 0 && rows.every((e) => checked.has(e.id))
                  }
                  onChange={(ev) =>
                    setChecked((prev) => {
                      const next = new Set(prev);
                      rows.forEach((e) =>
                        ev.target.checked ? next.add(e.id) : next.delete(e.id),
                      );
                      return next;
                    })
                  }
                />
              </th>
            )}
            {header("Description", "description")}
            {header("Date", "date")}
            <th>Start and stop time</th>
            {header(
              kind === "logged" ? "Logged time" : "Planned time",
              "duration",
            )}
            {header("Project", "project")}
            {header("Task", "task")}
            {header("Client", "client")}
            <th>Billable</th>
            <th>Tags</th>
            <th>Notes / files</th>
          </tr>
        </thead>
        <tbody>
          {(compact ? sortRows(rows) : rows).map((e) => (
            <tr key={e.id}>
              {!compact && (
                <td className="reports-check">
                  <input
                    type="checkbox"
                    checked={checked.has(e.id)}
                    aria-label={`Select ${e.description || "entry"}`}
                    onChange={() => toggleChecked(e.id)}
                  />
                </td>
              )}
              <td>
                <button
                  className="reports-entry-link"
                  onClick={() => onEdit(e)}
                >
                  {e.description || "(No description)"}
                </button>
              </td>
              <td>{date(DateTime.fromISO(e.startTime).setZone(zone))}</td>
              <td className="reports-time-range">
                {formatTime(DateTime.fromISO(e.startTime).setZone(zone))} –{" "}
                {e.endTime ? (
                  <>
                    {!DateTime.fromISO(e.endTime)
                      .setZone(zone)
                      .hasSame(
                        DateTime.fromISO(e.startTime).setZone(zone),
                        "day",
                      ) &&
                      `${date(DateTime.fromISO(e.endTime).setZone(zone))}, `}
                    {formatTime(DateTime.fromISO(e.endTime).setZone(zone))}
                  </>
                ) : (
                  <span className="reports-running">Running</span>
                )}
              </td>
              <td className="reports-number">
                {duration(elapsed(e), true)}
                {e.billable && (
                  <span className="reports-billable" title="Billable">
                    $
                  </span>
                )}
              </td>
              <td>
                <span className="reports-project-label">
                  <i
                    style={{ background: project(e)?.color ?? neutralColor }}
                  />
                  {project(e)?.name ?? "Without project"}
                </span>
              </td>
              <td>{task(e)?.name ?? "—"}</td>
              <td>{client(e)?.name ?? "—"}</td>
              <td>{e.billable ? "Yes" : "No"}</td>
              <td>
                {e.tagIds
                  .map(
                    (id) =>
                      catalog.tags.find((t) => t.id === id)?.name ??
                      "Unknown tag",
                  )
                  .join(", ") || "—"}
              </td>
              <td>
                <button
                  className="reports-note-link"
                  onClick={() => onEdit(e)}
                  title={e.notes || "Open entry details"}
                >
                  {e.notes ? (
                    <span>{e.notes}</span>
                  ) : fileCount(e) ? (
                    "View attachments"
                  ) : (
                    "—"
                  )}
                  {fileCount(e) > 0 && (
                    <small>
                      <Paperclip size={12} />
                      {fileCount(e)}
                    </small>
                  )}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  return (
    <section className="reports-page reports-v2" aria-busy={loading}>
      <header className="reports-heading">
        <h1>Reports</h1>
        <nav aria-label="Report views">
          <button
            className={tab === "summary" ? "active" : ""}
            onClick={() => setTab("summary")}
          >
            Summary
          </button>
          <button
            className={tab === "logs" ? "active" : ""}
            onClick={() => setTab("logs")}
          >
            Time logs
          </button>
        </nav>
        <button
          className="reports-export"
          onClick={() => exportCsv()}
          disabled={!selected.length || loading}
        >
          <Download size={16} />
          Export CSV
        </button>
      </header>
      <div className="reports-toolbar">
        <div className="reports-kind" aria-label="Time type">
          <button
            aria-pressed={kind === "logged"}
            className={kind === "logged" ? "active" : ""}
            onClick={() => setKind("logged")}
          >
            Logged
          </button>
          <button
            aria-pressed={kind === "planned"}
            className={kind === "planned" ? "active" : ""}
            onClick={() => setKind("planned")}
          >
            Planned
          </button>
        </div>
        <span>
          {from.toFormat("LLL d")} –{" "}
          {to.minus({ milliseconds: 1 }).toFormat("LLL d, yyyy")}
        </span>
        {tab === "logs" && onAdd && (
          <button className="reports-add" onClick={onAdd}>
            <Plus size={16} />
            Add time log
          </button>
        )}
      </div>
      {loading ? (
        <div className="reports-loading" role="status">
          Loading report…
        </div>
      ) : tab === "summary" ? (
        <>
          <div className="reports-stats">
            <div>
              <span>Logged time</span>
              <strong>{duration(sum(logged), true)}</strong>
              <small>
                {logged.filter((e) => elapsed(e) > 0).length} time logs
              </small>
            </div>
            <div>
              <span>Planned time</span>
              <strong>{duration(sum(planned), true)}</strong>
              <small>
                {planned.filter((e) => elapsed(e) > 0).length} planned entries
              </small>
            </div>
            <div>
              <span>Billable {kind} time</span>
              <strong>
                {duration(sum(selected.filter((e) => e.billable)), true)}
              </strong>
              <small>
                {percent(sum(selected.filter((e) => e.billable)), total)} of{" "}
                {kind} time
              </small>
            </div>
            <div>
              <span>Average daily hours</span>
              <strong>
                {duration(activeDays ? total / activeDays : 0, true)}
              </strong>
              <small>
                Per active day · {activeDays} of {days.length} days
              </small>
            </div>
          </div>
          <DailyChart
            days={days}
            projects={projects}
            kind={kind}
            total={total}
          />
          <div className="reports-summary-bottom">
            <ProjectDistribution groups={projects} total={total} kind={kind} />
            <section className="reports-panel reports-breakdown-panel">
              <header>
                <h2>
                  {groupLabels[group]} and{" "}
                  {groupLabels[secondary].toLowerCase()} breakdown
                </h2>
                <div className="reports-group-select">
                  <label>
                    Breakdown by:{" "}
                    <select
                      aria-label="Primary breakdown"
                      value={group}
                      onChange={(ev) => {
                        const next = ev.target.value as ReportGroup;
                        setGroup(next);
                        if (secondary === next)
                          setSecondary(next === "task" ? "project" : "task");
                      }}
                    >
                      {Object.entries(groupLabels).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    then by:{" "}
                    <select
                      aria-label="Secondary breakdown"
                      value={secondary}
                      onChange={(ev) =>
                        setSecondary(ev.target.value as ReportGroup)
                      }
                    >
                      {Object.entries(groupLabels)
                        .filter(([key]) => key !== group)
                        .map(([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ))}
                    </select>
                  </label>
                </div>
              </header>
              {(group === "tag" || secondary === "tag") && (
                <p className="reports-tag-note">
                  A log with several tags appears under each tag. Totals and
                  charts count each log once.
                </p>
              )}
              <div className="reports-breakdown-head">
                <button onClick={() => sortBreakdown("name")}>
                  {groupLabels[group]} / {groupLabels[secondary]}{" "}
                  {breakSort === "name" && (breakAscending ? "↑" : "↓")}
                </button>
                <button onClick={() => sortBreakdown("duration")}>
                  {kind === "logged" ? "Logged" : "Planned"} time{" "}
                  {breakSort === "duration" && (breakAscending ? "↑" : "↓")}
                </button>
                <span>Share</span>
              </div>
              {sortGroups(groups).map((g) => (
                <div key={g.id}>
                  <button
                    className="reports-group-row"
                    aria-expanded={expanded.has(g.id)}
                    onClick={() => toggle(g.id)}
                  >
                    <ChevronRight
                      size={15}
                      className={expanded.has(g.id) ? "expanded" : ""}
                    />
                    <span className="reports-project-label">
                      <i style={{ background: g.color }} />
                      {g.name}
                      <small>({g.entries.length})</small>
                    </span>
                    <b>{duration(g.ms, true)}</b>
                    <span>{percent(g.ms, total)}</span>
                  </button>
                  {expanded.has(g.id) && (
                    <div className="reports-subgroups">
                      {sortGroups(
                        reportBreakdown(
                          g.entries,
                          catalog,
                          secondary,
                          fromMs,
                          toMs,
                          now,
                        ),
                      ).map((child) => {
                        const id = `${g.id}::${child.id}`;
                        return (
                          <div key={child.id}>
                            <button
                              className="reports-group-row"
                              aria-expanded={expanded.has(id)}
                              onClick={() => toggle(id)}
                            >
                              <ChevronRight
                                size={15}
                                className={expanded.has(id) ? "expanded" : ""}
                              />
                              <span>
                                {child.name}
                                <small>({child.entries.length})</small>
                              </span>
                              <b>{duration(child.ms, true)}</b>
                              <span>{percent(child.ms, g.ms)}</span>
                            </button>
                            {expanded.has(id) &&
                              tableEntries(child.entries, true)}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
              {!groups.length && <EmptyReport kind={kind} />}
              <footer className="reports-breakdown-total">
                <span>Total · {selected.length} time logs</span>
                <strong>{duration(total, true)}</strong>
              </footer>
            </section>
          </div>
        </>
      ) : (
        <section className="reports-logs">
          <div className="reports-log-actions">
            <span>
              {checkedRows.length
                ? `${checkedRows.length} selected`
                : `${selected.length} time logs · ${duration(total, true)}`}
            </span>
            {checkedRows.length > 0 && (
              <>
                <button onClick={() => exportCsv(checkedRows)}>
                  <Download size={14} />
                  Export selected
                </button>
                <button onClick={() => setChecked(new Set())}>
                  Clear selection
                </button>
              </>
            )}
            <small>Times in {zone}</small>
          </div>
          {selected.length ? (
            tableEntries(visible)
          ) : (
            <EmptyReport kind={kind} />
          )}
          <footer className="reports-pagination">
            <span>
              {selected.length
                ? `${currentPage * pageSize + 1}–${Math.min((currentPage + 1) * pageSize, selected.length)}`
                : "0"}{" "}
              of {selected.length} time logs
            </span>
            <label>
              Rows{" "}
              <select
                value={pageSize}
                onChange={(ev) => {
                  setPageSize(Number(ev.target.value));
                  setPage(0);
                }}
              >
                <option>25</option>
                <option>50</option>
                <option>100</option>
              </select>
            </label>
            <label>
              Page{" "}
              <select
                aria-label="Report page"
                value={currentPage}
                onChange={(ev) => setPage(Number(ev.target.value))}
              >
                {Array.from({ length: pages }, (_, i) => (
                  <option key={i} value={i}>
                    {i + 1}
                  </option>
                ))}
              </select>
            </label>
            <span>of {pages}</span>
            <button
              aria-label="Previous page"
              disabled={currentPage === 0}
              onClick={() => setPage(currentPage - 1)}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              aria-label="Next page"
              disabled={currentPage === pages - 1}
              onClick={() => setPage(currentPage + 1)}
            >
              <ChevronRight size={16} />
            </button>
          </footer>
        </section>
      )}
    </section>
  );
}
function EmptyReport({ kind }: { kind: string }) {
  return (
    <div className="reports-empty">
      <h3>No {kind} time in this period</h3>
      <p>Adjust the date range or filters, or add a time log.</p>
    </div>
  );
}
function DailyChart({
  days,
  projects,
  kind,
  total,
}: {
  days: ReturnType<typeof reportDays>;
  projects: Breakdown[];
  kind: string;
  total: number;
}) {
  const { duration } = useDisplay();
  const chartContainer = useRef<HTMLDivElement>(null);
  const [contentWidth, setContentWidth] = useState(0);
  useEffect(() => {
    const container = chartContainer.current;
    if (!container) return;
    const observer = new ResizeObserver(([entry]) => {
      setContentWidth(Math.floor(entry.contentRect.width));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  const [interval, setInterval] = useState<"auto" | "day" | "week" | "month">(
    "auto",
  );
  const unit =
    interval === "auto"
      ? days.length > 180
        ? "month"
        : days.length > 45
          ? "week"
          : "day"
      : interval;
  const buckets = new Map<
    string,
    { date: DateTime; ms: number; projects: Map<string, number> }
  >();
  for (const d of days) {
    const start = unit === "day" ? d.date : d.date.startOf(unit);
    const key = start.toISODate()!;
    const bucket = buckets.get(key) ?? {
      date: start,
      ms: 0,
      projects: new Map(),
    };
    bucket.ms += d.ms;
    for (const [id, ms] of d.projects)
      bucket.projects.set(id, (bucket.projects.get(id) ?? 0) + ms);
    buckets.set(key, bucket);
  }
  const values = [...buckets.values()];
  const max = Math.max(0, ...values.map((d) => d.ms));
  const rough = Math.max(max / 4, 15 * 60000);
  const choices = [15, 30, 60, 120, 240, 480, 960, 1920, 3840].map(
    (n) => n * 60000,
  );
  const step =
    choices.find((n) => n >= rough) ?? Math.ceil(rough / 3600000) * 3600000;
  const ceiling = Math.max(step * 4, Math.ceil(max / step) * step);
  const width = Math.max(720, values.length * 48 + 90, contentWidth),
    height = 330,
    left = 65,
    right = 14,
    top = 35,
    bottom = 57;
  const plotHeight = height - top - bottom,
    cell = (width - left - right) / Math.max(1, values.length),
    bar = Math.min(150, cell * 0.72);
  const ticks = Array.from(
    { length: Math.ceil(ceiling / step) + 1 },
    (_, i) => i * step,
  );
  return (
    <section className="reports-panel reports-chart-panel">
      <header>
        <h2>{kind === "logged" ? "Logged time" : "Planned time"}</h2>
        <label>
          By{" "}
          <select
            aria-label="Chart interval"
            value={interval}
            onChange={(e) => setInterval(e.target.value as typeof interval)}
          >
            <option value="auto">Auto</option>
            <option value="day">Day</option>
            <option value="week">Week</option>
            <option value="month">Month</option>
          </select>
        </label>
      </header>
      {!total && (
        <p className="reports-chart-empty">
          No {kind} time for the current period and filters.
        </p>
      )}
      <div className="reports-chart-scroll" ref={chartContainer}>
        <svg
          viewBox={`0 0 ${width} ${height}`}
          style={{ width, minWidth: width, height }}
          className="reports-daily-chart"
          role="img"
          aria-label={`${kind} time by ${unit}, stacked by project`}
        >
          <title>
            {kind} time by {unit}
          </title>
          {ticks.map((ms) => {
            const y = top + plotHeight * (1 - ms / ceiling);
            return (
              <g key={ms}>
                <line
                  x1={left}
                  x2={width - right}
                  y1={y}
                  y2={y}
                  stroke="var(--border, #3d3a3d)"
                  strokeDasharray={ms === 0 ? undefined : "2 3"}
                />
                <text x={left - 9} y={y + 4} textAnchor="end">
                  {shortDuration(ms)}
                </text>
              </g>
            );
          })}
          {values.map((day, index) => {
            let stack = 0;
            const x = left + index * cell + cell / 2;
            return (
              <g key={day.date.toISODate()}>
                {[...day.projects].map(([id, ms]) => {
                  const h = (ms / ceiling) * plotHeight;
                  stack += ms;
                  const project = projects.find(
                    (p) => p.id === `project:${id}`,
                  );
                  const label = `${day.date.toFormat("LLL d, yyyy")}: ${project?.name ?? "Without project"}, ${duration(ms, true)}`;
                  return (
                    <rect
                      key={id}
                      x={x - bar / 2}
                      y={top + plotHeight - (stack / ceiling) * plotHeight}
                      width={bar}
                      height={Math.max(h, 0.5)}
                      fill={project?.color ?? neutralColor}
                      tabIndex={0}
                      role="img"
                      aria-label={label}
                    >
                      <title>{label}</title>
                    </rect>
                  );
                })}
                <text
                  x={x}
                  y={top + plotHeight - (day.ms / ceiling) * plotHeight - 8}
                  textAnchor="middle"
                >
                  {shortDuration(day.ms)}
                </text>
                <text x={x} y={height - 34} textAnchor="middle">
                  {unit === "month"
                    ? day.date.toFormat("LLL")
                    : day.date.toFormat("ccc")}
                </text>
                <text x={x} y={height - 17} textAnchor="middle">
                  {unit === "month"
                    ? day.date.toFormat("yyyy")
                    : day.date.toFormat("LL/dd")}
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <div className="reports-chart-legend">
        {projects.map((p) => (
          <span key={p.id}>
            <i style={{ background: p.color }} />
            {p.name}
          </span>
        ))}
      </div>
    </section>
  );
}
function ProjectDistribution({
  groups,
  total,
  kind,
}: {
  groups: Breakdown[];
  total: number;
  kind: string;
}) {
  const { duration } = useDisplay();
  const radius = 68,
    circumference = 2 * Math.PI * radius;
  let offset = 0;
  return (
    <section className="reports-panel reports-distribution">
      <header>
        <h2>Time by project</h2>
      </header>
      <div className="reports-donut">
        <svg
          viewBox="0 0 180 180"
          role="img"
          aria-label={`${duration(total, true)} ${kind} time, distributed across ${groups.length} projects`}
        >
          <circle
            cx="90"
            cy="90"
            r={radius}
            fill="none"
            stroke="var(--border, #3d3a3d)"
            strokeWidth="22"
          />
          {groups.map((g) => {
            const length = total ? (g.ms / total) * circumference : 0;
            const start = offset;
            offset += length;
            return (
              <circle
                key={g.id}
                cx="90"
                cy="90"
                r={radius}
                fill="none"
                stroke={g.color}
                strokeWidth="22"
                strokeDasharray={`${length} ${circumference - length}`}
                strokeDashoffset={-start}
                transform="rotate(-90 90 90)"
              >
                <title>
                  {g.name}: {duration(g.ms, true)} ({percent(g.ms, total)})
                </title>
              </circle>
            );
          })}
        </svg>
        <div>
          <strong>{duration(total, true)}</strong>
          <small>{kind} time</small>
        </div>
      </div>
      <ul>
        {groups.map((g) => (
          <li key={g.id}>
            <span className="reports-project-label">
              <i style={{ background: g.color }} />
              {g.name}
            </span>
            <b>{shortDuration(g.ms)}</b>
            <small>{percent(g.ms, total)}</small>
          </li>
        ))}
      </ul>
      {!groups.length && (
        <p className="reports-distribution-empty">No time to distribute yet.</p>
      )}
    </section>
  );
}
