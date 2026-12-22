mod capture;
mod compare;
mod cursorfx;
mod drawing;
mod faces;
mod ffmpeg;
#[cfg(target_os = "macos")]
mod mac_audio;
mod recorder;
mod video;
mod library;
mod pointer;
mod settings;
mod scroll;
mod stitch;
mod updates;

use std::collections::HashMap;
use std::io::Cursor;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use capture::{FrozenScreen, Rect, WindowHit};
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ImageEncoder, RgbaImage};
use library::{CaptureMeta, Library, NewCapture, OcrJob};
use settings::Settings;
use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

pub const REGION_SHORTCUT: &str = "CommandOrControl+Shift+1";
pub const FULLSCREEN_SHORTCUT: &str = "CommandOrControl+Shift+2";
pub const LIBRARY_SHORTCUT: &str = "CommandOrControl+Alt+L";
pub const TEXT_SHORTCUT: &str = "CommandOrControl+Alt+T";
pub const SCROLL_SHORTCUT: &str = "CommandOrControl+Alt+S";
pub const REPEAT_SHORTCUT: &str = "CommandOrControl+Alt+R";
pub const VIDEO_SHORTCUT: &str = "CommandOrControl+Alt+V";

struct AppState {
    library: Mutex<Library>,
    frozen: Mutex<HashMap<String, (Opts, FrozenScreen)>>,
    cache_dir: PathBuf,
    data_dir: PathBuf,
    settings: Mutex<Settings>,
    capturing: std::sync::atomic::AtomicBool,
    /// The last area captured, in image pixels.
    last_region: Mutex<Option<Rect>>,
    /// Global hotkeys and what each one does.
    hotkeys: Mutex<Vec<(Shortcut, Hotkey)>>,
    /// What the person asked a running scrolling capture to do.
    scroll_ctl: std::sync::atomic::AtomicU8,
    /// A video recording being set up or running.
    video: Mutex<video::State>,
    /// Captures waiting for the library to hide their private details.
    redacting: Mutex<HashMap<String, std::sync::mpsc::Sender<u32>>>,
}

fn settings(app: &AppHandle) -> Settings {
    app.state::<AppState>().settings.lock().unwrap().clone()
}

type CmdResult<T> = Result<T, String>;

fn e(err: impl std::fmt::Display) -> String {
    err.to_string()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// PNG with fast compression: screenshots are big and the person is waiting.
fn encode_png(img: &RgbaImage) -> CmdResult<Vec<u8>> {
    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, CompressionType::Fast, FilterType::Adaptive)
        .write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgba8)
        .map_err(e)?;
    Ok(out)
}

// ---------------------------------------------------------------- capture flow

#[derive(Clone, Copy, PartialEq, Debug)]
enum Mode {
    Region,
    FullScreen,
    /// Select an area and copy the words in it.
    Text,
    /// Select an area, then scroll it and stitch the frames together.
    Scroll,
    /// A box of a set size follows the mouse; click to take it.
    Fixed,
    /// The same area as the last area capture, straight away.
    Repeat,
    /// Select an area, then record it as a video.
    Video,
}

/// What to do with a capture once it is in the library.
#[derive(Clone, Copy, PartialEq, Debug)]
enum After {
    Editor,
    Copy,
    Library,
}

/// One capture request: the mode plus anything a preset overrides.
#[derive(Clone, Copy, Debug)]
struct Opts {
    mode: Mode,
    delay: Option<u32>,
    cursor: Option<bool>,
    after: Option<After>,
}

impl Opts {
    fn of(mode: Mode) -> Self {
        Self { mode, delay: None, cursor: None, after: None }
    }

    fn from_preset(p: &settings::Preset) -> Self {
        Self {
            mode: Mode::parse(&p.mode),
            delay: Some(p.delay),
            cursor: Some(p.cursor),
            after: Some(match p.after.as_str() {
                "copy" => After::Copy,
                "library" => After::Library,
                _ => After::Editor,
            }),
        }
    }
}

impl Mode {
    fn parse(s: &str) -> Mode {
        match s {
            "fullscreen" => Mode::FullScreen,
            "text" => Mode::Text,
            "scroll" => Mode::Scroll,
            "fixed" => Mode::Fixed,
            "repeat" => Mode::Repeat,
            "video" => Mode::Video,
            _ => Mode::Region,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Mode::Region => "region",
            Mode::FullScreen => "fullscreen",
            Mode::Text => "text",
            Mode::Scroll => "scroll",
            Mode::Fixed => "fixed",
            Mode::Repeat => "repeat",
            Mode::Video => "video",
        }
    }
}

/// Freezes the monitor under the cursor. Region mode then shows the overlay;
/// full-screen mode stores the shot right away and opens the editor.
/// `delay` overrides the capture timer from Settings, in seconds.
fn begin_capture(app: &AppHandle, mode: Mode, delay: Option<u32>) {
    begin_with(app, Opts { delay, ..Opts::of(mode) });
}

fn begin_with(app: &AppHandle, opts: Opts) {
    use std::sync::atomic::Ordering;
    let state = app.state::<AppState>();
    // The video hotkey stops a recording that is running.
    if opts.mode == Mode::Video && video::hotkey(app) {
        return;
    }
    let busy = app.get_webview_window("overlay").is_some() || app.get_webview_window(scroll::BAR_LABEL).is_some() || video::busy(app);
    if busy || state.capturing.swap(true, Ordering::SeqCst) {
        return;
    }
    let delay = opts.delay.unwrap_or_else(|| settings(app).capture_delay);
    let app = app.clone();
    std::thread::spawn(move || {
        for left in (1..=delay).rev() {
            let _ = app.emit("capture-countdown", left);
            set_tray_tooltip(&app, &format!("Framecap: capturing in {left}…"));
            std::thread::sleep(Duration::from_secs(1));
        }
        set_tray_tooltip(&app, "Framecap");
        let result = run_capture(&app, opts);
        app.state::<AppState>().capturing.store(false, Ordering::SeqCst);
        if let Err(err) = result {
            log::error!("capture failed: {err}");
            let _ = app.emit("capture-error", err);
        }
    });
}

