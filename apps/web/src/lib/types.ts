// Domain contracts mirrored from crates/tracker-core/src/models.rs.
// All instants are ISO-8601 UTC strings; local-time concerns live in time.ts.

export type Uuid = string
export type Iso = string

export type AuthProvider = 'email' | 'google' | 'both'

export interface User {
  id: Uuid
  email: string
  display_name: string
  avatar_url?: string | null
  auth_provider?: AuthProvider
  /** Server role. Only `true` mounts the Administración tab; the server authorises every call. */
  is_admin?: boolean
  /** A local password exists (false for Google-only accounts). */
  has_password?: boolean
  /** An administrator reset the password: prompt for a new one in Perfil y seguridad. */
  must_change_password?: boolean
  disabled_at?: Iso | null
  last_active_at?: Iso | null
  created_at?: Iso
  updated_at?: Iso
}

export interface AuthProviders {
  google_enabled: boolean
  email_enabled: boolean
  /** `false` when the server only admits invited accounts; undefined on older servers (treated as open). */
  registration_open?: boolean
  /**
   * Supabase Auth (GoTrue) project, when the server delegates sign-in to it: the web
   * talks to GoTrue directly and trades its token for a ChronoWeave session. Absent on
   * servers that only use the built-in accounts.
   */
  supabase?: SupabaseAuthConfig | null
}

/** Public Supabase settings from `/auth/providers` (the anon key is meant to be public). */
export interface SupabaseAuthConfig {
  url: string
  anon_key: string
  /** Google sign-in is enabled in the Supabase project. */
  google: boolean
}

// Account management ---------------------------------------------------------

export type DeviceKind = 'web' | 'desktop' | 'android' | 'wear' | 'unknown'

/** Device identity sent on login/register so the session list names each device. */
export interface DeviceInfo {
  device_name: string
  device_kind: DeviceKind
}

export interface AccountSession {
  id: Uuid
  device_name: string | null
  device_kind: DeviceKind
  created_at: Iso
  last_used_at?: Iso | null
  expires_at: Iso
  is_current: boolean
}

export interface PasswordChangeInput {
  current_password?: string
  new_password: string
  revoke_other_sessions?: boolean
}

export interface PasswordChangeResult {
  user: User
  revoked_sessions: number
}

export interface AdminOverview {
  registration_open: boolean
  total_users: number | null
  active_users: number | null
  disabled_users: number | null
  total_storage_bytes: number | null
}

export interface AdminUserSummary {
  id: Uuid
  email: string
  display_name: string
  auth_provider?: AuthProvider
  is_admin: boolean
  has_password: boolean
  must_change_password: boolean
  disabled_at?: Iso | null
  created_at: Iso
  last_active_at?: Iso | null
  entry_count: number
  attachment_count: number
  storage_bytes: number
  active_session_count: number
}

export interface AdminUserPatch {
  is_admin?: boolean
  disabled?: boolean
}

export interface AdminResetResult {
  user_id: Uuid
  temporary_password: string
  revoked_sessions: number
}

export interface AuthSession {
  access_token: string
  refresh_token: string
  user?: User
}

interface Synced {
  revision?: number
  updated_at: Iso
  deleted_at?: Iso | null
}

export interface Client extends Synced {
  id: Uuid
  user_id?: Uuid
  name: string
  archived: boolean
}

export interface Project extends Synced {
  id: Uuid
  user_id?: Uuid
  client_id?: Uuid | null
  name: string
  color: string
  icon?: string | null
  pinned: boolean
  archived: boolean
}

export interface Task extends Synced {
  id: Uuid
  user_id?: Uuid
  project_id: Uuid
  name: string
  completed: boolean
  archived: boolean
}

export interface Tag extends Synced {
  id: Uuid
  user_id?: Uuid
  name: string
  color?: string | null
  /** Material icon key (`bolt`) or a single emoji (`👩🏽‍💻`). PATCH: omit = keep, `null` = remove. */
  icon?: string | null
  archived: boolean
}

export interface QuickActivity extends Synced {
  id: Uuid
  user_id?: Uuid
  name: string
  description: string
  project_id?: Uuid | null
  task_id?: Uuid | null
  tag_ids: Uuid[]
  color: string
  icon?: string | null
  sort_order: number
  pinned_to_wear: boolean
  archived: boolean
}

export interface Catalog {
  clients: Client[]
  projects: Project[]
  tasks: Task[]
  tags: Tag[]
  quick_activities: QuickActivity[]
}

export type EntryKind = 'logged' | 'planned'
export type TimerState = 'running' | 'paused' | 'completed'

export interface TimerSegment {
  started_at: Iso
  ended_at: Iso | null
}

export interface AttachmentMeta {
  id: Uuid
  entry_id?: Uuid | null
  project_id?: Uuid | null
  /** Canonical file name (Rust `tracker-core::attachments::AttachmentMeta.name`). */
  name: string
  /** Legacy alias kept for older caches and the local-only backend. */
  filename?: string
  content_type?: string
  mime_type?: string
  size_bytes?: number
  size?: number
  sha256?: string
  created_at?: Iso
  deleted_at?: Iso | null
}

