//! Draws a mouse pointer into a capture, for "include the mouse pointer".
//!
//! Screenshots never contain the real pointer, so Framecap draws a crisp,
//! anti-aliased arrow where it was, at the screen's scale.

use image::RgbaImage;

/// The classic arrow, tip at (0, 0), in points.
const ARROW: [(f64, f64); 7] = [(0.0, 0.0), (0.0, 16.5), (4.2, 12.6), (7.0, 19.2), (9.6, 18.1), (6.9, 11.7), (12.2, 11.7)];
const OUTLINE: f64 = 1.1;
const SAMPLES: usize = 4;

fn inside(p: (f64, f64)) -> bool {
    let mut c = false;
    let n = ARROW.len();
    for i in 0..n {
        let (a, b) = (ARROW[i], ARROW[(i + n - 1) % n]);
        if (a.1 > p.1) != (b.1 > p.1) && p.0 < (b.0 - a.0) * (p.1 - a.1) / (b.1 - a.1) + a.0 {
            c = !c;
        }
    }
    c
}

fn edge_distance(p: (f64, f64)) -> f64 {
    let n = ARROW.len();
    (0..n)
        .map(|i| {
            let (a, b) = (ARROW[i], ARROW[(i + 1) % n]);
            let (dx, dy) = (b.0 - a.0, b.1 - a.1);
            let t = (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
            ((p.0 - a.0 - t * dx).powi(2) + (p.1 - a.1 - t * dy).powi(2)).sqrt()
        })
        .fold(f64::INFINITY, f64::min)
}

/// Draws the pointer with its tip at (x, y) image pixels; `scale` is image
/// pixels per point.
pub fn draw(img: &mut RgbaImage, x: f64, y: f64, scale: f64) {
    let scale = scale.clamp(0.5, 8.0);
    let (w, h) = (img.width() as i64, img.height() as i64);
    let x0 = (x - 2.0 * scale).floor() as i64;
    let y0 = (y - 2.0 * scale).floor() as i64;
    let x1 = (x + 16.0 * scale).ceil() as i64;
    let y1 = (y + 23.0 * scale).ceil() as i64;
    let n = (SAMPLES * SAMPLES) as f64;
    for py in y0.max(0)..y1.min(h) {
        for px in x0.max(0)..x1.min(w) {
            let (mut white, mut black, mut shadow) = (0.0, 0.0, 0.0);
            for sy in 0..SAMPLES {
                for sx in 0..SAMPLES {
                    let fx = px as f64 + (sx as f64 + 0.5) / SAMPLES as f64;
                    let fy = py as f64 + (sy as f64 + 0.5) / SAMPLES as f64;
                    let p = ((fx - x) / scale, (fy - y) / scale);
                    let d = edge_distance(p);
                    if d <= OUTLINE / 2.0 {
                        black += 1.0;
                    } else if inside(p) {
                        white += 1.0;
                    } else {
                        // A soft shadow down and to the right.
                        let q = (p.0 - 0.8, p.1 - 1.3);
                        if inside(q) || edge_distance(q) <= OUTLINE {
                            shadow += 1.0;
                        }
                    }
                }
            }
            if white + black + shadow == 0.0 {
                continue;
            }
            let (aw, ab, as_) = (white / n, black / n, shadow / n * 0.28);
            let px_ref = img.get_pixel_mut(px as u32, py as u32);
            for c in 0..3 {
                let v = px_ref.0[c] as f64;
                let v = v * (1.0 - aw - ab - as_) + 255.0 * aw;
                px_ref.0[c] = v.round().clamp(0.0, 255.0) as u8;
            }
            px_ref.0[3] = 255;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    #[test]
    fn draws_a_white_arrow_with_a_dark_edge() {
        let mut img = RgbaImage::from_pixel(60, 60, Rgba([120, 120, 120, 255]));
        draw(&mut img, 10.0, 10.0, 2.0);
        // Inside the arrow body is white, the tip edge is dark, far away is untouched.
        assert_eq!(img.get_pixel(13, 30).0[..3], [255, 255, 255]);
        assert!(img.get_pixel(10, 10).0[0] < 100);
        assert_eq!(img.get_pixel(55, 5).0, [120, 120, 120, 255]);
    }

    #[test]
    fn clips_at_the_image_edge() {
        let mut img = RgbaImage::new(10, 10);
        draw(&mut img, 8.0, 8.0, 3.0);
        draw(&mut img, -5.0, -5.0, 1.0);
    }
}
