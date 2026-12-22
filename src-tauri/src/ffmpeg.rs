//! Video encoding, trimming and GIF making, done by the small FFmpeg program
//! that ships next to Framecap. It encodes with the system's own H.264
//! encoder (Media Foundation on Windows, VideoToolbox on macOS).

use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

/// The FFmpeg that ships beside the app, or one on the PATH while developing.
pub fn binary() -> PathBuf {
    let name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)) {
        let p = dir.join(name);
        if p.exists() {
            return p;
        }
    }
    PathBuf::from(name)
}

/// An FFmpeg command that never flashes a console window on Windows.
pub fn command() -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(binary());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c.args(["-hide_banner", "-nostdin", "-loglevel", "error"]);
    c
}

/// An H.264 encoder and the settings it needs.
#[derive(Debug, Clone)]
pub struct VideoCodec {
    pub name: &'static str,
    pix_fmt: &'static str,
}

impl VideoCodec {
    /// Encoder arguments for a video of this size and frame rate.
    pub fn args(&self, w: u32, h: u32, fps: u32) -> Vec<String> {
        // Screen recordings are mostly still with sharp text: about 0.12
        // bits per pixel keeps text crisp without huge files.
        let kbps = ((w as f64 * h as f64 * fps as f64 * 0.12) / 1000.0).clamp(1500.0, 40_000.0) as u32;
        let mut a: Vec<String> = vec!["-c:v".into(), self.name.into()];
        match self.name {
            "libx264" => a.extend(["-preset", "veryfast", "-crf", "20"].map(String::from)),
            "h264_videotoolbox" => {
                a.extend(["-b:v".to_string(), format!("{kbps}k"), "-allow_sw".into(), "1".into(), "-realtime".into(), "1".into()])
            }
            _ => a.extend(["-b:v".to_string(), format!("{kbps}k")]),
        }
        a.extend(["-pix_fmt".to_string(), self.pix_fmt.into(), "-g".into(), (fps * 2).to_string()]);
        a
    }
}

const CANDIDATES: [VideoCodec; 5] = [
    VideoCodec { name: "h264_videotoolbox", pix_fmt: "yuv420p" },
    VideoCodec { name: "h264_mf", pix_fmt: "nv12" },
    VideoCodec { name: "libx264", pix_fmt: "yuv420p" },
    VideoCodec { name: "libopenh264", pix_fmt: "yuv420p" },
    VideoCodec { name: "mpeg4", pix_fmt: "yuv420p" },
];

/// The first encoder that actually works on this computer. Media Foundation's
/// H.264 encoder is missing on some Windows editions, so each one is tried
/// on a tiny test frame.
pub fn video_codec() -> Result<&'static VideoCodec, String> {
    static CODEC: OnceLock<Option<VideoCodec>> = OnceLock::new();
    CODEC
        .get_or_init(|| CANDIDATES.iter().find(|c| encoder_works(c)).cloned())
        .as_ref()
        .ok_or_else(|| "No video encoder works on this computer. Is FFmpeg missing from the Framecap folder?".to_string())
}

fn encoder_works(c: &VideoCodec) -> bool {
    let (w, h, fps) = (320, 240, 30);
    let mut cmd = command();
    cmd.args(["-f", "rawvideo", "-pix_fmt", "rgba", "-s", &format!("{w}x{h}"), "-framerate", &fps.to_string(), "-i", "pipe:0"]);
    cmd.args(c.args(w, h, fps));
    cmd.args(["-frames:v", "3", "-f", "mp4", "-y"]);
    let out = std::env::temp_dir().join(format!("framecap-probe-{}.mp4", std::process::id()));
    cmd.arg(&out);
    let ok = run_with_input(cmd, &vec![40u8; (w * h * 4 * 3) as usize]).is_ok();
    let _ = std::fs::remove_file(&out);
    ok
}

