//! Joins the frames of a scrolling capture into one tall image.
//!
//! Each new frame is compared with the previous one row by row. Rows that
//! stay put at the top and bottom (toolbars, sticky headers, status bars) are
//! treated as fixed; the rows in between are matched to find how far the
//! content scrolled, and only the newly revealed rows are added.

use image::RgbaImage;

/// What one new frame did to the capture.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// The content moved down by this many rows, which were added.
    Moved(u32),
    /// Nothing moved, typically the end of the page.
    Same,
    /// The frame doesn't overlap the last one (scrolled too far, or the page
    /// changed). It was ignored.
    Lost,
}

pub struct Stitcher {
    width: u32,
    height: u32,
    /// Rows of RGBA bytes, in order, without the last frame's footer.
    rows: Vec<Vec<u8>>,
    last: RgbaImage,
    last_hashes: Vec<u64>,
    /// Bottom rows of the last frame that are fixed, added back at the end.
    footer: u32,
    started: bool,
}

/// Matching needs at least this many rows that aren't a single flat colour.
const MIN_EVIDENCE: usize = 8;
/// Share of compared rows that must match for an offset to be trusted.
const MIN_SCORE: f64 = 0.92;

impl Stitcher {
    pub fn new(first: RgbaImage) -> Self {
        let last_hashes = row_hashes(&first);
        Self {
            width: first.width(),
            height: first.height(),
            rows: Vec::new(),
            last: first,
            last_hashes,
            footer: 0,
            started: false,
        }
    }

    /// Height of the image so far, in pixels.
    pub fn height(&self) -> u32 {
        if self.started {
            self.rows.len() as u32 + self.footer
        } else {
            self.height
        }
    }

    pub fn push(&mut self, frame: RgbaImage) -> Step {
        if frame.width() != self.width || frame.height() != self.height {
            return Step::Lost;
        }
        let new_hashes = row_hashes(&frame);
        if new_hashes == self.last_hashes {
            return Step::Same;
        }
        let h = self.height as usize;
        let cap = h / 3;
        let header = self
            .last_hashes
            .iter()
            .zip(&new_hashes)
            .take_while(|(a, b)| a == b)
            .count()
            .min(cap);
        let footer = self
            .last_hashes
            .iter()
            .rev()
            .zip(new_hashes.iter().rev())
            .take_while(|(a, b)| a == b)
            .count()
            .min(cap);
        let flat = flat_rows(&frame);
        let Some(d) = best_offset(&self.last_hashes, &new_hashes, &flat, header, h - footer) else {
            return Step::Lost;
        };
        // A footer whose text changes (a status bar, "page 2 of 9") isn't
        // identical between frames, but its rows fail to line up with the
        // shifted content. Count those too.
        let mut changing = 0;
        while footer + changing < cap {
            let Some(i) = (h - footer - changing).checked_sub(d + 1) else { break };
            if i < header || self.last_hashes[i + d] == new_hashes[i] {
                break;
            }
            changing += 1;
        }
        let footer = footer + changing;

        if !self.started {
            // Everything of the first frame above its footer.
            for y in 0..(h - footer) {
                self.rows.push(row(&self.last, y as u32).to_vec());
            }
            self.started = true;
        }
        let end = h - footer;
        for y in (end - d)..end {
            self.rows.push(row(&frame, y as u32).to_vec());
        }
        self.footer = footer as u32;
        self.last = frame;
        self.last_hashes = new_hashes;
        Step::Moved(d as u32)
    }

    pub fn finish(self) -> RgbaImage {
        if !self.started {
            return self.last;
        }
        let total = self.rows.len() as u32 + self.footer;
        let mut out = RgbaImage::new(self.width, total);
        let stride = self.width as usize * 4;
        let buf: &mut [u8] = &mut out;
        for (i, r) in self.rows.iter().enumerate() {
            buf[i * stride..(i + 1) * stride].copy_from_slice(r);
        }
        let base = self.rows.len();
        for f in 0..self.footer {
            let y = self.height - self.footer + f;
            let i = base + f as usize;
            buf[i * stride..(i + 1) * stride].copy_from_slice(row(&self.last, y));
        }
        out
    }
}

fn row(img: &RgbaImage, y: u32) -> &[u8] {
    let stride = img.width() as usize * 4;
    let start = y as usize * stride;
    &img.as_raw()[start..start + stride]
}

/// FNV-1a over each row's colour bytes (alpha ignored).
fn row_hashes(img: &RgbaImage) -> Vec<u64> {
    (0..img.height())
        .map(|y| {
            let mut h: u64 = 0xcbf2_9ce4_8422_2325;
            for px in row(img, y).as_chunks::<4>().0 {
                for &b in &px[..3] {
                    h ^= b as u64;
                    h = h.wrapping_mul(0x0100_0000_01b3);
                }
            }
            h
        })
        .collect()
}

