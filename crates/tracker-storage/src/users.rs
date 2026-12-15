//! Users, refresh tokens (hashed, rotated, reuse-detecting), Wear OS pairing
//! codes and OAuth PKCE state. Secrets are hashed by the caller; this module
//! never sees raw tokens or codes.

use chrono::{DateTime, Duration, Utc};
use sqlx::Row;
use sqlx::sqlite::{SqliteConnection, SqliteRow};
use tracker_core::models::{AuthProvider, User, normalize_email, validate_name, validate_timezone};
use uuid::Uuid;

use crate::record::{from_ms, ms, uuid_of};
use crate::{StorageError, StorageResult, Store, seed};

/// A user together with the stored password hash (for login verification).
#[derive(Debug, Clone)]
pub struct PasswordUser {
    pub user: User,
    pub password_hash: Option<String>,
    pub google_sub: Option<String>,
}

/// Outcome of a Google sign-in attempt.
#[derive(Debug, Clone)]
pub enum GoogleSignIn {
    /// Existing Google-linked account or a freshly created one.
    SignedIn(User),
    /// An email/password account owns this email; the caller must sign in
    /// with the password first and link Google explicitly (prevents
    /// account pre-hijacking).
    EmailAccountExists,
}

/// Message returned when Google sign-in hits an unlinked password account.
pub const GOOGLE_LINK_REQUIRED: &str =
    "An account with this email already exists; sign in with password first to link Google.";

/// Result of a successful refresh-token rotation.
#[derive(Debug, Clone)]
pub struct RefreshRotation {
    pub user_id: Uuid,
    pub family_id: Uuid,
    /// Lifetime given to the new refresh token.
    pub ttl: Duration,
}

/// Parameters for creating an account.
#[derive(Debug, Clone, Default)]
pub struct NewUser {
    pub email: String,
    pub display_name: Option<String>,
    pub password_hash: Option<String>,
    pub google_sub: Option<String>,
    pub avatar_url: Option<String>,
    pub timezone: Option<String>,
}

const USER_COLS: &str = "id, email, display_name, avatar_url, auth_provider, created_at, updated_at, password_hash, google_sub";

fn user_from_row(row: &SqliteRow) -> StorageResult<User> {
    let provider: String = row.try_get("auth_provider")?;
    Ok(User {
        id: uuid_of(row, "id")?,
        email: row.try_get("email")?,
        display_name: row.try_get("display_name")?,
        avatar_url: row.try_get("avatar_url")?,
        auth_provider: AuthProvider::parse(&provider).unwrap_or(AuthProvider::Email),
        created_at: from_ms(row.try_get("created_at")?),
        updated_at: from_ms(row.try_get("updated_at")?),
    })
}

async fn user_by(
    conn: &mut SqliteConnection,
    col: &str,
    value: &str,
) -> StorageResult<Option<PasswordUser>> {
    let sql = format!("SELECT {USER_COLS} FROM users WHERE {col} = ?");
    let row = sqlx::query(&sql).bind(value).fetch_optional(conn).await?;
    row.map(|r| {
        Ok(PasswordUser {
            user: user_from_row(&r)?,
            password_hash: r.try_get("password_hash")?,
            google_sub: r.try_get("google_sub")?,
        })
    })
    .transpose()
}

/// Loads a user on an existing connection.
pub(crate) async fn user_in(conn: &mut SqliteConnection, id: Uuid) -> StorageResult<User> {
    user_by(conn, "id", &id.to_string())
        .await?
        .map(|u| u.user)
        .ok_or(StorageError::NotFound("user"))
}

