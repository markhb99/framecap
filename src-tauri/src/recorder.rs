//! Screen recording: frames from the screen and sound from the microphone and
//! the computer, encoded to an MP4 by FFmpeg.
//!
//! Frames are written at a steady rate (the last frame repeats while nothing
//! changes), so the video's clock is the wall clock minus pauses. Sound is
//! written to WAV files on the same clock and mixed in when recording stops.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use image::RgbaImage;
use serde::Serialize;
#[cfg(any(windows, target_os = "macos"))]
use xcap::VideoRecorderOptions;
use xcap::{CaptureRegion, Monitor};

use crate::capture::{Rect, ScreenRef};
use crate::ffmpeg;

pub const RUN: u8 = 0;
pub const PAUSE: u8 = 1;
pub const STOP: u8 = 2;
pub const CANCEL: u8 = 3;

/// Long recordings are fine; this only stops one that was forgotten.
const MAX_LENGTH: Duration = Duration::from_secs(2 * 60 * 60);

#[derive(Debug, Clone, Copy)]
pub struct Options {
    pub screen: ScreenRef,
    /// The area to record, in the monitor's image pixels.
    pub rect: Rect,
    pub fps: u32,
    pub mic: bool,
    pub system: bool,
    /// Draw the mouse pointer.
    pub cursor: bool,
    /// Highlight the pointer and show clicks.
    pub effects: bool,
    /// Keep Framecap's own windows in the video (for talking over screenshots).
    pub own_windows: bool,
    /// Image pixels per point, for drawing the pointer at its real size.
    pub pointer_scale: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// "recording", "paused" or "saving".
    pub state: &'static str,
    pub seconds: f64,
    /// Sound sources that could not be opened.
    pub warnings: Vec<String>,
}

pub struct Recorded {
    pub path: PathBuf,
    pub poster: RgbaImage,
    pub duration_ms: i64,
}

/// Recording time with pauses taken out.
#[derive(Default)]
pub struct Clock {
    inner: Mutex<(Duration, Option<Instant>)>,
}

impl Clock {
    pub fn resume(&self) {
        let mut g = self.inner.lock().unwrap();
        if g.1.is_none() {
            g.1 = Some(Instant::now());
        }
    }
    pub fn pause(&self) {
        let mut g = self.inner.lock().unwrap();
        if let Some(since) = g.1.take() {
            g.0 += since.elapsed();
        }
    }
    pub fn elapsed(&self) -> Duration {
        let g = self.inner.lock().unwrap();
        g.0 + g.1.map(|s| s.elapsed()).unwrap_or_default()
    }
    #[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
    pub fn running(&self) -> bool {
        self.inner.lock().unwrap().1.is_some()
    }
}

#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
/// Where a sound source writes, kept in step with the video clock: when the
/// source starts late or drops out, silence fills the gap.
pub struct AudioSink {
    writer: Option<hound::WavWriter<std::io::BufWriter<std::fs::File>>>,
    rate: u32,
    channels: u16,
    frames: u64,
    clock: Arc<Clock>,
}

#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
impl AudioSink {
    pub fn create(path: &Path, rate: u32, channels: u16, clock: Arc<Clock>) -> Result<Self, String> {
        let spec = hound::WavSpec { channels, sample_rate: rate, bits_per_sample: 32, sample_format: hound::SampleFormat::Float };
        let writer = hound::WavWriter::create(path, spec).map_err(|e| e.to_string())?;
        Ok(Self { writer: Some(writer), rate, channels, frames: 0, clock })
    }

    /// Adds interleaved samples, unless recording is paused.
    pub fn push(&mut self, samples: &[f32]) {
        if !self.clock.running() {
            return;
        }
        let Some(w) = self.writer.as_mut() else { return };
        let expected = (self.clock.elapsed().as_secs_f64() * self.rate as f64) as u64;
        let incoming = (samples.len() / self.channels.max(1) as usize) as u64;
        // More than a fifth of a second behind: fill with silence.
        if expected > self.frames + incoming + self.rate as u64 / 5 {
            let gap = expected - self.frames - incoming;
            for _ in 0..gap * self.channels as u64 {
                let _ = w.write_sample(0.0f32);
            }
            self.frames += gap;
        }
        for &s in samples {
            let _ = w.write_sample(s);
        }
        self.frames += incoming;
    }

    pub fn finish(&mut self) -> bool {
        let wrote = self.frames > 0;
        if let Some(w) = self.writer.take() {
            let _ = w.finalize();
        }
        wrote
    }
}

