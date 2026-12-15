# ChronoWeave · Operate

Personal time tracking, software. The primary action starts an activity while the other clocks remain visible. The first screen answers “What is running?” and “What can I start?” Keep the same entry identity across the deck, calendar, Bitácora, goals and reports. A stopped entry opens in place for correction.

## Implementation contract

Import [m3-expressive.css](apps/web/src/styles/m3-expressive.css) once. Apply `cw-app` to body and set `data-theme="light"` or `"dark"` on html before paint. In System mode resolve prefers-color-scheme at startup and listen for changes. Light is the fallback. Pass the same resolved theme to [tokens.ts](apps/web/src/styles/tokens.ts) for canvas, React and calendarBlock. Repaint charts on theme change. Use [Wear rules](apps/wear-os/DESIGN_WEAR.md) on watches.

These are ChronoWeave's M3 Expressive roles. Copper marks an immediate action, mineral sage a selection or achievement, ochre a pause or lag. Red belongs to failures and irreversible removal. Keep project identity in a separate stripe or glyph. Persist its swatch key across themes. Pair hue with name and symbol.

### Color ledger

Prefix each role with `--cw-`. TypeScript uses camelCase and separates projectSwatches from colors.

| Role | Parchment | Obsidian |
|---|---|---|
| primary | #943B20 | #FFAF91 |
| on-primary | #FFFFFF | #552009 |
| primary-container | #FFDBCD | #763015 |
| on-primary-container | #491804 | #FFDCCC |
| secondary | #315F4B | #A5D3B7 |
| on-secondary | #FFFFFF | #0D3727 |
| secondary-container | #CDEBD7 | #254D3B |
| on-secondary-container | #123727 | #D0EFDA |
| tertiary | #765000 | #F7C464 |
| on-tertiary | #FFFFFF | #412B00 |
| tertiary-container | #FFE1A2 | #594000 |
| on-tertiary-container | #402A00 | #FFE4AC |
| error | #A32623 | #FFB4AB |
| on-error | #FFFFFF | #690005 |
| error-container | #FFDAD6 | #850C12 |
| on-error-container | #570004 | #FFDAD6 |
| surface | #FFF8F2 | #171411 |
| on-surface | #241C17 | #F5EAE1 |
| on-surface-variant | #574941 | #D4C3B8 |
| surface-dim | #E4D8CE | #171411 |
| surface-bright | #FFF8F2 | #403833 |
| surface-container-lowest | #FFFFFF | #100E0C |
| surface-container-low | #FBF2E9 | #201C19 |
| surface-container | #F5ECE2 | #26211D |
| surface-container-high | #EFE5DB | #302A25 |
| surface-container-highest | #E9DED4 | #3B342E |
| outline | #796A60 | #AC9B90 |
| outline-variant | #D5C5B9 | #574B43 |
| inverse-surface | #372F29 | #F0E6DE |
| inverse-on-surface | #FBF2E9 | #372F29 |
| inverse-primary | #FFAF91 | #943B20 |
| surface-tint | #943B20 | #FFAF91 |
| background | #FFF8F2 | #171411 |
| on-background | #241C17 | #F5EAE1 |
| surface-variant | #E9DED4 | #3B342E |
| shadow | #000000 | #000000 |
| scrim | #000000 | #000000 |
| focus | #773017 | #FFC5AA |
| primary-fixed | #FFDBCD | #FFDBCD |
| primary-fixed-dim | #FFAF91 | #FFAF91 |
| on-primary-fixed | #391000 | #391000 |
| on-primary-fixed-variant | #762909 | #762909 |
| secondary-fixed | #CDEBD7 | #CDEBD7 |
| secondary-fixed-dim | #A5D3B7 | #A5D3B7 |
| on-secondary-fixed | #062116 | #062116 |
| on-secondary-fixed-variant | #204634 | #204634 |
| tertiary-fixed | #FFE1A2 | #FFE1A2 |
| tertiary-fixed-dim | #F7C464 | #F7C464 |
| on-tertiary-fixed | #271900 | #271900 |
| on-tertiary-fixed-variant | #563800 | #563800 |
| project-copper | #943B20 | #FFAF91 |
| project-forest | #315F4B | #A5D3B7 |
| project-ocean | #165879 | #92CDF1 |
| project-ochre | #765000 | #F7C464 |
| project-brick | #972E3F | #FFA8B0 |
| project-teal | #006462 | #7AD8CC |
| project-olive | #535D1C | #CAD882 |
| project-slate | #405869 | #B7CCDB |