impl Store {
    /// Creates a user, default settings and starter quick activities atomically.
    pub async fn create_user(&self, new: NewUser) -> StorageResult<User> {
        let email = normalize_email(&new.email)?;
        let display_name = match new.display_name.as_deref().map(str::trim) {
            Some(n) if !n.is_empty() => validate_name("display_name", n)?,
            _ => email.split('@').next().unwrap_or("me").to_string(),
        };
        if let Some(tz) = &new.timezone {
            validate_timezone(tz)?;
        }
        let provider = match (&new.password_hash, &new.google_sub) {
            (Some(_), Some(_)) => AuthProvider::Both,
            (None, Some(_)) => AuthProvider::Google,
            _ => AuthProvider::Email,
        };
        let now = Utc::now();
        let user = User {
            id: Uuid::new_v4(),
            email,
            display_name,
            avatar_url: new.avatar_url,
            auth_provider: provider,
            created_at: now,
            updated_at: now,
        };
        let mut tx = self.begin().await?;
        let exists: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = ?")
            .bind(&user.email)
            .fetch_optional(tx.conn())
            .await?;
        if exists.is_some() {
            return Err(StorageError::conflict(
                "an account with this email already exists",
            ));
        }
        sqlx::query(
            "INSERT INTO users (id, email, display_name, avatar_url, password_hash, google_sub, auth_provider, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(user.id.to_string())
        .bind(&user.email)
        .bind(&user.display_name)
        .bind(&user.avatar_url)
        .bind(&new.password_hash)
        .bind(&new.google_sub)
        .bind(user.auth_provider.as_str())
        .bind(ms(now))
        .bind(ms(now))
        .execute(tx.conn())
        .await?;
        seed::seed_new_user(&mut tx, user.id, new.timezone.as_deref(), now).await?;
        tx.commit().await?;
        Ok(user)
    }

    pub async fn get_user(&self, id: Uuid) -> StorageResult<User> {
        let mut c = self.reader().await?;
        user_by(&mut c, "id", &id.to_string())
            .await?
            .map(|u| u.user)
            .ok_or(StorageError::NotFound("user"))
    }

    pub async fn find_user_by_email(&self, email: &str) -> StorageResult<Option<PasswordUser>> {
        let Ok(email) = normalize_email(email) else {
            return Ok(None);
        };
        let mut c = self.reader().await?;
        user_by(&mut c, "email", &email).await
    }

    pub async fn find_user_by_google_sub(&self, sub: &str) -> StorageResult<Option<User>> {
        let mut c = self.reader().await?;
        Ok(user_by(&mut c, "google_sub", sub).await?.map(|u| u.user))
    }

    /// Signs in with a verified Google identity: matches by `sub`, otherwise
    /// creates a new account. An existing account with the same email is
    /// **never** linked silently: password accounts get
    /// [`GoogleSignIn::EmailAccountExists`] (link via [`Store::link_google`]
    /// after a password sign-in), and an account already linked to a
    /// different Google subject is a conflict.
    pub async fn upsert_google_user(
        &self,
        sub: &str,
        email: &str,
        name: Option<&str>,
        picture: Option<&str>,
    ) -> StorageResult<GoogleSignIn> {
        if let Some(user) = self.find_user_by_google_sub(sub).await? {
            return Ok(GoogleSignIn::SignedIn(user));
        }
        if let Some(existing) = self.find_user_by_email(email).await? {
            return match existing.google_sub {
                Some(_) => Err(StorageError::conflict(
                    "this email is already linked to a different Google account",
                )),
                None => Ok(GoogleSignIn::EmailAccountExists),
            };
        }
        let created = self
            .create_user(NewUser {
                email: email.to_string(),
                display_name: name.map(str::to_string),
                google_sub: Some(sub.to_string()),
                avatar_url: picture.map(str::to_string),
                ..Default::default()
            })
            .await;
        match created {
            Ok(user) => Ok(GoogleSignIn::SignedIn(user)),
            // Lost a race with a concurrent sign-in for the same subject.
            Err(StorageError::Conflict { .. }) => match self.find_user_by_google_sub(sub).await? {
                Some(user) => Ok(GoogleSignIn::SignedIn(user)),
                None => Ok(GoogleSignIn::EmailAccountExists),
            },
            Err(e) => Err(e),
        }
    }

    /// Links a verified Google identity to an authenticated account. Fails
    /// when the subject belongs to another account or the account is linked
    /// to a different subject.
    pub async fn link_google(
        &self,
        user_id: Uuid,
        sub: &str,
        picture: Option<&str>,
    ) -> StorageResult<User> {
        let mut tx = self.begin().await?;
        let owner: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE google_sub = ?")
            .bind(sub)
            .fetch_optional(tx.conn())
            .await?;
        match owner {
            Some(id) if id == user_id.to_string() => {
                drop(tx);
                return self.get_user(user_id).await;
            }
            Some(_) => {
                return Err(StorageError::conflict(
                    "this Google account is linked to another user",
                ));
            }
            None => {}
        }
        let current = user_by(tx.conn(), "id", &user_id.to_string())
            .await?
            .ok_or(StorageError::NotFound("user"))?;
        if current.google_sub.is_some() {
            return Err(StorageError::conflict(
                "this account is already linked to a different Google account",
            ));
        }
        let provider = current.user.auth_provider.with(AuthProvider::Google);
        sqlx::query(
            "UPDATE users SET google_sub = ?, auth_provider = ?, avatar_url = COALESCE(avatar_url, ?), updated_at = ? WHERE id = ?",
        )
        .bind(sub)
        .bind(provider.as_str())
        .bind(picture)
        .bind(ms(Utc::now()))
        .bind(user_id.to_string())
        .execute(tx.conn())
        .await?;
        tx.commit().await?;
        self.get_user(user_id).await
    }

    // ------------------------------------------------------ refresh tokens

    pub async fn store_refresh_token(
        &self,
        user_id: Uuid,
        token_hash: &str,
        family_id: Option<Uuid>,
        device_name: Option<&str>,
        expires_at: DateTime<Utc>,
    ) -> StorageResult<()> {
        let mut tx = self.begin().await?;
        insert_refresh(
            tx.conn(),
            user_id,
            token_hash,
            family_id.unwrap_or_else(Uuid::new_v4),
            device_name,
            expires_at,
        )
        .await?;
        tx.commit().await
    }

    /// Rotates a refresh token: the old one is revoked and replaced by
    /// `new_hash` in the same family. Presenting an already-rotated token is
    /// treated as theft and revokes the whole family.
    ///
    /// The new token keeps the lifetime granted when the family was issued
    /// (e.g. 180 days for Wear OS), falling back to `default_ttl` for tokens
    /// issued before lifetimes were recorded.
    pub async fn rotate_refresh_token(
        &self,
        old_hash: &str,
        new_hash: &str,
        default_ttl: Duration,
    ) -> StorageResult<RefreshRotation> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        let row = sqlx::query(
            "SELECT id, user_id, family_id, device_name, expires_at, revoked_at, ttl_seconds FROM refresh_tokens WHERE token_hash = ?",
        )
        .bind(old_hash)
        .fetch_optional(tx.conn())
        .await?;
        let Some(row) = row else {
            return Err(StorageError::Unauthorized("invalid refresh token".into()));
        };
        let family: String = row.try_get("family_id")?;
        let revoked: Option<i64> = row.try_get("revoked_at")?;
        if revoked.is_some() {
            sqlx::query("UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE family_id = ?")
                .bind(ms(now))
                .bind(&family)
                .execute(tx.conn())
                .await?;
            tx.commit().await?;
            return Err(StorageError::Unauthorized(
                "refresh token reuse detected; session revoked".into(),
            ));
        }
        let expires: i64 = row.try_get("expires_at")?;
        if expires <= ms(now) {
            return Err(StorageError::Unauthorized("refresh token expired".into()));
        }
        let user_id = uuid_of(&row, "user_id")?;
        let family_id = Uuid::parse_str(&family).unwrap_or_else(|_| Uuid::new_v4());
        let device: Option<String> = row.try_get("device_name")?;
        let old_id: String = row.try_get("id")?;
        let ttl = row
            .try_get::<Option<i64>, _>("ttl_seconds")?
            .filter(|t| *t > 0)
            .map_or(default_ttl, Duration::seconds);
        let new_id = insert_refresh(
            tx.conn(),
            user_id,
            new_hash,
            family_id,
            device.as_deref(),
            now + ttl,
        )
        .await?;
        sqlx::query("UPDATE refresh_tokens SET revoked_at = ?, replaced_by = ? WHERE id = ?")
            .bind(ms(now))
            .bind(new_id.to_string())
            .bind(old_id)
            .execute(tx.conn())
            .await?;
        tx.commit().await?;
        Ok(RefreshRotation {
            user_id,
            family_id,
            ttl,
        })
    }