/// Rows that are one solid colour carry no evidence about scrolling.
fn flat_rows(img: &RgbaImage) -> Vec<bool> {
    (0..img.height())
        .map(|y| {
            let r = row(img, y);
            r.as_chunks::<4>().0.iter().all(|p| p[..3] == r[..3])
        })
        .collect()
}

/// Finds how many rows the content between `top` and `bottom` moved up.
fn best_offset(prev: &[u64], next: &[u64], flat: &[bool], top: usize, bottom: usize) -> Option<usize> {
    if bottom <= top + 2 {
        return None;
    }
    let span = bottom - top;
    let mut best: Option<(f64, usize, usize)> = None; // score, evidence, d
    for d in 1..span {
        let mut compared = 0usize;
        let mut matched = 0usize;
        for i in top..(bottom - d) {
            if flat[i] {
                continue;
            }
            compared += 1;
            if prev[i + d] == next[i] {
                matched += 1;
            }
        }
        if compared < MIN_EVIDENCE {
            continue;
        }
        let score = matched as f64 / compared as f64;
        // Prefer the better score, then more evidence (a smaller move).
        let better = match best {
            None => true,
            Some((bs, be, _)) => score > bs + 1e-9 || ((score - bs).abs() < 1e-9 && compared > be),
        };
        if better {
            best = Some((score, compared, d));
        }
    }
    best.filter(|(s, _, _)| *s >= MIN_SCORE).map(|(_, _, d)| d)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::Rgba;

    /// A tall "document" whose every row has its own pattern.
    fn document(w: u32, h: u32) -> RgbaImage {
        RgbaImage::from_fn(w, h, |x, y| {
            let v = (y.wrapping_mul(2_654_435_761) >> 7) as u8;
            if (x + y) % 7 == 0 { Rgba([v, 255 - v, (x % 251) as u8, 255]) } else { Rgba([v, v / 2, 30, 255]) }
        })
    }

    /// What a window of `h` rows shows when scrolled to `top`, with a fixed
    /// header and footer of solid bars.
    fn view(doc: &RgbaImage, top: u32, h: u32, header: u32, footer: u32) -> RgbaImage {
        RgbaImage::from_fn(doc.width(), h, |x, y| {
            if y < header {
                Rgba([10, 20, 200 + (x % 50) as u8, 255])
            } else if y >= h - footer {
                Rgba([200, (x % 80) as u8, 10, 255])
            } else {
                *doc.get_pixel(x, top + y - header)
            }
        })
    }

    #[test]
    fn stitches_a_scrolled_document() {
        let doc = document(64, 900);
        let (h, hd, ft) = (240, 30, 20);
        let content = h - hd - ft;
        let mut s = Stitcher::new(view(&doc, 0, h, hd, ft));
        let mut top = 0;
        for step in [80, 120, 60, 150] {
            top += step;
            assert_eq!(s.push(view(&doc, top, h, hd, ft)), Step::Moved(step));
        }
        assert_eq!(s.push(view(&doc, top, h, hd, ft)), Step::Same);
        let out = s.finish();
        assert_eq!(out.height(), hd + top + content + ft);
        // Header, then the document from the start, then the footer.
        let expected = view(&doc, 0, hd + top + content + ft, hd, ft);
        assert_eq!(out.as_raw(), expected.as_raw());
    }

    #[test]
    fn handles_a_footer_that_changes() {
        let doc = document(64, 900);
        let frame = |top: u32, tag: u8| {
            let mut f = view(&doc, top, 200, 0, 0);
            for y in 190..200 {
                for x in 0..64 {
                    f.put_pixel(x, y, Rgba([tag, (x * 3) as u8, tag ^ 0x55, 255]));
                }
            }
            f
        };
        let mut s = Stitcher::new(frame(0, 1));
        assert_eq!(s.push(frame(70, 2)), Step::Moved(70));
        assert_eq!(s.push(frame(140, 3)), Step::Moved(70));
        let out = s.finish();
        // Content rows 0..330, then the last footer once.
        assert_eq!(out.height(), 140 + 190 + 10);
        let content = view(&doc, 0, 330, 0, 0);
        assert_eq!(&out.as_raw()[..content.as_raw().len()], content.as_raw());
        assert_eq!(out.get_pixel(0, 335).0[0], 3);
    }

    #[test]
    fn ignores_frames_without_overlap() {
        let doc = document(64, 2000);
        let mut s = Stitcher::new(view(&doc, 0, 200, 0, 0));
        assert_eq!(s.push(view(&doc, 900, 200, 0, 0)), Step::Lost);
        assert_eq!(s.push(view(&doc, 50, 200, 0, 0)), Step::Moved(50));
        assert_eq!(s.finish().height(), 250);
    }

    #[test]
    fn single_frame_is_returned_whole() {
        let doc = document(32, 100);
        let first = view(&doc, 0, 100, 0, 0);
        let s = Stitcher::new(first.clone());
        assert_eq!(s.finish().as_raw(), first.as_raw());
    }
}