/// AudioToolbox's AAC encoder on macOS, FFmpeg's own elsewhere.
pub fn audio_codec() -> &'static str {
    static NAME: OnceLock<&'static str> = OnceLock::new();
    NAME.get_or_init(|| {
        let listed = command().args(["-encoders"]).output().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
        if listed.contains(" aac_at ") { "aac_at" } else { "aac" }
    })
}

fn run_with_input(mut cmd: Command, input: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(spawn_err)?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input);
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() { Ok(()) } else { Err(last_line(&out.stderr)) }
}

fn spawn_err(e: std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::NotFound {
        "FFmpeg is missing from the Framecap folder. Reinstall Framecap to record videos.".into()
    } else {
        format!("Couldn't start FFmpeg: {e}")
    }
}

fn last_line(stderr: &[u8]) -> String {
    let s = String::from_utf8_lossy(stderr);
    s.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("FFmpeg failed").trim().to_string()
}

/// Runs FFmpeg to the end. `progress` gets the fraction done (0..1) when
/// `total_s` is known.
pub fn run(args: &[String], total_s: f64, mut progress: impl FnMut(f64)) -> Result<(), String> {
    let mut cmd = command();
    cmd.args(["-progress", "pipe:1", "-nostats"]).args(args);
    let mut child = cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().map_err(spawn_err)?;
    let mut stderr = child.stderr.take().unwrap();
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf);
        buf
    });
    if let Some(out) = child.stdout.take() {
        for line in BufReader::new(out).lines().map_while(Result::ok) {
            if let Some(us) = line.strip_prefix("out_time_us=").and_then(|v| v.trim().parse::<f64>().ok())
                && total_s > 0.0 {
                    progress((us / 1e6 / total_s).clamp(0.0, 1.0));
                }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = err_thread.join().unwrap_or_default();
    if status.success() {
        Ok(())
    } else {
        let text = String::from_utf8_lossy(&err);
        let tail: Vec<&str> = text.lines().rev().take(25).collect();
        log::error!("ffmpeg failed ({status}): {}\n{}", args.join(" "), tail.into_iter().rev().collect::<Vec<_>>().join("\n"));
        Err(last_line(&err))
    }
}

/// Facts about a video file, read from FFmpeg's description of it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Probe {
    pub duration_s: f64,
    pub width: u32,
    pub height: u32,
    pub has_audio: bool,
    /// Frames a second of the video stream (30 if FFmpeg didn't say).
    pub fps: f64,
}

pub fn probe(path: &Path) -> Result<Probe, String> {
    let out = command().args(["-loglevel", "info", "-i"]).arg(path).output().map_err(spawn_err)?;
    parse_probe(&String::from_utf8_lossy(&out.stderr)).ok_or_else(|| "Couldn't read that video".to_string())
}

pub fn parse_probe(text: &str) -> Option<Probe> {
    let dur = text.split("Duration: ").nth(1)?.split(',').next()?.trim();
    let mut parts = dur.split(':').map(|p| p.parse::<f64>().ok());
    let duration_s = parts.next()?? * 3600.0 + parts.next()?? * 60.0 + parts.next()??;
    let video = text.lines().find(|l| l.contains("Video:"))?;
    let (width, height) = video
        .split([',', ' '])
        .find_map(|tok| {
            let (a, b) = tok.split_once('x')?;
            Some((a.parse::<u32>().ok()?, b.parse::<u32>().ok()?))
        })?;
    let rate = |unit: &str| {
        video.split(',').find_map(|part| part.trim().strip_suffix(unit)?.trim().parse::<f64>().ok()).filter(|f| *f > 0.5 && *f <= 240.0)
    };
    let fps = rate(" fps").or_else(|| rate(" tbr")).unwrap_or(30.0);
    Some(Probe { duration_s, width, height, has_audio: text.contains("Audio:"), fps })
}

/// A part of a video to keep, in seconds.
pub type Segment = (f64, f64);

