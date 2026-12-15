import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DateTime } from "luxon";
import {
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  Folder,
  List,
  ListTodo,
  BarChart3,
  Settings as SettingsIcon,
  Grid2X2,
  Columns2,
  Plus,
  Minus,
  Download,
  Power,
  Menu,
  X,
  RefreshCw,
  Undo2,
  Search,
} from "lucide-react";
import type { Catalog, Entry, EntryInput, Settings } from "../shared/contracts";
import { defaultSettings } from "../shared/settings";
import { duration, clippedMs } from "../shared/time";
import { DisplayContext } from "./lib/display";
import { api, download } from "./lib/api";
import { Modal, Popup } from "./components/ui/Overlay";
import { TimerBar } from "./features/timer/TimerBar";
import { blankInput } from "./lib/entry";
import { Calendar } from "./features/calendar/Calendar";
import { EntryEditor } from "./features/calendar/EntryEditor";
import { EntriesList } from "./features/calendar/EntriesList";
import { Timesheet } from "./features/calendar/Timesheet";
import {
  CatalogEditor,
  type CatalogDraft,
  type CatalogKind,
} from "./features/projects/CatalogEditor";
import { CatalogPage } from "./features/projects/CatalogPage";
import { Reports } from "./features/reports/Reports";
const emptyCatalog: Catalog = {
  clients: [],
  projects: [],
  tasks: [],
  tags: [],
};
type Undo = { kind: "delete" | "update"; before: Entry; after: Entry };
export function App() {
  const [catalog, setCatalog] = useState<Catalog>(emptyCatalog),
    [entries, setEntries] = useState<Entry[]>([]),
    [active, setActive] = useState<Entry | null>(null),
    [settings, setSettings] = useState<Settings>(defaultSettings),
    [loaded, setLoaded] = useState(false),
    [error, setError] = useState(""),
    [connected, setConnected] = useState(false),
    [busy, setBusy] = useState(false),
    [offset, setOffset] = useState(0),
    [tick, setTick] = useState(Date.now());
  const [page, setPage] = useState<"timer" | "reports" | "catalog">("timer"),
    [catalogKind, setCatalogKind] = useState<CatalogKind>("projects"),
    [week, setWeek] = useState(
      DateTime.now().setZone(defaultSettings.timezone).toISODate()!,
    ),
    [reportStart, setReportStart] = useState(
      DateTime.now()
        .setZone(defaultSettings.timezone)
        .startOf("week")
        .toISODate()!,
    ),
    [reportEnd, setReportEnd] = useState(
      DateTime.now()
        .setZone(defaultSettings.timezone)
        .endOf("week")
        .toISODate()!,
    ),
    [reportPreset, setReportPreset] = useState("week"),
    [sidebar, setSidebar] = useState(
      () => !window.matchMedia("(max-width:760px)").matches,
    );
  const [edit, setEdit] = useState<
      (EntryInput & { id?: string; revision?: number }) | null
    >(null),
    [catalogEdit, setCatalogEdit] = useState<{
      kind: CatalogKind;
      draft?: CatalogDraft;
    } | null>(null),
    [settingsOpen, setSettingsOpen] = useState(false),
    [toast, setToast] = useState(""),
    [undo, setUndo] = useState<Undo | null>(null),
    [q, setQ] = useState(""),
    [projectFilter, setProjectFilter] = useState("all"),
    [tagFilter, setTagFilter] = useState("all"),
    [billableFilter, setBillableFilter] = useState("all");
  const loadSeq = useRef(0),
    savingSettings = useRef(false),
    mutating = useRef(false);
  const now = tick + offset;
  const weekDate = DateTime.fromISO(week, { zone: settings.timezone }).startOf(
      "day",
    ),
    weekFrom = weekDate.minus({
      days: (weekDate.weekday - settings.weekStart + 7) % 7,
    });
  const from =
      page === "reports"
        ? DateTime.fromISO(reportStart, { zone: settings.timezone }).startOf(
            "day",
          )
        : weekFrom,
    to =
      page === "reports"
        ? DateTime.fromISO(reportEnd, { zone: settings.timezone })
            .plus({ days: 1 })
            .startOf("day")
        : weekFrom.plus({ days: settings.days });
  const currentDate = DateTime.fromMillis(now, { zone: settings.timezone });
  const isCurrentWeek =
    currentDate >= weekFrom && currentDate < weekFrom.plus({ weeks: 1 });
  const fromISO = from.toUTC().toISO()!,
    toISO = to.toUTC().toISO()!;
  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    if (!fromISO || !toISO || Date.parse(toISO) <= Date.parse(fromISO)) {
      setEntries([]);
      setError("Choose an end date on or after the start date.");
      return;
    }
    try {
      const [cat, es, timer, prefs] = await Promise.all([
        api<Catalog>("/catalog"),
        api<Entry[]>(
          `/entries?from=${encodeURIComponent(fromISO)}&to=${encodeURIComponent(toISO)}`,
        ),
        api<{ entry: Entry | null; serverTime: string }>("/timer"),
        api<Settings>("/settings"),
      ]);
      if (seq !== loadSeq.current) return;
      setCatalog(cat);
      setEntries(es);
      setActive(timer.entry);
      setOffset(Date.parse(timer.serverTime) - Date.now());
      if (!savingSettings.current) setSettings(prefs);
      setLoaded(true);
      setError("");
    } catch (e) {
      if (seq === loadSeq.current) {
        setError((e as Error).message);
        setLoaded(true);
      }
    }
  }, [fromISO, toISO]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    const media = window.matchMedia("(max-width:760px)");
    const change = () => setSidebar(!media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  useEffect(() => {
    const id = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>;
    const events = new EventSource("/api/events");
    const reload = () => {
      clearTimeout(timeout);
      timeout = setTimeout(() => void refresh(), 60);
    };
    events.addEventListener("ready", () => {
      setConnected(true);
      reload();
    });
    events.addEventListener("change", reload);
    events.onerror = () => setConnected(false);
    const visible = () => {
      if (document.visibilityState === "visible") reload();
    };
    window.addEventListener("focus", reload);
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearTimeout(timeout);
      events.close();
      window.removeEventListener("focus", reload);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [refresh]);
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(""), 10000);
    return () => clearTimeout(id);
  }, [toast]);
  const command = async <T,>(fn: () => Promise<T>): Promise<T> => {
    if (mutating.current) throw new Error("Please wait for the current save.");
    mutating.current = true;
    setBusy(true);
    try {
      const r = await fn();
      await refresh();
      return r;
    } finally {
      mutating.current = false;
      setBusy(false);
    }
  };
  const action = (fn: () => Promise<unknown>) => {
    void fn().catch((e) => setError((e as Error).message));
  };
  const saveSettings = async (patch: Partial<Settings>) => {
    savingSettings.current = true;
    try {
      const v = await api<Settings>("/settings", "PUT", {
        ...settings,
        ...patch,
      });
      setSettings(v);
    } finally {
      savingSettings.current = false;
    }
  };
  const saveCatalog = async (kind: CatalogKind, v: CatalogDraft) => {
    await command(() =>
      api(`/${kind}${v.id ? "/" + v.id : ""}`, v.id ? "PATCH" : "POST", v),
    );
  };
  const pin = (id: string, pinned: boolean) =>
    action(() => command(() => api("/projects/" + id, "PATCH", { pinned })));
  const createTag = async (name: string) => {
    const t = await command(() =>
      api<{ id: string }>("/tags", "POST", { name }),
    );
    return t.id;
  };
  const start = async (v: EntryInput) => {
    await command(() =>
      api<Entry>("/timer/start", "POST", { ...v, id: crypto.randomUUID() }),
    );
    setToast("Timer started.");
  };
  const stop = async (v: EntryInput) => {
    if (!active) return;
    await command(async () => {
      const metadata = [
        "description",
        "notes",
        "projectId",
        "taskId",
        "tagIds",
        "billable",
      ] as const;
      const changed = metadata.some(
        (k) => JSON.stringify(v[k]) !== JSON.stringify(active[k]),
      );
      if (changed)
        await api("/entries/" + active.id, "PATCH", {
          ...v,
          revision: (v as Entry).revision ?? active.revision,
        });
      await api("/timer/stop", "POST", { id: active.id });
    });
    setToast("Time saved.");
  };
  const saveEntry = async (
    v: EntryInput & { id?: string; revision?: number },
  ) => {
    const before = v.id
      ? (entries.find((e) => e.id === v.id) ??
        (active?.id === v.id ? active : undefined))
      : undefined;
    const after = await command(() =>
      api<Entry>(
        "/entries" + (v.id ? "/" + v.id : ""),
        v.id ? "PATCH" : "POST",
        v.id ? v : { ...v, id: crypto.randomUUID() },
      ),
    );
    if (before) setUndo({ kind: "update", before, after });
    setToast(v.id ? "Changes saved." : "Time entry created.");
  };
  const updateEntry = async (e: Entry) => {
    try {
      await saveEntry(e);
    } catch (error) {
      setError((error as Error).message);
    }
  };
  const remove = async (e: Entry) => {
    const after = await command(() =>
      api<Entry>(`/entries/${e.id}?revision=${e.revision}`, "DELETE"),
    );
    setUndo({ kind: "delete", before: e, after });
    setToast("Entry deleted. You can undo this.");
  };
  const restore = async () => {
    if (!undo) return;
    await command(() =>
      undo.kind === "delete"
        ? api(`/entries/${undo.after.id}/restore`, "POST", {
            revision: undo.after.revision,
          })
        : api(`/entries/${undo.after.id}`, "PATCH", {
            ...undo.before,
            revision: undo.after.revision,
          }),
    );
    setUndo(null);
    setToast("Change undone.");
  };
  const duplicate = async (e: EntryInput) => {
    await saveEntry({
      ...e,
      endTime: e.endTime ?? new Date(now).toISOString(),
      id: undefined,
    } as EntryInput & { id?: string });
  };
  const resume = (e: EntryInput) =>
    action(() => start({ ...e, kind: "logged" }));
  const newEntry = () => {
    const d = isCurrentWeek ? currentDate : from.set({ hour: 9 });
    setEdit({
      ...blankInput(),
      startTime: d.toUTC().toISO()!,
      endTime: d.plus({ minutes: 30 }).toUTC().toISO()!,
    });
  };
  const filtered = useMemo(
    () =>
      entries.filter(
        (e) =>
          (projectFilter === "all" ||
            (projectFilter === "none"
              ? !e.projectId
              : e.projectId === projectFilter)) &&
          (tagFilter === "all" || e.tagIds.includes(tagFilter)) &&
          (billableFilter === "all" ||
            e.billable === (billableFilter === "yes")) &&
          `${e.description} ${e.notes} ${catalog.projects.find((p) => p.id === e.projectId)?.name ?? ""} ${catalog.tasks.find((t) => t.id === e.taskId)?.name ?? ""}`
            .toLowerCase()
            .includes(q.toLowerCase()),
      ),
    [entries, catalog, q, projectFilter, tagFilter, billableFilter],
  );
  const logged = filtered
      .filter((e) => e.kind === "logged")
      .reduce(
        (n, e) => n + clippedMs(e, from.toMillis(), to.toMillis(), now),
        0,
      ),
    planned = filtered
      .filter((e) => e.kind === "planned")
      .reduce(
        (n, e) => n + clippedMs(e, from.toMillis(), to.toMillis(), now),
        0,
      );
  const setPreset = (value: string) => {
    setReportPreset(value);
    const d = DateTime.fromMillis(now, { zone: settings.timezone });
    const a =
      value === "month"
        ? d.startOf("month")
        : value === "last-month"
          ? d.minus({ months: 1 }).startOf("month")
          : value === "year"
            ? d.startOf("year")
            : d.startOf("week");
    const b =
      value === "month"
        ? d.endOf("month")
        : value === "last-month"
          ? d.minus({ months: 1 }).endOf("month")
          : value === "year"
            ? d.endOf("year")
            : d.endOf("week");
    setReportStart(a.toISODate()!);
    setReportEnd(b.toISODate()!);
  };
  const views = [
    { id: "calendar", name: "Calendar", icon: CalendarDays },
    { id: "split", name: "Split", icon: Columns2 },
    { id: "list", name: "List", icon: List },
    { id: "timesheet", name: "Timesheet", icon: Grid2X2 },
  ] as const;
  return (
    <DisplayContext.Provider value={settings}>
      <div className={"app " + (!sidebar ? "sidebar-collapsed" : "")}>
        <aside className="rail">
          <div className="rail-brand">
            <Power size={20} />
            <small>LOCAL</small>
          </div>
          <button
            className="rail-clock"
            aria-label="Timer"
            onClick={() => setPage("timer")}
          >
            <Clock size={19} />
            <small>TRACK</small>
          </button>
          <button
            className="rail-menu icon-button"
            aria-label="Toggle sidebar"
            onClick={() => setSidebar(!sidebar)}
          >
            <Menu size={18} />
          </button>
          <span className="rail-avatar">ME</span>
        </aside>
        <aside className="sidebar">
          <h2>My workspace</h2>
          <nav>
            <button
              className={page === "timer" ? "selected" : ""}
              onClick={() => setPage("timer")}
            >
              <Clock size={16} />
              Timer
            </button>
            <small>ANALYZE</small>
            <button
              className={page === "reports" ? "selected" : ""}
              onClick={() => setPage("reports")}
            >
              <BarChart3 size={16} />
              Reports
            </button>
            <small>PLAN</small>
            <button
              className={
                page === "catalog" && catalogKind === "projects"
                  ? "selected"
                  : ""
              }
              onClick={() => {
                setPage("catalog");
                setCatalogKind("projects");
              }}
            >
              <Folder size={16} />
              Projects
            </button>
            <button
              className={
                page === "catalog" && catalogKind === "tasks" ? "selected" : ""
              }
              onClick={() => {
                setPage("catalog");
                setCatalogKind("tasks");
              }}
            >
              <ListTodo size={16} />
              Tasks
            </button>
            <small>ORGANIZE</small>
            <button
              onClick={() => {
                setPage("catalog");
                setCatalogKind("clients");
              }}
            >
              Clients
            </button>
            <button
              onClick={() => {
                setPage("catalog");
                setCatalogKind("tags");
              }}
            >
              Tags
            </button>
          </nav>
          <footer>
            <span className="local-status">
              <span
                className={connected ? "status-dot" : "status-dot offline"}
              />
              {connected ? "Local · Synced" : "Reconnecting…"}
            </span>
            <button onClick={() => setSettingsOpen(true)}>
              <SettingsIcon size={16} />
              Settings & backup
            </button>
          </footer>
        </aside>
        <main>
          {error && (
            <div className="error-banner" role="alert">
              <span>{error}</span>
              <button onClick={() => void refresh()}>
                <RefreshCw size={14} />
                Retry
              </button>
              <button
                className="icon-button"
                aria-label="Dismiss error"
                onClick={() => setError("")}
              >
                <X size={16} />
              </button>
            </div>
          )}
          <TimerBar
            catalog={catalog}
            active={active}
            now={now}
            busy={busy}
            onStart={start}
            onStop={stop}
            onManual={saveEntry}
            onCreate={(kind) => setCatalogEdit({ kind })}
            onPin={pin}
            onTag={createTag}
            onEdit={setEdit}
            onUpdate={async (v, revision) => {
              if (!active) throw new Error("Timer stopped.");
              const saved = await api<Entry>("/entries/" + active.id, "PATCH", {
                ...v,
                revision,
              });
              await refresh();
              return saved;
            }}
          />
          {page !== "catalog" && (
            <>
              <div className="period-toolbar">
                {page === "timer" ? (
                  <div className="week-switch">
                    <button
                      aria-label="Previous period"
                      onClick={() =>
                        setWeek(weekFrom.minus({ weeks: 1 }).toISODate()!)
                      }
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <Popup
                      align="start"
                      label="Select week"
                      trigger={
                        <button>
                          <CalendarDays size={16} />
                          {isCurrentWeek
                            ? "This week"
                            : weekFrom.toFormat("LLL d")}
                          <span className="muted">
                            {" "}
                            • W{weekFrom.weekNumber}
                          </span>
                        </button>
                      }
                    >
                      <div className="date-picker">
                        <label>
                          Go to date
                          <input
                            aria-label="Go to date"
                            type="date"
                            value={week}
                            onChange={(e) => {
                              if (e.target.value) setWeek(e.target.value);
                            }}
                          />
                        </label>
                        <button
                          onClick={() =>
                            setWeek(
                              DateTime.fromMillis(now, {
                                zone: settings.timezone,
                              }).toISODate()!,
                            )
                          }
                        >
                          Today
                        </button>
                      </div>
                    </Popup>
                    <button
                      aria-label="Next period"
                      onClick={() =>
                        setWeek(weekFrom.plus({ weeks: 1 }).toISODate()!)
                      }
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                ) : (
                  <div className="report-range">
                    <select
                      aria-label="Report period"
                      value={reportPreset}
                      onChange={(e) => setPreset(e.target.value)}
                    >
                      <option value="week">This week</option>
                      <option value="month">This month</option>
                      <option value="last-month">Last month</option>
                      <option value="year">This year</option>
                      <option value="custom">Custom</option>
                    </select>
                    <input
                      aria-label="Report start date"
                      type="date"
                      value={reportStart}
                      onChange={(e) => {
                        if (e.target.value) {
                          setReportStart(e.target.value);
                          setReportPreset("custom");
                        }
                      }}
                    />
                    <span>–</span>
                    <input
                      aria-label="Report end date"
                      type="date"
                      value={reportEnd}
                      onChange={(e) => {
                        if (e.target.value) {
                          setReportEnd(e.target.value);
                          setReportPreset("custom");
                        }
                      }}
                    />
                  </div>
                )}
                <span className="spacer" />
                {page === "timer" && (
                  <>
                    <select
                      aria-label="Days shown"
                      value={settings.days}
                      onChange={(e) =>
                        action(() =>
                          saveSettings({ days: Number(e.target.value) }),
                        )
                      }
                    >
                      <option value={5}>5 Days</option>
                      <option value={7}>7 Days</option>
                    </select>
                    <div className="view-tabs">
                      {views.map(({ id, name, icon: Icon }) => (
                        <button
                          key={id}
                          className={settings.view === id ? "selected" : ""}
                          aria-label={name}
                          aria-pressed={settings.view === id}
                          onClick={() =>
                            action(() => saveSettings({ view: id }))
                          }
                        >
                          <Icon size={16} />
                          {id === "split" && <span>Split</span>}
                        </button>
                      ))}
                    </div>
                  </>
                )}
                <button aria-label="New time entry" onClick={newEntry}>
                  <Plus size={16} />
                  <span className="add-label">Add time</span>
                </button>
              </div>
              <div className="metrics-bar">
                <span>Logged</span>
                <div className="metric-track">
                  <i
                    style={{
                      width: `${Math.min(100, (logged / Math.max(logged, planned, 1)) * 100)}%`,
                    }}
                  />
                </div>
                <strong>{duration(logged)}</strong>
                <span>Planned</span>
                <div className="metric-track planned">
                  <i
                    style={{
                      width: `${Math.min(100, (planned / Math.max(logged, planned, 1)) * 100)}%`,
                    }}
                  />
                </div>
                <strong>{duration(planned)}</strong>
                <button onClick={() => setPage("reports")}>
                  View reports
                  <ChevronRight size={12} />
                </button>
              </div>
              <div className="filter-toolbar">
                {page === "timer" &&
                  (settings.view === "calendar" ||
                    settings.view === "split") && (
                    <div className="zoom-buttons">
                      <button
                        className="icon-button"
                        aria-label="Zoom out"
                        disabled={settings.zoom <= 30}
                        onClick={() =>
                          action(() =>
                            saveSettings({
                              zoom: Math.max(30, settings.zoom - 15),
                            }),
                          )
                        }
                      >
                        <Minus size={15} />
                      </button>
                      <button
                        className="icon-button"
                        aria-label="Zoom in"
                        disabled={settings.zoom >= 120}
                        onClick={() =>
                          action(() =>
                            saveSettings({
                              zoom: Math.min(120, settings.zoom + 15),
                            }),
                          )
                        }
                      >
                        <Plus size={15} />
                      </button>
                    </div>
                  )}
                <div className="filter-search">
                  <Search size={14} />
                  <input
                    aria-label="Search entries and notes"
                    placeholder="Search entries or notes"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                  />
                </div>
                <select
                  aria-label="Filter project"
                  value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)}
                >
                  <option value="all">All projects</option>
                  <option value="none">No project</option>
                  {catalog.projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                      {p.archived ? " (archived)" : ""}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter tag"
                  value={tagFilter}
                  onChange={(e) => setTagFilter(e.target.value)}
                >
                  <option value="all">All tags</option>
                  {catalog.tags.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter billable"
                  value={billableFilter}
                  onChange={(e) => setBillableFilter(e.target.value)}
                >
                  <option value="all">Billable & non-billable</option>
                  <option value="yes">Billable</option>
                  <option value="no">Non-billable</option>
                </select>
                {(q ||
                  projectFilter !== "all" ||
                  tagFilter !== "all" ||
                  billableFilter !== "all") && (
                  <button
                    className="clear-filter"
                    onClick={() => {
                      setQ("");
                      setProjectFilter("all");
                      setTagFilter("all");
                      setBillableFilter("all");
                    }}
                  >
                    Clear filters
                  </button>
                )}
              </div>
            </>
          )}
          {!loaded ? (
            <div className="loading-state" aria-live="polite">
              Loading your local workspace…
            </div>
          ) : page === "catalog" ? (
            <CatalogPage
              catalog={catalog}
              kind={catalogKind}
              onKind={setCatalogKind}
              onEdit={(kind, draft) => setCatalogEdit({ kind, draft })}
              onToggle={(kind, id, v) =>
                action(() => command(() => api(`/${kind}/${id}`, "PATCH", v)))
              }
            />
          ) : page === "reports" ? (
            <Reports
              entries={filtered}
              catalog={catalog}
              from={from}
              to={to}
              now={now}
              zone={settings.timezone}
              onEdit={setEdit}
              onAdd={newEntry}
              loading={!loaded}
            />
          ) : settings.view === "list" ? (
            <EntriesList
              entries={filtered}
              catalog={catalog}
              zone={settings.timezone}
              now={now}
              onEdit={setEdit}
              onResume={resume}
            />
          ) : settings.view === "timesheet" ? (
            <Timesheet
              entries={filtered}
              catalog={catalog}
              from={from}
              days={settings.days}
              now={now}
              onCreate={setEdit}
            />
          ) : (
            <Calendar
              entries={filtered}
              catalog={catalog}
              from={from}
              days={settings.days}
              zoom={settings.zoom}
              split={settings.view === "split"}
              now={now}
              onEdit={setEdit}
              onCreate={setEdit}
              onChange={updateEntry}
              onResume={resume}
            />
          )}
        </main>
        {edit && (
          <EntryEditor
            key={edit.id ?? edit.startTime}
            entry={edit}
            catalog={catalog}
            zone={settings.timezone}
            onSave={saveEntry}
            onDelete={remove}
            onDuplicate={duplicate}
            onResume={start}
            onClose={() => setEdit(null)}
            onCreate={(kind) => setCatalogEdit({ kind })}
            onPin={pin}
            onTag={createTag}
          />
        )}{" "}
        {catalogEdit && (
          <CatalogEditor
            key={catalogEdit.kind + (catalogEdit.draft?.id ?? "new")}
            kind={catalogEdit.kind}
            catalog={catalog}
            initial={catalogEdit.draft}
            onSave={(v) => saveCatalog(catalogEdit.kind, v)}
            onClose={() => setCatalogEdit(null)}
          />
        )}{" "}
        {settingsOpen && (
          <SettingsDialog
            settings={settings}
            onSave={saveSettings}
            onClose={() => setSettingsOpen(false)}
          />
        )}{" "}
        {toast && (
          <div className="toast" role="status">
            <span>{toast}</span>
            {undo && (
              <button onClick={() => action(restore)} disabled={busy}>
                <Undo2 size={14} />
                Undo
              </button>
            )}
            <button
              className="icon-button"
              aria-label="Dismiss notification"
              onClick={() => setToast("")}
            >
              <X size={14} />
            </button>
          </div>
        )}
      </div>
    </DisplayContext.Provider>
  );
}
function SettingsDialog({
  settings,
  onSave,
  onClose,
}: {
  settings: Settings;
  onSave: (s: Settings) => Promise<void>;
  onClose: () => void;
}) {
  const [v, setV] = useState(settings),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  return (
    <Modal title="Settings & backup" onClose={onClose}>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            await onSave(v);
            onClose();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Timezone
          <input
            value={v.timezone}
            placeholder="America/Santo_Domingo"
            onChange={(e) => setV({ ...v, timezone: e.target.value })}
          />
        </label>
        <label>
          Week starts on
          <select
            value={v.weekStart}
            onChange={(e) => setV({ ...v, weekStart: Number(e.target.value) })}
          >
            {[
              "Monday",
              "Tuesday",
              "Wednesday",
              "Thursday",
              "Friday",
              "Saturday",
              "Sunday",
            ].map((d, i) => (
              <option key={d} value={i + 1}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <p>
          Your records, notes and preferences are stored in local PostgreSQL.
          Export a JSON snapshot to keep a portable copy.
        </p>
        <button
          type="button"
          onClick={async () => {
            setError("");
            try {
              const backup = await api("/export");
              download(
                `local-tracker-${DateTime.now().toISODate()}.json`,
                JSON.stringify(backup, null, 2),
              );
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          <Download size={16} />
          Export workspace backup
        </button>
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? "Saving…" : "Save settings"}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
