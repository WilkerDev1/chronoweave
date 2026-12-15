import { useEffect, useRef, useState } from "react";
import {
  Play,
  Square,
  DollarSign,
  Clock,
  Plus,
  ArrowUpRight,
} from "lucide-react";
import type { Catalog, Entry, EntryInput } from "../../../shared/contracts";
import { duration, parseDuration } from "../../../shared/time";
import { ProjectPicker, TagPicker } from "../projects/Picker";
import { api } from "../../lib/api";
import { blankInput } from "../../lib/entry";
export function TimerBar({
  catalog,
  active,
  now,
  busy,
  onStart,
  onStop,
  onManual,
  onCreate,
  onPin,
  onTag,
  onEdit,
  onUpdate,
}: {
  catalog: Catalog;
  active: Entry | null;
  now: number;
  busy: boolean;
  onStart: (v: EntryInput) => Promise<void>;
  onStop: (v: EntryInput) => Promise<void>;
  onManual: (v: EntryInput) => Promise<void>;
  onCreate: (k: "projects" | "tasks") => void;
  onPin: (id: string, pinned: boolean) => void;
  onTag: (name: string) => Promise<string>;
  onEdit: (e: Entry) => void;
  onUpdate: (v: EntryInput, revision: number) => Promise<Entry>;
}) {
  const [v, setV] = useState<EntryInput>(blankInput),
    [manual, setManual] = useState(false),
    [d, setD] = useState("1:00:00"),
    [suggestions, setSuggestions] = useState<
      { description: string; projectId: string | null; taskId: string | null }[]
    >([]),
    [error, setError] = useState(""),
    [focused, setFocused] = useState(false);
  const baseline = useRef<Entry | null>(null);
  const inFlight = useRef<Promise<Entry> | null>(null);
  const submitting = useRef(false);
  const signature = (e: EntryInput) =>
    JSON.stringify([
      e.description,
      e.notes,
      e.projectId,
      e.taskId,
      e.tagIds,
      e.billable,
    ]);
  useEffect(() => {
    // A catalog refresh must not erase an unfinished, inactive timer draft.
    if (!active && !baseline.current) return;
    if (
      active?.id !== baseline.current?.id ||
      !baseline.current ||
      signature(v) === signature(baseline.current)
    ) {
      baseline.current = active;
      setV(active ? { ...active } : blankInput());
      setError("");
    }
  }, [active]);
  useEffect(() => {
    const base = baseline.current;
    if (
      !active ||
      !base ||
      active.id !== base.id ||
      signature(v) === signature(base)
    )
      return;
    let cancelled = false;
    const timer = setTimeout(() => {
      if (submitting.current || inFlight.current) return;
      const request = onUpdate(v, base.revision);
      inFlight.current = request;
      void request
        .then((saved) => {
          if (baseline.current?.id !== saved.id) return;
          baseline.current = saved;
          setV(
            (current) =>
              ({ ...current, revision: saved.revision }) as EntryInput,
          );
          setError("");
        })
        .catch((e) => {
          if (!cancelled) setError((e as Error).message);
        })
        .finally(() => {
          if (inFlight.current === request) inFlight.current = null;
        });
    }, 650);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    v.description,
    v.notes,
    v.projectId,
    v.taskId,
    JSON.stringify(v.tagIds),
    v.billable,
    (v as Entry).revision,
    active?.id,
  ]);
  useEffect(() => {
    if (!focused || !v.description) {
      setSuggestions([]);
      return;
    }
    let live = true;
    const t = setTimeout(() => {
      void api<typeof suggestions>(
        "/descriptions?q=" + encodeURIComponent(v.description),
      )
        .then((s) => {
          if (live) setSuggestions(s);
        })
        .catch(() => {});
    }, 200);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [v.description, focused]);
  const run = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setError("");
    try {
      if (active) {
        if (inFlight.current) await inFlight.current;
        await onStop({
          ...v,
          revision: baseline.current?.revision,
        } as EntryInput);
      } else if (manual) {
        const ms = parseDuration(d);
        if (!ms || ms > 7 * 86400000)
          throw new Error(
            "Enter a duration between 1 second and 7 days (for example 1:30:00 or 90m).",
          );
        await onManual({
          ...v,
          startTime: new Date(now - ms).toISOString(),
          endTime: new Date(now).toISOString(),
        });
        setV(blankInput());
      } else await onStart(v);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      submitting.current = false;
    }
  };
  return (
    <section className="timer-area">
      <div className="timer-bar">
        <div className="description-box">
          <input
            aria-label="Time entry description"
            placeholder={
              manual && !active
                ? "What have you done?"
                : "What are you working on?"
            }
            value={v.description}
            onChange={(e) => setV({ ...v, description: e.target.value })}
            onFocus={() => setFocused(true)}
            onBlur={() => setTimeout(() => setFocused(false), 150)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void run();
            }}
          />
          {focused && suggestions.length > 0 && (
            <div
              className="suggestions"
              role="listbox"
              aria-label="Previous descriptions"
            >
              {suggestions.map((s, i) => (
                <button
                  key={i}
                  role="option"
                  aria-selected={false}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setV({ ...v, ...s });
                    setFocused(false);
                  }}
                >
                  {s.description}
                </button>
              ))}
            </div>
          )}
        </div>
        <ProjectPicker
          catalog={catalog}
          value={v}
          onChange={(selection) => {
            const p = catalog.projects.find(
              (p) => p.id === selection.projectId,
            );
            setV({ ...v, ...selection, billable: p?.billable ?? false });
          }}
          onCreate={onCreate}
          onPin={onPin}
        />
        <TagPicker
          catalog={catalog}
          ids={v.tagIds}
          onChange={(tagIds) => setV({ ...v, tagIds })}
          onCreate={async (name) => {
            const id = await onTag(name);
            setV((current) => ({
              ...current,
              tagIds: [...current.tagIds, id],
            }));
          }}
        />
        <button
          className={"icon-button billable " + (v.billable ? "selected" : "")}
          aria-label={v.billable ? "Billable" : "Non-billable"}
          aria-pressed={v.billable}
          onClick={() => setV({ ...v, billable: !v.billable })}
        >
          <DollarSign size={18} />
        </button>
        {active && (
          <button
            className="icon-button"
            aria-label="Edit active timer and notes"
            onClick={() => onEdit(active)}
          >
            <ArrowUpRight size={18} />
          </button>
        )}
        {manual && !active ? (
          <input
            className="duration-input"
            aria-label="Duration to log"
            value={d}
            onChange={(e) => setD(e.target.value)}
          />
        ) : (
          <output className="timer-duration" aria-label="Timer duration">
            {duration(active ? now - Date.parse(active.startTime) : 0, true)}
          </output>
        )}
        <button
          className={"timer-play " + (active ? "running" : "")}
          disabled={busy}
          aria-label={
            active ? "Stop timer" : manual ? "Log time" : "Start timer"
          }
          onClick={() => void run()}
        >
          {active ? (
            <Square size={17} fill="currentColor" />
          ) : manual ? (
            <Plus size={20} />
          ) : (
            <Play size={20} fill="currentColor" />
          )}
        </button>
        <button
          className={"mode-switch " + (manual ? "manual" : "")}
          role="switch"
          aria-label="Timer"
          aria-checked={!manual}
          disabled={!!active}
          onClick={() => setManual(!manual)}
        >
          <Clock size={17} />
        </button>
      </div>
      {error && (
        <p className="bar-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
