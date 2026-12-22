//! Video in the app: the recording bar, saving recordings to the library, the
//! video editor's trimming and exports, and talking over screenshots.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use crate::capture::{self, FrozenScreen, Rect};
use crate::ffmpeg::{self, Segment};
use crate::recorder::{self, Options};
use crate::{e, settings, store_media, AppState, CmdResult};

pub const BAR_LABEL: &str = "recbar";
pub const PRESENT_LABEL: &str = "present";
pub const DRAW_LABEL: &str = "recdraw";
const BAR_W: f64 = 572.0;
const BAR_H: f64 = 56.0;

/// A recording that has been set up or is running.
#[derive(Default)]
pub struct State {
    pending: Option<Pending>,
    ctl: Arc<AtomicU8>,
    running: bool,
    /// The recorded area on the desktop, for the drawing window.
    area: Option<Rect>,
    /// New recordings to transcribe as soon as they open in the editor.
    transcribe: std::collections::HashSet<String>,
}

#[derive(Clone)]
struct Pending {
    opts: Options,
    source_app: String,
    title: String,
}

/// Whether a recording is set up or running.
pub fn busy(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let v = st.video.lock().unwrap();
    v.running || v.pending.is_some()
}

/// The video hotkey: stops a running recording, or starts choosing an area.
pub fn hotkey(app: &AppHandle) -> bool {
    let st = app.state::<AppState>();
    let v = st.video.lock().unwrap();
    if v.running {
        v.ctl.store(recorder::STOP, Ordering::SeqCst);
        true
    } else {
        v.pending.is_some()
    }
}

/// After the area is chosen: keep the settings and show the bar with its
/// Record button.
pub fn prepare(app: &AppHandle, frozen: &FrozenScreen, rect: Rect, source_app: String, title: String) -> CmdResult<()> {
    let s = settings(app);
    let mon = frozen.logical;
    let k = mon.w / frozen.image.width().max(1) as f64;
    let opts = Options {
        screen: frozen.screen,
        rect,
        fps: 30,
        mic: s.record_mic,
        system: s.record_system,
        cursor: s.record_cursor,
        effects: s.record_effects,
        own_windows: false,
        pointer_scale: 1.0 / k,
    };
    {
        let st = app.state::<AppState>();
        let mut v = st.video.lock().unwrap();
        v.pending = Some(Pending { opts, source_app, title });
        v.ctl.store(recorder::RUN, Ordering::SeqCst);
    }
    let area = Rect { x: mon.x + rect.x * k, y: mon.y + rect.y * k, w: rect.w * k, h: rect.h * k };
    st_area(app, Some(area));
    open_bar(app, mon, area)
}

fn st_area(app: &AppHandle, area: Option<Rect>) {
    app.state::<AppState>().video.lock().unwrap().area = area;
}

/// Closes the recording bar and the drawing window, and forgets the marks.
fn close_rec_windows(app: &AppHandle) {
    for label in [BAR_LABEL, PRESENT_LABEL, DRAW_LABEL] {
        if let Some(w) = app.get_webview_window(label) {
            let _ = w.destroy();
        }
    }
    crate::drawing::set(None);
    st_area(app, None);
}