pub type SharedSink = Arc<Mutex<AudioSink>>;

/// Records until `ctl` says stop or cancel. Returns None when cancelled.
pub fn record(opts: Options, work: &Path, ctl: Arc<AtomicU8>, mut status: impl FnMut(Status)) -> Result<Option<Recorded>, String> {
    std::fs::create_dir_all(work).map_err(|e| e.to_string())?;
    let monitor = Monitor::all()
        .map_err(|e| e.to_string())?
        .into_iter()
        .find(|m| m.id().ok() == Some(opts.screen.monitor_id))
        .ok_or("The screen is no longer connected")?;
    let (rx, ry) = opts.screen.ratio;
    let region = CaptureRegion {
        x: (opts.rect.x / rx).round().max(0.0) as u32,
        y: (opts.rect.y / ry).round().max(0.0) as u32,
        width: (opts.rect.w / rx).round().max(2.0) as u32,
        height: (opts.rect.h / ry).round().max(2.0) as u32,
    };
    let fps = opts.fps.clamp(5, 60);
    #[cfg(any(windows, target_os = "macos"))]
    let (recorder, frames, crop) = {
        let rec_opts = VideoRecorderOptions::default()
            .fps(fps)
            .region(region)
            .captures_cursor(opts.cursor)
            .excludes_own_windows(!opts.own_windows)
            .channel_capacity(2);
        let (r, f) = monitor.video_recorder_with_options(rec_opts).map_err(|e| format!("Couldn't start recording the screen: {e}"))?;
        (r, f, None::<Crop>)
    };
    // Elsewhere the whole screen is recorded and cut down here.
    #[cfg(not(any(windows, target_os = "macos")))]
    let (recorder, frames, crop) = {
        let _ = (region, opts.own_windows, opts.pointer_scale);
        let (r, f) = monitor.video_recorder().map_err(|e| format!("Couldn't start recording the screen: {e}"))?;
        let c = Crop { x: opts.rect.x.max(0.0) as u32, y: opts.rect.y.max(0.0) as u32, w: opts.rect.w as u32, h: opts.rect.h as u32 };
        (r, f, Some(c))
    };
    recorder.start().map_err(|e| format!("Couldn't start recording the screen: {e}"))?;
    let stop_screen = scopeguard(|| {
        let _ = recorder.stop();
    });

    // The first frame fixes the video's size (H.264 needs even sizes).
    let first = frames.recv_timeout(Duration::from_secs(6)).map_err(|_| {
        if cfg!(target_os = "macos") {
            "The screen didn't send any picture. Allow Framecap under System Settings > Privacy & Security > Screen Recording, then try again.".to_string()
        } else {
            "The screen didn't send any picture.".to_string()
        }
    })?;
    let (fw, fh) = crop.map(|c| (c.w, c.h)).unwrap_or((first.width, first.height));
    let w = (fw & !1).max(2);
    let h = (fh & !1).max(2);

    let video_path = work.join("video.mp4");
    let codec = ffmpeg::video_codec()?;
    let mut cmd = ffmpeg::command();
    cmd.args(["-y", "-f", "rawvideo", "-pix_fmt", "rgba", "-s", &format!("{w}x{h}"), "-framerate", &fps.to_string(), "-i", "pipe:0"]);
    cmd.args(codec.args(w, h, fps));
    cmd.arg(&video_path);
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(|e| format!("Couldn't start FFmpeg: {e}"))?;
    let stdin = child.stdin.take().ok_or("FFmpeg has no input")?;
    let err_reader = drain_stderr(&mut child);

    let clock = Arc::new(Clock::default());
    let mut warnings = Vec::new();
    let audio = audio::start(&opts, work, clock.clone(), &mut warnings);

    let result = pump(&opts, fps, w, h, crop, first, &frames, stdin, &clock, &ctl, &mut status, &warnings);
    drop(stop_screen);
    let mut sinks_with_sound = Vec::new();
    for (path, sink, stream) in audio {
        drop(stream);
        if sink.lock().unwrap().finish() {
            sinks_with_sound.push(path);
        }
    }
    let ffmpeg_ok = child.wait().map(|s| s.success()).unwrap_or(false);
    let ffmpeg_err = err_reader.join().unwrap_or_default();

    let (written, poster) = match result {
        Ok(Some(v)) => v,
        Ok(None) => {
            let _ = std::fs::remove_dir_all(work);
            return Ok(None);
        }
        Err(e) => return Err(e),
    };
    if !ffmpeg_ok {
        return Err(format!("The video couldn't be saved: {}", ffmpeg_err.trim()));
    }
    status(Status { state: "saving", seconds: written as f64 / fps as f64, warnings: warnings.clone() });

    let final_path = work.join("recording.mp4");
    if sinks_with_sound.is_empty() {
        std::fs::rename(&video_path, &final_path).map_err(|e| e.to_string())?;
    } else {
        ffmpeg::run(&mux_args(&video_path, &sinks_with_sound, &final_path), 0.0, |_| {})?;
        let _ = std::fs::remove_file(&video_path);
        for p in &sinks_with_sound {
            let _ = std::fs::remove_file(p);
        }
    }
    Ok(Some(Recorded { path: final_path, poster, duration_ms: (written as f64 * 1000.0 / fps as f64).round() as i64 }))
}

