import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  CalendarDays,
  Check,
  Database,
  Download,
  Keyboard,
  RotateCcw,
  Settings2,
  Trash2,
  X,
} from "lucide-react";
import { DateTime } from "luxon";
import type { Entry, Settings } from "../../../shared/contracts";
import { api, download } from "../../lib/api";
import "./settings.css";

type Section = "preferences" | "calendar" | "data" | "shortcuts";
const sections = [
  { id: "preferences" as const, label: "Preferences", icon: Settings2 },
  { id: "calendar" as const, label: "Calendar", icon: CalendarDays },
  { id: "data" as const, label: "Data & backup", icon: Database },
  { id: "shortcuts" as const, label: "Shortcuts", icon: Keyboard },
];
const weekdays = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
  "Sunday",
];
function Row({
  label,
  description,
  children,
  id,
}: {
  label: string;
  description?: string;
  children: ReactNode;
  id: string;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-copy">
        <label htmlFor={id}>{label}</label>
        {description && <p>{description}</p>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}
function Switch({
  id,
  checked,
  onChange,
}: {
  id: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <button
      id={id}
      className="settings-switch"
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}
function formatEntryDate(value: string, settings: Settings) {
  return DateTime.fromISO(value)
    .setZone(settings.timezone)
    .toFormat(
      settings.dateFormat +
        (settings.timeFormat === "24h" ? " · HH:mm" : " · h:mm a"),
    );
}

export function SettingsDialog({
  settings,
  onSave,
  onClose,
  onChanged,
}: {
  settings: Settings;
  onSave: (settings: Settings) => Promise<void>;
  onClose: () => void;
  onChanged?: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(settings),
    [section, setSection] = useState<Section>("preferences"),
    [busy, setBusy] = useState<string | null>(null),
    [error, setError] = useState(""),
    [status, setStatus] = useState(""),
    [trash, setTrash] = useState<Entry[]>([]),
    [trashLoading, setTrashLoading] = useState(false),
    [trashError, setTrashError] = useState("");
  const actionPending = useRef(false);
  const patch = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setDraft((previous) => ({ ...previous, [key]: value }));
  const zones = useRef(
    (() => {
      const intl = Intl as typeof Intl & {
        supportedValuesOf?: (key: string) => string[];
      };
      return [
        ...new Set([
          settings.timezone,
          "UTC",
          Intl.DateTimeFormat().resolvedOptions().timeZone,
          ...(intl.supportedValuesOf?.("timeZone") ?? []),
        ]),
      ].sort();
    })(),
  );
  const run = async (key: string, work: () => Promise<void>) => {
    if (actionPending.current) return;
    actionPending.current = true;
    setBusy(key);
    setError("");
    setStatus("");
    try {
      await work();
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : "Could not complete the action. Please retry.",
      );
    } finally {
      actionPending.current = false;
      setBusy(null);
    }
  };
  const loadTrash = useCallback(async () => {
    setTrashLoading(true);
    setTrashError("");
    try {
      setTrash(await api<Entry[]>("/trash"));
    } catch (e) {
      setTrashError(
        e instanceof Error ? e.message : "Could not load deleted entries.",
      );
    } finally {
      setTrashLoading(false);
    }
  }, []);
  useEffect(() => {
    if (section === "data") void loadTrash();
  }, [section, loadTrash]);
  const close = () => {
    if (!actionPending.current) onClose();
  };
  const title = sections.find((item) => item.id === section)!.label;
  const backup = (full: boolean) =>
    run(full ? "backup" : "export", async () => {
      const snapshot = await api(full ? "/backup" : "/export");
      download(
        `local-tracker-${full ? "backup" : "records"}-${DateTime.now().toISODate()}.json`,
        JSON.stringify(snapshot, null, 2),
      );
      setStatus(
        full
          ? "Complete backup downloaded, including your attached files."
          : "Records downloaded. Attached file contents are included only in the complete backup.",
      );
    });
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-shade" />
        <Dialog.Content
          className="modal settings-modal"
          aria-describedby="settings-description"
          onEscapeKeyDown={(event) => {
            if (actionPending.current) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (actionPending.current) event.preventDefault();
          }}
        >
          <header className="settings-heading">
            <div>
              <Dialog.Title>Workspace settings</Dialog.Title>
              <p id="settings-description">
                Your preferences and data on this device.
              </p>
            </div>
            <button
              type="button"
              className="icon-button"
              aria-label="Close settings"
              onClick={close}
              disabled={!!busy}
            >
              <X size={18} />
            </button>
          </header>
          <form
            className="settings-form"
            onSubmit={(event) => {
              event.preventDefault();
              void run("save", async () => {
                if (!draft.workspaceName.trim())
                  throw new Error("Enter a workspace name.");
                if (!DateTime.now().setZone(draft.timezone.trim()).isValid)
                  throw new Error(
                    "Choose a valid timezone, such as America/Santo_Domingo.",
                  );
                await onSave({
                  ...draft,
                  workspaceName: draft.workspaceName.trim(),
                  timezone: draft.timezone.trim(),
                });
                onClose();
              });
            }}
          >
            <div className="settings-layout">
              <nav aria-label="Settings sections" className="settings-nav">
                {sections.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      type="button"
                      key={item.id}
                      aria-current={section === item.id ? "page" : undefined}
                      disabled={!!busy}
                      onClick={() => {
                        setSection(item.id);
                        setError("");
                        setStatus("");
                      }}
                    >
                      <Icon size={17} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
                <span className="settings-local">
                  <span />
                  Local workspace
                </span>
              </nav>
              <fieldset
                className="settings-content"
                aria-label={title}
                disabled={!!busy}
              >
                <h2>{title}</h2>
                {section === "preferences" && (
                  <>
                    <p className="settings-intro">
                      Choose how your workspace opens and how dates and time
                      appear.
                    </p>
                    <Row
                      id="pref-name"
                      label="Workspace name"
                      description="Shown in the sidebar."
                    >
                      <input
                        id="pref-name"
                        value={draft.workspaceName}
                        maxLength={100}
                        onChange={(event) =>
                          patch("workspaceName", event.target.value)
                        }
                      />
                    </Row>
                    <Row
                      id="pref-startup"
                      label="Start page"
                      description="The view shown when you open the application."
                    >
                      <select
                        id="pref-startup"
                        value={draft.defaultPage}
                        onChange={(event) =>
                          patch(
                            "defaultPage",
                            event.target.value as Settings["defaultPage"],
                          )
                        }
                      >
                        <option value="timer">Timer</option>
                        <option value="reports">Reports</option>
                        <option value="projects">Projects</option>
                      </select>
                    </Row>
                    <Row
                      id="pref-zone"
                      label="Timezone"
                      description="Groups entries into local days; recorded instants stay the same."
                    >
                      <input
                        id="pref-zone"
                        list="tracker-timezones"
                        value={draft.timezone}
                        onChange={(event) =>
                          patch("timezone", event.target.value)
                        }
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <datalist id="tracker-timezones">
                        {zones.current.map((zone) => (
                          <option key={zone} value={zone} />
                        ))}
                      </datalist>
                    </Row>
                    <Row id="pref-time" label="Time format">
                      <select
                        id="pref-time"
                        value={draft.timeFormat}
                        onChange={(event) =>
                          patch(
                            "timeFormat",
                            event.target.value as Settings["timeFormat"],
                          )
                        }
                      >
                        <option value="12h">12-hour · 2:30 PM</option>
                        <option value="24h">24-hour · 14:30</option>
                      </select>
                    </Row>
                    <Row id="pref-date" label="Date format">
                      <select
                        id="pref-date"
                        value={draft.dateFormat}
                        onChange={(event) =>
                          patch(
                            "dateFormat",
                            event.target.value as Settings["dateFormat"],
                          )
                        }
                      >
                        <option value="MM/dd/yyyy">
                          MM/DD/YYYY · 10/13/2026
                        </option>
                        <option value="dd/MM/yyyy">
                          DD/MM/YYYY · 13/10/2026
                        </option>
                        <option value="yyyy-MM-dd">
                          YYYY-MM-DD · 2026-10-13
                        </option>
                      </select>
                    </Row>
                    <Row
                      id="pref-duration"
                      label="Duration format"
                      description="How totals appear in your calendar and reports."
                    >
                      <select
                        id="pref-duration"
                        value={draft.durationFormat}
                        onChange={(event) =>
                          patch(
                            "durationFormat",
                            event.target.value as Settings["durationFormat"],
                          )
                        }
                      >
                        <option value="classic">
                          Hours and minutes · 1h 30m
                        </option>
                        <option value="clock">Clock · 1:30:00</option>
                        <option value="decimal">Decimal hours · 1.50h</option>
                      </select>
                    </Row>
                    <Row id="pref-week" label="Week starts on">
                      <select
                        id="pref-week"
                        value={draft.weekStart}
                        onChange={(event) =>
                          patch("weekStart", Number(event.target.value))
                        }
                      >
                        {weekdays.map((day, index) => (
                          <option key={day} value={index + 1}>
                            {day}
                          </option>
                        ))}
                      </select>
                    </Row>
                  </>
                )}
                {section === "calendar" && (
                  <>
                    <p className="settings-intro">
                      Set the calendar view and the reminders that fit your
                      working day.
                    </p>
                    <Row id="pref-view" label="Default view">
                      <select
                        id="pref-view"
                        value={draft.view}
                        onChange={(event) =>
                          patch("view", event.target.value as Settings["view"])
                        }
                      >
                        <option value="split">
                          Split · logged and planned
                        </option>
                        <option value="calendar">Calendar</option>
                        <option value="list">List</option>
                        <option value="timesheet">Timesheet</option>
                      </select>
                    </Row>
                    <Row id="pref-days" label="Visible days">
                      <select
                        id="pref-days"
                        value={draft.days}
                        onChange={(event) =>
                          patch("days", Number(event.target.value))
                        }
                      >
                        <option value={5}>5 days</option>
                        <option value={7}>7 days</option>
                      </select>
                    </Row>
                    <Row
                      id="pref-zoom"
                      label="Calendar zoom"
                      description="More space makes short entries easier to select."
                    >
                      <select
                        id="pref-zoom"
                        value={draft.zoom}
                        onChange={(event) =>
                          patch("zoom", Number(event.target.value))
                        }
                      >
                        <option value={30}>Very compact</option>
                        <option value={45}>Compact</option>
                        <option value={60}>Standard</option>
                        <option value={75}>Medium</option>
                        <option value={90}>Comfortable</option>
                        <option value={105}>Extra comfortable</option>
                        <option value={120}>Large</option>
                      </select>
                    </Row>
                    <Row
                      id="pref-color"
                      label="Project colors for planned time"
                      description="Use each project's color for its planned blocks."
                    >
                      <Switch
                        id="pref-color"
                        checked={draft.plannedProjectColor}
                        onChange={(value) =>
                          patch("plannedProjectColor", value)
                        }
                      />
                    </Row>
                    <Row
                      id="pref-reminder"
                      label="Long timer reminder"
                      description="Show an in-app reminder when a timer passes this duration. Keep the application open to see it."
                    >
                      <select
                        id="pref-reminder"
                        value={draft.longTimerHours}
                        onChange={(event) =>
                          patch("longTimerHours", Number(event.target.value))
                        }
                      >
                        <option value={0}>Off</option>
                        {draft.longTimerHours !== 0 &&
                          ![1, 2, 4, 6, 8, 12, 24].includes(
                            draft.longTimerHours,
                          ) && (
                            <option value={draft.longTimerHours}>
                              After {draft.longTimerHours} hours
                            </option>
                          )}
                        {[1, 2, 4, 6, 8, 12, 24].map((hours) => (
                          <option value={hours} key={hours}>
                            After {hours} {hours === 1 ? "hour" : "hours"}
                          </option>
                        ))}
                      </select>
                    </Row>
                  </>
                )}
                {section === "shortcuts" && (
                  <>
                    <p className="settings-intro">
                      Move or resize a selected calendar entry from the
                      keyboard.
                    </p>
                    <Row
                      id="pref-shortcuts"
                      label="Calendar keyboard shortcuts"
                      description="Enable arrow keys for moving and resizing focused entries."
                    >
                      <Switch
                        id="pref-shortcuts"
                        checked={draft.keyboardShortcuts}
                        onChange={(value) => patch("keyboardShortcuts", value)}
                      />
                    </Row>
                    <dl className="settings-shortcuts">
                      <div>
                        <dt>
                          <kbd>↑</kbd>
                          <kbd>↓</kbd>
                        </dt>
                        <dd>
                          Move an entry earlier or later by the calendar's snap
                          interval.
                        </dd>
                      </div>
                      <div>
                        <dt>
                          <kbd>←</kbd>
                          <kbd>→</kbd>
                        </dt>
                        <dd>Move an entry to the previous or next day.</dd>
                      </div>
                      <div>
                        <dt>
                          <kbd>Shift</kbd>
                          <span>+</span>
                          <kbd>↑</kbd>
                          <kbd>↓</kbd>
                        </dt>
                        <dd>
                          Adjust the end time while keeping the start time.
                        </dd>
                      </div>
                      <div>
                        <dt>
                          <kbd>Enter</kbd>
                          <span>or</span>
                          <kbd>Space</kbd>
                        </dt>
                        <dd>Open the focused entry.</dd>
                      </div>
                      <div>
                        <dt>
                          <kbd>Esc</kbd>
                        </dt>
                        <dd>Close an open dialog or cancel a drag.</dd>
                      </div>
                    </dl>
                    <p className="settings-help">
                      Focus an entry with Tab first. Opening entries and closing
                      dialogs remain available when movement shortcuts are off.
                    </p>
                  </>
                )}
                {section === "data" && (
                  <>
                    <p className="settings-intro">
                      Your logs, notes, files and preferences are stored in
                      local PostgreSQL.
                    </p>
                    <div className="settings-backup-block">
                      <h3>Complete workspace backup</h3>
                      <p>
                        Download a portable JSON copy including projects, tasks,
                        entries, notes, preferences and the original attached
                        files. Large attachments may take a moment.
                      </p>
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void backup(true)}
                      >
                        <Download size={16} />
                        {busy === "backup"
                          ? "Preparing backup…"
                          : "Download complete backup"}
                      </button>
                    </div>
                    <div className="settings-backup-block">
                      <h3>Records export</h3>
                      <p>
                        A smaller JSON snapshot for inspecting your records. It
                        excludes attached file contents.
                      </p>
                      <button
                        type="button"
                        disabled={!!busy}
                        onClick={() => void backup(false)}
                      >
                        <Download size={16} />
                        {busy === "export"
                          ? "Preparing export…"
                          : "Export records"}
                      </button>
                    </div>
                    <div className="settings-trash-heading">
                      <div>
                        <h3>
                          <Trash2 size={16} />
                          Deleted time entries
                        </h3>
                        <p>
                          Restore an entry with its notes and associated files.
                        </p>
                      </div>
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="Refresh deleted entries"
                        disabled={trashLoading || !!busy}
                        onClick={() => void loadTrash()}
                      >
                        <RotateCcw size={16} />
                      </button>
                    </div>
                    {trashLoading ? (
                      <p className="settings-empty" role="status">
                        Loading deleted entries…
                      </p>
                    ) : trashError ? (
                      <div className="settings-trash-error" role="alert">
                        <p>{trashError}</p>
                        <button
                          type="button"
                          disabled={!!busy}
                          onClick={() => void loadTrash()}
                        >
                          Retry
                        </button>
                      </div>
                    ) : !trash.length ? (
                      <p className="settings-empty">No deleted time entries.</p>
                    ) : (
                      <ul className="settings-trash-list">
                        {trash.map((entry) => (
                          <li key={entry.id}>
                            <div>
                              <strong>
                                {entry.description || "No description"}
                              </strong>
                              <span>
                                {formatEntryDate(entry.startTime, draft)}
                              </span>
                              {entry.notes && <p>{entry.notes}</p>}
                            </div>
                            <button
                              type="button"
                              disabled={!!busy}
                              aria-label={`Restore ${entry.description || "entry"}`}
                              onClick={() =>
                                void run(entry.id, async () => {
                                  await api(
                                    `/entries/${entry.id}/restore`,
                                    "POST",
                                    { revision: entry.revision },
                                  );
                                  setTrash((previous) =>
                                    previous.filter(
                                      (row) => row.id !== entry.id,
                                    ),
                                  );
                                  setStatus(
                                    "Time entry restored with its notes and attachments.",
                                  );
                                  await onChanged?.();
                                })
                              }
                            >
                              <RotateCcw size={15} />
                              {busy === entry.id ? "Restoring…" : "Restore"}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
              </fieldset>
            </div>
            <div className="settings-feedback" aria-live="polite">
              {error && (
                <p className="form-error" role="alert">
                  {error}
                </p>
              )}
              {status && (
                <p className="settings-success">
                  <Check size={16} />
                  {status}
                </p>
              )}
            </div>
            <footer className="settings-footer">
              <span>Preferences are saved to this workspace.</span>
              <button type="button" disabled={!!busy} onClick={close}>
                Cancel
              </button>
              <button className="primary" disabled={!!busy}>
                {busy === "save" ? "Saving…" : "Save settings"}
              </button>
            </footer>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