/// Turns drawing on the screen on or off. The see-through window over the
/// recorded area opens the first time; while drawing is off it lets clicks
/// through to the apps underneath and the marks stay where they are.
#[tauri::command]
pub async fn rec_draw(app: AppHandle, on: bool) -> CmdResult<()> {
    let area = app.state::<AppState>().video.lock().unwrap().area.ok_or("Drawing works when recording an area of the screen")?;
    let win = match app.get_webview_window(DRAW_LABEL) {
        Some(w) => w,
        None => {
            if !on {
                return Ok(());
            }
            WebviewWindowBuilder::new(&app, DRAW_LABEL, WebviewUrl::App("recdraw.html".into()))
                .title("Framecap drawing")
                .decorations(false)
                .transparent(true)
                .resizable(false)
                .always_on_top(true)
                .skip_taskbar(true)
                .content_protected(true)
                .shadow(false)
                .focused(true)
                .position(area.x, area.y)
                .inner_size(area.w, area.h)
                .build()
                .map_err(e)?
        }
    };
    win.set_ignore_cursor_events(!on).map_err(e)?;
    let _ = app.emit_to(DRAW_LABEL, "draw-mode", on);
    let _ = app.emit_to(BAR_LABEL, "draw-mode", on);
    if on {
        let _ = win.set_focus();
    } else if let Some(bar) = app.get_webview_window(BAR_LABEL) {
        // Keep the bar above the drawing window.
        let _ = bar.set_always_on_top(true);
    }
    Ok(())
}

/// The marks from the drawing window: raw RGBA pixels of the box that holds
/// them (headers x, y, w, h) inside the whole drawing (headers fw, fh).
#[tauri::command]
pub fn rec_ink(request: tauri::ipc::Request<'_>) -> CmdResult<()> {
    let num = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("Expected the drawing's pixels".into()) };
    let ink = crate::drawing::from_part((num("fw"), num("fh")), (num("x"), num("y"), num("w"), num("h")), bytes)?;
    crate::drawing::set(ink);
    Ok(())
}

