import { useState } from "react";
import type { Catalog } from "../../../shared/contracts";
import { Modal } from "../../components/ui/Overlay";
export type CatalogKind = "clients" | "projects" | "tasks" | "tags";
export type CatalogDraft = {
  id?: string;
  name: string;
  clientId?: string | null;
  projectId?: string;
  color?: string;
  pinned?: boolean;
  billable?: boolean;
  archived?: boolean;
  completed?: boolean;
};
export function CatalogEditor({
  kind,
  catalog,
  initial,
  onSave,
  onClose,
}: {
  kind: CatalogKind;
  catalog: Catalog;
  initial?: CatalogDraft;
  onSave: (v: CatalogDraft) => Promise<void>;
  onClose: () => void;
}) {
  const [v, setV] = useState<CatalogDraft>(
      initial ?? {
        name: "",
        color: "#bf7000",
        clientId: null,
        projectId: catalog.projects.find((p) => !p.archived)?.id,
        pinned: false,
        billable: false,
      },
    ),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const singular = {
    clients: "client",
    projects: "project",
    tasks: "task",
    tags: "tag",
  }[kind];
  return (
    <Modal title={`${initial ? "Edit" : "New"} ${singular}`} onClose={onClose}>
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
          Name
          <input
            autoFocus
            required
            maxLength={300}
            value={v.name}
            onChange={(e) => setV({ ...v, name: e.target.value })}
          />
        </label>
        {kind === "projects" && (
          <>
            <label>
              Color
              <input
                aria-label="Project color"
                type="color"
                value={v.color}
                onChange={(e) => setV({ ...v, color: e.target.value })}
              />
            </label>
            <label>
              Client
              <select
                value={v.clientId ?? ""}
                onChange={(e) =>
                  setV({ ...v, clientId: e.target.value || null })
                }
              >
                <option value="">No client</option>
                {catalog.clients
                  .filter((c) => !c.archived || c.id === v.clientId)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </select>
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={v.billable ?? false}
                onChange={(e) => setV({ ...v, billable: e.target.checked })}
              />
              Billable by default
            </label>
            <label className="check-label">
              <input
                type="checkbox"
                checked={v.pinned ?? false}
                onChange={(e) => setV({ ...v, pinned: e.target.checked })}
              />
              Pin to favorites
            </label>
          </>
        )}
        {kind === "tasks" && (
          <>
            <label>
              Project
              <select
                required
                value={v.projectId ?? ""}
                disabled={!!initial}
                onChange={(e) => setV({ ...v, projectId: e.target.value })}
              >
                <option value="">Choose project</option>
                {catalog.projects
                  .filter((p) => !p.archived || p.id === v.projectId)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
              </select>
            </label>
            {!catalog.projects.some((p) => !p.archived) && (
              <p>Create a project before adding a task.</p>
            )}
            <label className="check-label">
              <input
                type="checkbox"
                checked={v.completed ?? false}
                onChange={(e) => setV({ ...v, completed: e.target.checked })}
              />
              Completed
            </label>
          </>
        )}
        {initial && (
          <label className="check-label">
            <input
              type="checkbox"
              checked={v.archived ?? false}
              onChange={(e) => setV({ ...v, archived: e.target.checked })}
            />
            Archived (history is preserved)
          </label>
        )}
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
            {busy ? "Saving…" : initial ? "Save changes" : `Create ${singular}`}
          </button>
        </footer>
      </form>
    </Modal>
  );
}
