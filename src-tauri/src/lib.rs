mod capture;
mod library;
mod settings;
mod scroll;
mod stitch;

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
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

pub const REGION_SHORTCUT: &str = "CommandOrControl+Shift+1";
pub const FULLSCREEN_SHORTCUT: &str = "CommandOrControl+Shift+2";
pub const LIBRARY_SHORTCUT: &str = "CommandOrControl+Alt+L";
pub const TEXT_SHORTCUT: &str = "CommandOrControl+Alt+T";
pub const SCROLL_SHORTCUT: &str = "CommandOrControl+Alt+S";

struct AppState {
    library: Mutex<Library>,
    frozen: Mutex<HashMap<String, (Mode, FrozenScreen)>>,
    cache_dir: PathBuf,
    data_dir: PathBuf,
    settings: Mutex<Settings>,
    capturing: std::sync::atomic::AtomicBool,
    /// What the person asked a running scrolling capture to do.
    scroll_ctl: std::sync::atomic::AtomicU8,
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
}

impl Mode {
    fn parse(s: &str) -> Mode {
        match s {
            "fullscreen" => Mode::FullScreen,
            "text" => Mode::Text,
            "scroll" => Mode::Scroll,
            _ => Mode::Region,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Mode::Region => "region",
            Mode::FullScreen => "fullscreen",
            Mode::Text => "text",
            Mode::Scroll => "scroll",
        }
    }
}