fn open_bar(app: &AppHandle, mon: Rect, area: Rect) -> CmdResult<()> {
    if let Some(w) = app.get_webview_window(BAR_LABEL) {
        let _ = w.destroy();
    }
    let gap = 12.0;
    let x = (area.x + area.w / 2.0 - BAR_W / 2.0).clamp(mon.x + 8.0, mon.x + mon.w - BAR_W - 8.0);
    let below = area.y + area.h + gap;
    let above = area.y - gap - BAR_H;
    let y = if below + BAR_H <= mon.y + mon.h - 8.0 {
        below
    } else if above >= mon.y + 8.0 {
        above
    } else {
        mon.y + mon.h - BAR_H - 48.0
    };
    let size = format!("{}×{}", area.w.round(), area.h.round());
    WebviewWindowBuilder::new(app, BAR_LABEL, WebviewUrl::App(format!("recbar.html?size={size}").into()))
        .title("Framecap recording")
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .content_protected(true)
        .shadow(true)
        .position(x, y)
        .inner_size(BAR_W, BAR_H)
        .min_inner_size(BAR_W, BAR_H)
        .max_inner_size(BAR_W, BAR_H)
        .build()
        .map_err(e)?;
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct Sound {
    mic: bool,
    system: bool,
    cursor: bool,
    #[serde(default)]
    effects: bool,
    #[serde(default)]
    transcribe: bool,
}

#[tauri::command]
pub fn rec_sound(app: AppHandle) -> Sound {
    let s = settings(&app);
    Sound { mic: s.record_mic, system: s.record_system, cursor: s.record_cursor, effects: s.record_effects, transcribe: s.record_transcribe }
}

#[tauri::command]
pub fn set_rec_sound(app: AppHandle, sound: Sound) -> CmdResult<()> {
    let st = app.state::<AppState>();
    let mut s = st.settings.lock().unwrap();
    s.record_mic = sound.mic;
    s.record_system = sound.system;
    s.record_cursor = sound.cursor;
    s.record_effects = sound.effects;
    s.record_transcribe = sound.transcribe;
    crate::settings::save(&st.data_dir, &s).map_err(e)?;
    if let Some(p) = st.video.lock().unwrap().pending.as_mut() {
        p.opts.mic = sound.mic;
        p.opts.system = sound.system;
        p.opts.cursor = sound.cursor;
        p.opts.effects = sound.effects;
    }
    Ok(())
}

/// The Record button: count down, then record until stopped.
#[tauri::command]
pub fn rec_start(app: AppHandle) -> CmdResult<()> {
    let st = app.state::<AppState>();
    let (pending, ctl) = {
        let mut v = st.video.lock().unwrap();
        if v.running {
            return Ok(());
        }
        let p = v.pending.take().ok_or("Choose an area to record first")?;
        v.running = true;
        v.ctl.store(recorder::RUN, Ordering::SeqCst);
        (p, v.ctl.clone())
    };
    let app2 = app.clone();
    std::thread::spawn(move || run(app2, pending, ctl, true));
    Ok(())
}

#[tauri::command]
pub fn rec_control(app: AppHandle, action: String) {
    let st = app.state::<AppState>();
    let mut v = st.video.lock().unwrap();
    let code = match action.as_str() {
        "pause" => recorder::PAUSE,
        "resume" => recorder::RUN,
        "stop" => recorder::STOP,
        _ => recorder::CANCEL,
    };
    v.ctl.store(code, Ordering::SeqCst);
    // Cancelled before recording started.
    if code == recorder::CANCEL && !v.running {
        v.pending = None;
        drop(v);
        close_rec_windows(&app);
    }
}

fn run(app: AppHandle, p: Pending, ctl: Arc<AtomicU8>, countdown: bool) {
    let status = |s: recorder::Status| {
        let _ = app.emit("rec-status", s);
    };
    let mut cancelled = false;
    if countdown {
        for n in (1..=3).rev() {
            status(recorder::Status { state: "countdown", seconds: n as f64, warnings: vec![] });
            for _ in 0..10 {
                std::thread::sleep(Duration::from_millis(100));
                if ctl.load(Ordering::SeqCst) == recorder::CANCEL {
                    cancelled = true;
                }
            }
            if cancelled {
                break;
            }
        }
    }
    let state = app.state::<AppState>();
    let work = state.cache_dir.join(format!("rec-{}", uuid::Uuid::new_v4().simple()));
    let result = if cancelled { Ok(None) } else { recorder::record(p.opts, &work, ctl, status) };
    state.video.lock().unwrap().running = false;
    close_rec_windows(&app);
    let saved = match result {
        Ok(Some(rec)) => store_media(&app, &rec.poster, &p.source_app, &p.title, Some((&rec.path, rec.duration_ms))).and_then(|id| {
            let _ = std::fs::remove_dir_all(&work);
            if settings(&app).record_transcribe {
                state.video.lock().unwrap().transcribe.insert(id.clone());
            }
            open_video_editor(&app, &id)
        }),
        Ok(None) => Ok(()),
        Err(err) => Err(err),
    };
    if let Err(err) = saved {
        log::error!("recording failed: {err}");
        let _ = app.emit("capture-error", err);
        crate::show_library(&app);
    }
    let _ = std::fs::remove_dir_all(&work);
}

// ---------------------------------------------------------------- talking over screenshots

/// Opens the window that shows the chosen captures one at a time, for
/// recording a walkthrough with the microphone.
#[tauri::command]
pub async fn open_presenter(app: AppHandle, ids: Vec<String>) -> CmdResult<()> {
    if let Some(w) = app.get_webview_window(PRESENT_LABEL) {
        let _ = w.destroy();
    }
    let url = WebviewUrl::App(format!("present.html?ids={}", ids.join(",")).into());
    WebviewWindowBuilder::new(&app, PRESENT_LABEL, url)
        .title("Framecap: talk over screenshots")
        .inner_size(1280.0, 860.0)
        .min_inner_size(800.0, 560.0)
        .center()
        .focused(true)
        .build()
        .map_err(e)?;
    Ok(())
}

/// Records the presenter's stage (`stage` in CSS pixels of the window).
#[tauri::command]
pub async fn present_record(app: AppHandle, window: tauri::Window, stage: Rect, title: String) -> CmdResult<()> {
    {
        let st = app.state::<AppState>();
        if st.video.lock().unwrap().running {
            return Ok(());
        }
    }
    let scale = window.scale_factor().map_err(e)?;
    let pos = window.inner_position().map_err(e)?;
    let (px, py) = (pos.x as f64 + stage.x * scale, pos.y as f64 + stage.y * scale);
    let (pw, ph) = (stage.w * scale, stage.h * scale);
    let (cx, cy) = (px + pw / 2.0, py + ph / 2.0);
    let monitor = app.monitor_from_point(cx, cy).map_err(e)?.or(app.primary_monitor().map_err(e)?).ok_or("No monitor found")?;
    let (mpos, msize) = (monitor.position(), monitor.size());
    let frozen = capture::freeze_monitor_at(cx, cy, (mpos.x, mpos.y), (msize.width, msize.height), monitor.scale_factor())?;
    let k = frozen.image.width() as f64 / msize.width.max(1) as f64;
    let rect = Rect { x: (px - mpos.x as f64) * k, y: (py - mpos.y as f64) * k, w: pw * k, h: ph * k };
    let rect = capture::clip_rect(rect, frozen.image.width() as f64, frozen.image.height() as f64).ok_or("The stage is off the screen")?;
    let s = settings(&app);
    let opts = Options {
        screen: frozen.screen,
        rect,
        fps: 30,
        mic: s.record_mic,
        system: false,
        cursor: true,
        effects: s.record_effects,
        own_windows: true,
        pointer_scale: monitor.scale_factor() * k,
    };
    let st = app.state::<AppState>();
    let ctl = {
        let mut v = st.video.lock().unwrap();
        v.running = true;
        v.ctl.store(recorder::RUN, Ordering::SeqCst);
        v.ctl.clone()
    };
    let p = Pending { opts, source_app: "Framecap".into(), title };
    std::thread::spawn(move || run(app, p, ctl, true));
    Ok(())
}

// ---------------------------------------------------------------- video editor

pub fn open_video_editor(app: &AppHandle, id: &str) -> CmdResult<()> {
    let label = format!("video-{id}");
    if let Some(w) = app.get_webview_window(&label) {
        // It may be minimised or behind other windows: bring it back.
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    WebviewWindowBuilder::new(app, label, WebviewUrl::App(format!("video.html?id={id}").into()))
        .title("Framecap Video")
        .inner_size(1180.0, 800.0)
        .min_inner_size(720.0, 480.0)
        .center()
        .focused(true)
        .build()
        .map_err(e)?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    id: String,
    path: String,
    duration_s: f64,
    width: u32,
    height: u32,
    has_audio: bool,
    title: String,
    created_at: i64,
    /// A still of the recording, shown until the video loads.
    poster: String,
}

fn video_file(app: &AppHandle, id: &str) -> CmdResult<(PathBuf, crate::library::CaptureMeta)> {
    let st = app.state::<AppState>();
    let lib = st.library.lock().unwrap();
    let meta = lib.get(id).map_err(e)?.ok_or("This video is no longer in the library")?;
    Ok((lib.video_path(id), meta))
}

#[tauri::command]
pub async fn video_info(app: AppHandle, id: String) -> CmdResult<VideoInfo> {
    let (path, meta) = video_file(&app, &id)?;
    let p = ffmpeg::probe(&path)?;
    let title = video_title(&meta);
    Ok(VideoInfo {
        id,
        path: path.to_string_lossy().into(),
        duration_s: p.duration_s,
        width: p.width,
        height: p.height,
        has_audio: p.has_audio,
        title,
        created_at: meta.created_at,
        poster: meta.image_path.clone(),
    })
}

/// A strip of small frames for the timeline.
#[tauri::command]
pub async fn video_strip(app: AppHandle, id: String) -> CmdResult<String> {
    let (path, _) = video_file(&app, &id)?;
    let st = app.state::<AppState>();
    std::fs::create_dir_all(&st.cache_dir).map_err(e)?;
    let stamp = std::fs::metadata(&path).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0);
    let out = st.cache_dir.join(format!("strip2-{id}-{stamp}.jpg"));
    if !out.exists() {
        let p = ffmpeg::probe(&path)?;
        // 40 frames, sharp enough for the hover preview. The editor relies on
        // this count (STRIP_FRAMES in video.ts).
        ffmpeg::filmstrip(&path, p, 40, 120, &out)?;
    }
    Ok(out.to_string_lossy().into())
}

fn clean_segments(segments: Vec<Segment>, duration: f64) -> CmdResult<Vec<Segment>> {
    let segs: Vec<Segment> = segments
        .into_iter()
        .map(|(a, b)| (a.clamp(0.0, duration), b.clamp(0.0, duration)))
        .filter(|(a, b)| b - a >= 0.05)
        .collect();
    if segs.is_empty() {
        return Err("Nothing is left to save. Keep at least part of the video.".into());
    }
    Ok(segs)
}

/// A logo from the editor: RGBA pixels already sized and faded, and its
/// top-left corner in video pixels.
#[derive(Deserialize)]
pub struct LogoSpec {
    w: u32,
    h: u32,
    x: u32,
    y: u32,
    rgba: Vec<u8>,
}

/// Writes the logo's pixels for FFmpeg, kept inside the video's frame.
fn logo_input(app: &AppHandle, logo: LogoSpec, p: ffmpeg::Probe) -> CmdResult<ffmpeg::LogoInput> {
    if logo.w == 0 || logo.h == 0 || logo.w > p.width || logo.h > p.height || logo.rgba.len() != (logo.w * logo.h * 4) as usize {
        return Err("The logo doesn't fit this video. Try a smaller size.".into());
    }
    let st = app.state::<AppState>();
    std::fs::create_dir_all(&st.cache_dir).map_err(e)?;
    let path = st.cache_dir.join(format!("logo-{}.rgba", uuid::Uuid::new_v4().simple()));
    std::fs::write(&path, &logo.rgba).map_err(e)?;
    Ok(ffmpeg::LogoInput { path, w: logo.w, h: logo.h, x: logo.x.min(p.width - logo.w), y: logo.y.min(p.height - logo.h) })
}

/// Another library video to show over this one: its id, top-left corner
/// and width in this video's pixels, when it starts in the finished
/// video, and whether to mix in its sound.
#[derive(Deserialize)]
pub struct PipSpec {
    id: String,
    x: u32,
    y: u32,
    w: u32,
    start: f64,
    sound: bool,
}

fn pip_input(app: &AppHandle, pip: PipSpec, p: ffmpeg::Probe) -> CmdResult<ffmpeg::PipInput> {
    let (path, _) = video_file(app, &pip.id)?;
    let pp = ffmpeg::probe(&path)?;
    let w = pip.w.clamp(16, p.width);
    Ok(ffmpeg::PipInput {
        path,
        x: pip.x.min(p.width.saturating_sub(16)),
        y: pip.y.min(p.height.saturating_sub(16)),
        w,
        start: pip.start.max(0.0),
        sound: pip.sound,
        has_audio: pp.has_audio,
    })
}

/// Saves the kept parts as an MP4 or an animated GIF at `path`, with the
/// logo and a video-in-video on it if given.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_video(
    app: AppHandle,
    id: String,
    segments: Vec<Segment>,
    path: String,
    kind: String,
    gif_width: Option<u32>,
    gif_fps: Option<u32>,
    logo: Option<LogoSpec>,
    pip: Option<PipSpec>,
) -> CmdResult<()> {
    let (src, _) = video_file(&app, &id)?;
    let p = ffmpeg::probe(&src)?;
    let segs = clean_segments(segments, p.duration_s)?;
    let total: f64 = segs.iter().map(|(a, b)| b - a).sum();
    let dst = PathBuf::from(&path);
    let pip = pip.map(|v| pip_input(&app, v, p)).transpose()?;
    let logo = logo.map(|l| logo_input(&app, l, p)).transpose()?;
    let extras = ffmpeg::Extras { logo: logo.as_ref(), pip: pip.as_ref() };
    let args = if kind == "gif" {
        let width = gif_width.unwrap_or(800).clamp(120, p.width.max(120));
        ffmpeg::gif_args(&src, &dst, &segs, width, gif_fps.unwrap_or(12).clamp(4, 30), extras)
    } else {
        match ffmpeg::mp4_args(&src, &dst, &segs, p, extras) {
            Ok(a) => a,
            Err(err) => {
                if let Some(l) = &logo {
                    let _ = std::fs::remove_file(&l.path);
                }
                return Err(err);
            }
        }
    };
    let logo_file = logo.map(|l| l.path);
    let app2 = app.clone();
    let id2 = id.clone();
    let dst2 = dst.clone();
    let r = tauri::async_runtime::spawn_blocking(move || {
        ffmpeg::run(&args, total, |f| {
            let _ = app2.emit("video-progress", (&id2, f));
        })
        .inspect_err(|_| {
            let _ = std::fs::remove_file(&dst2);
        })
    })
    .await
    .map_err(e);
    if let Some(f) = logo_file {
        let _ = std::fs::remove_file(f);
    }
    r??;
    Ok(())
}

