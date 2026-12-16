//! Native haptic feedback.
//!
//! On Android the `haptics` Tauri plugin registers the Kotlin class
//! `dev.chronoweave.tracker.HapticsPlugin`, which maps each [`HapticStyle`]
//! to `HapticFeedbackConstants` (and a custom waveform for Pomodoro phase
//! ends). [`haptics_trigger`] validates the style and fires the JNI call on a
//! blocking worker without awaiting it, so UI gestures never wait on the
//! vibrator. On desktop the command is a validated no-op.

use serde::Serialize;
use tauri::plugin::TauriPlugin;
#[allow(unused_imports)]
use tauri::{AppHandle, Manager, Runtime};

/// Plugin name and the Kotlin class it loads.
pub const PLUGIN_NAME: &str = "haptics";
pub const ANDROID_PACKAGE: &str = "dev.chronoweave.tracker";
pub const ANDROID_CLASS: &str = "HapticsPlugin";

/// Haptic vocabulary shared with `apps/web/src/lib/haptics.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HapticStyle {
    Tick,
    Light,
    Medium,
    Confirm,
    Warning,
    Error,
    Pomodoro,
    Drag,
}

impl HapticStyle {
    pub const ALL: [HapticStyle; 8] = [
        HapticStyle::Tick,
        HapticStyle::Light,
        HapticStyle::Medium,
        HapticStyle::Confirm,
        HapticStyle::Warning,
        HapticStyle::Error,
        HapticStyle::Pomodoro,
        HapticStyle::Drag,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            HapticStyle::Tick => "tick",
            HapticStyle::Light => "light",
            HapticStyle::Medium => "medium",
            HapticStyle::Confirm => "confirm",
            HapticStyle::Warning => "warning",
            HapticStyle::Error => "error",
            HapticStyle::Pomodoro => "pomodoro",
            HapticStyle::Drag => "drag",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        let s = s.trim();
        Self::ALL
            .into_iter()
            .find(|st| st.as_str().eq_ignore_ascii_case(s))
    }
}

/// Wire args of the Kotlin `trigger` command (only built on Android).
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
#[derive(Debug, Serialize)]
struct TriggerArgs {
    style: &'static str,
}

#[cfg(target_os = "android")]
mod android {
    use super::*;
    use tauri::plugin::PluginHandle;

    pub struct Haptics<R: Runtime>(pub PluginHandle<R>);

    /// Fire-and-forget: the JNI call blocks, so it runs on a blocking worker
    /// and nobody awaits it.
    pub fn fire<R: Runtime>(app: &AppHandle<R>, style: HapticStyle) {
        let Some(state) = app.try_state::<Haptics<R>>() else {
            tracing::debug!("haptics plugin not registered");
            return;
        };
        let handle = state.0.clone();
        drop(tauri::async_runtime::spawn_blocking(move || {
            let args = TriggerArgs {
                style: style.as_str(),
            };
            if let Err(e) = handle.run_mobile_plugin::<serde_json::Value>("trigger", args) {
                tracing::debug!(error = %e, style = style.as_str(), "haptic not played");
            }
        }));
    }
}

/// Registers the Kotlin plugin on Android; a no-op plugin elsewhere.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    tauri::plugin::Builder::<R, ()>::new(PLUGIN_NAME)
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                let handle = _api.register_android_plugin(ANDROID_PACKAGE, ANDROID_CLASS)?;
                _app.manage(android::Haptics(handle));
            }
            Ok(())
        })
        .build()
}

fn parse_style(style: &str) -> Result<HapticStyle, String> {
    HapticStyle::parse(style).ok_or_else(|| format!("unknown haptic style: {style}"))
}

/// Plays a haptic (`tick`, `light`, `medium`, `confirm`, `warning`, `error`,
/// `pomodoro`, `drag`). Returns immediately; on desktop it only validates the style.
#[tauri::command(rename_all = "snake_case")]
pub fn haptics_trigger(app: AppHandle, style: String) -> Result<(), String> {
    let style = parse_style(&style)?;
    #[cfg(target_os = "android")]
    android::fire(&app, style);
    #[cfg(not(target_os = "android"))]
    let _ = (app, style);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn styles_round_trip() {
        for st in HapticStyle::ALL {
            assert_eq!(HapticStyle::parse(st.as_str()), Some(st));
        }
        assert_eq!(HapticStyle::parse(" Confirm "), Some(HapticStyle::Confirm));
        assert_eq!(HapticStyle::parse("buzz"), None);
        assert_eq!(HapticStyle::parse(""), None);
    }

    #[test]
    fn drag_style_is_valid() {
        assert_eq!(HapticStyle::parse("drag"), Some(HapticStyle::Drag));
        assert_eq!(HapticStyle::parse(" DRAG "), Some(HapticStyle::Drag));
        assert_eq!(HapticStyle::Drag.as_str(), "drag");
        assert_eq!(parse_style("drag"), Ok(HapticStyle::Drag));
        let v = serde_json::to_value(TriggerArgs {
            style: HapticStyle::Drag.as_str(),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "style": "drag" }));
    }

    #[test]
    fn trigger_args_wire_shape() {
        let v = serde_json::to_value(TriggerArgs {
            style: HapticStyle::Pomodoro.as_str(),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({ "style": "pomodoro" }));
    }

    #[test]
    fn command_rejects_unknown_styles() {
        assert_eq!(parse_style("tick"), Ok(HapticStyle::Tick));
        assert_eq!(
            parse_style("buzz"),
            Err("unknown haptic style: buzz".to_string())
        );
    }
}
