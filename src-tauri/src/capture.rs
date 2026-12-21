//! Grabbing pixels from the screen and turning them into library entries.

use image::{imageops, RgbaImage};
use serde::{Deserialize, Serialize};
use xcap::{Monitor, Window};

/// A rectangle (image pixels unless stated otherwise).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowHit {
    pub rect: Rect,
    pub app: String,
    pub title: String,
}

/// A frozen screenshot of one monitor, waiting for the person to choose a region.
pub struct FrozenScreen {
    pub image: RgbaImage,
    /// The monitor's position and size in Tauri's logical coordinates, used
    /// to place the overlay window exactly over it.
    pub logical: Rect,
    /// Visible windows on this monitor, front to back, in image pixels.
    pub windows: Vec<WindowHit>,
    /// Where to find this monitor again, for scrolling capture.
    pub screen: ScreenRef,
}

/// Enough about a monitor to capture it again and to turn image pixels into
/// desktop coordinates for the mouse.
#[derive(Debug, Clone, Copy)]
pub struct ScreenRef {
    pub monitor_id: u32,
    /// The monitor's origin in xcap's units (points on macOS, pixels elsewhere).
    pub origin: (f64, f64),
    /// Image pixels per xcap unit.
    pub ratio: (f64, f64),
}

impl ScreenRef {
    /// Desktop coordinates of an image pixel, as the mouse sees them.
    pub fn to_desktop(self, x: f64, y: f64) -> (i32, i32) {
        ((self.origin.0 + x / self.ratio.0).round() as i32, (self.origin.1 + y / self.ratio.1).round() as i32)
    }

    /// A fresh screenshot of the monitor, cropped to `rect` (image pixels).
    pub fn grab(&self, rect: Rect) -> Result<RgbaImage, String> {
        let monitor = Monitor::all()
            .map_err(err)?
            .into_iter()
            .find(|m| m.id().ok() == Some(self.monitor_id))
            .ok_or("The screen is no longer connected")?;
        let image = monitor.capture_image().map_err(err)?;
        crop_px(&image, rect).ok_or_else(|| "The selected area is off the screen".to_string())
    }
}

/// Which coordinate space xcap reports in. macOS uses points (logical);
/// Windows and Linux use physical pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Units {
    Logical,
    Physical,
}

