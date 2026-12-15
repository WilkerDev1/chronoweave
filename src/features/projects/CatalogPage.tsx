import { useState } from "react";
import { Plus, Pencil, Archive, Pin, Check } from "lucide-react";
import type { Catalog } from "../../../shared/contracts";
import type { CatalogKind, CatalogDraft } from "./CatalogEditor";
export function CatalogPage({
  catalog,
  kind,
  onKind,
  onEdit,
  onToggle,
}: {
  catalog: Catalog;
  kind: CatalogKind;
  onKind: (kind: CatalogKind) => void;
  onEdit: (k: CatalogKind, v?: CatalogDraft) => void;
  onToggle: (k: CatalogKind, id: string, v: Record<string, unknown>) => void;
}) {
  const [q, setQ] = useState(""),
    [archived, setArchived] = useState(false);
  const items = catalog[kind].filter(
    (i) =>
      (archived || !i.archived) &&
      i.name.toLowerCase().includes(q.toLowerCase()),
  );
  return (
    <section className="catalog-page">
      <header className="page-heading">
        <div>
          <h1>{kind[0].toUpperCase() + kind.slice(1)}</h1>
          <p>Organize your activities. Archiving keeps your time history.</p>
        </div>
        <button className="primary" onClick={() => onEdit(kind)}>
          <Plus size={16} />
          Create {kind.slice(0, -1)}
        </button>
      </header>
      <div className="catalog-toolbar">
        <div className="view-tabs">
          {(["projects", "tasks", "clients", "tags"] as const).map((k) => (
            <button
              key={k}
              className={kind === k ? "selected" : ""}
              onClick={() => onKind(k)}
            >
              {k[0].toUpperCase() + k.slice(1)}
            </button>
          ))}
        </div>
        <input
          aria-label="Search catalog"
          placeholder="Search…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <label className="check-label">
          <input
            type="checkbox"
            checked={archived}
            onChange={(e) => setArchived(e.target.checked)}
          />
          Show archived
        </label>
      </div>
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Name</th>
              <th>
                {kind === "tasks"
                  ? "Project"
                  : kind === "projects"
                    ? "Client"
                    : "Status"}
              </th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => {
              const p =
                "clientId" in i
                  ? catalog.clients.find((c) => c.id === i.clientId)
                  : "projectId" in i
                    ? catalog.projects.find((p) => p.id === i.projectId)
                    : null;
              return (
                <tr key={i.id}>
                  <td>
                    <button
                      className="name-button"
                      onClick={() => onEdit(kind, i)}
                    >
                      {"color" in i && (
                        <span
                          className="color-dot"
                          style={{ background: String(i.color) }}
                        />
                      )}
                      {i.name}
                    </button>
                  </td>
                  <td>
                    {p?.name ??
                      (kind === "projects"
                        ? "No client"
                        : kind === "tasks"
                          ? "—"
                          : "Active")}
                  </td>
                  <td>
                    {i.archived
                      ? "Archived"
                      : "completed" in i && i.completed
                        ? "Completed"
                        : "Active"}
                  </td>
                  <td>
                    <div className="row-actions">
                      {"pinned" in i && (
                        <button
                          className={
                            "icon-button " + (i.pinned ? "selected" : "")
                          }
                          aria-label={`${i.pinned ? "Unpin" : "Pin"} ${i.name}`}
                          onClick={() =>
                            onToggle(kind, i.id, { pinned: !i.pinned })
                          }
                        >
                          <Pin size={15} />
                        </button>
                      )}
                      {"completed" in i && (
                        <button
                          className={
                            "icon-button " + (i.completed ? "selected" : "")
                          }
                          aria-label={`${i.completed ? "Reopen" : "Complete"} ${i.name}`}
                          onClick={() =>
                            onToggle(kind, i.id, { completed: !i.completed })
                          }
                        >
                          <Check size={15} />
                        </button>
                      )}
                      <button
                        className="icon-button"
                        aria-label={`Edit ${i.name}`}
                        onClick={() => onEdit(kind, i)}
                      >
                        <Pencil size={15} />
                      </button>
                      <button
                        className="icon-button"
                        aria-label={`${i.archived ? "Restore" : "Archive"} ${i.name}`}
                        onClick={() =>
                          onToggle(kind, i.id, { archived: !i.archived })
                        }
                      >
                        <Archive size={15} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {!items.length && (
        <div className="empty-state">
          <h2>{q ? "No matching results" : `No ${kind} yet`}</h2>
          <p>
            {q
              ? "Try another search."
              : `Create your first ${kind.slice(0, -1)} to organize your time.`}
          </p>
        </div>
      )}
    </section>
  );
}