fn set_tray_tooltip(app: &AppHandle, text: &str) {
    if let Some(tray) = app.tray_by_id("main") {
        let _ = tray.set_tooltip(Some(text));
    }
}

/// What happens once a capture is in the library, per the person's settings.
/// A preset's choice wins over Settings.
fn after_capture(app: &AppHandle, id: &str, img: &RgbaImage, opts: Opts) -> CmdResult<()> {
    let s = settings(app);
    let (copy, editor) = match opts.after {
        Some(After::Editor) => (false, true),
        Some(After::Copy) => (true, false),
        Some(After::Library) => (false, false),
        None => (s.copy_after_capture, s.open_editor_after_capture),
    };
    if s.auto_redact && app.get_webview_window("library").is_some() {
        // Hide private details first, then copy or open what was hidden.
        let (app, id, img) = (app.clone(), id.to_string(), img.clone());
        std::thread::spawn(move || {
            let hidden = auto_redact(&app, &id, &img);
            let shown = if hidden > 0 {
                let path = app.state::<AppState>().library.lock().unwrap().edited_path(&id);
                image::open(path).map(|i| i.to_rgba8()).unwrap_or(img)
            } else {
                img
            };
            if let Err(err) = deliver(&app, &id, &shown, copy, editor, hidden) {
                let _ = app.emit("capture-error", err);
            }
        });
        return Ok(());
    }
    deliver(app, id, img, copy, editor, 0)
}

/// Asks the library to blur emails and card numbers (it reads the text) and
/// the faces found here. Returns how many things were hidden.
fn auto_redact(app: &AppHandle, id: &str, img: &RgbaImage) -> u32 {
    let faces = faces::detect(img);
    let (tx, rx) = std::sync::mpsc::channel();
    let st = app.state::<AppState>();
    st.redacting.lock().unwrap().insert(id.to_string(), tx);
    let asked = app.emit_to("library", "auto-redact", serde_json::json!({ "id": id, "faces": faces }));
    let hidden = if asked.is_ok() { rx.recv_timeout(Duration::from_secs(45)).unwrap_or(0) } else { 0 };
    st.redacting.lock().unwrap().remove(id);
    hidden
}

/// The library has finished hiding private details in a new capture.
#[tauri::command]
fn auto_redact_done(id: String, hidden: u32, state: tauri::State<'_, AppState>) {
    if let Some(tx) = state.redacting.lock().unwrap().remove(&id) {
        let _ = tx.send(hidden);
    }
}

/// Faces in a capture, for the editor's Smart Redact.
#[tauri::command]
async fn detect_faces(id: String, state: tauri::State<'_, AppState>) -> CmdResult<Vec<faces::FaceRect>> {
    let path = state.library.lock().unwrap().original_path(&id);
    let img = image::open(path).map_err(e)?.to_rgba8();
    tauri::async_runtime::spawn_blocking(move || faces::detect(&img)).await.map_err(e)
}

fn deliver(app: &AppHandle, id: &str, img: &RgbaImage, copy: bool, editor: bool, hidden: u32) -> CmdResult<()> {
    if copy
        && let Err(err) = copy_rgba(img.clone()) {
            log::warn!("copy after capture failed: {err}");
        }
    if editor {
        open_editor(app, id)?;
    } else {
        let _ = app.emit("capture-saved", (id, copy, hidden));
    }
    Ok(())
}

fn copy_rgba(img: RgbaImage) -> CmdResult<()> {
    let mut cb = arboard::Clipboard::new().map_err(e)?;
    cb.set_image(arboard::ImageData {
        width: img.width() as usize,
        height: img.height() as usize,
        bytes: img.into_raw().into(),
    })
    .map_err(e)
}

fn run_capture(app: &AppHandle, opts: Opts) -> CmdResult<()> {
    let mode = opts.mode;
    let cursor = app.cursor_position().map_err(e)?;
    let monitor = app
        .monitor_from_point(cursor.x, cursor.y)
        .map_err(e)?
        .or(app.primary_monitor().map_err(e)?)
        .ok_or("No monitor found")?;
    let pos = monitor.position();
    let size = monitor.size();
    let mut frozen = capture::freeze_monitor_at(
        cursor.x,
        cursor.y,
        (pos.x, pos.y),
        (size.width, size.height),
        monitor.scale_factor(),
    )?;
    let with_cursor = opts.cursor.unwrap_or_else(|| settings(app).capture_cursor);
    if with_cursor && mode != Mode::Text && mode != Mode::Scroll && mode != Mode::Video {
        let k = frozen.image.width() as f64 / size.width.max(1) as f64;
        let at = ((cursor.x - pos.x as f64) * k, (cursor.y - pos.y as f64) * k);
        pointer::draw(&mut frozen.image, at.0, at.1, monitor.scale_factor() * k);
    }

    let state = app.state::<AppState>();
    let last = *state.last_region.lock().unwrap();
    match (mode, last) {
        (Mode::FullScreen, _) => {
            let id = store_capture(app, &frozen.image, "", "")?;
            after_capture(app, &id, &frozen.image, opts)?;
        }
        (Mode::Repeat, Some(rect)) => {
            let img = capture::crop_px(&frozen.image, rect).ok_or("The last area is off this screen")?;
            let (source_app, title) = source_at(&frozen, rect);
            let id = store_capture(app, &img, &source_app, &title)?;
            after_capture(app, &id, &img, opts)?;
        }
        _ => {
            // With no earlier area, "repeat" asks for one.
            let opts = if mode == Mode::Repeat { Opts { mode: Mode::Region, ..opts } } else { opts };
            let token = uuid::Uuid::new_v4().to_string();
            std::fs::create_dir_all(&state.cache_dir).map_err(e)?;
            let png = encode_png(&frozen.image)?;
            std::fs::write(state.cache_dir.join(format!("frozen-{token}.png")), png).map_err(e)?;
            let logical = frozen.logical;
            state.frozen.lock().unwrap().insert(token.clone(), (opts, frozen));
            open_overlay(app, &token, logical)?;
        }
    }
    Ok(())
}