export interface TimeEntry {
  id: Uuid
  user_id?: Uuid
  description: string
  notes: string
  project_id?: Uuid | null
  task_id?: Uuid | null
  tag_ids: Uuid[]
  quick_activity_id?: Uuid | null
  kind: EntryKind
  state: TimerState
  segments: TimerSegment[]
  start_time: Iso
  end_time?: Iso | null
  revision?: number
  deleted_at?: Iso | null
  created_at: Iso
  updated_at: Iso
  attachments: AttachmentMeta[]
  /** Client-only marker: created or changed while offline, not yet acknowledged. */
  _pending?: boolean
}

export interface EntryFields {
  description?: string
  notes?: string
  project_id?: Uuid | null
  task_id?: Uuid | null
  tag_ids?: Uuid[]
  quick_activity_id?: Uuid | null
}

export interface StartTimerInput extends EntryFields {
  exclusive?: boolean
}

// Pomodoro ---------------------------------------------------------------------
// Mirrors `tracker-core::models::PomodoroSession`. State model:
//  * `focus`: the linked `entry_id` is a normal timer. `due_at` = start of the
//    open segment + (focus − worked); null and `paused: true` while the entry is
//    paused. Remaining time is always derived from the entry's segments
//    (`pomodoroRemainingMs` in timer.ts), never from a ticking counter.
//  * focus completed (server closes the entry exactly at `due_at`): `cycle_index`
//    advances once (wrapping to 1 after `cycles_per_long_break`) and the session
//    is `idle` with `remaining_seconds === 0` = **break ready**
//    (`pomodoroBreakReady`). The break offered is long when `cycle_index === 1`.
//  * early stop / discard of the entry: `idle`, `remaining_seconds = focus_seconds`,
//    cycle unchanged (no break offered).
//  * `short_break` / `long_break`: run until `due_at`, then `idle` with
//    `remaining_seconds = focus_seconds`. Breaks are never logged as time.

export type PomodoroPhase = 'idle' | 'focus' | 'short_break' | 'long_break'

export interface PomodoroSession {
  id: string
  block_id: string
  cycle_index: number // 1..cycles_per_long_break
  cycles_per_long_break: number // default 4
  phase: PomodoroPhase
  entry_id: string | null
  focus_seconds: number
  short_seconds: number
  long_seconds: number
  due_at: string | null // ISO UTC when current running focus/break completes
  paused: boolean
  remaining_seconds: number
  version: number
  updated_at: string
}

export interface StartPomodoroInput {
  block_id?: string
  focus_seconds: number
  short_seconds: number
  long_seconds: number
  /** Blocks before the long break (1–12); the current session's, else 4, when omitted. */
  cycles_per_long_break?: number
  description?: string
  project_id?: string | null
  task_id?: string | null
  tag_ids?: string[]
  exclusive?: boolean
}

/** `POST /pomodoro/start` → `{ session, started, stopped }`. */
export interface StartPomodoroResponse {
  session: PomodoroSession
  started: TimeEntry
  stopped: TimeEntry[]
}

export interface CreateEntryInput extends EntryFields {
  kind: EntryKind
  start_time: Iso
  end_time: Iso
}

export interface PatchEntryInput extends EntryFields {
  kind?: EntryKind
  start_time?: Iso
  end_time?: Iso
}

export type GoalPeriod = 'daily' | 'weekly' | 'monthly' | 'custom'
export type GoalScope =
  | { type: 'all' }
  | { type: 'project'; id: Uuid }
  | { type: 'task'; id: Uuid }
  | { type: 'tag'; id: Uuid }

/** How a {@link GoalFilter} with several tags matches an entry (`any` when omitted). */
export type TagMatch = 'any' | 'all'

/**
 * Combined goal scope (mirror of `tracker-core::models::GoalFilter`): every
 * present condition must hold. Omitted / null / empty fields impose nothing,
 * so `{}` means all time. A goal one {@link GoalScope} can describe carries no
 * filter; a combined one carries it and `scope` holds a fallback for older
 * clients (see `normalizeGoalScope` in scope.ts).
 */
export interface GoalFilter {
  project_id?: Uuid | null
  task_id?: Uuid | null
  tag_ids?: Uuid[]
  tag_match?: TagMatch
}

export interface Goal extends Synced {
  id: Uuid
  user_id?: Uuid
  name: string
  target_seconds: number
  period: GoalPeriod
  scope: GoalScope
  /** Combined scope; when present it wins over `scope` (additive, older servers omit it). */
  filter?: GoalFilter | null
  start_date?: string | null
  end_date?: string | null
  archived: boolean
}

export type GoalInput = Pick<Goal, 'name' | 'target_seconds' | 'period' | 'scope'> &
  Partial<Pick<Goal, 'start_date' | 'end_date' | 'archived' | 'filter'>>
/** `POST /goals` body. */
export type GoalCreate = GoalInput
/**
 * `PATCH /goals/:id` body. `filter` replaces the combined scope (`{}` = all
 * time); `scope` alone that differs from the stored one drops the filter.
 */
