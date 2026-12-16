-- tracker schema (latest, currently v7; SQLite, WAL). Fresh databases run this
-- file; older ones are upgraded step by step in `lib.rs::migrate`. All timestamps are INTEGER milliseconds since
-- the Unix epoch (UTC). UUIDs are stored as canonical hyphenated TEXT.
--
-- Synchronised entities follow one pattern: the `data` column holds the
-- canonical JSON document of the entity (what the API and sync protocol
-- exchange); the remaining columns are projections written in the same
-- statement, used for ownership, foreign keys, filtering and indexes.

CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    display_name  TEXT NOT NULL,
    avatar_url    TEXT,
    password_hash TEXT,
    google_sub    TEXT UNIQUE,
    auth_provider TEXT NOT NULL CHECK (auth_provider IN ('email', 'google', 'both')),
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    -- v3: administration. `disabled_at` NULL = active; `last_active_at` is
    -- refreshed (throttled) on authenticated requests.
    is_admin             INTEGER NOT NULL DEFAULT 0,
    disabled_at          INTEGER,
    last_active_at       INTEGER,
    must_change_password INTEGER NOT NULL DEFAULT 0,
    -- v7: subject (`sub`) of the linked Supabase Auth (GoTrue) identity.
    supabase_sub         TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_supabase_sub ON users(supabase_sub) WHERE supabase_sub IS NOT NULL;