    /// Revokes the family of the given refresh token (logout). Unknown tokens are ignored.
    pub async fn revoke_refresh_token(&self, token_hash: &str) -> StorageResult<()> {
        let mut tx = self.begin().await?;
        sqlx::query(
            "UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
             WHERE family_id = (SELECT family_id FROM refresh_tokens WHERE token_hash = ?)",
        )
        .bind(ms(Utc::now()))
        .bind(token_hash)
        .execute(tx.conn())
        .await?;
        tx.commit().await
    }

    // ------------------------------------------------------- wear pairing

    /// Stores a hashed single-use pairing code, replacing any previous unused
    /// code of the user (at most one active code per user). Returns
    /// `Conflict` when an identical code is currently active for someone
    /// else (caller retries with a new code).
    pub async fn create_wear_pairing_code(
        &self,
        user_id: Uuid,
        code_hash: &str,
        expires_at: DateTime<Utc>,
    ) -> StorageResult<()> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        sqlx::query(
            "DELETE FROM wear_pairing_codes WHERE expires_at <= ? OR used_at IS NOT NULL OR user_id = ?",
        )
        .bind(ms(now))
        .bind(user_id.to_string())
        .execute(tx.conn())
        .await?;
        let taken: Option<String> = sqlx::query_scalar(
            "SELECT id FROM wear_pairing_codes WHERE code_hash = ? AND used_at IS NULL",
        )
        .bind(code_hash)
        .fetch_optional(tx.conn())
        .await?;
        if taken.is_some() {
            return Err(StorageError::conflict("pairing code collision"));
        }
        sqlx::query("INSERT INTO wear_pairing_codes (id, user_id, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
            .bind(Uuid::new_v4().to_string())
            .bind(user_id.to_string())
            .bind(code_hash)
            .bind(ms(now))
            .bind(ms(expires_at))
            .execute(tx.conn())
            .await?;
        tx.commit().await
    }

