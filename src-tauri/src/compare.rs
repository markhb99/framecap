//! Compare two screenshots: finds the parts that changed and boxes them, so
//! "what's different?" is answered at a glance.

use image::{Rgba, RgbaImage};
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Diff {
    /// The changed areas, in the newer image's pixels, largest first.
    pub rects: Vec<Rect>,
    /// How much of the picture changed, 0–1.
    pub changed: f64,
    /// The two images were different sizes, so only their shared top-left
    /// part was compared.
    pub size_differs: bool,
}

/// Cells are this many pixels square; changes are grouped cell by cell.
const CELL: u32 = 8;
/// How different a pixel must be to count, so compression noise and
/// subpixel text smoothing don't show up as changes.
const THRESHOLD: u8 = 40;
const MAX_BOXES: usize = 60;

fn differs(a: &Rgba<u8>, b: &Rgba<u8>) -> bool {
    (0..3).any(|i| a[i].abs_diff(b[i]) > THRESHOLD)
}

/// The areas where `newer` differs from `older`.
pub fn changed_regions(older: &RgbaImage, newer: &RgbaImage) -> Diff {
    let w = older.width().min(newer.width());
    let h = older.height().min(newer.height());
    let size_differs = older.dimensions() != newer.dimensions();
    let (cw, ch) = (w.div_ceil(CELL), h.div_ceil(CELL));
    let mut cells = vec![false; (cw * ch) as usize];
    let mut changed_px: u64 = 0;
    for y in 0..h {
        for x in 0..w {
            if differs(older.get_pixel(x, y), newer.get_pixel(x, y)) {
                changed_px += 1;
                cells[((y / CELL) * cw + x / CELL) as usize] = true;
            }
        }
    }
    // Group touching cells (a one-cell gap still joins them, so a changed
    // word becomes one box rather than one per letter).
    let mut seen = vec![false; cells.len()];
    let mut boxes: Vec<(u32, u32, u32, u32, u32)> = Vec::new();
    for start in 0..cells.len() {
        if !cells[start] || seen[start] {
            continue;
        }
        let (mut x0, mut y0, mut x1, mut y1, mut n) = (u32::MAX, u32::MAX, 0, 0, 0u32);
        let mut stack = vec![start];
        seen[start] = true;
        while let Some(i) = stack.pop() {
            let (cx, cy) = (i as u32 % cw, i as u32 / cw);
            (x0, y0, x1, y1, n) = (x0.min(cx), y0.min(cy), x1.max(cx), y1.max(cy), n + 1);
            for dy in -2i32..=2 {
                for dx in -2i32..=2 {
                    let (nx, ny) = (cx as i32 + dx, cy as i32 + dy);
                    if nx < 0 || ny < 0 || nx >= cw as i32 || ny >= ch as i32 {
                        continue;
                    }
                    let j = (ny as u32 * cw + nx as u32) as usize;
                    if cells[j] && !seen[j] {
                        seen[j] = true;
                        stack.push(j);
                    }
                }
            }
        }
        boxes.push((x0, y0, x1, y1, n));
    }
    let pad = 4;
    let mut rects: Vec<Rect> = boxes
        .into_iter()
        .map(|(x0, y0, x1, y1, _)| {
            let x = (x0 * CELL).saturating_sub(pad);
            let y = (y0 * CELL).saturating_sub(pad);
            let r = ((x1 + 1) * CELL + pad).min(w);
            let b = ((y1 + 1) * CELL + pad).min(h);
            Rect { x, y, w: r - x, h: b - y }
        })
        .collect();
    merge_overlaps(&mut rects);
    rects.sort_by_key(|r| std::cmp::Reverse(r.w * r.h));
    rects.truncate(MAX_BOXES);
    let total = (w as u64 * h as u64).max(1);
    Diff { rects, changed: changed_px as f64 / total as f64, size_differs }
}

