# ChronoWeave — Interactive Full-Stack QA Report

| | |
|---|---|
| **Date** | 2026-12-15 |
| **Server** | `target/debug/tracker-server` (built 2026-12-15 11:57 -04) on `127.0.0.1:14399`, fresh SQLite DB in `/tmp/cw-interactive-qa-<pid>/` |
| **Web** | `apps/web/dist` (bundle `assets/index-DnicEY7w.js`, built 12:01 -04), served by the Rust server (`TRACKER_WEB_DIR`) |
| **Browser** | `/usr/bin/chromium --headless=new`, driven over raw CDP: real mouse, key, `Input.insertText` and `DOM.setFileInputFiles` events |
| **Harness** | [`run_interactive_qa.mjs`](./run_interactive_qa.mjs), zero npm deps |
| **Result (final run)** | **174 PASS · 9 FAIL · 5 WARN** in 46 s. All 10 flows ran to the end. |

> **Important:** two **P0 crashes** (white screen) and four **High** contract mismatches were found.
> After each crash the harness records a FAIL. It then injects a **test-only fetch/XHR shim** that adapts the server's real response shape to what the client expects, so the later flows can still be tested. Every shim is logged as `WORKAROUND ACTIVE` in `results.json`. **Without the shims, a real user is blocked at the first timer start.**

---

## 1. Findings by severity

### P0-1: Starting any timer white-screens the app, and the blank screen survives a reload
- **Repro:** log in → Temporizadores → type "QA Timer Uno" → **Iniciar** (or tap a Quick Activity tile).
- **Real exchange:**
  ```
  POST /api/v1/timers/start  {"description":"QA Timer Uno","project_id":"…","tag_ids":[],"exclusive":false}
  → 201 {"started":{…TimeEntry…},"stopped":[]}
  ```
- **Mismatch:** the server returns `StartTimerResponse { started, stopped }` (`crates/tracker-core/src/api.rs:236`, `crates/tracker-server/src/routes/entries.rs:41`). The client expects a bare `TimeEntry`: `api.startTimer` is typed `request<TimeEntry>` in `apps/web/src/lib/api.ts:325`, and `startTimer()` calls `commit: (e) => upsertEntry(e, tempId)` in `apps/web/src/lib/store.ts:543-590`. The `{started,stopped}` object lands in `state.timers` with no `id`, `segments` or `start_time`.
- **Effect:** `TypeError: Cannot read properties of undefined (reading 'length')` in `segmentIntervals`/`entryEnd` (`apps/web/src/lib/timer.ts`) unmounts the whole React tree, leaving a blank page.
- **Survives reload:** `persist()` writes the malformed timer into `localStorage['cw.cache.v1']`. The harness saw `timers: ["started,stopped"]`. The next boot hydrates from the cache and crashes again (`reading 'localeCompare'`). Only clearing site data recovers the app.
- **Local-only mode is not affected:** `localBackend` returns a bare entry, so this only breaks real server use.
- **Fix:** unwrap in `api.startTimer` (`.then(d => d.started ?? d)`) and apply `stopped[]` with `upsertEntry` instead of calling `refreshAll()`. Also validate entries before they go into the cache.

### P0-2: Uploading an attachment crashes the editor, and the Bitácora becomes unopenable
- **Repro:** open an entry → **Adjuntar archivo** → pick any file → the upload succeeds (201) → the page goes blank.
- **Real exchange:**
  ```
  POST /api/v1/entries/:id/attachments (multipart file=qa-attachment.png)
  → 201 {"id":"…","entry_id":"…","name":"qa-attachment.png","mime_type":"image/png","size":…,"sha256":"…","created_at":"…","deleted_at":null}
  ```
- **Mismatch:** the server field is `name` (`crates/tracker-core/src/attachments.rs:20-23`). The client's `AttachmentMeta` requires `filename` (`apps/web/src/lib/types.ts:102-110`).
- **Effect:** `Thumb` runs `att.filename.split('.')` (`apps/web/src/features/journal/Attachments.tsx`, `Thumb`), which throws `TypeError: Cannot read properties of undefined (reading 'split')`. Any unsaved description edit is lost. The notes survive only as a local draft in `cw.drafts.v1`.
- **Spread:** after a reload the Calendar still renders, but **opening Bitácora white-screens immediately**. The default "Todo" view renders an `AttachmentStrip` for every entry with an attachment. File names would also be blank in `FilesGrid`, `att-name` and the viewer title.
- **Fix:** rename the field on one side, or map `name → filename` in `api.ts`. Make `Thumb` null-safe.

