//! Drawing on the screen while recording. A see-through window over the
//! recorded area lets you draw arrows, boxes, pen marks and step numbers.
//! That window is kept out of the recording itself; instead it sends a
//! picture of the marks here, and the recorder lays it over every frame,
//! so what you see is exactly what the video gets on Windows and Mac.

use image::{RgbaImage, imageops};
use std::sync::{Arc, Mutex};

static INK: Mutex<Option<(u64, Arc<RgbaImage>)>> = Mutex::new(None);
static VERSION: Mutex<u64> = Mutex::new(0);

/// Replaces the marks; `None` clears them.
pub fn set(img: Option<RgbaImage>) {
    let mut v = VERSION.lock().unwrap();
    *v += 1;
    *INK.lock().unwrap() = img.map(|i| (*v, Arc::new(i)));
}

fn version() -> u64 {
    *VERSION.lock().unwrap()
}

/// The marks scaled to the video's size, remade only when they change.
#[derive(Default)]
pub struct Overlay {
    version: u64,
    scaled: Option<(RgbaImage, (u32, u32, u32, u32))>,
}

impl Overlay {
    pub fn apply(&mut self, frame: &mut RgbaImage) {
        let v = version();
        if v != self.version {
            self.version = v;
            let ink = INK.lock().unwrap().as_ref().map(|(_, i)| i.clone());
            self.scaled = ink.and_then(|i| {
                let s = if i.dimensions() == frame.dimensions() {
                    (*i).clone()
                } else {
                    imageops::resize(&*i, frame.width(), frame.height(), imageops::FilterType::Triangle)
                };
                bounds(&s).map(|b| (s, b))
            });
        }
        if let Some((ink, b)) = &self.scaled {
            blend(frame, ink, *b);
        }
    }
}

/// The smallest box holding every visible mark (x0, y0, x1, y1).
fn bounds(img: &RgbaImage) -> Option<(u32, u32, u32, u32)> {
    let (mut x0, mut y0, mut x1, mut y1) = (u32::MAX, u32::MAX, 0, 0);
    for (x, y, p) in img.enumerate_pixels() {
        if p.0[3] != 0 {
            x0 = x0.min(x);
            y0 = y0.min(y);
            x1 = x1.max(x + 1);
            y1 = y1.max(y + 1);
        }
    }
    (x0 < x1).then_some((x0, y0, x1, y1))
}

fn blend(frame: &mut RgbaImage, ink: &RgbaImage, (x0, y0, x1, y1): (u32, u32, u32, u32)) {
    let (x1, y1) = (x1.min(frame.width()), y1.min(frame.height()));
    for y in y0..y1 {
        for x in x0..x1 {
            let s = ink.get_pixel(x, y).0;
            let a = s[3] as u32;
            if a == 0 {
                continue;
            }
            let d = frame.get_pixel_mut(x, y);
            for i in 0..3 {
                d.0[i] = ((s[i] as u32 * a + d.0[i] as u32 * (255 - a) + 127) / 255) as u8;
            }
        }
    }
}

/// Builds the whole drawing from the box that holds the marks; an empty
/// box means no marks.
pub fn from_part(full: (u32, u32), (x, y, w, h): (u32, u32, u32, u32), rgba: &[u8]) -> Result<Option<RgbaImage>, String> {
    if w == 0 || h == 0 || full.0 == 0 || full.1 == 0 {
        return Ok(None);
    }
    if full.0 > 16384 || full.1 > 16384 || x + w > full.0 || y + h > full.1 || rgba.len() != (w * h * 4) as usize {
        return Err("The drawing's size doesn't match its pixels".into());
    }
    let part = RgbaImage::from_raw(w, h, rgba.to_vec()).ok_or("The drawing's size doesn't match its pixels")?;
    let mut img = RgbaImage::new(full.0, full.1);
    imageops::replace(&mut img, &part, x as i64, y as i64);
    Ok(bounds(&img).map(|_| img))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lays_marks_over_frames() {
        let mut ink = RgbaImage::new(100, 50);
        ink.put_pixel(10, 10, image::Rgba([255, 0, 0, 255]));
        ink.put_pixel(20, 20, image::Rgba([0, 0, 255, 128]));
        set(Some(ink));
        let mut ov = Overlay::default();
        let mut frame = RgbaImage::from_pixel(100, 50, image::Rgba([0, 0, 0, 255]));
        ov.apply(&mut frame);
        assert_eq!(frame.get_pixel(10, 10).0, [255, 0, 0, 255]);
        assert_eq!(frame.get_pixel(20, 20).0[2], 128);
        assert_eq!(frame.get_pixel(50, 40).0, [0, 0, 0, 255]);
        let part = vec![255u8; 2 * 2 * 4];
        let full = from_part((100, 50), (90, 40, 2, 2), &part).unwrap().unwrap();
        assert_eq!(full.get_pixel(91, 41).0, [255, 255, 255, 255]);
        assert!(from_part((100, 50), (99, 40, 2, 2), &part).is_err());
        set(None);
        let mut frame = RgbaImage::from_pixel(100, 50, image::Rgba([0, 0, 0, 255]));
        ov.apply(&mut frame);
        assert_eq!(frame.get_pixel(10, 10).0, [0, 0, 0, 255]);
    }
}