/// Mixes the sound files into the video, without encoding the video again.
pub fn mux_args(video: &Path, sounds: &[PathBuf], out: &Path) -> Vec<String> {
    let mut a: Vec<String> = vec!["-y".into(), "-i".into(), video.to_string_lossy().into()];
    for s in sounds {
        a.extend(["-i".to_string(), s.to_string_lossy().into()]);
    }
    let mut f = String::new();
    let mut labels = String::new();
    for i in 0..sounds.len() {
        f += &format!("[{}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[s{i}];", i + 1);
        labels += &format!("[s{i}]");
    }
    if sounds.len() > 1 {
        f += &format!("{labels}amix=inputs={}:duration=longest:normalize=0[a]", sounds.len());
    } else {
        f += "[s0]anull[a]";
    }
    a.extend(["-filter_complex".to_string(), f, "-map".into(), "0:v".into(), "-map".into(), "[a]".into()]);
    a.extend(["-c:v".to_string(), "copy".into(), "-c:a".into(), ffmpeg::audio_codec().into(), "-b:a".into(), "160k".into()]);
    a.extend(["-shortest".to_string(), "-movflags".into(), "+faststart".into(), out.to_string_lossy().into()]);
    a
}

fn drain_stderr(child: &mut Child) -> std::thread::JoinHandle<String> {
    let mut err = child.stderr.take();
    std::thread::spawn(move || {
        let mut s = String::new();
        if let Some(e) = err.as_mut() {
            let _ = e.read_to_string(&mut s);
        }
        s
    })
}

/// Runs a closure when dropped.
struct Guard<F: FnMut()>(F);
impl<F: FnMut()> Drop for Guard<F> {
    fn drop(&mut self) {
        (self.0)()
    }
}
fn scopeguard<F: FnMut()>(f: F) -> Guard<F> {
    Guard(f)
}

/// Feeds frames to FFmpeg at a steady rate until stopped. Returns the number
/// of frames written and a still for the thumbnail, or None if cancelled.
#[allow(clippy::too_many_arguments)]
fn pump(
    opts: &Options,
    fps: u32,
    w: u32,
    h: u32,
    crop: Option<Crop>,
    first: xcap::Frame,
    frames: &xcap::FrameReceiver,
    mut stdin: ChildStdin,
    clock: &Clock,
    ctl: &AtomicU8,
    status: &mut impl FnMut(Status),
    warnings: &[String],
) -> Result<Option<(u64, RgbaImage)>, String> {
    let mut latest = to_rgba(first, w, h, crop);
    let mut poster: Option<RgbaImage> = None;
    let mut written: u64 = 0;
    let mut fx = crate::cursorfx::Effects::default();
    let mut ink = crate::drawing::Overlay::default();
    let mut last_status = Instant::now() - Duration::from_secs(1);
    let tick = Duration::from_secs_f64(1.0 / fps as f64);
    clock.resume();
    loop {
        let c = ctl.load(Ordering::SeqCst);
        if c == CANCEL {
            return Ok(None);
        }
        if c == STOP || clock.elapsed() >= MAX_LENGTH {
            break;
        }
        // Keep only the newest frame, and convert just that one, so a busy
        // machine never falls behind the Stop button. Bounded, because a
        // fast source could otherwise keep this loop draining forever.
        let mut newest = None;
        for _ in 0..16 {
            match frames.try_recv() {
                Ok(f) => newest = Some(f),
                Err(_) => break,
            }
        }
        if let Some(f) = newest {
            latest = to_rgba(f, w, h, crop);
        }
        if c == PAUSE {
            clock.pause();
        } else {
            clock.resume();
            let due = (clock.elapsed().as_secs_f64() * fps as f64) as u64 + 1;
            if written < due {
                let mut frame = latest.clone();
                ink.apply(&mut frame);
                if opts.effects {
                    draw_effects(opts, &mut fx, &mut frame);
                }
                draw_pointer(opts, &mut frame);
                while written < due {
                    stdin.write_all(frame.as_raw()).map_err(|_| "The video encoder stopped unexpectedly".to_string())?;
                    written += 1;
                }
                if poster.is_none() || written == fps as u64 {
                    poster = Some(frame);
                }
            }
        }
        if last_status.elapsed() >= Duration::from_millis(250) {
            last_status = Instant::now();
            let state = if c == PAUSE { "paused" } else { "recording" };
            status(Status { state, seconds: clock.elapsed().as_secs_f64(), warnings: warnings.to_vec() });
        }
        std::thread::sleep(tick.min(Duration::from_millis(15)));
    }
    clock.pause();
    drop(stdin);
    Ok(Some((written.max(1), poster.unwrap_or(latest))))
}

