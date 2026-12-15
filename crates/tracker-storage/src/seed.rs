//! Starter data for new accounts.

use chrono::{DateTime, Utc};
use tracker_core::models::{QuickActivity, SettingsRecord, UserSettings};
use uuid::Uuid;

use crate::record::save;
use crate::settings::write_settings;
use crate::{StorageResult, WriteTx};

/// `(name, color, icon, pinned_to_wear)` of the default quick activities.
/// Colors are `DESIGN.md` project swatches (copper, ocean, forest, ochre, slate).
pub const STARTER_ACTIVITIES: [(&str, &str, &str, bool); 5] = [
    ("Deep Work", "#943B20", "🎯", true),
    ("Coding", "#165879", "💻", true),
    ("Study", "#315F4B", "📚", true),
    ("Meeting", "#765000", "🗣️", false),
    ("Break", "#405869", "☕", true),
];

pub(crate) async fn seed_new_user(
    tx: &mut WriteTx,
    user_id: Uuid,
    timezone: Option<&str>,
    now: DateTime<Utc>,
) -> StorageResult<()> {
    let mut settings = UserSettings::default();
    if let Some(tz) = timezone {
        settings.timezone = tz.to_string();
    }
    write_settings(
        tx,
        &SettingsRecord {
            user_id,
            settings,
            revision: 1,
            updated_at: now,
        },
        None,
    )
    .await?;
    for (i, (name, color, icon, wear)) in STARTER_ACTIVITIES.into_iter().enumerate() {
        let qa = QuickActivity {
            id: Uuid::new_v4(),
            user_id,
            name: name.into(),
            description: name.into(),
            project_id: None,
            task_id: None,
            tag_ids: Vec::new(),
            color: color.into(),
            icon: Some(icon.into()),
            sort_order: i as i32,
            pinned_to_wear: wear,
            archived: false,
            revision: 1,
            updated_at: now,
            deleted_at: None,
        };
        save(tx, &qa, None).await?;
    }
    Ok(())
}