Use matching on-colors for text and icons. Fixed pairs stay constant across themes. Put project inks on surface, or surface text on solid project ink. Draw charts on surface with labeled marks, shape keys and surface separators. Use outline for interactive boundaries, outline-variant only for decorative rules. The canvas is surface, recessed inputs use lowest, groups low, navigation container, sheets high and drag previews highest. Inverse surface is for transient Undo messages. Never stack translucent tints to simulate elevation.

## Type and rhythm

Supply locally licensed variable Fraunces (display and journal date), Source Sans 3 (headlines through labels) and IBM Plex Mono 600 for clocks. Use swap loading and the bundled CSS fallback stacks until fonts are available. Enable optical sizing. Use sentence case and preserve Spanish accents. Body copy stays within 68ch. No forced line breaks in translated labels.

Use `font: var(--cw-type-headline-medium)` etc. Each cell below gives size / leading / weight at a 16px root. The CSS uses rem. Keep metrics in .cw-metric, time in .cw-timer with fixed digit widths. Reserve at least 8ch for hh:mm:ss and expand for 100+ hours. Never announce each tick.

| Family | Large | Medium | Small |
|---|---|---|---|
| Display | 57/64/740 | 45/52/720 | 36/44/720 |
| Headline | 32/40/700 | 28/36/700 | 24/32/680 |
| Title | 22/28/660 | 16/24/650 | 14/20/650 |
| Body | 16/24/430 | 14/20/430 | 12/16/450 |
| Label | 14/20/650 | 12/16/650 | 11/16/650 |

Use headline-medium for view titles, title-medium for rows, body-medium for tables and body-large for editing. Reserve label-small for redundant axis ticks. Use 4px steps, 8px gaps within controls, 12px between siblings, 16–20px inset and 24–32px between sections. Align inner and outer edges. Use 20–24px Material Symbols Rounded, filled when selected, and the official Google mark for sign-in.

## Shape and motion

Prefix radii with `--cw-shape-`. In px or Compose dp use none 0, xs 4, sm 8, md 12, lg 16, lg-plus 20, xl 28, xl-plus 32, xxl 48, full 9999. Use full for dots. A 48px action starts at xl (visually a pill), becomes lg while running and sm while paused or pressed. Release returns to the current state. This rounded rectangle is the web squircle approximation. Keep width and hit box stable. Use md chips, sm time blocks, lg-plus groups, xl dialogs, xl-plus expanded panels and xxl only on large standalone progress surfaces.

CSS `--cw-spatial-fast` etc. combine nominal duration and cubic-bezier. Compose uses `spring<Float>(dampingRatio = 0.8f, stiffness = 500f)` with the values below. Spring settling depends on distance and velocity. Interrupt from the current value.

| Token | ms | Bézier x1 y1 x2 y2 | Damping | Stiffness | Use |
|---|---:|---|---:|---:|---|
| spatial-fast | 200 | .2, .9, .3, 1.12 | 0.72 | 1200 | Press |
| spatial | 360 | .22, .8, .25, 1.08 | 0.8 | 500 | Radius and selection |
| spatial-slow | 500 | .25, .75, .25, 1.04 | 0.86 | 260 | Sheet travel |
| effect-fast | 120 | .2, 0, 0, 1 | 1 | 1800 | State ink |
| effect | 200 | .2, 0, 0, 1 | 1 | 800 | Opacity |
| effect-slow | 300 | .2, 0, 0, 1 | 1 | 400 | Large crossfade |

Spatial springs move geometry only. Effects never overshoot. Keep drag under the pointer and settle on drop. Under reduced motion snap to the final state, including charts and native transitions. Never animate clock digits, pulse forever or replay entrances on sync.

## Adaptive shell

| Available width | Structure |
|---|---|
| 0–599 | 16px gutters, one stack, safe-area bottom .cw-bar. Keep a collapsed active summary above it. Open detail in a bottom sheet. |
| 600–839 | 88px .cw-rail, 20px gutters, two quick-start columns, agenda or three visible days. Detail overlays. |
| 840–1199 | Rail, 24px gutters, seven-day scroll region, two or three activity columns. Detail overlays when the grid would shrink below 96px per day. |
| ≥1200 | Rail, 32px gutters, flexible workspace and optional 320px inspector. Keep a 16px gap. Collapse inspector first. |

Use the same widths in a resizable desktop window. Keep window drag regions clear of actions. Reserve scroll padding for sticky chrome. Only the time grid, tables and heatmap may scroll horizontally. Keep row labels sticky. Five destinations cover timers, calendar, journal, goals and reports. Account, sync and settings live in the header. Permit labels to wrap and move overflow destinations into More at large text sizes.