    /// Atomically consumes an active, unexpired pairing code.
    pub async fn consume_wear_pairing_code(&self, code_hash: &str) -> StorageResult<Option<Uuid>> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        let user: Option<String> = sqlx::query_scalar(
            "UPDATE wear_pairing_codes SET used_at = ?
             WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id",
        )
        .bind(ms(now))
        .bind(code_hash)
        .bind(ms(now))
        .fetch_optional(tx.conn())
        .await?;
        tx.commit().await?;
        Ok(user.and_then(|u| Uuid::parse_str(&u).ok()))
    }

    // -------------------------------------------------------- oauth state

    pub async fn save_oauth_state(
        &self,
        state: &str,
        code_verifier: &str,
        redirect_to: Option<&str>,
        expires_at: DateTime<Utc>,
    ) -> StorageResult<()> {
        let now = Utc::now();
        let mut tx = self.begin().await?;
        sqlx::query("DELETE FROM oauth_states WHERE expires_at <= ?")
            .bind(ms(now))
            .execute(tx.conn())
            .await?;
        sqlx::query("INSERT INTO oauth_states (state, code_verifier, redirect_to, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
            .bind(state)
            .bind(code_verifier)
            .bind(redirect_to)
            .bind(ms(now))
            .bind(ms(expires_at))
            .execute(tx.conn())
            .await?;
        tx.commit().await
    }

    /// Single-use lookup of a PKCE state: returns `(code_verifier, redirect_to)`.
    pub async fn take_oauth_state(
        &self,
        state: &str,
    ) -> StorageResult<Option<(String, Option<String>)>> {
        let mut tx = self.begin().await?;
        let row: Option<(String, Option<String>, i64)> =
            sqlx::query_as("DELETE FROM oauth_states WHERE state = ? RETURNING code_verifier, redirect_to, expires_at")
                .bind(state)
                .fetch_optional(tx.conn())
                .await?;
        tx.commit().await?;
        Ok(row
            .filter(|(_, _, exp)| *exp > ms(Utc::now()))
            .map(|(v, r, _)| (v, r)))
    }
}

async fn insert_refresh(
    conn: &mut SqliteConnection,
    user_id: Uuid,
    token_hash: &str,
    family_id: Uuid,
    device_name: Option<&str>,
    expires_at: DateTime<Utc>,
) -> StorageResult<Uuid> {
    let id = Uuid::new_v4();
    let now = Utc::now();
    let ttl_seconds = (expires_at - now).num_seconds().max(1);
    sqlx::query(
        "INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, device_name, created_at, expires_at, ttl_seconds)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id.to_string())
    .bind(user_id.to_string())
    .bind(token_hash)
    .bind(family_id.to_string())
    .bind(device_name)
    .bind(ms(now))
    .bind(ms(expires_at))
    .bind(ttl_seconds)
    .execute(conn)
    .await?;
    Ok(id)
}
