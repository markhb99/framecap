//! Scrolling capture: scrolls the chosen area a little at a time, grabs it
//! after each step and stitches the frames into one tall image.
//!
//! Framecap scrolls by itself where it may send mouse wheel events. Where it
//! can't (for example before macOS grants Accessibility access), the person
//! scrolls and Framecap keeps up, until they press Done.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use enigo::{Axis, Coordinate, Enigo, Mouse, Settings as EnigoSettings};
use image::RgbaImage;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

use crate::capture::{FrozenScreen, Rect, ScreenRef};
use crate::stitch::{Step, Stitcher};
use crate::{after_capture, store_capture, AppState, Opts};

pub const BAR_LABEL: &str = "scrollbar";
pub const RUN: u8 = 0;
pub const DONE: u8 = 1;
pub const CANCEL: u8 = 2;

/// Stop once the image is this tall, so a never-ending feed can't run forever.
const MAX_HEIGHT: u32 = 30_000;
const MAX_TIME: Duration = Duration::from_secs(180);
const BAR_W: f64 = 380.0;
const BAR_H: f64 = 56.0;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    height: u32,
    width: u32,
    /// True when the person needs to scroll by hand.
    manual: bool,
    finishing: bool,
}

/// Starts a scrolling capture of `rect` (image pixels of the frozen screen).
pub fn start(app: &AppHandle, frozen: &FrozenScreen, rect: Rect, source_app: String, title: String, opts: Opts) {
    let state = app.state::<AppState>();
    state.scroll_ctl.store(RUN, Ordering::SeqCst);
    // Where the selection sits on screen, in Tauri's logical units, so the
    // control bar can sit just outside it.
    let mon = frozen.logical;
    let k = mon.w / frozen.image.width().max(1) as f64;
    let area = Rect { x: mon.x + rect.x * k, y: mon.y + rect.y * k, w: rect.w * k, h: rect.h * k };
    if let Err(err) = open_bar(app, mon, area) {
        log::warn!("could not show the scrolling bar: {err}");
    }
    let _ = app.global_shortcut().register("Escape");
    let screen = frozen.screen;
    let app = app.clone();
    std::thread::spawn(move || {
        let result = run(&app, screen, rect);
        let _ = app.global_shortcut().unregister("Escape");
        if let Some(bar) = app.get_webview_window(BAR_LABEL) {
            let _ = bar.destroy();
        }
        match result {
            Ok(Some(img)) => {
                let saved = store_capture(&app, &img, &source_app, &title).and_then(|id| after_capture(&app, &id, &img, opts));
                if let Err(err) = saved {
                    let _ = app.emit("capture-error", err);
                }
            }
            Ok(None) => {}
            Err(err) => {
                log::error!("scrolling capture failed: {err}");
                let _ = app.emit("capture-error", err);
            }
        }
    });
}

/// Esc during a scrolling capture cancels it.
pub fn escape(app: &AppHandle) {
    if app.get_webview_window(BAR_LABEL).is_some() {
        app.state::<AppState>().scroll_ctl.store(CANCEL, Ordering::SeqCst);
    }
}