#[derive(Debug, Clone, Copy)]
struct Crop {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

/// The frame as an image of exactly w × h.
fn to_rgba(f: xcap::Frame, w: u32, h: u32, crop: Option<Crop>) -> RgbaImage {
    let (fw, fh) = (f.width, f.height);
    let mut img = RgbaImage::from_raw(fw, fh, f.raw).unwrap_or_else(|| RgbaImage::new(fw.max(1), fh.max(1)));
    if let Some(c) = crop {
        img = image::imageops::crop_imm(&img, c.x.min(fw - 1), c.y.min(fh - 1), c.w, c.h).to_image();
    }
    let (fw, fh) = img.dimensions();
    if fw == w && fh == h {
        img
    } else if fw >= w && fh >= h {
        image::imageops::crop_imm(&img, 0, 0, w, h).to_image()
    } else {
        image::imageops::resize(&img, w, h, image::imageops::FilterType::Triangle)
    }
}

/// The pointer highlight and click rings, where the pointer is now.
fn draw_effects(opts: &Options, fx: &mut crate::cursorfx::Effects, frame: &mut RgbaImage) {
    let Some((px, py, down)) = crate::cursorfx::pointer_state() else { return };
    let (ox, oy) = opts.screen.origin;
    let x = (px - ox) * opts.screen.ratio.0 - opts.rect.x;
    let y = (py - oy) * opts.screen.ratio.1 - opts.rect.y;
    fx.draw(frame, x, y, down, opts.pointer_scale, Instant::now());
}

/// Windows' screen duplication leaves the pointer out, so draw it in.
#[cfg(windows)]
fn draw_pointer(opts: &Options, frame: &mut RgbaImage) {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    if !opts.cursor {
        return;
    }
    let mut p = POINT::default();
    if unsafe { GetCursorPos(&mut p) }.is_err() {
        return;
    }
    let (ox, oy) = opts.screen.origin;
    let x = (p.x as f64 - ox) * opts.screen.ratio.0 - opts.rect.x;
    let y = (p.y as f64 - oy) * opts.screen.ratio.1 - opts.rect.y;
    if x > -40.0 && y > -40.0 && x < frame.width() as f64 + 4.0 && y < frame.height() as f64 + 4.0 {
        crate::pointer::draw(frame, x, y, opts.pointer_scale);
    }
}

#[cfg(not(windows))]
fn draw_pointer(_opts: &Options, _frame: &mut RgbaImage) {}

#[cfg(any(windows, target_os = "macos"))]
mod audio {
    use super::*;
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

    /// A running sound source; dropping it stops it.
    pub type Running = Box<dyn std::any::Any>;

    pub fn start(opts: &Options, work: &Path, clock: Arc<Clock>, warnings: &mut Vec<String>) -> Vec<(PathBuf, SharedSink, Running)> {
        let mut out = Vec::new();
        let host = cpal::default_host();
        if opts.mic {
            let path = work.join("mic.wav");
            match host.default_input_device().ok_or_else(|| "No microphone found".to_string()).and_then(|d| open(&d, &path, clock.clone())) {
                Ok((sink, stream)) => out.push((path, sink, stream)),
                Err(e) => warnings.push(format!("Microphone: {e}")),
            }
        }
        if opts.system {
            let path = work.join("system.wav");
            match system(&host, &path, clock.clone()) {
                Ok((sink, stream)) => out.push((path, sink, stream)),
                Err(e) => warnings.push(format!("Computer sound: {e}")),
            }
        }
        out
    }

