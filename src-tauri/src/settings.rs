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
    /// Draw the mouse pointer into captures.
    pub capture_cursor: bool,
    /// Size of the fixed-size capture box, in screen pixels.
    pub fixed_width: u32,
    pub fixed_height: u32,
    /// Saved capture setups, each optionally on its own hotkey.
    pub presets: Vec<Preset>,
    /// Video recording: record the microphone and the computer's sound.
    pub record_mic: bool,
    pub record_system: bool,
    /// Show the pointer in videos.
    pub record_cursor: bool,
    /// Highlight the pointer and show clicks in videos.
    pub record_effects: bool,
    /// Transcribe new recordings when they open in the editor.
    pub record_transcribe: bool,
    /// Blur emails, card numbers and faces in every new capture.
    pub auto_redact: bool,
}

/// A saved capture setup.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Preset {
    pub id: String,
    pub name: String,
    /// region, fullscreen, scroll, text, fixed or repeat.
    pub mode: String,
    pub delay: u32,
    pub cursor: bool,
    /// What happens after: editor, copy or library.
    pub after: String,
    /// A global hotkey such as "CommandOrControl+Alt+1", or empty.
    pub shortcut: String,
}

impl Default for Preset {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: "New preset".into(),
            mode: "region".into(),
            delay: 0,
            cursor: false,
            after: "editor".into(),
            shortcut: String::new(),
        }
    }
}

fn starter_presets() -> Vec<Preset> {
    vec![
        Preset {
            id: "menu".into(),
            name: "Menu (3 second delay)".into(),
            delay: 3,
            ..Preset::default()
        },
        Preset {
            id: "copy-area".into(),
            name: "Area straight to clipboard".into(),
            after: "copy".into(),
            ..Preset::default()
        },
        Preset {
            id: "fixed".into(),
            name: "Fixed size 1280 × 720".into(),
            mode: "fixed".into(),
            ..Preset::default()
        },
    ]
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            hide_on_minimize: false,
            copy_after_capture: false,
            open_editor_after_capture: true,
            capture_delay: 0,
            show_library_on_start: true,
            capture_cursor: false,
            fixed_width: 1280,
            fixed_height: 720,
            presets: starter_presets(),
            record_mic: true,
            record_system: true,
            record_cursor: true,
            record_effects: false,
            record_transcribe: false,
            auto_redact: false,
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
    s.fixed_width = s.fixed_width.clamp(16, 16_000);
    s.fixed_height = s.fixed_height.clamp(16, 16_000);
    for (i, p) in s.presets.iter_mut().enumerate() {
        p.delay = p.delay.min(30);
        if p.id.is_empty() {
            p.id = format!("preset-{i}");
        }
        if !matches!(p.mode.as_str(), "region" | "fullscreen" | "scroll" | "text" | "fixed" | "repeat") {
            p.mode = "region".into();
        }
        if !matches!(p.after.as_str(), "editor" | "copy" | "library") {
            p.after = "editor".into();
        }
        p.shortcut = p.shortcut.trim().to_string();
    }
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
    fn presets_are_cleaned_up() {
        let s: Settings = serde_json::from_str(r#"{"presets":[{"name":"x","mode":"bogus","after":"?","delay":99}]}"#).unwrap();
        let s = sanitize(s);
        assert_eq!(s.presets[0].mode, "region");
        assert_eq!(s.presets[0].after, "editor");
        assert_eq!(s.presets[0].delay, 30);
        assert!(!s.presets[0].id.is_empty());
        assert_eq!(Settings::default().presets.len(), 3);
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