## Component contracts

- **Deck.** Pin the active count and one row per activity in stable start order. Each row has a project marker, name, elapsed time, state, Pause or Resume and a separate Stop. Use a steady dot plus Running, pause bars plus Paused. Stop commits elapsed intervals and offers Undo. A favorite starts immediately without interrupting others. If already active, focus its row. Guard against duplicate requests while preserving focus. Reconcile from timestamps on wake. Show overlapping activity totals separately from unique elapsed time.
- **Primitives.** Use .cw-card once per related group, linked only when it has one destination. Use .cw-button with data-state running or paused, data-tone tonal for secondary actions. .cw-chip filters expose aria-pressed and a checkmark. .cw-segments takes direct button children with aria-pressed for independent choices or aria-selected and tab semantics for panels. Arrow keys move between tabs, Home/End jump, Enter activates. Direct navigation anchors expose aria-current="page".
- **Calendar.** Week, Split, List and Timesheet preserve date, selection and filters. Split pairs planned and logged lanes per day. Planned blocks use a dashed outline and calendar glyph, logged blocks a solid fill and check. Default 64px per hour, snap to 15 minutes, offer exact minute inputs. Group connected overlaps per lane, sort by start then longest first, reuse the first free column and divide by peak concurrency. Touching endpoints share a column. Render short events at true duration with an adjacent accessible agenda action. Drag body to move, ends to resize. Enter opens edit, Space grabs, arrows change time or day, Shift+Up/Down changes end, Enter commits and Escape restores. Announce resulting interval. Preserve real instants through midnight and daylight changes, mark skipped or repeated hours. Timesheet totals exclude plans.
- **Bitácora.** Group entries by local day, newest first, with time, project, task and edited status. Open the same note from a block or project timeline. Preserve drafts across navigation. Offer plain text and sanitized Markdown preview. Use a compact attachment strip with image thumbnails, PDF first page or file-type icon. Put filename, size, progress, retry and remove beside the preview. Open full viewer with download and keyboard dismissal. Clearly label project-only attachments. Confirm permanent deletion.
- **Objetivos temporales.** Choose daily, weekly or monthly period and optional project or tag scope. Show elapsed / target and remaining alongside a radial detail meter or 8px list track. Cap fill at 100%, keep overtime in text. For a positive target, Met takes precedence at 100%, otherwise compare logged fraction with elapsed fraction of the local period. Above +5 percentage points is Ahead, below −5 is Behind, otherwise On track. Pair each with an icon. Streak counts consecutive met periods, keeping the current unfinished period open. Label the period boundary and zone.
- **Reports.** Pin range, zone and filters. Show deep focus as uninterrupted logged intervals meeting a visible adjustable threshold (default 30 minutes). Merge overlapping qualifying intervals for elapsed totals. Heatmap uses seven weekday rows and 24 local-hour columns, five stepped intensities, distinct missing cells and a keyboard-accessible values table. Compare matched plan overlap against planned duration, union overlaps before division and show “No plan” for a zero denominator. Provide project → task drill-down and separate non-additive tag totals. Export filtered CSV or JSON with explicit zone, units and range. Exclude attachments and credentials.
- **Account and sync.** Offer Google and labeled email/password fields with autocomplete, reveal toggle and inline errors. Show self-hosted endpoint host, last successful sync, pending count and retry. Distinguish offline, syncing, conflict and synced in text. Keep local work visible after failure. Pair via a labeled native dialog.cw-sheet opened with showModal(), six digits grouped 3+3, expiry, regenerate and cancel. Preserve leading zeros. Never expose codes in logs. Announce success only after acknowledgement. Restore focus to the opener.

## Release checks

Use native buttons, visible labels and a skip link. Ensure 44×44px minimum targets, 48px preferred, 4.5:1 text and 3:1 meaningful boundaries. Preserve the 3px focus ring and 2px gap. Avoid clipping focus under sticky bars. Test keyboard-only operation, screen readers, both themes, forced colors, reduced motion, 200% zoom and 320/390/768/820/1024/1440px widths. Exercise empty, busy, offline, rejected, long-label and concurrent states. Use an honest empty state with one next action.

Keep one clear action per context. Exclude billing, rates, decorative dashboards, nested card walls, neon, gradients, glow, purple-family tints, auto-advancing content and invented activity data. Use real entries and direct verbs.