/// The filter that joins the kept parts of a video, ending in `[v]` (and
/// `[a]` with audio). With `fps`, the joined video gets a steady frame rate
/// again: concat leaves it without one, and encoders such as Media
/// Foundation's H.264 refuse to start without it.
pub fn join_filter(segments: &[Segment], audio: bool, fps: Option<f64>) -> String {
    let mut f = String::new();
    let mut inputs = String::new();
    for (i, (a, b)) in segments.iter().enumerate() {
        f += &format!("[0:v]trim=start={a:.3}:end={b:.3},setpts=PTS-STARTPTS[v{i}];");
        inputs += &format!("[v{i}]");
        if audio {
            f += &format!("[0:a]atrim=start={a:.3}:end={b:.3},asetpts=PTS-STARTPTS[a{i}];");
            inputs += &format!("[a{i}]");
        }
    }
    let n = segments.len();
    let vout = if fps.is_some() { "[vc]" } else { "[v]" };
    if audio {
        f += &format!("{inputs}concat=n={n}:v=1:a=1{vout}[a]");
    } else {
        f += &format!("{inputs}concat=n={n}:v=1:a=0{vout}");
    }
    if let Some(fps) = fps {
        f += &format!(";[vc]fps={fps:.3}[v]");
    }
    f
}

/// A logo to put on a video: raw RGBA pixels (already sized and faded),
/// written to a file FFmpeg reads as a second input, and where it goes.
#[derive(Debug, Clone)]
pub struct LogoInput {
    pub path: PathBuf,
    pub w: u32,
    pub h: u32,
    pub x: u32,
    pub y: u32,
}

impl LogoInput {
    fn input_args(&self) -> Vec<String> {
        vec!["-f".into(), "rawvideo".into(), "-pix_fmt".into(), "rgba".into(), "-s".into(), format!("{}x{}", self.w, self.h), "-i".into(), self.path.to_string_lossy().into()]
    }
}

/// Arguments that write the kept parts of `src` to an MP4 at `dst`.
/// A second video laid over the first ("video in video"): where, how wide
/// (in pixels of the main video), when it starts in the finished video,
/// and whether its sound is mixed in.
#[derive(Debug, Clone)]
pub struct PipInput {
    pub path: PathBuf,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub start: f64,
    pub sound: bool,
    pub has_audio: bool,
}

/// What goes on top of the joined video.
#[derive(Default, Clone, Copy)]
pub struct Extras<'a> {
    pub logo: Option<&'a LogoInput>,
    pub pip: Option<&'a PipInput>,
}

impl Extras<'_> {
    /// Adds the extra inputs and filters after `[v]` (and `[a]`), returning
    /// the labels of the finished video and sound.
    fn apply(&self, a: &mut Vec<String>, f: &mut String, main_audio: bool, total: f64) -> (String, Option<String>) {
        let mut v = "v".to_string();
        let mut au = main_audio.then(|| "a".to_string());
        let mut next = 1;
        if let Some(pip) = self.pip {
            a.extend(["-i".to_string(), pip.path.to_string_lossy().into()]);
            let i = next;
            next += 1;
            let w = pip.w.max(16) & !1;
            *f += &format!(
                ";[{i}:v]scale={w}:-2,setpts=PTS-STARTPTS+{s:.3}/TB[pip];[{v}][pip]overlay=x={x}:y={y}:eof_action=pass:format=auto[vp]",
                s = pip.start,
                x = pip.x,
                y = pip.y
            );
            v = "vp".into();
            if pip.sound && pip.has_audio {
                let ms = (pip.start * 1000.0).round() as u64;
                *f += &format!(";[{i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay={ms}:all=1[pa]");
                au = Some(match au {
                    Some(m) => {
                        *f += &format!(";[{m}]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[ma];[ma][pa]amix=inputs=2:duration=first:normalize=0[am]");
                        "am".into()
                    }
                    None => {
                        *f += &format!(";[pa]apad,atrim=duration={total:.3}[am]");
                        "am".into()
                    }
                });
            }
        }
        if let Some(l) = self.logo {
            a.extend(l.input_args());
            *f += &format!(";[{v}][{next}:v]overlay=x={}:y={}:format=auto[vl]", l.x, l.y);
            v = "vl".into();
        }
        (v, au)
    }
}

