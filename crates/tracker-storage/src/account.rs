//! Self-service account management (profile, password, Google unlink,
//! sessions, deletion), privacy-preserving administration and server-wide
//! configuration.
//!
//! Admin queries return account metadata and aggregate counts only: no
//! entry, note, project/task/tag/goal name or attachment name/content of
//! another user ever leaves this module.

use chrono::{Duration, Utc};
use sqlx::Row;
use sqlx::sqlite::{SqliteConnection, SqliteRow};
use tracker_core::api::{
    AccountSession, AdminOverview, AdminUserPatch, AdminUserSummary, DeviceKind,
};
use tracker_core::models::{AuthProvider, User, normalize_email, validate_display_name};
use uuid::Uuid;

use crate::record::{from_ms, ms, uuid_of};
use crate::users::user_in;
use crate::{StorageError, StorageResult, Store};

/// `server_config` key holding `"true"` / `"false"`.
pub const REGISTRATION_OPEN_KEY: &str = "registration_open";

/// `last_active_at` / session `last_used_at` are rewritten at most this often.
const ACTIVITY_THROTTLE_SECS: i64 = 300;

/// What an authenticated request needs to know about its caller.
#[derive(Debug, Clone, Copy)]
pub struct AuthCheck {
    pub is_admin: bool,
    pub disabled: bool,
    /// A temporary password (admin reset) must be changed before anything
    /// else is allowed.
    pub must_change_password: bool,
    /// The token's session (if any) is still active.
    pub session_active: bool,
    /// Activity timestamps are stale and should be refreshed.
    pub activity_stale: bool,
}

/// Tables owning per-user rows, children before parents (foreign keys
/// between them are `RESTRICT`).
const USER_TABLES: [&str; 14] = [
    "attachments",
    "time_entries",
    "quick_activities",
    "tasks",
    "projects",
    "clients",
    "tags",
    "goals",
    "user_settings",
    "sync_log",
    "sync_receipts",
    "wear_action_receipts",
    "wear_pairing_codes",
    "refresh_tokens",
];

fn session_from_row(row: &SqliteRow) -> StorageResult<AccountSession> {
    let name: Option<String> = row.try_get("device_name")?;
    let kind: String = row.try_get("device_kind")?;
    Ok(AccountSession {
        id: uuid_of(row, "family_id")?,
        device_name: name.filter(|n| !n.is_empty()).unwrap_or_default(),
        device_kind: DeviceKind::parse(&kind),
        created_at: from_ms(row.try_get("created_at")?),
        last_used_at: row.try_get::<Option<i64>, _>("last_used_at")?.map(from_ms),
        expires_at: from_ms(row.try_get("expires_at")?),
        is_current: false,
    })
}

/// Counts active administrators other than `except`.
async fn other_active_admins(conn: &mut SqliteConnection, except: Uuid) -> StorageResult<i64> {
    Ok(sqlx::query_scalar(
        "SELECT COUNT(*) FROM users WHERE is_admin = 1 AND disabled_at IS NULL AND id <> ?",
    )
    .bind(except.to_string())
    .fetch_one(conn)
    .await?)
}

/// Revokes every active token of `user_id` outside session `keep`; returns
/// the number of sessions ended.
async fn revoke_sessions(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    keep: Option<Uuid>,
) -> StorageResult<u64> {
    let now = ms(Utc::now());
    let keep = keep.map(|k| k.to_string()).unwrap_or_default();
    let ended: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT family_id) FROM refresh_tokens
         WHERE user_id = ? AND family_id <> ? AND revoked_at IS NULL AND expires_at > ?",
    )
    .bind(user_id.to_string())
    .bind(&keep)
    .bind(now)
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query(
        "UPDATE refresh_tokens SET revoked_at = ?
         WHERE user_id = ? AND family_id <> ? AND revoked_at IS NULL",
    )
    .bind(now)
    .bind(user_id.to_string())
    .bind(&keep)
    .execute(&mut *conn)
    .await?;
    Ok(u64::try_from(ended).unwrap_or(0))
}

const SUMMARY_SQL: &str = "
SELECT u.id, u.email, u.display_name, u.auth_provider, u.is_admin,
       u.password_hash IS NOT NULL AS has_password, u.must_change_password,
       u.disabled_at, u.created_at, u.last_active_at,
       (SELECT COUNT(*) FROM time_entries e WHERE e.user_id = u.id AND e.deleted_at IS NULL) AS entry_count,
       (SELECT COUNT(*) FROM attachments a WHERE a.user_id = u.id) AS attachment_count,
       (SELECT COALESCE(SUM(a.size), 0) FROM attachments a WHERE a.user_id = u.id) AS storage_bytes,
       (SELECT COUNT(DISTINCT r.family_id) FROM refresh_tokens r
         WHERE r.user_id = u.id AND r.revoked_at IS NULL AND r.expires_at > ?) AS active_session_count