/// Freezes the monitor under the cursor. Region mode then shows the overlay;
/// full-screen mode stores the shot right away and opens the editor.
/// `delay` overrides the capture timer from Settings, in seconds.
fn begin_capture(app: &AppHandle, mode: Mode, delay: Option<u32>) {
    use std::sync::atomic::Ordering;
    let state = app.state::<AppState>();
    let busy = app.get_webview_window("overlay").is_some() || app.get_webview_window(scroll::BAR_LABEL).is_some();
    if busy || state.capturing.swap(true, Ordering::SeqCst) {
        return;
    }
    let delay = delay.unwrap_or_else(|| settings(app).capture_delay);
    let app = app.clone();
    std::thread::spawn(move || {
        for left in (1..=delay).rev() {
            let _ = app.emit("capture-countdown", left);
            set_tray_tooltip(&app, &format!("Framecap: capturing in {left}…"));
            std::thread::sleep(Duration::from_secs(1));
        }
        set_tray_tooltip(&app, "Framecap");
        let result = run_capture(&app, mode);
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
fn after_capture(app: &AppHandle, id: &str, img: &RgbaImage) -> CmdResult<()> {
    let s = settings(app);
    if s.copy_after_capture
        && let Err(err) = copy_rgba(img.clone()) {
            log::warn!("copy after capture failed: {err}");
        }
    if s.open_editor_after_capture {
        open_editor(app, id)?;
    } else {
        let _ = app.emit("capture-saved", id);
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

fn run_capture(app: &AppHandle, mode: Mode) -> CmdResult<()> {
    let cursor = app.cursor_position().map_err(e)?;
    let monitor = app
        .monitor_from_point(cursor.x, cursor.y)
        .map_err(e)?
        .or(app.primary_monitor().map_err(e)?)
        .ok_or("No monitor found")?;
    let pos = monitor.position();
    let size = monitor.size();
    let frozen = capture::freeze_monitor_at(
        cursor.x,
        cursor.y,
        (pos.x, pos.y),
        (size.width, size.height),
        monitor.scale_factor(),
    )?;

    let state = app.state::<AppState>();
    match mode {
        Mode::FullScreen => {
            let id = store_capture(app, &frozen.image, "", "")?;
            after_capture(app, &id, &frozen.image)?;
        }
        Mode::Region | Mode::Text | Mode::Scroll => {
            let token = uuid::Uuid::new_v4().to_string();
            std::fs::create_dir_all(&state.cache_dir).map_err(e)?;
            let png = encode_png(&frozen.image)?;
            std::fs::write(state.cache_dir.join(format!("frozen-{token}.png")), png).map_err(e)?;
            let logical = frozen.logical;
            state.frozen.lock().unwrap().insert(token.clone(), (mode, frozen));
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
    let state = app.state::<AppState>();
    let id = uuid::Uuid::new_v4().simple().to_string();
    let png = encode_png(img)?;
    let thumb = capture::thumbnail(img);
    {
        let lib = state.library.lock().unwrap();
        std::fs::write(lib.original_path(&id), png).map_err(e)?;
        thumb.save(lib.thumb_path(&id)).map_err(e)?;
        lib.insert(&NewCapture {
            id: &id,
            created_at: now_ms(),
            width: img.width(),
            height: img.height(),
            source_app,
            source_title: title,
        })
        .map_err(e)?;
    }
    let _ = app.emit("library-changed", &id);
    Ok(id)
}

fn open_editor(app: &AppHandle, id: &str) -> CmdResult<()> {
    let label = format!("editor-{id}");
    if let Some(w) = app.get_webview_window(&label) {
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
    width: f64,
    height: f64,
    windows: Vec<WindowHit>,
}

#[tauri::command]
fn get_overlay(token: String, state: tauri::State<'_, AppState>) -> CmdResult<OverlayData> {
    let frozen = state.frozen.lock().unwrap();
    let (mode, f) = frozen.get(&token).ok_or("This capture has expired")?;
    Ok(OverlayData {
        mode: mode.name(),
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

fn discard_frozen(app: &AppHandle, token: &str) -> Option<(Mode, FrozenScreen)> {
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
    let (mode, frozen) = discard_frozen(&app, &token).ok_or("This capture has expired")?;
    let (w, h) = (frozen.image.width() as f64, frozen.image.height() as f64);
    let rect = rect.unwrap_or(Rect { x: 0.0, y: 0.0, w, h });
    let img = capture::crop_px(&frozen.image, rect).ok_or("The selected area is empty")?;
    if mode == Mode::Text {
        open_grab_text(&app, &img)?;
        return Ok(String::new());
    }
    // Credit the front-most window under the centre of the selection.
    let (cx, cy) = (rect.x + rect.w / 2.0, rect.y + rect.h / 2.0);
    let source = frozen.windows.iter().find(|wh| {
        let r = wh.rect;
        cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h
    });
    let (source_app, title) = source.map(|s| (s.app.as_str(), s.title.as_str())).unwrap_or(("", ""));
    if mode == Mode::Scroll {
        let clipped = capture::clip_rect(rect, w, h).ok_or("The selected area is empty")?;
        scroll::start(&app, &frozen, clipped, source_app.to_string(), title.to_string());
        return Ok(String::new());
    }
    let id = store_capture(&app, &img, source_app, title)?;
    after_capture(&app, &id, &img)?;
    Ok(id)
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
    // The library hides to the tray; an editor is minimised so it's still
    // there if the person cancels.
    if window.label().starts_with("editor-") {
        let _ = window.minimize();
    } else {
        let _ = window.hide();
    }
    std::thread::sleep(Duration::from_millis(300));
    begin_capture(&app, Mode::parse(&mode), delay);
    Ok(())
}

#[tauri::command]
fn get_settings(state: tauri::State<AppState>) -> Settings {
    state.settings.lock().unwrap().clone()
}

#[tauri::command]
fn set_settings(app: AppHandle, new: Settings, state: tauri::State<'_, AppState>) -> CmdResult<Settings> {
    let new = settings::sanitize(new);
    settings::save(&state.data_dir, &new).map_err(e)?;
    *state.settings.lock().unwrap() = new.clone();
    let _ = app.emit("settings-changed", &new);
    Ok(new)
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

#[tauri::command]
async fn copy_image(request: Request<'_>) -> CmdResult<()> {
    let png = raw_body(&request)?;
    copy_rgba(image::load_from_memory(&png).map_err(e)?.to_rgba8())
}

#[tauri::command]
async fn copy_text(text: String) -> CmdResult<()> {
    arboard::Clipboard::new().map_err(e)?.set_text(text).map_err(e)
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

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let region = MenuItem::with_id(app, "region", "Capture area or window", true, Some(REGION_SHORTCUT))?;
    let full = MenuItem::with_id(app, "fullscreen", "Capture full screen", true, Some(FULLSCREEN_SHORTCUT))?;
    let scrolling = MenuItem::with_id(app, "scroll", "Scrolling capture", true, Some(SCROLL_SHORTCUT))?;
    let text = MenuItem::with_id(app, "text", "Grab text", true, Some(TEXT_SHORTCUT))?;
    let delayed = MenuItem::with_id(app, "region-delay", "Capture area in 5 seconds", true, None::<&str>)?;
    let library = MenuItem::with_id(app, "library", "Open Framecap", true, None::<&str>)?;
    let prefs = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Framecap", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(app, &[&region, &full, &scrolling, &text, &delayed, &sep1, &library, &prefs, &sep2, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main")
        .tooltip("Framecap")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "region" => begin_capture(app, Mode::Region, None),
            "fullscreen" => begin_capture(app, Mode::FullScreen, None),
            "scroll" => begin_capture(app, Mode::Scroll, None),
            "text" => begin_capture(app, Mode::Text, None),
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
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() != ShortcutState::Pressed {
                        return;
                    }
                    let s = shortcut.into_string().to_lowercase();
                    if s == "escape" {
                        scroll::escape(app);
                    } else if s.ends_with("keyl") || s.ends_with("+l") {
                        show_library(app);
                    } else if s.ends_with("keyt") || s.ends_with("+t") {
                        begin_capture(app, Mode::Text, None);
                    } else if s.ends_with("keys") || s.ends_with("+s") {
                        begin_capture(app, Mode::Scroll, None);
                    } else if s.contains("digit2") || s.contains("+2") {
                        begin_capture(app, Mode::FullScreen, None);
                    } else {
                        begin_capture(app, Mode::Region, None);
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
            });
            if !start_hidden {
                show_library(app.handle());
            }

            let handle = app.handle();
            build_tray(handle)?;
            let gs = handle.global_shortcut();
            for s in [REGION_SHORTCUT, FULLSCREEN_SHORTCUT, LIBRARY_SHORTCUT, TEXT_SHORTCUT, SCROLL_SHORTCUT] {
                if let Err(err) = gs.register(s) {
                    log::warn!("could not register {s}: {err}");
                }
            }
            #[cfg(target_os = "windows")]
            {
                // Print Screen is often taken by the Windows Snipping Tool; try anyway.
                let _ = gs.register("PrintScreen");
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
