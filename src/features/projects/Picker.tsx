import { useState } from "react";
import {
  Folder,
  ChevronDown,
  Pin,
  Search,
  Plus,
  Check,
  Hash,
} from "lucide-react";
import type { Catalog } from "../../../shared/contracts";
import { Popup } from "../../components/ui/Overlay";
export type Selection = { projectId: string | null; taskId: string | null };
export function ProjectPicker({
  catalog,
  value,
  onChange,
  onCreate,
  onPin,
}: {
  catalog: Catalog;
  value: Selection;
  onChange: (v: Selection) => void;
  onCreate: (kind: "projects" | "tasks") => void;
  onPin: (id: string, pinned: boolean) => void;
}) {
  const [open, setOpen] = useState(false),
    [q, setQ] = useState(""),
    [expanded, setExpanded] = useState<string[]>([]),
    [pinned, setPinned] = useState(false);
  const project = catalog.projects.find((p) => p.id === value.projectId),
    task = catalog.tasks.find((t) => t.id === value.taskId);
  const choose = (projectId: string | null, taskId: string | null = null) => {
    onChange({ projectId, taskId });
    setOpen(false);
    setQ("");
  };
  const groups = [
    { id: null, name: "NO CLIENT" },
    ...catalog.clients.filter(
      (c) =>
        !c.archived ||
        catalog.projects.some((p) => p.clientId === c.id && !p.archived),
    ),
  ];
  return (
    <Popup
      label="Choose project or task"
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button
          type="button"
          className="project-trigger"
          style={project ? { color: project.color } : undefined}
        >
          <Folder size={15} />
          <span>
            {task
              ? `${project?.name} / ${task.name}`
              : (project?.name ?? "Project or task")}
          </span>
        </button>
      }
    >
      <div className="project-picker">
        <div className="picker-search">
          <Search size={16} />
          <input
            autoFocus
            aria-label="Search by project, task, or client"
            placeholder="Search by project, task, or client"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button
            type="button"
            aria-label="Show pinned projects only"
            aria-pressed={pinned}
            className={pinned ? "icon-button selected" : "icon-button"}
            onClick={() => setPinned(!pinned)}
          >
            <Pin size={16} />
          </button>
        </div>
        <div className="picker-items">
          <button
            type="button"
            className={"picker-row " + (!value.projectId ? "selected" : "")}
            onClick={() => choose(null)}
          >
            <Folder size={16} />
            <span>No project</span>
            {!value.projectId && <Check size={14} />}
          </button>
          {groups.map((g) => {
            const ps = catalog.projects.filter(
              (p) =>
                !p.archived &&
                p.clientId === g.id &&
                (!pinned || p.pinned) &&
                (
                  p.name +
                  " " +
                  g.name +
                  " " +
                  catalog.tasks
                    .filter((t) => t.projectId === p.id && !t.archived)
                    .map((t) => t.name)
                    .join(" ")
                )
                  .toLowerCase()
                  .includes(q.toLowerCase()),
            );
            return (
              ps.length > 0 && (
                <section key={g.id ?? "none"}>
                  <div className="client-label">{g.name}</div>
                  {ps.map((p) => {
                    const ts = catalog.tasks.filter(
                      (t) =>
                        t.projectId === p.id && !t.archived && !t.completed,
                    );
                    const shown = expanded.includes(p.id) || !!q;
                    return (
                      <div key={p.id}>
                        <div className="project-row" style={{ color: p.color }}>
                          <button
                            type="button"
                            className="picker-row"
                            onClick={() => choose(p.id)}
                          >
                            <Folder size={17} />
                            <span>{p.name}</span>
                            {p.id === value.projectId && !value.taskId && (
                              <Check size={14} />
                            )}
                          </button>
                          {ts.length > 0 && (
                            <button
                              type="button"
                              className="task-expand"
                              aria-label={`${shown ? "Hide" : "Show"} tasks in ${p.name}`}
                              aria-expanded={shown}
                              onClick={() =>
                                setExpanded(
                                  shown
                                    ? expanded.filter((id) => id !== p.id)
                                    : [...expanded, p.id],
                                )
                              }
                            >
                              {ts.length} {ts.length === 1 ? "task" : "tasks"}
                              <ChevronDown size={12} />
                            </button>
                          )}
                          <button
                            type="button"
                            className={
                              "pin icon-button " + (p.pinned ? "pinned" : "")
                            }
                            aria-label={`${p.pinned ? "Unpin" : "Pin"} ${p.name}`}
                            onClick={() => onPin(p.id, !p.pinned)}
                          >
                            <Pin size={13} />
                          </button>
                        </div>
                        {shown &&
                          ts
                            .filter(
                              (t) =>
                                !q ||
                                (t.name + " " + p.name + " " + g.name)
                                  .toLowerCase()
                                  .includes(q.toLowerCase()),
                            )
                            .map((t) => (
                              <button
                                type="button"
                                key={t.id}
                                className={
                                  "picker-row nested " +
                                  (t.id === value.taskId ? "selected" : "")
                                }
                                onClick={() => choose(p.id, t.id)}
                              >
                                {t.name}
                                {t.id === value.taskId && <Check size={14} />}
                              </button>
                            ))}
                      </div>
                    );
                  })}
                </section>
              )
            );
          })}
          {catalog.projects.filter((p) => !p.archived).length === 0 && (
            <p className="empty-inline">
              Create a project to organize your time.
            </p>
          )}
        </div>
        <footer>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onCreate("tasks");
            }}
          >
            <Plus size={15} />
            Create task
          </button>
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              onCreate("projects");
            }}
          >
            <Plus size={15} />
            Create project
          </button>
        </footer>
      </div>
    </Popup>
  );
}
export function TagPicker({
  catalog,
  ids,
  onChange,
  onCreate,
}: {
  catalog: Catalog;
  ids: string[];
  onChange: (ids: string[]) => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const [q, setQ] = useState(""),
    [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  return (
    <Popup
      label="Choose tags"
      trigger={
        <button type="button" className="project-trigger">
          <Hash size={16} />
          {ids.length
            ? `${ids.length} tag${ids.length === 1 ? "" : "s"}`
            : "Tags"}
        </button>
      }
    >
      <div className="tag-picker">
        <input
          autoFocus
          aria-label="Search tags"
          placeholder="Search tags"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        {catalog.tags
          .filter(
            (t) =>
              !t.archived && t.name.toLowerCase().includes(q.toLowerCase()),
          )
          .map((t) => (
            <label className="tag-row" key={t.id}>
              <input
                type="checkbox"
                checked={ids.includes(t.id)}
                onChange={() =>
                  onChange(
                    ids.includes(t.id)
                      ? ids.filter((id) => id !== t.id)
                      : [...ids, t.id],
                  )
                }
              />
              {t.name}
            </label>
          ))}
        {q.trim() &&
          !catalog.tags.some(
            (t) => t.name.toLowerCase() === q.trim().toLowerCase(),
          ) && (
            <button
              type="button"
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                setError("");
                try {
                  await onCreate(q.trim());
                  setQ("");
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setSaving(false);
                }
              }}
            >
              <Plus size={14} />
              Create “{q}”
            </button>
          )}
        {error && <p className="form-error">{error}</p>}
        {!catalog.tags.length && !q && (
          <p className="empty-inline">Type a name to create your first tag.</p>
        )}
      </div>
    </Popup>
  );
}