pub fn mp4_args(src: &Path, dst: &Path, segments: &[Segment], p: Probe, extras: Extras) -> Result<Vec<String>, String> {
    let codec = video_codec()?;
    let mut a: Vec<String> = vec!["-y".into(), "-i".into(), src.to_string_lossy().into()];
    let mut f = join_filter(segments, p.has_audio, Some(p.fps));
    let total: f64 = segments.iter().map(|(x, y)| y - x).sum();
    let (v, au) = extras.apply(&mut a, &mut f, p.has_audio, total);
    a.extend(["-filter_complex".to_string(), f, "-map".into(), format!("[{v}]")]);
    if let Some(au) = au {
        a.extend(["-map".to_string(), format!("[{au}]"), "-c:a".into()]);
        a.extend([audio_codec().to_string(), "-b:a".into(), "160k".into()]);
    }
    a.extend(codec.args(p.width, p.height, p.fps.round().clamp(1.0, 240.0) as u32));
    a.extend(["-movflags", "+faststart"].map(String::from));
    a.push(dst.to_string_lossy().into());
    Ok(a)
}

/// Arguments that turn the kept parts of `src` into an animated GIF with a
/// palette made for this clip, so screen colours stay true.
pub fn gif_args(src: &Path, dst: &Path, segments: &[Segment], width: u32, fps: u32, extras: Extras) -> Vec<String> {
    let mut f = join_filter(segments, false, None);
    let mut a: Vec<String> = vec!["-y".into(), "-i".into(), src.to_string_lossy().into()];
    let total: f64 = segments.iter().map(|(x, y)| y - x).sum();
    let (from, _) = extras.apply(&mut a, &mut f, false, total);
    f += &format!(
        ";[{from}]fps={fps},scale={width}:-2:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle[g]"
    );
    a.extend(["-filter_complex".into(), f, "-map".into(), "[g]".into(), "-loop".into(), "0".into(), dst.to_string_lossy().into()]);
    a
}

/// A still frame from `src` at `at` seconds, as a JPEG.
pub fn still(src: &Path, at: f64, dst: &Path) -> Result<(), String> {
    let args: Vec<String> = vec![
        "-y".into(),
        "-ss".into(),
        format!("{at:.3}"),
        "-i".into(),
        src.to_string_lossy().into(),
        "-frames:v".into(),
        "1".into(),
        "-q:v".into(),
        "2".into(),
        dst.to_string_lossy().into(),
    ];
    run(&args, 0.0, |_| {})
}

/// Arguments that join whole videos one after another into `dst`, all at
/// the size and frame rate of the first (others are fitted with black
/// bars). Videos without sound get silence, so the sound stays in step.
pub fn combine_args(srcs: &[(PathBuf, Probe)], dst: &Path) -> Result<Vec<String>, String> {
    let (_, first) = srcs.first().ok_or("Pick at least two videos.")?;
    let (w, h) = (first.width & !1, first.height & !1);
    let fps = first.fps;
    let codec = video_codec()?;
    let any_audio = srcs.iter().any(|(_, p)| p.has_audio);
    let mut a: Vec<String> = vec!["-y".into()];
    for (path, _) in srcs {
        a.extend(["-i".to_string(), path.to_string_lossy().into()]);
    }
    let mut f = String::new();
    let mut inputs = String::new();
    for (i, (_, p)) in srcs.iter().enumerate() {
        f += &format!(
            "[{i}:v]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps={fps:.3},format=yuv420p[v{i}];"
        );
        inputs += &format!("[v{i}]");
        if any_audio {
            if p.has_audio {
                f += &format!("[{i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}];");
            } else {
                f += &format!("anullsrc=r=48000:cl=stereo,atrim=duration={:.3},aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}];", p.duration_s);
            }
            inputs += &format!("[a{i}]");
        }
    }
    let n = srcs.len();
    if any_audio {
        f += &format!("{inputs}concat=n={n}:v=1:a=1[vc][a];[vc]fps={fps:.3}[v]");
    } else {
        f += &format!("{inputs}concat=n={n}:v=1:a=0[vc];[vc]fps={fps:.3}[v]");
    }
    a.extend(["-filter_complex".to_string(), f, "-map".into(), "[v]".into()]);
    if any_audio {
        a.extend(["-map", "[a]", "-c:a"].map(String::from));
        a.extend([audio_codec().to_string(), "-b:a".into(), "160k".into()]);
    }
    a.extend(codec.args(w, h, fps.round().clamp(1.0, 240.0) as u32));
    a.extend(["-movflags", "+faststart"].map(String::from));
    a.push(dst.to_string_lossy().into());
    Ok(a)
}