### High-1: The project Bitácora is always empty, so the "Archivos" tab and viewer can't be reached
- `GET /api/v1/projects/:id/journal` → **200** `{project, timezone, total_seconds, entry_count, attachment_count, first_entry_at, last_entry_at, days:[{date,total_seconds,entries:[…]}]}` (`crates/tracker-core/src/api.rs:328`).
- The client reads top-level `entries` and `attachments` only (`apps/web/src/lib/api.ts:300-305`, `asList(data,'entries')`). The UI shows **"Nada que mostrar"** and **Archivos 0**, even though the server returned 3 entries and 1 attachment.
- **Fix:** flatten `days[].entries` in `projects.journal()`, and collect attachments from those entries.
- Related (Low): the server's `JournalQuery.include_planned` defaults to `false` and the client never sends it. Planned blocks never appear in the project journal, so the "Planificado" pill in `Journal.tsx` can't show there.

### High-2: "Deshacer" after stopping a timer always fails with 409
- **Real exchange:**
  ```
  POST /api/v1/timers/:id/stop   → 200
  POST /api/v1/timers/:id/resume → 409 {"error":{"code":"invalid_state","message":"cannot resume a completed timer"}}
  ```
- The snackbar says *"Deshacer detener: cannot resume a completed timer"* and the timer stays stopped. The failed promise is never caught, so the page also reports an `ApiError: cannot resume a completed timer`.
- **Client:** `stopTimer()` sends the undo as `POST /timers/:id/resume` (`apps/web/src/lib/store.ts:606-625`).
- **Server:** `resume_timer` → `TimeEntry::resume` rejects completed entries (`crates/tracker-storage/src/entries.rs:279`).
- **Fix:** add a server "reopen" transition (completed → paused or running, removing the last `ended_at`), or drop the undo action for stop. Either way, catch the rejection.

### High-3: The report endpoints reject the client's query format (400), and the CSV export silently falls back
- Real exchange:
  ```
  GET /api/v1/reports/export.csv?from=2026-12-14T00:00:00.000Z&to=2026-12-21T00:00:00.000Z&tz=UTC
  → 400 {"error":{"code":"bad_request","message":"Failed to deserialize query string: from: trailing input"}}
  ```
- **Server:** `ReportQuery { from: NaiveDate, to: NaiveDate, min_productive_seconds, deep_work_threshold_seconds }` (`crates/tracker-core/src/api.rs:377`). It takes no `tz` and no `focus_threshold_mins`.
- **Client:** sends ISO datetimes plus `tz` and `focus_threshold_mins` (`apps/web/src/lib/api.ts:364-367`). The same applies to `/reports/analytics`.
- **Effect:** `Reports.tsx exportCsv()` swallows the error and builds the CSV in the browser, so a file still downloads. The server CSV export (`GET /reports/export.csv?from=YYYY-MM-DD` returns 200 when called correctly) is never used, and the browser logs a 400 on every CSV click.
- Cross-check, with correct params: server `total_logged_seconds = 7210` matches the client KPI "2 h". Server `focus.deep_work_count = 1` at 3600 s matches the client "1 sesión de 60 min". The two calculations agree.

### High-4: New web signups get timezone `UTC`, not the browser's
- `POST /api/v1/auth/register` sends `{email,password,display_name}` (`apps/web/src/lib/api.ts:278`). `RegisterRequest` accepts an optional `timezone` (`crates/tracker-core/src/api.rs:16-23`), but the client never sends it, so the seed stores `UTC`.
- **Evidence:** browser timezone `America/Santo_Domingo` (-04); `settings.timezone = UTC`. The calendar, the "now" line, the editor's datetime inputs, goal periods and reports are all shifted 4 h from the user's clock. The `04-calendar.png` screenshot shows the now-line at 16:45 when local time is about 12:45.
- **Fix:** send `browserTimeZone()` in `register` (and on first Google login).

### Medium-1: Reportes overflows horizontally on a 390 px phone
- The layout width becomes **672 px** on a 390 px device. The overflowing elements are `.chart` (the stacked-bars SVG), `.section-title` and `.legend`.
- **Root cause:** `useWidth()` in `apps/web/src/features/reports/Charts.tsx:8-19` starts at **640 px**. The SVG renders 640 px wide inside `.report-block { display:grid }` (`apps/web/src/styles/app.css:584`). Its `auto` track grows to the SVG's intrinsic width, so the ResizeObserver keeps measuring 640 px and never shrinks it. 640 + 2 × 16 px card padding = 672.
- **Fix:** `grid-template-columns: minmax(0,1fr)` on `.report-block`, or start `useWidth` at 0, or give the SVG `width="100%"` with a `viewBox`.
- Every other route (Temporizadores, Calendario, Bitácora, Objetivos) measured `scrollWidth == 390`.