fn video_title(meta: &crate::library::CaptureMeta) -> String {
    [meta.source_title.as_str(), meta.source_app.as_str()].into_iter().find(|s| !s.is_empty()).unwrap_or("Screen recording").to_string()
}

fn clock(s: f64) -> String {
    let t = s.max(0.0).round() as u64;
    format!("{}:{:02}", t / 60, t % 60)
}

// ---------------------------------------------------------------- transcripts

/// The video's sound for speech recognition: 16 kHz mono float samples.
#[tauri::command]
pub async fn video_speech(app: AppHandle, id: String) -> CmdResult<tauri::ipc::Response> {
    let (src, _) = video_file(&app, &id)?;
    let pcm = tauri::async_runtime::spawn_blocking(move || {
        if !ffmpeg::probe(&src)?.has_audio {
            return Err("This video has no sound to transcribe.".to_string());
        }
        ffmpeg::speech_audio(&src)
    })
    .await
    .map_err(e)??;
    Ok(tauri::ipc::Response::new(pcm))
}

/// Keeps a video's transcript (the editor's JSON with timestamps) and makes
/// its words searchable in the library.
#[tauri::command]
pub fn save_transcript(app: AppHandle, id: String, json: String, text: String) -> CmdResult<()> {
    let st = app.state::<AppState>();
    let lib = st.library.lock().unwrap();
    std::fs::write(lib.transcript_path(&id), json).map_err(e)?;
    lib.set_transcript(&id, &text).map_err(e)
}

