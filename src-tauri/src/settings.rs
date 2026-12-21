//! The person's preferences, kept as a small JSON file in the app data folder.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Hide the library to the tray when it is minimised, instead of the taskbar.
    pub hide_on_minimize: bool,
    /// Put every new capture on the clipboard straight away.
    pub copy_after_capture: bool,
    /// Open the editor after each capture.
    pub open_editor_after_capture: bool,
    /// Seconds to wait before capturing, for menus and tooltips.
    pub capture_delay: u32,
    /// Show the library when the app starts (off when launched at login).
    pub show_library_on_start: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hide_on_minimize: false,
            copy_after_capture: false,
            open_editor_after_capture: true,
            capture_delay: 0,
            show_library_on_start: true,
        }
    }
}

pub fn path(dir: &Path) -> PathBuf {
    dir.join("settings.json")
}

pub fn load(dir: &Path) -> Settings {
    std::fs::read_to_string(path(dir))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .map(sanitize)
        .unwrap_or_default()
}

pub fn save(dir: &Path, s: &Settings) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let json = serde_json::to_string_pretty(s).map_err(std::io::Error::other)?;
    std::fs::write(path(dir), json)
}

pub fn sanitize(mut s: Settings) -> Settings {
    s.capture_delay = s.capture_delay.min(30);
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_fields_use_defaults() {
        let s: Settings = serde_json::from_str(r#"{"captureDelay": 5}"#).unwrap();
        assert_eq!(s.capture_delay, 5);
        assert!(s.open_editor_after_capture);
    }

    #[test]
    fn round_trip_and_clamp() {
        let dir = std::env::temp_dir().join(format!("framecap-settings-{}", uuid::Uuid::new_v4()));
        let s = Settings { capture_delay: 99, ..Default::default() };
        save(&dir, &s).unwrap();
        assert_eq!(load(&dir).capture_delay, 30);
        let _ = std::fs::remove_dir_all(dir);
    }
}