/// Captures the monitor that contains the given point (Tauri physical
/// coordinates) along with the visible windows on it.
pub fn freeze_monitor_at(
    phys_x: f64,
    phys_y: f64,
    tauri_monitor_pos: (i32, i32),
    tauri_monitor_size: (u32, u32),
    scale: f64,
) -> Result<FrozenScreen, String> {
    let monitors = Monitor::all().map_err(err)?;
    if monitors.is_empty() {
        return Err("No monitors found".into());
    }

    // Match the xcap monitor to Tauri's monitor, whichever unit xcap uses.
    let (tx, ty) = (tauri_monitor_pos.0 as f64, tauri_monitor_pos.1 as f64);
    let mut best: Option<(f64, usize, Units)> = None;
    for (i, m) in monitors.iter().enumerate() {
        let (mx, my) = (m.x().unwrap_or(0) as f64, m.y().unwrap_or(0) as f64);
        let phys = (mx - tx).abs() + (my - ty).abs();
        let logi = (mx * scale - tx).abs() + (my * scale - ty).abs();
        let mw = m.width().unwrap_or(0) as f64;
        let size_phys = (mw - tauri_monitor_size.0 as f64).abs();
        let size_logi = (mw * scale - tauri_monitor_size.0 as f64).abs();
        for (d, u) in [(phys + size_phys, Units::Physical), (logi + size_logi, Units::Logical)] {
            if best.is_none_or(|(bd, _, _)| d < bd) {
                best = Some((d, i, u));
            }
        }
    }
    let (_, idx, units) = best.expect("at least one monitor");
    // Fall back to xcap's own point lookup if the match is poor.
    let monitor = if best.is_some_and(|(d, _, _)| d > 4.0) {
        Monitor::from_point(phys_x as i32, phys_y as i32)
            .or_else(|_| Monitor::from_point((phys_x / scale) as i32, (phys_y / scale) as i32))
            .unwrap_or_else(|_| monitors[idx].clone())
    } else {
        monitors[idx].clone()
    };

    let image = monitor.capture_image().map_err(err)?;
    let mx = monitor.x().unwrap_or(0) as f64;
    let my = monitor.y().unwrap_or(0) as f64;
    // Windows are reported in the same units as their monitor, so one ratio
    // maps them exactly onto the captured pixels on every platform and DPI.
    let mon_w = monitor.width().unwrap_or(image.width()).max(1) as f64;
    let mon_h = monitor.height().unwrap_or(image.height()).max(1) as f64;
    let rx = image.width() as f64 / mon_w;
    let ry = image.height() as f64 / mon_h;
    let _ = units;

    let logical = Rect {
        x: tx / scale,
        y: ty / scale,
        w: tauri_monitor_size.0 as f64 / scale,
        h: tauri_monitor_size.1 as f64 / scale,
    };

    let mut windows = Vec::new();
    // Open drop-down and context menus come first, so clicking one takes
    // the menu. With a cascade open, any part of it takes the whole cascade.
    let to_image = |(x, y, w, h): (f64, f64, f64, f64)| {
        clip_rect(
            Rect { x: ((x - mx) * rx).round(), y: ((y - my) * ry).round(), w: (w * rx).round(), h: (h * ry).round() },
            image.width() as f64,
            image.height() as f64,
        )
    };
    let menus: Vec<Rect> = open_menus().into_iter().filter_map(to_image).collect();
    if menus.len() > 1 {
        let x0 = menus.iter().map(|r| r.x).fold(f64::INFINITY, f64::min);
        let y0 = menus.iter().map(|r| r.y).fold(f64::INFINITY, f64::min);
        let x1 = menus.iter().map(|r| r.x + r.w).fold(0.0, f64::max);
        let y1 = menus.iter().map(|r| r.y + r.h).fold(0.0, f64::max);
        windows.push(WindowHit { rect: Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, app: "Menu".into(), title: String::new() });
    } else if let Some(m) = menus.first() {
        windows.push(WindowHit { rect: *m, app: "Menu".into(), title: String::new() });
    }
    if let Ok(all) = Window::all() {
        for w in all {
            if w.is_minimized().unwrap_or(false) {
                continue;
            }
            let (ww, wh) = (w.width().unwrap_or(0) as f64, w.height().unwrap_or(0) as f64);
            if ww < 40.0 || wh < 40.0 {
                continue;
            }
            let title = w.title().unwrap_or_default();
            let app = w.app_name().unwrap_or_default();
            // Skip shell furniture that is not a real window.
            if is_system_surface(&app, &title) {
                continue;
            }
            let x = (w.x().unwrap_or(0) as f64 - mx) * rx;
            let y = (w.y().unwrap_or(0) as f64 - my) * ry;
            let rect = clip_rect(
                Rect { x: x.round(), y: y.round(), w: (ww * rx).round(), h: (wh * ry).round() },
                image.width() as f64,
                image.height() as f64,
            );
            if let Some(rect) = rect {
                windows.push(WindowHit { rect, app, title });
            }
        }
    }

    let screen = ScreenRef { monitor_id: monitor.id().unwrap_or(0), origin: (mx, my), ratio: (rx, ry) };
    Ok(FrozenScreen {
        image,
        logical,
        windows,
        screen,
    })
}