#[tauri::command]
pub fn load_transcript(app: AppHandle, id: String) -> Option<String> {
    let path = app.state::<AppState>().library.lock().unwrap().transcript_path(&id);
    std::fs::read_to_string(path).ok()
}

/// Writes a transcript to the text file the person chose.
#[tauri::command]
pub fn save_text_file(path: String, text: String) -> CmdResult<()> {
    std::fs::write(path, text).map_err(e)
}

/// Whether this video was just recorded with "Transcribe" on, so the editor
/// should start right away. Asking clears it.
#[tauri::command]
pub fn take_auto_transcribe(app: AppHandle, id: String) -> bool {
    app.state::<AppState>().video.lock().unwrap().transcribe.remove(&id)
}

/// Saves the frame at `at` seconds as a new screenshot and opens it in the
/// editor.
#[tauri::command]
pub async fn save_video_frame(app: AppHandle, id: String, at: f64) -> CmdResult<String> {
    let (src, meta) = video_file(&app, &id)?;
    let src2 = src.clone();
    let img = tauri::async_runtime::spawn_blocking(move || {
        let p = ffmpeg::probe(&src2)?;
        ffmpeg::frame_rgba(&src2, at.clamp(0.0, (p.duration_s - 0.05).max(0.0)), p)
    })
    .await
    .map_err(e)??;
    let new_id = store_media(&app, &img, &meta.source_app, &format!("Frame at {} · {}", clock(at), video_title(&meta)), None)?;
    crate::open_editor(&app, &new_id)?;
    Ok(new_id)
}