FROM users u";

fn summary_from_row(row: &SqliteRow) -> StorageResult<AdminUserSummary> {
    let provider: String = row.try_get("auth_provider")?;
    Ok(AdminUserSummary {
        id: uuid_of(row, "id")?,
        email: row.try_get("email")?,
        display_name: row.try_get("display_name")?,
        auth_provider: AuthProvider::parse(&provider).unwrap_or(AuthProvider::Email),
        is_admin: row.try_get::<i64, _>("is_admin")? != 0,
        has_password: row.try_get::<i64, _>("has_password")? != 0,
        must_change_password: row.try_get::<i64, _>("must_change_password")? != 0,
        disabled_at: row.try_get::<Option<i64>, _>("disabled_at")?.map(from_ms),
        created_at: from_ms(row.try_get("created_at")?),
        last_active_at: row
            .try_get::<Option<i64>, _>("last_active_at")?
            .map(from_ms),
        entry_count: row.try_get("entry_count")?,
        attachment_count: row.try_get("attachment_count")?,
        storage_bytes: row.try_get("storage_bytes")?,
        active_session_count: row.try_get("active_session_count")?,
    })
}

impl Store {
    // ------------------------------------------------------ authentication

    /// Caller state for an access token of `user_id` carrying session `sid`.
    /// `None` when the account no longer exists.
    pub async fn auth_check(
        &self,
        user_id: Uuid,
        sid: Option<Uuid>,
    ) -> StorageResult<Option<AuthCheck>> {
        let now = Utc::now();
        let stale_before = ms(now - Duration::seconds(ACTIVITY_THROTTLE_SECS));
        let sid = sid.map(|s| s.to_string());
        let mut c = self.reader().await?;
        let row = sqlx::query(
            "SELECT u.is_admin, u.disabled_at, u.last_active_at, u.must_change_password,
                    (SELECT MAX(COALESCE(r.last_used_at, r.created_at)) FROM refresh_tokens r
                      WHERE r.family_id = ?1 AND r.user_id = u.id
                        AND r.revoked_at IS NULL AND r.expires_at > ?2) AS session_used
             FROM users u WHERE u.id = ?3",
        )
        .bind(&sid)
        .bind(ms(now))
        .bind(user_id.to_string())
        .fetch_optional(&mut *c)
        .await?;
        let Some(row) = row else { return Ok(None) };
        let last_active: Option<i64> = row.try_get("last_active_at")?;
        let session_used: Option<i64> = row.try_get("session_used")?;
        let session_active = sid.is_none() || session_used.is_some();
        Ok(Some(AuthCheck {
            is_admin: row.try_get::<i64, _>("is_admin")? != 0,
            disabled: row.try_get::<Option<i64>, _>("disabled_at")?.is_some(),
            must_change_password: row.try_get::<i64, _>("must_change_password")? != 0,
            session_active,
            activity_stale: last_active.is_none_or(|t| t < stale_before)
                || (sid.is_some() && session_used.is_some_and(|t| t < stale_before)),
        }))
    }

    /// Whether a long-lived connection (SSE) of `user_id` on session `sid`
    /// may continue: the account exists and is enabled, and the session has
    /// not been revoked or expired.
    pub async fn check_session_active(
        &self,
        user_id: Uuid,
        sid: Option<Uuid>,
    ) -> StorageResult<bool> {
        Ok(self
            .auth_check(user_id, sid)
            .await?
            .is_some_and(|c| !c.disabled && c.session_active))
    }

    /// Records activity of `user_id` (and its session), throttled.
    pub async fn touch_activity(&self, user_id: Uuid, sid: Option<Uuid>) -> StorageResult<()> {
        let now = Utc::now();
        let stale_before = ms(now - Duration::seconds(ACTIVITY_THROTTLE_SECS));
        let mut tx = self.begin().await?;
        sqlx::query(
            "UPDATE users SET last_active_at = ?
             WHERE id = ? AND (last_active_at IS NULL OR last_active_at < ?)",
        )
        .bind(ms(now))
        .bind(user_id.to_string())
        .bind(stale_before)
        .execute(tx.conn())
        .await?;
        if let Some(sid) = sid {
            sqlx::query(
                "UPDATE refresh_tokens SET last_used_at = ?
                 WHERE family_id = ? AND user_id = ? AND revoked_at IS NULL
                   AND (last_used_at IS NULL OR last_used_at < ?)",
            )
            .bind(ms(now))
            .bind(sid.to_string())
            .bind(user_id.to_string())
            .bind(stale_before)
            .execute(tx.conn())
            .await?;
        }
        tx.commit().await
    }