export type GoalPatch = Partial<GoalInput> & { expected_revision?: number }

export type PacingStatus = 'ahead' | 'on_track' | 'behind' | 'met'

export interface GoalProgress {
  goal_id: Uuid
  period_start: string
  period_end: string
  actual_seconds: number
  target_seconds: number
  progress_ratio: number
  remaining_seconds: number
  expected_seconds: number
  pacing_status: PacingStatus
  current_streak: number
  best_streak: number
}

export type DefaultPage = 'timer' | 'reports' | 'projects' | 'goals' | 'journal'
export type DefaultView = 'calendar' | 'split' | 'list' | 'timesheet'
export type TimeFormat = '12h' | '24h'
export type DateFormat = 'MM/dd/yyyy' | 'dd/MM/yyyy' | 'yyyy-MM-dd'
export type DurationFormat = 'classic' | 'clock' | 'decimal'
export type ThemeMode = 'system' | 'light' | 'dark'
export type AccentPreset = 'copper_ember' | 'mineral_sage' | 'warm_ochre' | 'deep_baltic' | 'espresso_clay' | 'custom'
export type Density = 'comfortable' | 'compact'

export interface UserSettings {
  workspace_name: string
  timezone: string
  week_start: number
  default_page: DefaultPage
  default_view: DefaultView
  days_shown: number
  zoom: number
  time_format: TimeFormat
  date_format: DateFormat
  duration_format: DurationFormat
  theme_mode: ThemeMode
  allow_multiple_timers: boolean
  planned_project_color: boolean
  keyboard_shortcuts: boolean
  long_timer_hours: number
  /** Accent palette (`copper_ember` when absent/null: older servers and JSON). */
  accent_preset?: AccentPreset | null
  /** `#RRGGBB` seed, used when `accent_preset === 'custom'`. */
  custom_accent_hex?: string | null
  /** `comfortable` when absent/null. */
  density?: Density | null
  /** Offer to review the interval after 10 idle minutes (off when absent/null). */
  idle_reminder_enabled?: boolean | null
}

export interface WearPairCode {
  code: string
  expires_at: Iso
}

export interface BackupDocument {
  [key: string]: unknown
}

export const DEFAULT_SETTINGS: UserSettings = {
  workspace_name: 'Mi espacio',
  timezone: browserTimeZone(),
  week_start: 1,
  default_page: 'timer',
  default_view: 'split',
  days_shown: 7,
  zoom: 64,
  time_format: '24h',
  date_format: 'dd/MM/yyyy',
  duration_format: 'classic',
  theme_mode: 'system',
  allow_multiple_timers: true,
  planned_project_color: true,
  keyboard_shortcuts: true,
  long_timer_hours: 8,
  accent_preset: 'copper_ember',
  custom_accent_hex: null,
  density: 'comfortable',
  idle_reminder_enabled: false,
}

// ---------------------------------------------------------------------------
// Report evidence (`GET /reports/attachments`) and entry split
// ---------------------------------------------------------------------------

/** Filters of «Evidencias»: the same as the Reports screen. */
export interface ReportAttachmentsQuery {
  /** Inclusive local dates (`yyyy-MM-dd`) in the user's timezone. */
  from: string
  to: string
  /** Project ids; `'__none__'` (`NO_PROJECT`) selects «Sin proyecto» like `include_unassigned`. */
  project_ids?: string[]
  /** Any of these tags. */
  tag_ids?: string[]
  include_unassigned?: boolean
  /** `next_cursor` of the previous page. */
  cursor?: string | null
  /** Default 12, max 50. */
  limit?: number
}

export interface ReportAttachmentItem {
  /** Attachment id (download through `api.attachmentBlob(id)`). */
  id: Uuid
  entry_id: Uuid
  entry_description: string
  entry_start_at: Iso
  entry_type: EntryKind
  project_id: Uuid | null
  filename: string
  mime_type: string
  size_bytes: number
  created_at: Iso
}

export interface ReportAttachmentsPage {
  items: ReportAttachmentItem[]
  next_cursor: string | null
}

/** `POST /entries/:id/split`: the shortened original (notes, files) and the new entry. */
export interface SplitEntryResult {
  first: TimeEntry
  second: TimeEntry
}

export const EMPTY_CATALOG: Catalog = { clients: [], projects: [], tasks: [], tags: [], quick_activities: [] }

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

/** Never undefined: falls back from `name` to the legacy `filename`, then "". */
export function attachmentName(a: Partial<AttachmentMeta> | null | undefined): string {
  if (!a) return ''
  return (typeof a.name === 'string' && a.name) || (typeof a.filename === 'string' && a.filename) || ''
}

export function attachmentExt(a: Partial<AttachmentMeta> | null | undefined): string {
  const name = attachmentName(a)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toUpperCase().slice(0, 4) : ''
}

export function attachmentMime(a: Partial<AttachmentMeta> | null | undefined): string {
  return a?.content_type || a?.mime_type || 'application/octet-stream'
}

export function attachmentSize(a: Partial<AttachmentMeta> | null | undefined): number {
  return a?.size_bytes ?? a?.size ?? 0
}