### Medium-2: No React error boundary
- Every crash above blanks the **entire** app (rail, top bar, sync chip) with no message and no recovery path. There is no `ErrorBoundary` or `componentDidCatch` anywhere in `apps/web/src`.
- **Fix:** add a boundary around `<Shell>` routes, and around the editor sheet, with a "Recargar / limpiar caché local" action.

### Low and UX rough edges
1. **Tiny calendar blocks:** timer entries a few seconds long render as **3–4 px tall** blocks (`Math.max(3, …)` in `WeekGrid.tsx:287`). On mobile they are effectively untappable (92×4 px and 45×4 px). Consider a minimum hit area of about 20–24 px, or merging micro-entries.
2. **Wear OS codes:** "Generar otro código" issues a new code, but **the previous code still exchanges successfully** (200) until it expires. That leaves several live pairing codes per user. Consider revoking the old code when generating a new one.
3. **English default in a Spanish UI:** the seeded workspace name is `"My workspace"` (`crates/tracker-core/src/models.rs:1004`) and shows in the top bar.
4. **Settings sheet not centred on 390 px:** measured `left 0, right 358, width 358`, so there is a 32 px gap on the right only.
5. **Not covered:** the "Detener los demás al iniciar" (exclusive start) chip and backup *import* were not exercised.

---

## 2. What passed