/// Saves the kept parts (or a highlighted part) as a new video in the
/// library, leaving this one as it is. Returns the new video's id.
#[tauri::command]
pub async fn save_video_clip(app: AppHandle, id: String, segments: Vec<Segment>) -> CmdResult<String> {
    let (src, meta) = video_file(&app, &id)?;
    let p = ffmpeg::probe(&src)?;
    let segs = clean_segments(segments, p.duration_s)?;
    let total: f64 = segs.iter().map(|(a, b)| b - a).sum();
    let st = app.state::<AppState>();
    std::fs::create_dir_all(&st.cache_dir).map_err(e)?;
    let tmp = st.cache_dir.join(format!("clip-{}.mp4", uuid::Uuid::new_v4().simple()));
    let args = ffmpeg::mp4_args(&src, &tmp, &segs, p, ffmpeg::Extras::default())?;
    let (app2, id2, tmp2) = (app.clone(), id.clone(), tmp.clone());
    let poster = tauri::async_runtime::spawn_blocking(move || -> CmdResult<image::RgbaImage> {
        if let Err(err) = ffmpeg::run(&args, total, |f| {
            let _ = app2.emit("video-progress", (&id2, f));
        }) {
            let _ = std::fs::remove_file(&tmp2);
            return Err(format!("the clip couldn't be made ({err})"));
        }
        let cp = ffmpeg::probe(&tmp2)?;
        ffmpeg::frame_rgba(&tmp2, (total / 2.0).min(1.0), cp)
    })
    .await
    .map_err(e)??;
    let title = format!("Clip · {}", video_title(&meta));
    let new_id = store_media(&app, &poster, &meta.source_app, &title, Some((&tmp, (total * 1000.0).round() as i64)));
    if new_id.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    new_id
}

