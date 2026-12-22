//! Cursor effects for recordings: a soft highlight that follows the
//! pointer, and a ring that spreads out from every click, so viewers can
//! see where you're pointing and when you click.

use image::RgbaImage;
use std::time::{Duration, Instant};

const RIPPLE: Duration = Duration::from_millis(550);

/// Where the pointer is on the screen, in the same units as the monitor's
/// origin, and whether the main button is down.
#[cfg(windows)]
pub fn pointer_state() -> Option<(f64, f64, bool)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    let mut p = POINT::default();
    // SAFETY: plain Win32 calls with a valid out-pointer.
    unsafe {
        GetCursorPos(&mut p).ok()?;
        let down = (GetAsyncKeyState(VK_LBUTTON.0 as i32) as u16 & 0x8000) != 0;
        Some((p.x as f64, p.y as f64, down))
    }
}

#[cfg(target_os = "macos")]
pub fn pointer_state() -> Option<(f64, f64, bool)> {
    use std::ffi::c_void;
    #[repr(C)]
    struct CGPoint {
        x: f64,
        y: f64,
    }
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGEventCreate(source: *const c_void) -> *mut c_void;
        fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
        fn CGEventSourceButtonState(state: i32, button: u32) -> bool;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(cf: *const c_void);
    }
    // SAFETY: CoreGraphics calls; the event is released after use.
    unsafe {
        let ev = CGEventCreate(std::ptr::null());
        if ev.is_null() {
            return None;
        }
        let p = CGEventGetLocation(ev);
        CFRelease(ev);
        // 0: combined session state; 0: left button.
        Some((p.x, p.y, CGEventSourceButtonState(0, 0)))
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn pointer_state() -> Option<(f64, f64, bool)> {
    None
}

/// Remembers recent clicks between frames.
#[derive(Default)]
pub struct Effects {
    was_down: bool,
    clicks: Vec<(f64, f64, Instant)>,
}

impl Effects {
    /// Draws the highlight and click rings at (x, y) image pixels. `scale`
    /// is image pixels per point, so effects look the same on any screen.
    pub fn draw(&mut self, img: &mut RgbaImage, x: f64, y: f64, down: bool, scale: f64, now: Instant) {
        let s = scale.clamp(0.5, 8.0);
        if down && !self.was_down {
            self.clicks.push((x, y, now));
        }
        self.was_down = down;
        self.clicks.retain(|c| now.duration_since(c.2) < RIPPLE);
        // A soft yellow spot, stronger while the button is held.
        disc(img, x, y, 22.0 * s, [255, 214, 10], if down { 0.45 } else { 0.30 });
        for &(cx, cy, at) in &self.clicks {
            let t = now.duration_since(at).as_secs_f64() / RIPPLE.as_secs_f64();
            let r = (12.0 + 30.0 * t) * s;
            ring(img, cx, cy, r, 3.0 * s, [255, 120, 0], 0.85 * (1.0 - t));
        }
    }
}

fn blend(img: &mut RgbaImage, px: i64, py: i64, rgb: [u8; 3], a: f64) {
    if px < 0 || py < 0 || px >= img.width() as i64 || py >= img.height() as i64 || a <= 0.0 {
        return;
    }
    let p = img.get_pixel_mut(px as u32, py as u32);
    for i in 0..3 {
        p.0[i] = (p.0[i] as f64 * (1.0 - a) + rgb[i] as f64 * a).round() as u8;
    }
}

/// A filled circle with a soft edge.
fn disc(img: &mut RgbaImage, x: f64, y: f64, r: f64, rgb: [u8; 3], alpha: f64) {
    let (x0, y0, x1, y1) = ((x - r - 1.0) as i64, (y - r - 1.0) as i64, (x + r + 1.0) as i64, (y + r + 1.0) as i64);
    for py in y0..=y1 {
        for px in x0..=x1 {
            let d = ((px as f64 + 0.5 - x).powi(2) + (py as f64 + 0.5 - y).powi(2)).sqrt();
            let edge = (r - d).clamp(0.0, 1.0);
            blend(img, px, py, rgb, alpha * edge);
        }
    }
}

/// A circle outline `width` wide.
fn ring(img: &mut RgbaImage, x: f64, y: f64, r: f64, width: f64, rgb: [u8; 3], alpha: f64) {
    let outer = r + width / 2.0;
    let (x0, y0, x1, y1) = ((x - outer - 1.0) as i64, (y - outer - 1.0) as i64, (x + outer + 1.0) as i64, (y + outer + 1.0) as i64);
    for py in y0..=y1 {
        for px in x0..=x1 {
            let d = ((px as f64 + 0.5 - x).powi(2) + (py as f64 + 0.5 - y).powi(2)).sqrt();
            let cover = (width / 2.0 + 0.5 - (d - r).abs()).clamp(0.0, 1.0);
            blend(img, px, py, rgb, alpha * cover);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlights_the_pointer_and_shows_clicks() {
        let mut img = RgbaImage::from_pixel(200, 200, image::Rgba([0, 0, 0, 255]));
        let mut fx = Effects::default();
        let t0 = Instant::now();
        fx.draw(&mut img, 100.0, 100.0, false, 1.0, t0);
        let c = img.get_pixel(100, 100).0;
        assert!(c[0] > 60 && c[2] < 10, "yellow spot {c:?}");
        assert_eq!(img.get_pixel(5, 5).0, [0, 0, 0, 255]);
        // A click starts a ring that grows and is gone after the ripple.
        let mut img2 = RgbaImage::from_pixel(200, 200, image::Rgba([0, 0, 0, 255]));
        fx.draw(&mut img2, 100.0, 100.0, true, 1.0, t0 + Duration::from_millis(10));
        assert_eq!(fx.clicks.len(), 1);
        let mut img3 = RgbaImage::from_pixel(200, 200, image::Rgba([0, 0, 0, 255]));
        fx.draw(&mut img3, 100.0, 100.0, true, 1.0, t0 + Duration::from_millis(300));
        let ring_px = img3.get_pixel(100 + 28, 100).0;
        assert!(ring_px[0] > 40, "ring {ring_px:?}");
        fx.draw(&mut img3, 100.0, 100.0, false, 1.0, t0 + Duration::from_secs(2));
        assert!(fx.clicks.is_empty());
    }
}