    /// Windows records what the speakers play by opening the output device
    /// for input (loopback).
    #[cfg(windows)]
    fn system(host: &cpal::Host, path: &Path, clock: Arc<Clock>) -> Result<(SharedSink, Running), String> {
        let dev = host.default_output_device().ok_or("No speakers found")?;
        let config = dev.default_output_config().map_err(|e| e.to_string())?;
        open_with(&dev, config, path, clock)
    }

    #[cfg(target_os = "macos")]
    fn system(_host: &cpal::Host, path: &Path, clock: Arc<Clock>) -> Result<(SharedSink, Running), String> {
        crate::mac_audio::start(path, clock)
    }

    fn open(dev: &cpal::Device, path: &Path, clock: Arc<Clock>) -> Result<(SharedSink, Running), String> {
        let config = dev.default_input_config().map_err(|e| e.to_string())?;
        open_with(dev, config, path, clock)
    }

    fn open_with(dev: &cpal::Device, config: cpal::SupportedStreamConfig, path: &Path, clock: Arc<Clock>) -> Result<(SharedSink, Running), String> {
        let channels = config.channels();
        let rate = config.sample_rate().0;
        let sink: SharedSink = Arc::new(Mutex::new(AudioSink::create(path, rate, channels, clock)?));
        let s = sink.clone();
        let err = |e: cpal::StreamError| log::warn!("sound stream error: {e}");
        let cfg: cpal::StreamConfig = config.config();
        let stream = match config.sample_format() {
            cpal::SampleFormat::F32 => dev.build_input_stream(&cfg, move |d: &[f32], _: &_| s.lock().unwrap().push(d), err, None),
            cpal::SampleFormat::I16 => dev.build_input_stream(
                &cfg,
                move |d: &[i16], _: &_| {
                    let v: Vec<f32> = d.iter().map(|&x| x as f32 / 32768.0).collect();
                    s.lock().unwrap().push(&v)
                },
                err,
                None,
            ),
            cpal::SampleFormat::I32 => dev.build_input_stream(
                &cfg,
                move |d: &[i32], _: &_| {
                    let v: Vec<f32> = d.iter().map(|&x| x as f32 / 2147483648.0).collect();
                    s.lock().unwrap().push(&v)
                },
                err,
                None,
            ),
            cpal::SampleFormat::U16 => dev.build_input_stream(
                &cfg,
                move |d: &[u16], _: &_| {
                    let v: Vec<f32> = d.iter().map(|&x| (x as f32 - 32768.0) / 32768.0).collect();
                    s.lock().unwrap().push(&v)
                },
                err,
                None,
            ),
            other => return Err(format!("unsupported sound format {other:?}")),
        }
        .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        Ok((sink, Box::new(stream)))
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
mod audio {
    use super::*;
    pub type Running = Box<dyn std::any::Any>;
    pub fn start(opts: &Options, _work: &Path, _clock: Arc<Clock>, warnings: &mut Vec<String>) -> Vec<(PathBuf, SharedSink, Running)> {
        if opts.mic || opts.system {
            warnings.push("Sound recording isn't available on this system".into());
        }
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_leaves_out_pauses() {
        let c = Clock::default();
        c.resume();
        std::thread::sleep(Duration::from_millis(30));
        c.pause();
        let a = c.elapsed();
        std::thread::sleep(Duration::from_millis(30));
        assert_eq!(c.elapsed(), a);
        assert!(a >= Duration::from_millis(30));
    }

    #[test]
    fn sink_fills_late_start_with_silence() {
        let dir = std::env::temp_dir().join(format!("framecap-sink-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let clock = Arc::new(Clock::default());
        clock.resume();
        std::thread::sleep(Duration::from_millis(500));
        let path = dir.join("a.wav");
        let mut sink = AudioSink::create(&path, 1000, 1, clock.clone()).unwrap();
        sink.push(&[0.5; 10]);
        assert!(sink.frames >= 490, "frames {}", sink.frames);
        clock.pause();
        let before = sink.frames;
        sink.push(&[0.5; 10]);
        assert_eq!(sink.frames, before);
        assert!(sink.finish());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn mixes_two_sounds() {
        let a = mux_args(Path::new("v.mp4"), &[PathBuf::from("m.wav"), PathBuf::from("s.wav")], Path::new("o.mp4"));
        let f = &a[a.iter().position(|x| x == "-filter_complex").unwrap() + 1];
        assert!(f.ends_with("[s0][s1]amix=inputs=2:duration=longest:normalize=0[a]"));
        assert!(a.contains(&"copy".to_string()));
    }
}