| Flow | Result |
|---|---|
| **1. Auth** | Empty-form validation shows 3 inline errors. Register → **201** → shell loads, avatar "AQ". Reload keeps the session (`/auth/me` 200). Logout → **204**. Wrong password → **401** with inline *"Correo o contraseña incorrectos."* Correct login → **200**. The server probe chip shows *Conectado*. |
| **2. Catalog** | Client, project (swatch **Océano `#165879`**, hue 200°, not violet, linked to the client), task, tag: all **201** and persisted. The Quick Activity, created via the nested Assign sheet (project + task + tag), Bosque swatch and `code` icon, persists with **`pinned_to_wear: true`**, and the list's Wear switch shows ON. `/wear/snapshot` exposes it. |
| **3. Timers** *(after P0-1 shim)* | Quick-Start timer and Quick-Activity timer run **at the same time**: 2 running cards, rail badge "2", "Tiempo único vs Suma" totals, `GET /timers` = 2, and **both survive a reload**. Pausing timer 1 (200) freezes its clock while timer 2 keeps ticking. Resume (200) gives the entry 2 segments on the server. Stop (200) shows the snackbar, then Undo fails (High-2). Stopping the rest leaves 0 active, and the "Hoy" list shows them. |
| **4. Calendar** *(after P0-2 shim)* | Semana, Plan y real, Lista and Hoja de horas all render. A **Planned** and a **Logged** block created through the editor persist with exact kind, start and end. Split mode puts each in the correct lane, and the timesheet shows "Planificado (no suma)". Clicking a block opens the editor. Description and Markdown notes (bold, link, list, heading, code) preview correctly. The **real PNG upload** returns 201 and its thumbnail decodes (24 px). Save → PATCH **200**. After a reload, description, notes and attachment persist (UI and server). **Pointer drag** → PATCH **200**, exactly +60 min, duration kept, editor not opened. **Bottom-edge resize** → PATCH **200**, end +30 min (handle is 8 px). **Keyboard** Space/↓↓/Enter → PATCH 200, +30 min, `aria-grabbed`, aria-live announcement. **Shift+↓** → end +15 min. **Escape** cancels with no PATCH. **No 400, 409 or 422 on any PATCH.** |
| **5. Bitácora** | The "Todo" view lists the entry with rendered Markdown and the attachment *(after P0-2 shim)*. Project filter → `GET /projects/:id/journal` 200, but the list is empty (High-1). After the journal shim: notes, tag pill, read-only attachments, the task filter, **Archivos** badge "1", the file card linked to its entry, the **viewer showing the PNG**, and **Descargar** all work. |
| **6. Goals** | Weekly 3 h goal scoped to the project → **201**. API: `actual 7210 s` equals the logged project time summed independently; `ratio 0.668`; `pacing ahead`; `expected 2592 s`. UI: ring "67%" with arc length 0.668, "2 h / 3 h · Faltan 1 h", pill **Adelantado**, streaks 0/0, and the scope label names the project. All match the API. |
| **7. Reports** | Range presets and deep-focus thresholds (60/25 min) switch correctly. 5 KPI cards. Deep focus @60 = "1 sesión". Plan vs real = 0 % (correct: the moved blocks don't overlap). 7 stacked-bar columns. **168-cell heatmap** with 4 lit cells. The accessible **table toggle** gives 7 × 24. Project → task drill-down works with `aria-expanded`. CSV and JSON files download, but CSV comes from the client fallback (High-3). |
| **8. Wear OS pairing** | The dialog calls `POST /auth/wear-pair/create` (**201**) and shows the real code as `NNN NNN`, matching the API, with a spelled-out `aria-label`. The countdown ticks (5:14 → 4:57). "Generar otro código" fetches a fresh one. **The code exchanges for watch tokens** (`/auth/wear-pair/exchange` 200) and is **single-use** (reuse → 401). |
| **9. Settings** | The theme cycle goes Sistema → Claro → Oscuro, the body background really changes, `PUT /settings` returns 200 each time, and **dark persists after a reload** (server `theme_mode=dark`). Deleting an entry (DELETE 200) shows "Eliminado … Deshacer" and the entry disappears. Ajustes → Papelera (`GET /trash` 200) → **Restaurar** (POST restore 200, `deleted_at` null on the server, row leaves the list). **Backup export** (`GET /backup` 200) downloads a JSON with `time_entries` and the catalog and **no credentials**. |
| **10. Mobile 390×844** | The bottom bar replaces the rail, and every tab gets `aria-current`. The **live-timer strip** shows on every non-Deck route, above the bar with no overlap. Tapping its **Pausar** works (200), and tapping the strip opens the Deck. No overflow except Reportes (Medium-1). Tap targets are ≥ 40 px except the micro calendar blocks. The Settings sheet fits the width. |
| **Hygiene** | The outbox is empty at the end and the sync chip reads *Sincronizado*. |

---

## 3. HTTP ≥ 400 seen (final run)

| Flow | Request | Status | Response | Verdict |
|---|---|---|---|---|
| auth | `POST /auth/login` `{"email":"qa+…","password":"definitely-wrong"}` | 401 | `{"error":{"code":"unauthorized","message":"invalid email or password"}}` | expected (negative test) |
| timers | `POST /timers/:id/resume` (undo stop) | **409** | `{"error":{"code":"invalid_state","message":"cannot resume a completed timer"}}` | **bug: High-2** |
| reports | `GET /reports/export.csv?from=2026-12-14T00:00:00.000Z&to=…&tz=UTC` | **400** | `{"error":{"code":"bad_request","message":"Failed to deserialize query string: from: trailing input"}}` | **bug: High-3** |

The P0 crashes do not show up here: those requests return 2xx and the client then misreads the body.

## 4. Console errors and page exceptions (final run)
- `TypeError: Cannot read properties of undefined (reading 'length')`, twice, plus `(reading 'localeCompare')` after the reload: **P0-1**.
- `ApiError: cannot resume a completed timer`, an uncaught rejection: **High-2**.
- `TypeError: Cannot read properties of undefined (reading 'split')`, twice (editor, then Bitácora): **P0-2**.
- Network log lines for the 401, 409 and 400 above.
- No other console errors across the 10 flows, both themes and the mobile run.

---

## 5. How to run

```bash
cargo build -p tracker-server && (cd apps/web && npm run build)   # if not built yet
node tests/e2e/interactive/run_interactive_qa.mjs \
  [--port 14399] [--out /tmp/cw-qa-out] [--chromium /usr/bin/chromium] [--keep-db]
```

- **Outputs:** `<out>/results.json` holds every check, every HTTP ≥ 400 with request and response bodies, the console errors and the API call log. `<out>/*.png` holds one screenshot per flow plus `mobile-*.png`. `<out>/downloads/` holds the real CSV, JSON, backup and attachment files.
- **Cleanup:** the server is always killed (SIGTERM, then SIGKILL), and `/tmp/cw-interactive-qa-<pid>/` and the Chromium profile are removed. Pass `--keep-db` to keep the DB.
- **Exit code:** `1` if any FAIL.
- **Workaround shims** activate **only when a crash or mismatch is detected**, so once the bugs are fixed the same harness runs unchanged and should report 0 FAIL for P0-1, P0-2 and High-1.
