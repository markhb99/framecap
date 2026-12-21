//! Finds faces in a capture, on this computer, so they can be blurred.
//! Uses the SeetaFace frontal-face model (BSD licence) built into the app.

use image::{imageops, GrayImage, RgbaImage};
use serde::Serialize;

static MODEL: &[u8] = include_bytes!("../models/seeta_fd_frontal_v1.0.bin");

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct FaceRect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

/// A detector set up for screenshots. Made per use: reading the model takes
/// a few milliseconds, and the detector holds state that isn't shareable.
fn detector() -> Option<Box<dyn rustface::Detector>> {
    let model = rustface::read_model(std::io::Cursor::new(MODEL)).ok()?;
    let mut d = rustface::create_detector_with_model(model);
    d.set_min_face_size(20);
    d.set_score_thresh(2.0);
    d.set_pyramid_scale_factor(0.8);
    d.set_slide_window_step(4, 4);
    Some(d)
}

/// The faces in the image, a little larger than the face itself so hair and
/// chin are covered too.
pub fn detect(img: &RgbaImage) -> Vec<FaceRect> {
    let Some(mut det) = detector() else { return Vec::new() };
    let (w, h) = img.dimensions();
    if w < 24 || h < 24 {
        return Vec::new();
    }
    // Faces in screenshots are often small (a video call grid, a team
    // page), so ordinary screens are searched at twice the size; very big
    // ones at about 3000 px, which keeps it under a second or two.
    let scale = (3000.0 / w.max(h) as f64).min(2.0);
    let gray: GrayImage = if scale != 1.0 {
        let small = imageops::resize(img, (w as f64 * scale) as u32, (h as f64 * scale) as u32, imageops::FilterType::Triangle);
        imageops::grayscale(&small)
    } else {
        imageops::grayscale(img)
    };
    let faces = det.detect(&rustface::ImageData::new(gray.as_raw(), gray.width(), gray.height()));
    faces
        .iter()
        .map(|f| {
            let b = f.bbox();
            let grow = b.width() as f64 * 0.2;
            let x0 = ((b.x() as f64 - grow) / scale).max(0.0);
            let y0 = ((b.y() as f64 - grow * 1.4) / scale).max(0.0);
            let x1 = (((b.x() as f64 + b.width() as f64 + grow) / scale).min(w as f64)).max(x0);
            let y1 = (((b.y() as f64 + b.height() as f64 + grow) / scale).min(h as f64)).max(y0);
            FaceRect { x: x0 as u32, y: y0 as u32, w: (x1 - x0) as u32, h: (y1 - y0) as u32 }
        })
        .filter(|r| r.w > 0 && r.h > 0)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_loads_and_plain_pictures_have_no_faces() {
        assert!(detector().is_some());
        let img = RgbaImage::from_pixel(400, 300, image::Rgba([240, 240, 240, 255]));
        assert!(detect(&img).is_empty());
        assert!(detect(&RgbaImage::new(10, 10)).is_empty());
    }
}

#[cfg(test)]
mod photo {
    /// Set FRAMECAP_FACE_PHOTO to a photo of people to try it on real faces.
    #[test]
    fn finds_faces_in_a_photo() {
        let Ok(p) = std::env::var("FRAMECAP_FACE_PHOTO") else { return };
        let img = image::open(p).unwrap().to_rgba8();
        let t = std::time::Instant::now();
        let faces = super::detect(&img);
        eprintln!("{} faces in {:?} ({}x{}): {faces:?}", faces.len(), t.elapsed(), img.width(), img.height());
        assert!(!faces.is_empty());
    }
}