/// Joins the given videos, in order, into a new video in the library.
#[tauri::command]
pub async fn combine_videos(app: AppHandle, ids: Vec<String>) -> CmdResult<String> {
    if ids.len() < 2 {
        return Err("Pick at least two videos to combine.".into());
    }
    let mut srcs = Vec::new();
    let mut first_meta = None;
    for id in &ids {
        let (path, meta) = video_file(&app, id)?;
        let p = ffmpeg::probe(&path)?;
        first_meta.get_or_insert(meta);
        srcs.push((path, p));
    }
    let meta = first_meta.unwrap();
    let total: f64 = srcs.iter().map(|(_, p)| p.duration_s).sum();
    let st = app.state::<AppState>();
    std::fs::create_dir_all(&st.cache_dir).map_err(e)?;
    let tmp = st.cache_dir.join(format!("combined-{}.mp4", uuid::Uuid::new_v4().simple()));
    let args = ffmpeg::combine_args(&srcs, &tmp)?;
    let (app2, tmp2) = (app.clone(), tmp.clone());
    log::info!("combining {} videos", ids.len());
    let poster = tauri::async_runtime::spawn_blocking(move || -> CmdResult<image::RgbaImage> {
        if let Err(err) = ffmpeg::run(&args, total, |f| {
            let _ = app2.emit("combine-progress", f);
        }) {
            let _ = std::fs::remove_file(&tmp2);
            return Err(format!("the videos couldn't be joined ({err})"));
        }
        let cp = ffmpeg::probe(&tmp2)?;
        ffmpeg::frame_rgba(&tmp2, 0.5f64.min(total / 2.0), cp)
    })
    .await
    .map_err(e)??;
    let title = format!("Combined · {}", video_title(&meta));
    let new_id = store_media(&app, &poster, &meta.source_app, &title, Some((&tmp, (total * 1000.0).round() as i64)));
    if new_id.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    let new_id = new_id?;
    crate::open_editor(&app, &new_id)?;
    Ok(new_id)
}