    /// Owner of a (possibly revoked) refresh token.
    pub async fn refresh_token_owner(&self, token_hash: &str) -> StorageResult<Option<Uuid>> {
        let mut c = self.reader().await?;
        let id: Option<String> =
            sqlx::query_scalar("SELECT user_id FROM refresh_tokens WHERE token_hash = ?")
                .bind(token_hash)
                .fetch_optional(&mut *c)
                .await?;
        Ok(id.and_then(|i| Uuid::parse_str(&i).ok()))
    }

    // ------------------------------------------------------ server config

    pub async fn count_users(&self) -> StorageResult<i64> {
        let mut c = self.reader().await?;
        Ok(sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&mut *c)
            .await?)
    }

    /// Whether new accounts may be created (default `true`).
    pub async fn registration_open(&self) -> StorageResult<bool> {
        let mut c = self.reader().await?;
        let v: Option<String> = sqlx::query_scalar("SELECT value FROM server_config WHERE key = ?")
            .bind(REGISTRATION_OPEN_KEY)
            .fetch_optional(&mut *c)
            .await?;
        Ok(v.is_none_or(|v| v != "false"))
    }

    pub async fn set_registration_open(&self, open: bool) -> StorageResult<bool> {
        let mut tx = self.begin().await?;
        sqlx::query(
            "INSERT INTO server_config (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        )
        .bind(REGISTRATION_OPEN_KEY)
        .bind(if open { "true" } else { "false" })
        .bind(ms(Utc::now()))
        .execute(tx.conn())
        .await?;
        tx.commit().await?;
        Ok(open)
    }

    /// Grants administrator rights to the account with `email` (any case).
    /// `None` when no such account exists.
    pub async fn promote_admin_by_email(&self, email: &str) -> StorageResult<Option<User>> {
        let Ok(email) = normalize_email(email) else {
            return Ok(None);
        };
        let mut tx = self.begin().await?;
        let id: Option<String> = sqlx::query_scalar(
            "UPDATE users SET is_admin = 1, updated_at = CASE WHEN is_admin = 1 THEN updated_at ELSE ? END
             WHERE email = ? RETURNING id",
        )
        .bind(ms(Utc::now()))
        .bind(&email)
        .fetch_optional(tx.conn())
        .await?;
        let user = match id.and_then(|i| Uuid::parse_str(&i).ok()) {
            Some(id) => Some(user_in(tx.conn(), id).await?),
            None => None,
        };
        tx.commit().await?;
        Ok(user)
    }

    // ------------------------------------------------------------ profile

    pub async fn update_display_name(&self, user_id: Uuid, name: &str) -> StorageResult<User> {
        let name = validate_display_name(name)?;
        let mut tx = self.begin().await?;
        let done = sqlx::query("UPDATE users SET display_name = ?, updated_at = ? WHERE id = ?")
            .bind(&name)
            .bind(ms(Utc::now()))
            .bind(user_id.to_string())
            .execute(tx.conn())
            .await?;
        if done.rows_affected() == 0 {
            return Err(StorageError::NotFound("user"));
        }
        let user = user_in(tx.conn(), user_id).await?;
        tx.commit().await?;
        Ok(user)
    }

    /// Stored password hash of `user_id` (`None`: Google-only account).
    pub async fn password_hash(&self, user_id: Uuid) -> StorageResult<Option<String>> {
        let mut c = self.reader().await?;
        let row: Option<Option<String>> =
            sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
                .bind(user_id.to_string())
                .fetch_optional(&mut *c)
                .await?;
        row.ok_or(StorageError::NotFound("user"))
    }

    /// Sets the password hash (adding the email provider to Google-only
    /// accounts) and the `must_change_password` flag. With `revoke`, ends
    /// every session except `keep_sid` (all of them when `None`); returns
    /// the updated user and the number of sessions ended.
    pub async fn set_password(
        &self,
        user_id: Uuid,
        password_hash: &str,
        must_change: bool,
        revoke: Option<Option<Uuid>>,
    ) -> StorageResult<(User, u64)> {
        let mut tx = self.begin().await?;
        let current = user_in(tx.conn(), user_id).await?;
        let provider = current.auth_provider.with(AuthProvider::Email);
        sqlx::query(
            "UPDATE users SET password_hash = ?, auth_provider = ?, must_change_password = ?, updated_at = ?
             WHERE id = ?",
        )
        .bind(password_hash)
        .bind(provider.as_str())
        .bind(i64::from(must_change))
        .bind(ms(Utc::now()))
        .bind(user_id.to_string())
        .execute(tx.conn())
        .await?;
        let revoked = match revoke {
            Some(keep) => revoke_sessions(tx.conn(), user_id, keep).await?,
            None => 0,
        };
        let user = user_in(tx.conn(), user_id).await?;
        tx.commit().await?;
        Ok((user, revoked))
    }

    /// Removes the Google link. Refused when the account has no password
    /// (it would lose its only sign-in method).
    pub async fn unlink_google(&self, user_id: Uuid) -> StorageResult<User> {
        let mut tx = self.begin().await?;
        let row: Option<(Option<String>, Option<String>)> =
            sqlx::query_as("SELECT password_hash, google_sub FROM users WHERE id = ?")
                .bind(user_id.to_string())
                .fetch_optional(tx.conn())
                .await?;
        let Some((password, google)) = row else {
            return Err(StorageError::NotFound("user"));
        };
        if password.is_none() {
            return Err(StorageError::conflict(
                "Define una contraseña antes de desvincular Google: es tu único método de acceso.",
            ));
        }
        if google.is_some() {
            sqlx::query(
                "UPDATE users SET google_sub = NULL, auth_provider = 'email', updated_at = ? WHERE id = ?",
            )
            .bind(ms(Utc::now()))
            .bind(user_id.to_string())
            .execute(tx.conn())
            .await?;
        }
        let user = user_in(tx.conn(), user_id).await?;
        tx.commit().await?;
        Ok(user)
    }

    // ----------------------------------------------------------- sessions

    /// Active sessions (token families with a live token), newest first.
    pub async fn list_sessions(&self, user_id: Uuid) -> StorageResult<Vec<AccountSession>> {
        let mut c = self.reader().await?;
        let rows = sqlx::query(
            "SELECT r.family_id, r.device_name, r.device_kind, r.expires_at,
                    COALESCE(r.last_used_at, r.created_at) AS last_used_at,
                    (SELECT MIN(f.created_at) FROM refresh_tokens f WHERE f.family_id = r.family_id) AS created_at
             FROM refresh_tokens r
             WHERE r.user_id = ? AND r.revoked_at IS NULL AND r.expires_at > ?
             ORDER BY created_at DESC, r.family_id",
        )
        .bind(user_id.to_string())
        .bind(ms(Utc::now()))
        .fetch_all(&mut *c)
        .await?;
        let mut out: Vec<AccountSession> = Vec::with_capacity(rows.len());
        for row in &rows {
            let s = session_from_row(row)?;
            // A family has one live token; tolerate anomalies.
            if !out.iter().any(|o| o.id == s.id) {
                out.push(s);
            }
        }
        Ok(out)
    }

    /// Ends one session of `user_id`. `NotFound` when it is not theirs or
    /// already ended.
    pub async fn revoke_session(&self, user_id: Uuid, sid: Uuid) -> StorageResult<()> {
        let mut tx = self.begin().await?;
        let done = sqlx::query(
            "UPDATE refresh_tokens SET revoked_at = ?
             WHERE user_id = ? AND family_id = ? AND revoked_at IS NULL",
        )
        .bind(ms(Utc::now()))
        .bind(user_id.to_string())
        .bind(sid.to_string())
        .execute(tx.conn())
        .await?;
        if done.rows_affected() == 0 {
            return Err(StorageError::NotFound("session"));
        }
        tx.commit().await
    }

    /// Ends every session of `user_id` except `keep` (all when `None`).
    pub async fn revoke_other_sessions(
        &self,
        user_id: Uuid,
        keep: Option<Uuid>,
    ) -> StorageResult<u64> {
        let mut tx = self.begin().await?;
        let n = revoke_sessions(tx.conn(), user_id, keep).await?;
        tx.commit().await?;
        Ok(n)
    }

    // ----------------------------------------------------------- deletion

    /// Permanently deletes an account and everything it owns, then drops
    /// attachment blobs nobody references any more. Refused when it is the
    /// last active administrator while other accounts remain.
    pub async fn delete_user(&self, user_id: Uuid) -> StorageResult<()> {
        let mut tx = self.begin().await?;
        let target = user_in(tx.conn(), user_id).await?;
        if target.is_admin && target.disabled_at.is_none() {
            let others: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id <> ?")
                .bind(user_id.to_string())
                .fetch_one(tx.conn())
                .await?;
            if others > 0 && other_active_admins(tx.conn(), user_id).await? == 0 {
                return Err(StorageError::conflict(
                    "Es el único administrador activo: nombra otro administrador antes de eliminar esta cuenta.",
                ));
            }
        }
        let id = user_id.to_string();
        for table in USER_TABLES {
            sqlx::query(&format!("DELETE FROM {table} WHERE user_id = ?"))
                .bind(&id)
                .execute(tx.conn())
                .await?;
        }
        sqlx::query("DELETE FROM users WHERE id = ?")
            .bind(&id)
            .execute(tx.conn())
            .await?;
        sqlx::query(
            "DELETE FROM attachment_blobs
             WHERE NOT EXISTS (SELECT 1 FROM attachments a WHERE a.sha256 = attachment_blobs.sha256)",
        )
        .execute(tx.conn())
        .await?;
        tx.commit().await
    }

    // -------------------------------------------------------------- admin

    pub async fn admin_overview(&self) -> StorageResult<AdminOverview> {
        let registration_open = self.registration_open().await?;
        let mut c = self.reader().await?;
        let (total, disabled): (i64, i64) =
            sqlx::query_as("SELECT COUNT(*), COALESCE(SUM(disabled_at IS NOT NULL), 0) FROM users")
                .fetch_one(&mut *c)
                .await?;
        let storage: i64 =
            sqlx::query_scalar("SELECT COALESCE(SUM(size), 0) FROM attachment_blobs")
                .fetch_one(&mut *c)
                .await?;
        Ok(AdminOverview {
            registration_open,
            total_users: total,
            active_users: total - disabled,
            disabled_users: disabled,
            total_storage_bytes: storage,
        })
    }

    pub async fn admin_list_users(&self) -> StorageResult<Vec<AdminUserSummary>> {
        let mut c = self.reader().await?;
        let rows = sqlx::query(&format!("{SUMMARY_SQL} ORDER BY u.created_at, u.email"))
            .bind(ms(Utc::now()))
            .fetch_all(&mut *c)
            .await?;
        rows.iter().map(summary_from_row).collect()
    }

    pub async fn admin_user(&self, user_id: Uuid) -> StorageResult<AdminUserSummary> {
        let mut c = self.reader().await?;
        let row = sqlx::query(&format!("{SUMMARY_SQL} WHERE u.id = ?"))
            .bind(ms(Utc::now()))
            .bind(user_id.to_string())
            .fetch_optional(&mut *c)
            .await?
            .ok_or(StorageError::NotFound("user"))?;
        summary_from_row(&row)
    }

    /// Changes the role / status of `target` on behalf of `actor`. Refuses
    /// locking the actor out and removing the last active administrator.
    /// Disabling ends every session of the target.
    pub async fn admin_update_user(
        &self,
        actor: Uuid,
        target: Uuid,
        patch: AdminUserPatch,
    ) -> StorageResult<AdminUserSummary> {
        let mut tx = self.begin().await?;
        let user = user_in(tx.conn(), target).await?;
        if actor == target && (patch.is_admin == Some(false) || patch.disabled == Some(true)) {
            return Err(StorageError::conflict(
                "No puedes quitarte el rol de administrador ni desactivar tu propia cuenta.",
            ));
        }
        let active_admin = user.is_admin && user.disabled_at.is_none();
        let loses_admin = patch.is_admin == Some(false) || patch.disabled == Some(true);
        if active_admin && loses_admin && other_active_admins(tx.conn(), target).await? == 0 {
            return Err(StorageError::conflict(
                "Debe quedar al menos un administrador activo.",
            ));
        }
        let now = ms(Utc::now());
        if let Some(admin) = patch.is_admin {
            sqlx::query("UPDATE users SET is_admin = ?, updated_at = ? WHERE id = ?")
                .bind(i64::from(admin))
                .bind(now)
                .bind(target.to_string())
                .execute(tx.conn())
                .await?;
        }
        match patch.disabled {
            Some(true) => {
                sqlx::query(
                    "UPDATE users SET disabled_at = COALESCE(disabled_at, ?), updated_at = ? WHERE id = ?",
                )
                .bind(now)
                .bind(now)
                .bind(target.to_string())
                .execute(tx.conn())
                .await?;
                revoke_sessions(tx.conn(), target, None).await?;
            }
            Some(false) => {
                sqlx::query("UPDATE users SET disabled_at = NULL, updated_at = ? WHERE id = ?")
                    .bind(now)
                    .bind(target.to_string())
                    .execute(tx.conn())
                    .await?;
            }
            None => {}
        }
        tx.commit().await?;
        self.admin_user(target).await
    }
}
