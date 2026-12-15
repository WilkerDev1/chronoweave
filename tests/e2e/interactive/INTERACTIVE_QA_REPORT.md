# ChronoWeave: Interactive Full-Stack QA Report (Material 3 redesign)

| | |
|---|---|
| **Date** | 2026-12-15 |
| **Server** | `target/debug/tracker-server` (rebuilt with `cargo build -j 4 -p tracker-server`) on `127.0.0.1:14399`, with a fresh SQLite DB in `/tmp/cw-interactive-qa-<pid>/`. The CORS check starts a second throw-away server on `:14400`. |
| **Web** | The current source, with the fixes below, built to a temp dir outside the repo and served with `--web`. `apps/web/dist` was not touched. |
| **Browser** | `/usr/bin/chromium --headless=new`, driven over raw CDP: real mouse, key, `Input.insertText` and `DOM.setFileInputFiles` events. |
| **Harness** | [`run_interactive_qa.mjs`](./run_interactive_qa.mjs). No npm dependencies. `--timeout-scale N` (or `QA_TIMEOUT_SCALE`) multiplies every wait for slow machines. |
| **Before** | 2 PASS · 12 FAIL. The first step waited for `.server-box .sync-chip`, which the new login screen no longer has, so no account was ever created. |
| **After** | **255 PASS · 0 FAIL · 2 WARN** in about 50 s, on two consecutive runs (`--timeout-scale 1.5`). Against the old `apps/web/dist` the same harness reports 1–2 FAIL: the bugs below. |

```
node tests/e2e/interactive/run_interactive_qa.mjs --web /tmp/<build> --timeout-scale 1.5
```

## Flows

| # | Flow | What it drives |
|---|---|---|
| 00 | cors-native-origins | A second server started with `CHRONOWEAVE_PUBLIC_URL`: preflight, GET and POST from `http://tauri.localhost`; `tauri://localhost`, `https://tauri.localhost` and the public origin are allowed; a foreign origin gets no `Access-Control-Allow-Origin`. |
| 01 | auth | Server probe (`.server-box[data-status]`), validation, register (the request carries the browser timezone), reload persistence, logout from the avatar menu («Salir»), wrong password, login. |
| 02 | catalog | Client and tag through «Nuevo …» sheets, project (swatch + client), inline task, pinned quick activity with the nested assign sheet. |
| 03 | timers | Inline quick-start, Favoritos tile, two concurrent timers, rail badge, pause/resume/stop, undo, «Hoy» list. |
| 04 | register-manual-dial | **New.** Registro modality: one entry through **Manual** fields and one through the **circular dial** (PageUp / Shift+↑ on both handles plus a real pointer drag of «Fin»). The dial values are cross-checked through Manual, and both entries are verified to be stored with exactly the times shown. |
| 05 | calendar | Four modes, editor create (Manual interval), Markdown preview, PNG upload, drag / resize / keyboard move. |
| 06 | journal | «Todo» scope, the project picker sheet, **Entradas / Archivos tabs** (selection and arrow keys), the task filter in the «Filtros» sheet + Limpiar, the file viewer and download. |
| 07 | goals | Weekly project goal (Manual fields) with ring, pacing and streaks. **New:** a second goal set only through the **goal dial** (Home → 0, quarter-turn drag = 2 h 30, PageUp, Shift+↑), checked in the POST body, on the server and when the goal is reopened. |
| 08 | reports | **Filter drawer** (the draft is not applied until «Aplicar»), focus threshold 60 / 25, a project chip filter, server analytics parity, charts, heatmap table, drill-down, and CSV / JSON from the export menu. |
| 09 | wear-pair | Real 6-digit code, countdown, a fresh code on reopen, exchange, single use. |
| 10 | sheet-dirty-guard | **New.** A clean sheet closes on Escape and on a backdrop press. A dirty sheet stays open and shows the guard instead. «Seguir editando» keeps the draft, and «Descartar cambios» closes it without a POST. In the entry editor, a guarded discard also removes the `cw.drafts.v1` note draft. |
| 11 | settings-trash-backup | Theme cycle from the account menu, dark persists after reload, delete with undo snackbar, Papelera restore, backup export. |
| 12 | logout-clears-focus | **New.** Start a timer with a 25 min focus block, log out, then log straight back in. The intention must be gone from storage and from the card, and the app must still boot after the last focus block ends. |
| 13 | mobile | **«Más» sheet** at 300 px (overflow contents, navigation, `data-current`, `aria-current`, Escape). At 390 px: composer sheet from the FAB, the bottom bar per route, the live dock (pause and open), and the Settings sheet fits. |
| 14 | hygiene | Outbox empty, sync status `synced`. |

## Checks whose meaning changed

- **Server probe**: `.sync-chip` became `.server-box[data-status]` plus its status text. Same intent: «Conectado» against the same origin.
- **Live strip → live dock** (`.live-dock`). The visibility, above-the-bar, pause and open-Deck checks are kept.
- **«Generar otro código»** no longer exists. «Regenerar» appears only after the code expires or fails, which is logged as INFO. A fresh code is now obtained by reopening the dialog, and it is still exchanged, checked for single use and checked against the previous code.
- **Theme toggle** moved from the top bar into the avatar menu. **Logout** is «Salir» in the same menu.
- **Bitácora task filter** moved into the «Filtros» sheet. The check is now unconditional (it used to run only if a select existed). New: Limpiar restores the list.
- **Bottom-bar current tab**: a destination that lives inside «Más» marks the «Más» button `data-current` instead of `aria-current`.
- **Crash branches** for timer start, attachment upload and project journal no longer inject fetch shims. A crash is reported as FAIL and that flow stops. The attachment check is stronger: it now requires the editor *and* the unsaved description and notes to survive the upload.

## App bugs found and fixed (`apps/web/src`)

1. **P0: white screen on every reload after a focus block ends.** `storage.setUi(key, null)` stored a literal `null` and `getUi` returned it instead of the fallback. `focus.ts` then ran `Object.keys(null)` at module load, before React mounted, so the app crashed on every boot until site data was cleared.
   - Repro: start a timer with «25m» → stop it (or log out) → reload.
   - Fix: [`storage.ts:120-133`](../../../apps/web/src/lib/storage.ts). `getUi` treats a stored `null` as missing, and `setUi(…, null)` deletes the key.
2. **Focus block survived sign-out.** Intentions were dropped by a 1 s polling watcher, so they were still stored on the auth screen. Logging straight back in brought the old «Enfoque 25 min» back onto the still-running timer.
   - Fix: a synchronous `onSignOut` hook ([`store.ts:569-596`](../../../apps/web/src/lib/store.ts)), used by [`focus.ts:112-115`](../../../apps/web/src/features/deck/focus.ts).

## Open (WARN, not fixed)

- **Planned blocks never appear in the project Bitácora.** `include_planned` defaults to false (`crates/tracker-storage/src/entries.rs:538`) and `api.projects.journal()` never sends it (`apps/web/src/lib/api.ts:472`), so the «Planificado» pill can't show in project view. This is a product decision.
- **Mobile calendar tap targets**: entries under 24 px render as 4–8 px slivers. This is by design: they get a 48 px agenda row next to the grid. The soft check flags the slivers themselves.