/// Replaces the video in the library with just the kept parts.
#[tauri::command]
pub async fn save_video_edits(app: AppHandle, id: String, segments: Vec<Segment>) -> CmdResult<()> {
    log::info!("save trims {id}: {segments:?}");
    let r = save_video_edits_inner(&app, &id, segments).await;
    match &r {
        Ok(()) => log::info!("save trims {id}: done"),
        Err(err) => log::error!("save trims {id} failed: {err}"),
    }
    r
}

async fn save_video_edits_inner(app: &AppHandle, id: &str, segments: Vec<Segment>) -> CmdResult<()> {
    let (app, id) = (app.clone(), id.to_string());
    let (src, _) = video_file(&app, &id)?;
    let p = ffmpeg::probe(&src)?;
    let segs = clean_segments(segments, p.duration_s)?;
    let total: f64 = segs.iter().map(|(a, b)| b - a).sum();
    let tmp = src.with_extension("new.mp4");
    let args = ffmpeg::mp4_args(&src, &tmp, &segs, p, ffmpeg::Extras::default())?;
    let app2 = app.clone();
    let id2 = id.clone();
    let tmp2 = tmp.clone();
    let src2 = src.clone();
    let poster = tauri::async_runtime::spawn_blocking(move || -> CmdResult<image::RgbaImage> {
        let made = ffmpeg::run(&args, total, |f| {
            let _ = app2.emit("video-progress", (&id2, f));
        });
        if let Err(err) = made {
            let _ = std::fs::remove_file(&tmp2);
            return Err(format!("the trimmed video couldn't be made ({err})"));
        }
        replace_file(&tmp2, &src2)?;
        let still = src2.with_extension("poster.jpg");
        ffmpeg::still(&src2, (total / 2.0).min(1.0), &still)?;
        let img = image::open(&still).map_err(e)?.to_rgba8();
        let _ = std::fs::remove_file(&still);
        Ok(img)
    })
    .await
    .map_err(e)??;
    let st = app.state::<AppState>();
    {
        let lib = st.library.lock().unwrap();
        std::fs::write(lib.original_path(&id), crate::encode_png(&poster)?).map_err(e)?;
        capture::thumbnail(&poster).save(lib.thumb_path(&id)).map_err(e)?;
        lib.set_duration(&id, (total * 1000.0).round().max(1.0) as i64).map_err(e)?;
    }
    let _ = app.emit("library-changed", &id);
    Ok(())
}

/// Puts `new` in place of `old`. On Windows the video player can keep the
/// old file open for a moment after it lets go, so keep trying for a while.
fn replace_file(new: &Path, old: &Path) -> CmdResult<()> {
    let mut last = None;
    for _ in 0..40 {
        match std::fs::rename(new, old) {
            Ok(()) => return Ok(()),
            Err(err) => {
            log::warn!("replace {} failed: {err}", old.display());
            last = Some(err)
        }
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    let _ = std::fs::remove_file(new);
    Err(format!(
        "the video file is still in use, so it couldn't be replaced ({}). Close any other window showing this video and try again.",
        last.map(|e| e.to_string()).unwrap_or_default()
    ))
}

/// Moves a finished recording into the library folder.
pub fn move_file(from: &Path, to: &Path) -> CmdResult<()> {
    if std::fs::rename(from, to).is_err() {
        std::fs::copy(from, to).map_err(e)?;
        let _ = std::fs::remove_file(from);
    }
    Ok(())
}