/// The frame at `at` seconds, at full size.
pub fn frame_rgba(src: &Path, at: f64, p: Probe) -> Result<image::RgbaImage, String> {
    let out = command()
        .args(["-v", "error", "-ss", &format!("{at:.3}"), "-i"])
        .arg(src)
        .args(["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"])
        .stdin(Stdio::null())
        .output()
        .map_err(spawn_err)?;
    if !out.status.success() {
        return Err(last_line(&out.stderr));
    }
    let want = (p.width * p.height * 4) as usize;
    if out.stdout.len() < want {
        return Err("Couldn't read that frame of the video.".into());
    }
    image::RgbaImage::from_raw(p.width, p.height, out.stdout[..want].to_vec()).ok_or_else(|| "Couldn't read that frame of the video.".into())
}

/// The video's sound as 16 kHz mono 32-bit float samples, which speech
/// recognition expects. Returned as little-endian bytes.
pub fn speech_audio(src: &Path) -> Result<Vec<u8>, String> {
    let out = command()
        .args(["-v", "error", "-i"])
        .arg(src)
        .args(["-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_f32le", "-f", "wav", "pipe:1"])
        .stdin(Stdio::null())
        .output()
        .map_err(spawn_err)?;
    if !out.status.success() {
        return Err(last_line(&out.stderr));
    }
    wav_data(&out.stdout).map(<[u8]>::to_vec).ok_or_else(|| "Couldn't read the video's sound.".into())
}

/// The samples of a WAV file: the body of its "data" chunk. When written to
/// a pipe the chunk's length is unknown, so take everything after it.
fn wav_data(wav: &[u8]) -> Option<&[u8]> {
    if wav.len() < 12 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return None;
    }
    let mut i = 12;
    while i + 8 <= wav.len() {
        let len = u32::from_le_bytes(wav[i + 4..i + 8].try_into().ok()?) as usize;
        if &wav[i..i + 4] == b"data" {
            let body = &wav[i + 8..];
            let n = if len == 0 || len == u32::MAX as usize { body.len() } else { len.min(body.len()) };
            return Some(&body[..n - n % 4]);
        }
        i += 8 + len + (len & 1);
    }
    None
}