fn open_overlay(app: &AppHandle, token: &str, at: Rect) -> CmdResult<()> {
    let url = WebviewUrl::App(format!("overlay.html?token={token}").into());
    let win = WebviewWindowBuilder::new(app, "overlay", url)
        .title("Framecap capture")
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .shadow(false)
        .visible(false)
        .position(at.x, at.y)
        .inner_size(at.w, at.h)
        .build()
        .map_err(e)?;
    raise_above_menu_bar(app, &win);
    Ok(())
}

/// On macOS a normal window can't cover the menu bar, so lift the overlay to
/// the status-window level.
#[cfg(target_os = "macos")]
fn raise_above_menu_bar(app: &AppHandle, win: &tauri::WebviewWindow) {
    let win = win.clone();
    let _ = app.run_on_main_thread(move || {
        if let Ok(ptr) = win.ns_window() {
            // SAFETY: Tauri hands us a valid NSWindow pointer and we are on the main thread.
            unsafe {
                let ns: &objc2_app_kit::NSWindow = &*(ptr as *const objc2_app_kit::NSWindow);
                ns.setLevel(25); // NSStatusWindowLevel
            }
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn raise_above_menu_bar(_app: &AppHandle, _win: &tauri::WebviewWindow) {}

fn store_capture(app: &AppHandle, img: &RgbaImage, source_app: &str, title: &str) -> CmdResult<String> {
    store_media(app, img, source_app, title, None)
}

/// Adds a capture to the library. A video brings its MP4 and length; `img`
/// is then a still from it.
fn store_media(app: &AppHandle, img: &RgbaImage, source_app: &str, title: &str, video: Option<(&std::path::Path, i64)>) -> CmdResult<String> {
    let state = app.state::<AppState>();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let png = encode_png(img)?;
    let thumb = capture::thumbnail(img);
    {
        let lib = state.library.lock().unwrap();
        std::fs::write(lib.original_path(&id), png).map_err(e)?;
        if let Some((path, _)) = video {
            video::move_file(path, &lib.video_path(&id))?;
        }
        thumb.save(lib.thumb_path(&id)).map_err(e)?;
        lib.insert(&NewCapture {
            id: &id,
            created_at: now_ms(),
            width: img.width(),
            height: img.height(),
            source_app,
            source_title: title,
            duration_ms: video.map(|v| v.1.max(1)).unwrap_or(0),
        })
        .map_err(e)?;
    }
    let _ = app.emit("library-changed", &id);
    Ok(id)
}

pub(crate) fn open_editor(app: &AppHandle, id: &str) -> CmdResult<()> {
    let is_video = {
        let st = app.state::<AppState>();
        let lib = st.library.lock().unwrap();
        lib.get(id).ok().flatten().is_some_and(|m| m.duration_ms > 0)
    };
    if is_video {
        return video::open_video_editor(app, id);
    }
    let label = format!("editor-{id}");
    if let Some(w) = app.get_webview_window(&label) {
        // It may be minimised or behind other windows: bring it back.
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let url = WebviewUrl::App(format!("editor.html?id={id}").into());
    WebviewWindowBuilder::new(app, label, url)
        .title("Framecap Editor")
        .inner_size(1180.0, 800.0)
        .min_inner_size(640.0, 420.0)
        .center()
        .focused(true)
        .build()
        .map_err(e)?;
    Ok(())
}

fn show_library(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("library") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

// ---------------------------------------------------------------- commands

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OverlayData {
    image_path: String,
    mode: &'static str,
    /// Fixed-size mode: the box size in image pixels.
    fixed: Option<(u32, u32)>,
    width: f64,
    height: f64,
    windows: Vec<WindowHit>,
}

#[tauri::command]
fn get_overlay(token: String, state: tauri::State<'_, AppState>) -> CmdResult<OverlayData> {
    let frozen = state.frozen.lock().unwrap();
    let (opts, f) = frozen.get(&token).ok_or("This capture has expired")?;
    let s = state.settings.lock().unwrap().clone();
    Ok(OverlayData {
        mode: opts.mode.name(),
        fixed: (opts.mode == Mode::Fixed).then_some((s.fixed_width, s.fixed_height)),
        image_path: state
            .cache_dir
            .join(format!("frozen-{token}.png"))
            .to_string_lossy()
            .into_owned(),
        width: f.logical.w,
        height: f.logical.h,
        windows: f.windows.clone(),
    })
}

fn discard_frozen(app: &AppHandle, token: &str) -> Option<(Opts, FrozenScreen)> {
    let state = app.state::<AppState>();
    let _ = std::fs::remove_file(state.cache_dir.join(format!("frozen-{token}.png")));
    if let Some(w) = app.get_webview_window("overlay") {
        let _ = w.destroy();
    }
    state.frozen.lock().unwrap().remove(token)
}

#[tauri::command]
fn cancel_region(app: AppHandle, token: String) {
    discard_frozen(&app, &token);
}

/// Crops the frozen screen to the chosen region (or the whole screen when
/// `rect` is empty), saves it to the library and opens the editor.
#[tauri::command]
async fn finish_region(app: AppHandle, token: String, rect: Option<Rect>) -> CmdResult<String> {
    // `rect` is in image pixels; none means the whole screen.
    let (opts, frozen) = discard_frozen(&app, &token).ok_or("This capture has expired")?;
    let mode = opts.mode;
    let (w, h) = (frozen.image.width() as f64, frozen.image.height() as f64);
    let rect = rect.unwrap_or(Rect { x: 0.0, y: 0.0, w, h });
    let img = capture::crop_px(&frozen.image, rect).ok_or("The selected area is empty")?;
    if mode == Mode::Text {
        open_grab_text(&app, &img)?;
        return Ok(String::new());
    }
    let (source_app, title) = source_at(&frozen, rect);
    if mode == Mode::Video {
        let clipped = capture::clip_rect(rect, w, h).ok_or("The selected area is empty")?;
        video::prepare(&app, &frozen, clipped, source_app, title)?;
        return Ok(String::new());
    }
    if mode == Mode::Scroll {
        let clipped = capture::clip_rect(rect, w, h).ok_or("The selected area is empty")?;
        scroll::start(&app, &frozen, clipped, source_app, title, opts);
        return Ok(String::new());
    }
    remember_region(&app, rect);
    let id = store_capture(&app, &img, &source_app, &title)?;
    after_capture(&app, &id, &img, opts)?;
    Ok(id)
}

/// The front-most window under the centre of `rect`, for the library's credits.
fn source_at(frozen: &FrozenScreen, rect: Rect) -> (String, String) {
    let (cx, cy) = (rect.x + rect.w / 2.0, rect.y + rect.h / 2.0);
    frozen
        .windows
        .iter()
        .find(|wh| {
            let r = wh.rect;
            cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h
        })
        .map(|s| (s.app.clone(), s.title.clone()))
        .unwrap_or_default()
}

/// Keeps the last area so "Repeat last area" can take it again.
fn remember_region(app: &AppHandle, rect: Rect) {
    let state = app.state::<AppState>();
    *state.last_region.lock().unwrap() = Some(rect);
    if let Ok(json) = serde_json::to_string(&rect) {
        let _ = std::fs::write(state.data_dir.join("last-region.json"), json);
    }
}

/// Shows the Grab Text window, which reads the words in `img`.
fn open_grab_text(app: &AppHandle, img: &RgbaImage) -> CmdResult<()> {
    let state = app.state::<AppState>();
    std::fs::create_dir_all(&state.cache_dir).map_err(e)?;
    let id = uuid::Uuid::new_v4().simple().to_string();
    let path = state.cache_dir.join(format!("grab-{id}.png"));
    std::fs::write(&path, encode_png(img)?).map_err(e)?;
    let arg = percent_encode(&path.to_string_lossy());
    let url = WebviewUrl::App(format!("text.html?img={arg}").into());
    WebviewWindowBuilder::new(app, format!("text-{id}"), url)
        .title("Grab Text · Framecap")
        .inner_size(620.0, 560.0)
        .min_inner_size(420.0, 360.0)
        .center()
        .focused(true)
        .build()
        .map_err(e)?;
    Ok(())
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Starts a capture from a button. The calling window hides first so it
/// isn't in the shot.
#[tauri::command]
async fn start_capture(
    app: AppHandle,
    window: tauri::Window,
    mode: String,
    delay: Option<u32>,
) -> CmdResult<()> {
    step_aside(&window);
    begin_capture(&app, Mode::parse(&mode), delay);
    Ok(())
}

/// Gets the calling window out of the shot. The library hides to the tray;
/// an editor is minimised so it's still there if the person cancels.
fn step_aside(window: &tauri::Window) {
    if window.label().starts_with("editor-") {
        let _ = window.minimize();
    } else {
        let _ = window.hide();
    }
    std::thread::sleep(Duration::from_millis(300));
}

#[tauri::command]
fn get_settings(state: tauri::State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn set_settings(app: AppHandle, new: Settings, state: tauri::State<'_, AppState>) -> CmdResult<Settings> {
    let new = settings::sanitize(new);
    settings::save(&state.data_dir, &new).map_err(e)?;
    let presets_changed = state.settings.lock().unwrap().presets != new.presets;
    *state.settings.lock().unwrap() = new.clone();
    let _ = app.emit("settings-changed", &new);
    if presets_changed {
        refresh_tray_menu(&app);
        let problems = register_hotkeys(&app);
        if !problems.is_empty() {
            return Err(problems.join(" "));
        }
    }
    Ok(new)
}

/// Runs a preset from a button. The calling window steps aside first.
#[tauri::command]
async fn run_preset(app: AppHandle, window: tauri::Window, id: String) -> CmdResult<()> {
    let preset = settings(&app).presets.into_iter().find(|p| p.id == id).ok_or("That preset no longer exists")?;
    step_aside(&window);
    begin_with(&app, Opts::from_preset(&preset));
    Ok(())
}

#[derive(Clone, Copy, Debug)]
enum Hotkey {
    Capture(Opts),
    Library,
}

/// (Re)registers every global hotkey: the built-in ones and each preset's.
/// Returns a sentence for each preset hotkey that couldn't be set.
fn register_hotkeys(app: &AppHandle) -> Vec<String> {
    let gs = app.global_shortcut();
    let _ = gs.unregister_all();
    let mut wanted: Vec<(String, Hotkey, Option<String>)> = vec![
        (REGION_SHORTCUT.into(), Hotkey::Capture(Opts::of(Mode::Region)), None),
        (FULLSCREEN_SHORTCUT.into(), Hotkey::Capture(Opts::of(Mode::FullScreen)), None),
        (TEXT_SHORTCUT.into(), Hotkey::Capture(Opts::of(Mode::Text)), None),
        (SCROLL_SHORTCUT.into(), Hotkey::Capture(Opts::of(Mode::Scroll)), None),
        (REPEAT_SHORTCUT.into(), Hotkey::Capture(Opts::of(Mode::Repeat)), None),
        (VIDEO_SHORTCUT.into(), Hotkey::Capture(Opts::of(Mode::Video)), None),
        (LIBRARY_SHORTCUT.into(), Hotkey::Library, None),
    ];
    // Print Screen is often taken by the Windows Snipping Tool; try anyway.
    #[cfg(target_os = "windows")]
    wanted.push(("PrintScreen".into(), Hotkey::Capture(Opts::of(Mode::Region)), None));
    for p in settings(app).presets {
        if !p.shortcut.is_empty() {
            wanted.push((p.shortcut.clone(), Hotkey::Capture(Opts::from_preset(&p)), Some(p.name.clone())));
        }
    }
    let mut table = Vec::new();
    let mut problems = Vec::new();
    for (text, action, preset) in wanted {
        let parsed = text.parse::<Shortcut>();
        let ok = match &parsed {
            Ok(sc) if table.iter().any(|(t, _): &(Shortcut, Hotkey)| t == sc) => false,
            Ok(sc) => gs.register(*sc).is_ok(),
            Err(_) => false,
        };
        if ok {
            table.push((parsed.unwrap(), action));
        } else if let Some(name) = preset {
            problems.push(format!("The hotkey for \"{name}\" couldn't be set: it's already in use."));
        } else {
            log::warn!("could not register {text}");
        }
    }
    *app.state::<AppState>().hotkeys.lock().unwrap() = table;
    problems
}

#[tauri::command]
fn get_launch_at_login(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn set_launch_at_login(app: AppHandle, enabled: bool) -> CmdResult<bool> {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(e)?;
    Ok(al.is_enabled().unwrap_or(enabled))
}

#[tauri::command]
async fn open_data_folder(app: AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<()> {
    use tauri_plugin_opener::OpenerExt;
    app.opener()
        .open_path(state.data_dir.join("captures").to_string_lossy(), None::<&str>)
        .map_err(e)
}

#[tauri::command]
async fn list_captures(query: Option<String>, state: tauri::State<'_, AppState>) -> CmdResult<Vec<CaptureMeta>> {
    state.library.lock().unwrap().list(query.as_deref(), 500).map_err(e)
}

/// Search by description, already understood by the library window.
#[tauri::command]
async fn search_captures(filter: library::SearchFilter, state: tauri::State<'_, AppState>) -> CmdResult<Vec<CaptureMeta>> {
    state.library.lock().unwrap().search(&filter, 500).map_err(e)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureDetail {
    meta: CaptureMeta,
    annotations: Option<String>,
}

#[tauri::command]
async fn get_capture(id: String, state: tauri::State<'_, AppState>) -> CmdResult<CaptureDetail> {
    let lib = state.library.lock().unwrap();
    let meta = lib.get(&id).map_err(e)?.ok_or("Capture not found")?;
    let annotations = std::fs::read_to_string(lib.annotations_path(&id)).ok();
    Ok(CaptureDetail { meta, annotations })
}

#[tauri::command]
async fn read_original(id: String, state: tauri::State<'_, AppState>) -> CmdResult<Response> {
    let path = state.library.lock().unwrap().original_path(&id);
    Ok(Response::new(std::fs::read(path).map_err(e)?))
}

/// The capture as it looks now: the edited image if there is one.
#[tauri::command]
async fn read_image(id: String, state: tauri::State<'_, AppState>) -> CmdResult<Response> {
    let path = {
        let lib = state.library.lock().unwrap();
        let meta = lib.get(&id).map_err(e)?.ok_or("Capture not found")?;
        PathBuf::from(meta.image_path)
    };
    Ok(Response::new(std::fs::read(path).map_err(e)?))
}

fn raw_body(request: &Request) -> CmdResult<Vec<u8>> {
    match request.body() {
        InvokeBody::Raw(b) => Ok(b.clone()),
        _ => Err("Expected image bytes".into()),
    }
}

/// The editor sends one body: a 4-byte little-endian length, the annotations
/// JSON, then the flattened PNG.
fn split_edit_body(body: &[u8]) -> CmdResult<(String, Vec<u8>)> {
    if body.len() < 4 {
        return Err("Empty save".into());
    }
    let n = u32::from_le_bytes([body[0], body[1], body[2], body[3]]) as usize;
    let rest = &body[4..];
    if n > rest.len() {
        return Err("Malformed save".into());
    }
    let json = String::from_utf8(rest[..n].to_vec()).map_err(e)?;
    Ok((json, rest[n..].to_vec()))
}

fn header(request: &Request, name: &str) -> CmdResult<String> {
    let v = request
        .headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| format!("Missing {name}"))?;
    Ok(percent_decode(v))
}

/// Saves the editor's annotations and the flattened PNG.
#[tauri::command]
async fn save_edit(app: AppHandle, request: Request<'_>, state: tauri::State<'_, AppState>) -> CmdResult<()> {
    let id = header(&request, "x-capture-id")?;
    let (annotations, png) = split_edit_body(&raw_body(&request)?)?;
    let lib = state.library.lock().unwrap();
    if !lib.exists(&id).map_err(e)? {
        return Err("Capture not found".into());
    }
    let has_edits = annotations != "null";
    if has_edits {
        let img = image::load_from_memory(&png).map_err(e)?.to_rgba8();
        std::fs::write(lib.edited_path(&id), &png).map_err(e)?;
        std::fs::write(lib.annotations_path(&id), &annotations).map_err(e)?;
        capture::thumbnail(&img).save(lib.thumb_path(&id)).map_err(e)?;
    } else {
        let _ = std::fs::remove_file(lib.edited_path(&id));
        let _ = std::fs::remove_file(lib.annotations_path(&id));
        if let Ok(orig) = image::open(lib.original_path(&id)) {
            capture::thumbnail(&orig.to_rgba8()).save(lib.thumb_path(&id)).map_err(e)?;
        }
    }
    lib.set_has_edits(&id, has_edits).map_err(e)?;
    drop(lib);
    let _ = app.emit("library-changed", &id);
    Ok(())
}

/// Saves a PNG made in the app (a guide from a template) as a new capture
/// and opens it in the editor.
#[tauri::command]
async fn add_image(app: AppHandle, request: Request<'_>) -> CmdResult<String> {
    let body = raw_body(&request)?;
    let title = percent_decode(&header(&request, "x-title").unwrap_or_default());
    let img = image::load_from_memory_with_format(&body, image::ImageFormat::Png).map_err(e)?.to_rgba8();
    let id = store_capture(&app, &img, "Framecap", &title)?;
    open_editor(&app, &id)?;
    Ok(id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompareResult {
    /// The new capture with the changes boxed, if anything changed.
    id: Option<String>,
    count: usize,
    changed: f64,
    size_differs: bool,
}

/// Compares two captures and saves the newer one with every change boxed
/// in red, as editable marks.
#[tauri::command]
async fn compare_captures(app: AppHandle, a: String, b: String) -> CmdResult<CompareResult> {
    let (older, newer, title) = {
        let st = app.state::<AppState>();
        let lib = st.library.lock().unwrap();
        let ma = lib.get(&a).map_err(e)?.ok_or("Capture not found")?;
        let mb = lib.get(&b).map_err(e)?.ok_or("Capture not found")?;
        let (o, n) = if ma.created_at <= mb.created_at { (ma, mb) } else { (mb, ma) };
        let title = [n.source_title.as_str(), n.source_app.as_str()].into_iter().find(|s| !s.is_empty()).unwrap_or("Screenshot").to_string();
        (lib.original_path(&o.id), lib.original_path(&n.id), title)
    };
    let older = image::open(older).map_err(e)?.to_rgba8();
    let newer = image::open(newer).map_err(e)?.to_rgba8();
    let diff = tauri::async_runtime::spawn_blocking({
        let (o, n) = (older.clone(), newer.clone());
        move || compare::changed_regions(&o, &n)
    })
    .await
    .map_err(e)?;
    let mut result = CompareResult { id: None, count: diff.rects.len(), changed: diff.changed, size_differs: diff.size_differs };
    if diff.rects.is_empty() {
        return Ok(result);
    }
    let id = store_capture(&app, &newer, "Framecap", &format!("What changed: {title}"))?;
    let mut boxed = newer;
    compare::draw_boxes(&mut boxed, &diff.rects, 3);
    {
        let st = app.state::<AppState>();
        let lib = st.library.lock().unwrap();
        std::fs::write(lib.edited_path(&id), encode_png(&boxed)?).map_err(e)?;
        std::fs::write(lib.annotations_path(&id), compare::annotations(&diff.rects)).map_err(e)?;
        capture::thumbnail(&boxed).save(lib.thumb_path(&id)).map_err(e)?;
        lib.set_has_edits(&id, true).map_err(e)?;
    }
    let _ = app.emit("library-changed", &id);
    open_editor(&app, &id)?;
    result.id = Some(id);
    Ok(result)
}

#[tauri::command]
async fn copy_image(request: Request<'_>) -> CmdResult<()> {
    let png = raw_body(&request)?;
    copy_rgba(image::load_from_memory(&png).map_err(e)?.to_rgba8())
}

#[tauri::command]
async fn copy_text(text: String) -> CmdResult<()> {
    arboard::Clipboard::new().map_err(e)?.set_text(text).map_err(e)
}

/// A table as HTML (Excel and Word paste it as cells) with tab-separated
/// text for everything else.
#[tauri::command]
async fn copy_table(html: String, text: String) -> CmdResult<()> {
    arboard::Clipboard::new().map_err(e)?.set_html(html, Some(text)).map_err(e)
}

#[tauri::command]
async fn copy_capture(id: String, state: tauri::State<'_, AppState>) -> CmdResult<()> {
    let path = {
        let lib = state.library.lock().unwrap();
        let meta = lib.get(&id).map_err(e)?.ok_or("Capture not found")?;
        PathBuf::from(meta.image_path)
    };
    copy_rgba(image::open(path).map_err(e)?.to_rgba8())
}

/// Writes the image to a path the person chose in the save dialog. The format
/// follows the file extension (PNG or JPEG).
#[tauri::command]
async fn export_image(request: Request<'_>) -> CmdResult<()> {
    let path = PathBuf::from(header(&request, "x-path")?);
    let png = raw_body(&request)?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("png")
        .to_lowercase();
    if ext == "jpg" || ext == "jpeg" {
        let img = image::load_from_memory(&png).map_err(e)?.to_rgb8();
        let mut buf = Cursor::new(Vec::new());
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, 92)
            .encode_image(&img)
            .map_err(e)?;
        std::fs::write(path, buf.into_inner()).map_err(e)
    } else {
        std::fs::write(path, png).map_err(e)
    }
}

#[tauri::command]
async fn delete_capture(app: AppHandle, id: String, state: tauri::State<'_, AppState>) -> CmdResult<()> {
    state.library.lock().unwrap().delete(&id).map_err(e)?;
    if let Some(w) = app.get_webview_window(&format!("editor-{id}")) {
        let _ = w.destroy();
    }
    let _ = app.emit("library-changed", &id);
    Ok(())
}

#[tauri::command]
async fn pending_ocr(state: tauri::State<'_, AppState>) -> CmdResult<Vec<OcrJob>> {
    state.library.lock().unwrap().pending_ocr(20).map_err(e)
}

#[tauri::command]
async fn set_ocr_text(app: AppHandle, id: String, text: String, state: tauri::State<'_, AppState>) -> CmdResult<()> {
    state.library.lock().unwrap().set_ocr_text(&id, &text).map_err(e)?;
    let _ = app.emit("library-changed", &id);
    Ok(())
}

#[tauri::command]
async fn open_library(app: AppHandle) {
    show_library(&app);
}

/// Opens another capture in place of the calling editor window.
#[tauri::command]
async fn switch_capture(app: AppHandle, window: tauri::Window, id: String) -> CmdResult<()> {
    open_editor(&app, &id)?;
    if window.label() != format!("editor-{id}") {
        let _ = window.destroy();
    }
    Ok(())
}

#[tauri::command]
async fn open_capture(app: AppHandle, id: String) -> CmdResult<()> {
    open_editor(&app, &id)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Shortcuts {
    region: &'static str,
    full_screen: &'static str,
    library: &'static str,
    text: &'static str,
    scroll: &'static str,
    repeat: &'static str,
    video: &'static str,
}

/// The Done and Cancel buttons of a scrolling capture.
#[tauri::command]
fn scroll_control(app: AppHandle, action: String) {
    let v = if action == "cancel" { scroll::CANCEL } else { scroll::DONE };
    app.state::<AppState>().scroll_ctl.store(v, std::sync::atomic::Ordering::SeqCst);
}

#[tauri::command]
fn get_shortcuts() -> Shortcuts {
    Shortcuts {
        region: REGION_SHORTCUT,
        full_screen: FULLSCREEN_SHORTCUT,
        library: LIBRARY_SHORTCUT,
        text: TEXT_SHORTCUT,
        scroll: SCROLL_SHORTCUT,
        repeat: REPEAT_SHORTCUT,
        video: VIDEO_SHORTCUT,
    }
}

/// Header values must be ASCII, so the frontend percent-encodes them.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len()
            && let Ok(b) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(b);
                i += 3;
                continue;
            }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

// ---------------------------------------------------------------- app setup

fn tray_menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let region = MenuItem::with_id(app, "region", "Capture area or window", true, Some(REGION_SHORTCUT))?;
    let full = MenuItem::with_id(app, "fullscreen", "Capture full screen", true, Some(FULLSCREEN_SHORTCUT))?;
    let scrolling = MenuItem::with_id(app, "scroll", "Scrolling capture", true, Some(SCROLL_SHORTCUT))?;
    let text = MenuItem::with_id(app, "text", "Grab text", true, Some(TEXT_SHORTCUT))?;
    let record = MenuItem::with_id(app, "video", "Record video", true, Some(VIDEO_SHORTCUT))?;
    let fixed = MenuItem::with_id(app, "fixed", "Fixed-size capture", true, None::<&str>)?;
    let repeat = MenuItem::with_id(app, "repeat", "Repeat last area", true, Some(REPEAT_SHORTCUT))?;
    let delayed = MenuItem::with_id(app, "region-delay", "Capture area in 5 seconds", true, None::<&str>)?;
    let presets = Submenu::with_id(app, "presets", "Presets", true)?;
    let list = settings(app).presets;
    if list.is_empty() {
        presets.append(&MenuItem::with_id(app, "no-presets", "No presets yet", false, None::<&str>)?)?;
    }
    for p in list {
        let accel = (!p.shortcut.is_empty()).then_some(p.shortcut.as_str());
        presets.append(&MenuItem::with_id(app, format!("preset:{}", p.id), &p.name, true, accel)?)?;
    }
    let library = MenuItem::with_id(app, "library", "Open Framecap", true, Some(LIBRARY_SHORTCUT))?;
    let prefs = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Framecap", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    Menu::with_items(
        app,
        &[&region, &full, &scrolling, &record, &text, &fixed, &repeat, &delayed, &sep1, &presets, &sep2, &library, &prefs, &sep3, &quit],
    )
}

fn refresh_tray_menu(app: &AppHandle) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("main"), tray_menu(app)) {
        let _ = tray.set_menu(Some(menu));
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let menu = tray_menu(app)?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Framecap")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "region" => begin_capture(app, Mode::Region, None),
            "fullscreen" => begin_capture(app, Mode::FullScreen, None),
            "scroll" => begin_capture(app, Mode::Scroll, None),
            "text" => begin_capture(app, Mode::Text, None),
            "video" => begin_capture(app, Mode::Video, None),
            "fixed" => begin_capture(app, Mode::Fixed, None),
            "repeat" => begin_capture(app, Mode::Repeat, None),
            id if id.starts_with("preset:") => {
                let id = &id["preset:".len()..];
                if let Some(p) = settings(app).presets.into_iter().find(|p| p.id == id) {
                    begin_with(app, Opts::from_preset(&p));
                }
            }
            "region-delay" => begin_capture(app, Mode::Region, Some(5)),
            "library" => show_library(app),
            "settings" => {
                show_library(app);
                let _ = app.emit_to("library", "open-settings", ());
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // A left click on the tray icon opens the library, like Snagit.
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_library(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            // Starting Framecap again just brings the open one forward.
            show_library(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            // framecap.log in the app's log folder, so problems on someone's
            // computer can be looked into afterwards.
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir { file_name: Some("framecap".into()) }),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                ])
                .max_file_size(2_000_000)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                .build(),
        )
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let found = app
                        .state::<AppState>()
                        .hotkeys
                        .lock()
                        .unwrap()
                        .iter()
                        .find(|(s, _)| s == shortcut)
                        .map(|(_, h)| *h);
                    match found {
                        Some(Hotkey::Capture(opts)) => begin_with(app, opts),
                        Some(Hotkey::Library) => show_library(app),
                        // Esc is only registered while a scrolling capture runs.
                        None => scroll::escape(app),
                    }
                })
                .build(),
        )
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let cache_dir = app.path().app_cache_dir()?;
            // Grab Text images are only needed while their window is open.
            if let Ok(dir) = std::fs::read_dir(&cache_dir) {
                for f in dir.flatten() {
                    if f.file_name().to_string_lossy().starts_with("grab-") {
                        let _ = std::fs::remove_file(f.path());
                    }
                }
            }
            let library = Library::open(&data_dir).map_err(|err| format!("Could not open the library: {err}"))?;
            let prefs = settings::load(&data_dir);
            let start_hidden = std::env::args().any(|a| a == "--minimized") || !prefs.show_library_on_start;
            app.manage(AppState {
                library: Mutex::new(library),
                frozen: Mutex::new(HashMap::new()),
                cache_dir,
                data_dir: data_dir.clone(),
                settings: Mutex::new(prefs),
                capturing: std::sync::atomic::AtomicBool::new(false),
                scroll_ctl: std::sync::atomic::AtomicU8::new(0),
                video: Mutex::new(video::State::default()),
                redacting: Mutex::new(HashMap::new()),
                last_region: Mutex::new(
                    std::fs::read_to_string(data_dir.join("last-region.json"))
                        .ok()
                        .and_then(|s| serde_json::from_str(&s).ok()),
                ),
                hotkeys: Mutex::new(Vec::new()),
            });
            if !start_hidden {
                show_library(app.handle());
            }

            let handle = app.handle();
            build_tray(handle)?;
            for problem in register_hotkeys(handle) {
                log::warn!("{problem}");
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "library" {
                return;
            }
            match event {
                // Closing the library keeps Framecap running in the tray.
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                // Minimising keeps it on the taskbar unless the person chose to hide it.
                tauri::WindowEvent::Resized(_) => {
                    let to_tray = settings(window.app_handle()).hide_on_minimize;
                    if to_tray && window.is_minimized().unwrap_or(false) {
                        let _ = window.hide();
                    }
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_overlay,
            cancel_region,
            finish_region,
            start_capture,
            list_captures,
            get_capture,
            read_original,
            read_image,
            video::rec_sound,
            video::set_rec_sound,
            video::rec_start,
            video::rec_control,
            video::open_presenter,
            video::present_record,
            video::video_info,
            video::video_strip,
            video::export_video,
            video::save_video_edits,
            video::save_video_frame,
            video::save_video_clip,
            video::combine_videos,
            video::rec_draw,
            video::rec_ink,
            video::video_speech,
            video::save_transcript,
            video::load_transcript,
            video::take_auto_transcribe,
            video::save_text_file,
            compare_captures,
            search_captures,
            auto_redact_done,
            detect_faces,
            copy_table,
            updates::check_update,
            updates::install_update,
            save_edit,
            copy_image,
            copy_capture,
            copy_text,
            export_image,
            delete_capture,
            pending_ocr,
            set_ocr_text,
            open_capture,
            open_library,
            switch_capture,
            get_shortcuts,
            get_settings,
            set_settings,
            get_launch_at_login,
            set_launch_at_login,
            open_data_folder,
            scroll_control,
            run_preset,
            add_image,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Framecap");
}

#[cfg(test)]
mod tests {
    use super::percent_decode;

    #[test]
    fn decodes_percent_encoding() {
        assert_eq!(percent_decode("C%3A%5CUsers%5Cm%C3%A9%2Fa.png"), "C:\\Users\\mé/a.png");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
    }

    #[test]
    fn splits_edit_body() {
        let json = b"{\"a\":1}";
        let mut body = (json.len() as u32).to_le_bytes().to_vec();
        body.extend_from_slice(json);
        body.extend_from_slice(&[1, 2, 3]);
        let (j, png) = super::split_edit_body(&body).unwrap();
        assert_eq!(j, "{\"a\":1}");
        assert_eq!(png, vec![1, 2, 3]);
        assert!(super::split_edit_body(&[9, 0, 0, 0, 1]).is_err());
    }
}