/// Visible classic Windows menus, as (x, y, width, height) in desktop pixels.
#[cfg(target_os = "windows")]
fn open_menus() -> Vec<(f64, f64, f64, f64)> {
    use windows::core::w;
    use windows::Win32::Foundation::{HWND, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, GetWindowRect, IsWindowVisible};
    let mut out = Vec::new();
    let mut after: Option<HWND> = None;
    // SAFETY: plain Win32 queries on window handles the system just gave us.
    unsafe {
        for _ in 0..32 {
            let Ok(hwnd) = FindWindowExW(None, after, w!("#32768"), None) else { break };
            if hwnd.is_invalid() {
                break;
            }
            let mut r = RECT::default();
            if IsWindowVisible(hwnd).as_bool() && GetWindowRect(hwnd, &mut r).is_ok() && r.right > r.left && r.bottom > r.top {
                out.push((r.left as f64, r.top as f64, (r.right - r.left) as f64, (r.bottom - r.top) as f64));
            }
            after = Some(hwnd);
        }
    }
    out
}

/// Other systems list menus as ordinary windows.
#[cfg(not(target_os = "windows"))]
fn open_menus() -> Vec<(f64, f64, f64, f64)> {
    Vec::new()
}

fn is_system_surface(app: &str, title: &str) -> bool {
    let app = app.to_lowercase();
    matches!(
        app.as_str(),
        "window server" | "dock" | "control center" | "notification center" | "systemuiserver"
    ) || (title.is_empty() && app.is_empty())
        || title == "Program Manager"
}

/// Clips a rectangle to the screen bounds, or returns None if nothing is left.
pub fn clip_rect(r: Rect, max_w: f64, max_h: f64) -> Option<Rect> {
    let x0 = r.x.max(0.0);
    let y0 = r.y.max(0.0);
    let x1 = (r.x + r.w).min(max_w);
    let y1 = (r.y + r.h).min(max_h);
    if x1 - x0 < 1.0 || y1 - y0 < 1.0 {
        None
    } else {
        Some(Rect {
            x: x0,
            y: y0,
            w: x1 - x0,
            h: y1 - y0,
        })
    }
}

/// Crops the frozen image to a rectangle in image pixels.
pub fn crop_px(image: &RgbaImage, r: Rect) -> Option<RgbaImage> {
    let r = clip_rect(r, image.width() as f64, image.height() as f64)?;
    let x = r.x.round() as u32;
    let y = r.y.round() as u32;
    let w = (r.w.round() as u32).min(image.width().saturating_sub(x));
    let h = (r.h.round() as u32).min(image.height().saturating_sub(y));
    if w == 0 || h == 0 {
        return None;
    }
    Some(imageops::crop_imm(image, x, y, w, h).to_image())
}

/// A small JPEG preview for the library grid.
pub fn thumbnail(image: &RgbaImage) -> image::RgbImage {
    let max = 480.0;
    let scale = (max / image.width().max(image.height()) as f64).min(1.0);
    let w = ((image.width() as f64 * scale).round() as u32).max(1);
    let h = ((image.height() as f64 * scale).round() as u32).max(1);
    let small = imageops::resize(image, w, h, imageops::FilterType::Triangle);
    image::DynamicImage::ImageRgba8(small).to_rgb8()
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_rect_bounds() {
        let r = clip_rect(Rect { x: -10.0, y: 5.0, w: 50.0, h: 2000.0 }, 100.0, 100.0).unwrap();
        assert_eq!(r, Rect { x: 0.0, y: 5.0, w: 40.0, h: 95.0 });
        assert!(clip_rect(Rect { x: 200.0, y: 0.0, w: 5.0, h: 5.0 }, 100.0, 100.0).is_none());
    }

    #[test]
    fn crop_uses_exact_pixels() {
        let mut img = RgbaImage::new(200, 100);
        img.put_pixel(20, 20, image::Rgba([255, 0, 0, 255]));
        let out = crop_px(&img, Rect { x: 20.0, y: 20.0, w: 40.0, h: 20.0 }).unwrap();
        assert_eq!(out.dimensions(), (40, 20));
        assert_eq!(out.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(crop_px(&img, Rect { x: 190.0, y: 90.0, w: 40.0, h: 40.0 }).unwrap().dimensions(), (10, 10));
    }

    #[test]
    fn thumbnail_keeps_aspect() {
        let img = RgbaImage::new(1920, 1080);
        let t = thumbnail(&img);
        assert_eq!(t.dimensions(), (480, 270));
    }
}