/// A strip of `n` small frames across the video, for the editor's timeline.
pub fn filmstrip(src: &Path, p: Probe, n: u32, height: u32, dst: &Path) -> Result<(), String> {
    let every = (p.duration_s / n as f64).max(0.05);
    let args: Vec<String> = vec![
        "-y".into(),
        "-i".into(),
        src.to_string_lossy().into(),
        "-vf".into(),
        format!("fps=1/{every:.4},scale=-2:{height},tile={n}x1"),
        "-frames:v".into(),
        "1".into(),
        dst.to_string_lossy().into(),
    ];
    run(&args, 0.0, |_| {})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ffmpeg_description() {
        let text = "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'a.mp4':\n  Duration: 00:01:02.50, start: 0.000000, bitrate: 900 kb/s\n  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080, 800 kb/s, 30 fps\n  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp, 160 kb/s";
        let p = parse_probe(text).unwrap();
        assert_eq!((p.width, p.height, p.has_audio), (1920, 1080, true));
        assert!((p.duration_s - 62.5).abs() < 1e-9);
        assert!((p.fps - 30.0).abs() < 1e-9);
        let silent = text.lines().take(3).collect::<Vec<_>>().join("\n");
        assert!(!parse_probe(&silent).unwrap().has_audio);
    }

    #[test]
    fn joins_kept_parts() {
        let f = join_filter(&[(0.0, 1.5), (3.0, 4.0)], true, Some(30.0));
        assert!(f.contains("[0:v]trim=start=0.000:end=1.500,setpts=PTS-STARTPTS[v0]"));
        assert!(f.ends_with("[v0][a0][v1][a1]concat=n=2:v=1:a=1[vc][a];[vc]fps=30.000[v]"));
        assert!(join_filter(&[(0.0, 1.0)], false, None).ends_with("[v0]concat=n=1:v=1:a=0[v]"));
    }

    /// Runs the real edits on a short clip with sound, when FFmpeg is here.
    #[test]
    fn edits_a_real_clip() {
        if command().arg("-version").output().is_err() {
            return;
        }
        let dir = std::env::temp_dir().join(format!("framecap-ff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.mp4");
        let make: Vec<String> = [
            "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=30:duration=6", "-f", "lavfi", "-i",
            "sine=frequency=440:duration=6", "-shortest", "-c:a", "aac", "-pix_fmt", "yuv420p",
        ]
        .iter()
        .map(|s| s.to_string())
        .chain(video_codec().unwrap().args(320, 240, 30))
        .chain([src.to_string_lossy().to_string()])
        .collect();
        run(&make, 6.0, |_| {}).unwrap();
        let p = probe(&src).unwrap();
        assert!(p.has_audio && (p.duration_s - 6.0).abs() < 0.2, "{p:?}");
        // Sound for speech recognition: about 6 s of 16 kHz floats, a loud sine.
        let pcm = speech_audio(&src).unwrap();
        let n = pcm.len() / 4;
        assert!((n as f64 / 16000.0 - 6.0).abs() < 0.3, "{n} samples");
        let peak = pcm.chunks(4).map(|b| f32::from_le_bytes(b.try_into().unwrap()).abs()).fold(0.0, f32::max);
        assert!(peak > 0.1 && peak <= 1.01, "peak {peak}");

        let segs = [(0.0, 1.5), (3.0, 4.5)];
        let cut = dir.join("cut.mp4");
        let mut last = 0.0;
        run(&mp4_args(&src, &cut, &segs, p, Extras::default()).unwrap(), 3.0, |f| last = f).unwrap();
        let c = probe(&cut).unwrap();
        assert!((c.duration_s - 3.0).abs() < 0.2 && c.has_audio, "{c:?}");
        assert!(last > 0.5, "progress {last}");

        // A logo goes on the MP4 and the GIF.
        let logo = LogoInput { path: dir.join("logo.rgba"), w: 40, h: 20, x: 270, y: 210 };
        std::fs::write(&logo.path, [255u8, 0, 0, 200].repeat(40 * 20)).unwrap();
        let branded = dir.join("logo.mp4");
        run(&mp4_args(&src, &branded, &segs, p, Extras { logo: Some(&logo), pip: None }).unwrap(), 3.0, |_| {}).unwrap();
        let b = probe(&branded).unwrap();
        assert!((b.duration_s - 3.0).abs() < 0.2 && b.has_audio, "{b:?}");
        let f = frame_rgba(&src, 1.0, p).unwrap();
        assert_eq!(f.dimensions(), (320, 240));
        let still_at = dir.join("logo.jpg");
        still(&branded, 2.5, &still_at).unwrap();
        let px = image::open(&still_at).unwrap().to_rgb8().get_pixel(290, 220).0;
        assert!(px[0] > 150 && px[1] < 110 && px[2] < 110, "logo pixel {px:?}");
        run(&gif_args(&src, &dir.join("logo.gif"), &segs, 200, 12, Extras { logo: Some(&logo), pip: None }), 3.0, |_| {}).unwrap();

        // Two videos of different sizes, one silent, join into one.
        let small = dir.join("small.mp4");
        let mk: Vec<String> = ["-y", "-f", "lavfi", "-i", "testsrc=size=160x160:rate=30:duration=2", "-pix_fmt", "yuv420p"]
            .iter()
            .map(|s| s.to_string())
            .chain(video_codec().unwrap().args(160, 160, 30))
            .chain([small.to_string_lossy().to_string()])
            .collect();
        run(&mk, 2.0, |_| {}).unwrap();
        let sp = probe(&small).unwrap();
        assert!(!sp.has_audio);
        let joined = dir.join("joined.mp4");
        run(&combine_args(&[(src.clone(), p), (small.clone(), sp)], &joined).unwrap(), 8.0, |_| {}).unwrap();
        let j = probe(&joined).unwrap();
        assert!((j.duration_s - 8.0).abs() < 0.3 && j.has_audio && (j.width, j.height) == (320, 240), "{j:?}");

        // Video in video: the small clip over the main one from 1 s, then
        // the main clip over itself with its sound mixed in, with a logo.
        let pip = PipInput { path: small.clone(), x: 150, y: 50, w: 100, start: 1.0, sound: true, has_audio: false };
        let pv = dir.join("pip.mp4");
        run(&mp4_args(&src, &pv, &segs, p, Extras { logo: None, pip: Some(&pip) }).unwrap(), 3.0, |_| {}).unwrap();
        let pp = probe(&pv).unwrap();
        assert!((pp.duration_s - 3.0).abs() < 0.2 && pp.has_audio, "{pp:?}");
        let pip2 = PipInput { path: src.clone(), x: 10, y: 10, w: 120, start: 0.5, sound: true, has_audio: true };
        let pv2 = dir.join("pip2.mp4");
        run(&mp4_args(&small, &pv2, &[(0.0, 2.0)], sp, Extras { logo: Some(&logo), pip: Some(&pip2) }).unwrap(), 2.0, |_| {}).unwrap();
        let pp2 = probe(&pv2).unwrap();
        assert!((pp2.duration_s - 2.0).abs() < 0.2 && pp2.has_audio, "{pp2:?}");
        run(&gif_args(&src, &dir.join("pip.gif"), &segs, 200, 12, Extras { logo: Some(&logo), pip: Some(&pip) }), 3.0, |_| {}).unwrap();

        // The joined video must keep a frame rate: Media Foundation's H.264
        // encoder (and mpeg4, used here to check it) refuse to start without.
        let strict = dir.join("strict.mp4");
        let mut args = vec!["-y".to_string(), "-i".into(), src.to_string_lossy().into(), "-filter_complex".into(), join_filter(&segs, false, Some(p.fps))];
        args.extend(["-map", "[v]", "-c:v", "mpeg4"].map(String::from));
        args.push(strict.to_string_lossy().into());
        run(&args, 3.0, |_| {}).unwrap();
        assert!((probe(&strict).unwrap().fps - 30.0).abs() < 0.5);

        let gif = dir.join("clip.gif");
        run(&gif_args(&src, &gif, &segs, 200, 12, Extras::default()), 3.0, |_| {}).unwrap();
        let g = probe(&gif).unwrap();
        assert_eq!(g.width, 200);

        still(&src, 2.0, &dir.join("still.jpg")).unwrap();
        filmstrip(&src, p, 24, 72, &dir.join("strip.jpg")).unwrap();
        let strip = image::open(dir.join("strip.jpg")).unwrap();
        assert_eq!(strip.height(), 72);
        assert!(strip.width() > 24 * 90);
        std::fs::remove_dir_all(&dir).ok();
    }
}