/// The small Done / Cancel bar, placed outside the area being captured
/// where there's room, and hidden from screenshots where the system allows.
fn open_bar(app: &AppHandle, mon: Rect, area: Rect) -> Result<(), String> {
    let gap = 12.0;
    let x = (area.x + area.w / 2.0 - BAR_W / 2.0).clamp(mon.x + 8.0, mon.x + mon.w - BAR_W - 8.0);
    let below = area.y + area.h + gap;
    let above = area.y - gap - BAR_H;
    let y = if below + BAR_H <= mon.y + mon.h - 8.0 {
        below
    } else if above >= mon.y + 8.0 {
        above
    } else {
        // No room outside: sit in the bottom corner of the screen.
        mon.y + mon.h - BAR_H - 48.0
    };
    WebviewWindowBuilder::new(app, BAR_LABEL, WebviewUrl::App("scroll.html".into()))
        .title("Scrolling capture")
        .decorations(false)
        .resizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .content_protected(true)
        .shadow(true)
        .position(x, y)
        .inner_size(BAR_W, BAR_H)
        .min_inner_size(BAR_W, BAR_H)
        .max_inner_size(BAR_W, BAR_H)
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Grabs the area until two shots in a row agree, so smooth-scrolling
/// animations have settled.
fn settled_grab(screen: &ScreenRef, rect: Rect) -> Result<RgbaImage, String> {
    let mut last = screen.grab(rect)?;
    for _ in 0..4 {
        std::thread::sleep(Duration::from_millis(70));
        let next = screen.grab(rect)?;
        if next.as_raw() == last.as_raw() {
            return Ok(next);
        }
        last = next;
    }
    Ok(last)
}

fn run(app: &AppHandle, screen: ScreenRef, rect: Rect) -> Result<Option<RgbaImage>, String> {
    let state = app.state::<AppState>();
    std::thread::sleep(Duration::from_millis(350));

    // Point the mouse at the middle of the area so wheel events reach it.
    let mut mouse = Enigo::new(&EnigoSettings::default()).ok();
    if let Some(m) = mouse.as_mut() {
        let (cx, cy) = screen.to_desktop(rect.x + rect.w / 2.0, rect.y + rect.h / 2.0);
        if m.move_mouse(cx, cy, Coordinate::Abs).is_err() {
            mouse = None;
        }
        std::thread::sleep(Duration::from_millis(120));
    }

    let first = settled_grab(&screen, rect)?;
    let width = first.width();
    let mut stitch = Stitcher::new(first);
    let status = |height: u32, manual: bool, finishing: bool| {
        let _ = app.emit_to(BAR_LABEL, "scroll-status", Status { height, width, manual, finishing });
    };
    let mut manual = mouse.is_none();
    status(stitch.height(), manual, false);

    let started = Instant::now();
    let mut moved_once = false;
    let mut idle = 0;
    // Wheel notches per step; adjusted so each step moves about half the area.
    let mut notches: i32 = 3;
    let target = rect.h / 2.0;

    loop {
        match state.scroll_ctl.load(Ordering::SeqCst) {
            DONE => break,
            CANCEL => return Ok(None),
            _ => {}
        }
        if !manual
            && let Some(m) = mouse.as_mut()
            && m.scroll(notches, Axis::Vertical).is_err()
        {
            manual = true;
            status(stitch.height(), true, false);
        }
        std::thread::sleep(Duration::from_millis(if manual { 150 } else { 320 }));
        if state.scroll_ctl.load(Ordering::SeqCst) == CANCEL {
            return Ok(None);
        }
        let frame = settled_grab(&screen, rect)?;
        match stitch.push(frame) {
            Step::Moved(d) => {
                moved_once = true;
                idle = 0;
                let d = d as f64;
                if d < target * 0.5 && notches < 30 {
                    notches += (notches / 2).max(1);
                } else if d > target * 1.5 && notches > 1 {
                    notches -= 1;
                }
                status(stitch.height(), manual, false);
            }
            Step::Same => {
                idle += 1;
                if !manual {
                    if moved_once && idle >= 3 {
                        break; // the end of the page
                    }
                    if !moved_once && idle >= 4 {
                        // Our wheel events aren't reaching it; let the person scroll.
                        manual = true;
                        status(stitch.height(), true, false);
                    }
                }
            }
            Step::Lost => {
                idle = 0;
                if !manual && let Some(m) = mouse.as_mut() {
                    // Went too far: go back and take smaller steps.
                    let _ = m.scroll(-notches, Axis::Vertical);
                    notches = (notches / 2).max(1);
                    std::thread::sleep(Duration::from_millis(320));
                }
            }
        }
        if stitch.height() >= MAX_HEIGHT || started.elapsed() >= MAX_TIME {
            break;
        }
    }
    status(stitch.height(), manual, true);
    Ok(Some(stitch.finish()))
}