fn overlaps(a: &Rect, b: &Rect) -> bool {
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/// Joins boxes that overlap until none do.
fn merge_overlaps(rects: &mut Vec<Rect>) {
    let mut merged = true;
    while merged {
        merged = false;
        'outer: for i in 0..rects.len() {
            for j in i + 1..rects.len() {
                if overlaps(&rects[i], &rects[j]) {
                    let (a, b) = (rects[i], rects[j]);
                    let x = a.x.min(b.x);
                    let y = a.y.min(b.y);
                    let r = (a.x + a.w).max(b.x + b.w);
                    let bt = (a.y + a.h).max(b.y + b.h);
                    rects[i] = Rect { x, y, w: r - x, h: bt - y };
                    rects.remove(j);
                    merged = true;
                    break 'outer;
                }
            }
        }
    }
}

/// Draws the boxes onto the image, matching the editor's red box.
pub fn draw_boxes(img: &mut RgbaImage, rects: &[Rect], width: u32) {
    let red = Rgba([239, 68, 68, 255]);
    let (iw, ih) = img.dimensions();
    for r in rects {
        for t in 0..width {
            let (x0, y0) = (r.x.saturating_sub(t), r.y.saturating_sub(t));
            let (x1, y1) = ((r.x + r.w + t).min(iw - 1), (r.y + r.h + t).min(ih - 1));
            for x in x0..=x1 {
                img.put_pixel(x, y0, red);
                img.put_pixel(x, y1, red);
            }
            for y in y0..=y1 {
                img.put_pixel(x0, y, red);
                img.put_pixel(x1, y, red);
            }
        }
    }
}

/// The editor's document for the boxes, so they stay editable.
pub fn annotations(rects: &[Rect]) -> String {
    let shapes: Vec<serde_json::Value> = rects
        .iter()
        .enumerate()
        .map(|(i, r)| {
            serde_json::json!({
                "id": format!("cmp{i}"),
                "kind": "rect",
                "x1": r.x, "y1": r.y, "x2": r.x + r.w, "y2": r.y + r.h,
                "color": "#ef4444",
                "width": 3,
            })
        })
        .collect();
    serde_json::json!({ "version": 1, "shapes": shapes, "crop": null, "frame": null }).to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_what_changed() {
        let older = RgbaImage::from_pixel(200, 120, Rgba([255, 255, 255, 255]));
        let mut newer = older.clone();
        // A changed word near the top left, and a separate change at the bottom right.
        for x in 20..60 {
            for y in 10..20 {
                if x % 3 != 0 {
                    newer.put_pixel(x, y, Rgba([0, 0, 0, 255]));
                }
            }
        }
        for x in 150..170 {
            for y in 90..100 {
                newer.put_pixel(x, y, Rgba([200, 0, 0, 255]));
            }
        }
        // Faint noise that should be ignored.
        newer.put_pixel(100, 60, Rgba([250, 250, 250, 255]));
        let d = changed_regions(&older, &newer);
        assert_eq!(d.rects.len(), 2, "{:?}", d.rects);
        let word = d.rects.iter().find(|r| r.x < 100).unwrap();
        assert!(word.x <= 20 && word.x + word.w >= 60 && word.y <= 10 && word.y + word.h >= 20, "{word:?}");
        assert!(!d.size_differs && d.changed > 0.0 && d.changed < 0.1);
        assert!(changed_regions(&older, &older).rects.is_empty());
        let doc = annotations(&d.rects);
        assert!(doc.contains("\"kind\":\"rect\""));
    }

    #[test]
    fn compares_the_shared_part_of_different_sizes() {
        let older = RgbaImage::from_pixel(100, 100, Rgba([0, 0, 0, 255]));
        let newer = RgbaImage::from_pixel(120, 80, Rgba([0, 0, 0, 255]));
        let d = changed_regions(&older, &newer);
        assert!(d.size_differs && d.rects.is_empty());
    }
}