-- `ttl_seconds` (v2): lifetime granted at issue time, preserved across rotations.
-- A *session* is a token family (`family_id`, embedded as `sid` in access
-- tokens); `device_kind` / `last_used_at` (v3) describe it.
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id           TEXT PRIMARY KEY NOT NULL,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   TEXT NOT NULL UNIQUE,
    family_id    TEXT NOT NULL,
    device_name  TEXT,
    created_at   INTEGER NOT NULL,
    expires_at   INTEGER NOT NULL,
    revoked_at   INTEGER,
    replaced_by  TEXT,
    ttl_seconds  INTEGER,
    device_kind  TEXT NOT NULL DEFAULT 'unknown',
    last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_idx ON refresh_tokens(user_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON refresh_tokens(family_id);

CREATE TABLE IF NOT EXISTS wear_pairing_codes (
    id          TEXT PRIMARY KEY NOT NULL,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash   TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    used_at     INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS wear_pairing_active_idx ON wear_pairing_codes(code_hash) WHERE used_at IS NULL;

CREATE TABLE IF NOT EXISTS oauth_states (
    state         TEXT PRIMARY KEY NOT NULL,
    code_verifier TEXT NOT NULL,
    redirect_to   TEXT,
    -- Set when the flow links Google to this signed-in account instead of
    -- signing in.
    link_user_id  TEXT,
    created_at    INTEGER NOT NULL,
    expires_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS clients (
    id         TEXT PRIMARY KEY NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS clients_user_idx ON clients(user_id);

CREATE TABLE IF NOT EXISTS projects (
    id         TEXT PRIMARY KEY NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_id  TEXT REFERENCES clients(id) ON DELETE RESTRICT,
    name       TEXT NOT NULL,
    pinned     INTEGER NOT NULL DEFAULT 0,
    archived   INTEGER NOT NULL DEFAULT 0,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS projects_user_idx ON projects(user_id);
CREATE INDEX IF NOT EXISTS projects_client_idx ON projects(client_id);

CREATE TABLE IF NOT EXISTS tasks (
    id         TEXT PRIMARY KEY NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
    name       TEXT NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_user_idx ON tasks(user_id);
CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id);

CREATE TABLE IF NOT EXISTS tags (
    id         TEXT PRIMARY KEY NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    data       TEXT NOT NULL,
    icon       TEXT -- v6: Material key or single emoji (mirrors data.icon)
);
CREATE INDEX IF NOT EXISTS tags_user_idx ON tags(user_id);

CREATE TABLE IF NOT EXISTS quick_activities (
    id             TEXT PRIMARY KEY NOT NULL,
    user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id     TEXT REFERENCES projects(id) ON DELETE RESTRICT,
    task_id        TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
    name           TEXT NOT NULL,
    sort_order     INTEGER NOT NULL DEFAULT 0,
    pinned_to_wear INTEGER NOT NULL DEFAULT 0,
    archived       INTEGER NOT NULL DEFAULT 0,
    revision       INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL,
    deleted_at     INTEGER,
    data           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS quick_activities_user_idx ON quick_activities(user_id, sort_order);

CREATE TABLE IF NOT EXISTS goals (
    id         TEXT PRIMARY KEY NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    data       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS goals_user_idx ON goals(user_id);

CREATE TABLE IF NOT EXISTS time_entries (
    id                TEXT PRIMARY KEY NOT NULL,
    user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    project_id        TEXT REFERENCES projects(id) ON DELETE RESTRICT,
    task_id           TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
    quick_activity_id TEXT,
    kind              TEXT NOT NULL CHECK (kind IN ('logged', 'planned')),
    state             TEXT NOT NULL CHECK (state IN ('running', 'paused', 'completed')),
    description       TEXT NOT NULL DEFAULT '',
    start_time        INTEGER NOT NULL,
    end_time          INTEGER,
    revision          INTEGER NOT NULL,
    updated_at        INTEGER NOT NULL,
    deleted_at        INTEGER,
    data              TEXT NOT NULL,
    CHECK (end_time IS NULL OR end_time >= start_time)
);
CREATE INDEX IF NOT EXISTS time_entries_user_start_idx ON time_entries(user_id, start_time);
CREATE INDEX IF NOT EXISTS time_entries_project_idx ON time_entries(project_id, start_time);
CREATE INDEX IF NOT EXISTS time_entries_state_idx ON time_entries(user_id, state) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS time_entries_deleted_idx ON time_entries(user_id, deleted_at) WHERE deleted_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS attachment_blobs (
    sha256 TEXT PRIMARY KEY NOT NULL,
    size   INTEGER NOT NULL,
    data   BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
    id         TEXT PRIMARY KEY NOT NULL,
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entry_id   TEXT NOT NULL REFERENCES time_entries(id) ON DELETE CASCADE,
    name       TEXT NOT NULL,
    mime_type  TEXT NOT NULL,
    size       INTEGER NOT NULL CHECK (size > 0 AND size <= 26214400),
    sha256     TEXT NOT NULL REFERENCES attachment_blobs(sha256),
    created_at INTEGER NOT NULL,
    deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS attachments_entry_idx ON attachments(entry_id);
CREATE INDEX IF NOT EXISTS attachments_user_idx ON attachments(user_id);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id    TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    revision   INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    data       TEXT NOT NULL
);

-- Delta-sync log. Compacted: only the latest row per entity is kept, `seq`
-- stays strictly monotonic (AUTOINCREMENT never reuses values).
CREATE TABLE IF NOT EXISTS sync_log (
    seq          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    entity_type  TEXT NOT NULL,
    entity_id    TEXT NOT NULL,
    revision     INTEGER NOT NULL,
    deleted      INTEGER NOT NULL DEFAULT 0,
    payload_json TEXT NOT NULL,
    updated_at   INTEGER NOT NULL,
    client_id    TEXT
);
CREATE INDEX IF NOT EXISTS sync_log_user_seq_idx ON sync_log(user_id, seq);
CREATE INDEX IF NOT EXISTS sync_log_entity_idx ON sync_log(user_id, entity_type, entity_id);

-- Idempotency receipts for pushed changes.
CREATE TABLE IF NOT EXISTS sync_receipts (
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    change_id   TEXT NOT NULL,
    result_json TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (user_id, change_id)
);

-- Idempotency receipts for Wear OS actions (v2). Written in the same
-- transaction as the timer mutation they acknowledge.
CREATE TABLE IF NOT EXISTS wear_action_receipts (
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    client_action_id TEXT NOT NULL,
    action           TEXT NOT NULL,
    entry_id         TEXT,
    created_entry_id TEXT,
    created_at       INTEGER NOT NULL,
    -- v8: validated instant of a `bookmark` (epoch ms), drawn in `hilo.m`.
    marked_at_ms     INTEGER,
    PRIMARY KEY (user_id, client_action_id)
);
CREATE INDEX IF NOT EXISTS wear_action_receipts_recent_idx ON wear_action_receipts(user_id, created_at);
CREATE INDEX IF NOT EXISTS wear_pairing_user_idx ON wear_pairing_codes(user_id);

-- Server-wide settings managed by administrators (v3), e.g.
-- `registration_open` = 'true' | 'false'.
CREATE TABLE IF NOT EXISTS server_config (
    key        TEXT PRIMARY KEY NOT NULL,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- Guided Pomodoro (v5). One row per focus block; the user's most recently
-- updated row is the current session. `(user_id, block_id)` is the
-- idempotency key of a start. Breaks never create time entries. Timestamps
-- are ms; `due_at` is NULL while idle or paused.
CREATE TABLE IF NOT EXISTS pomodoro_sessions (
    id                    TEXT PRIMARY KEY NOT NULL,
    user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    block_id              TEXT NOT NULL,
    cycle_index           INTEGER NOT NULL,
    cycles_per_long_break INTEGER NOT NULL DEFAULT 4,
    phase                 TEXT NOT NULL CHECK (phase IN ('idle', 'focus', 'short_break', 'long_break')),
    entry_id              TEXT,
    focus_seconds         INTEGER NOT NULL,
    short_seconds         INTEGER NOT NULL,
    long_seconds          INTEGER NOT NULL,
    due_at                INTEGER,
    paused                INTEGER NOT NULL DEFAULT 0,
    remaining_seconds     INTEGER NOT NULL,
    version               INTEGER NOT NULL,
    updated_at            INTEGER NOT NULL,
    UNIQUE (user_id, block_id)
);
CREATE INDEX IF NOT EXISTS pomodoro_due_idx ON pomodoro_sessions(phase, paused, due_at);
CREATE INDEX IF NOT EXISTS pomodoro_user_idx ON pomodoro_sessions(user_id, updated_at);
CREATE INDEX IF NOT EXISTS pomodoro_entry_idx ON pomodoro_sessions(user_id, entry_id) WHERE entry_id IS NOT NULL;
