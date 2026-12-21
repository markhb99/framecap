//! The computer's own sound on macOS, through ScreenCaptureKit (macOS 13+).

use std::path::Path;
use std::sync::mpsc::sync_channel;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use block2::RcBlock;
use dispatch2::{DispatchQueue, DispatchQueueAttr};
use objc2::rc::Retained;
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2::{define_class, msg_send, sel, AnyThread, DefinedClass};
use objc2_core_media::{CMAudioFormatDescriptionGetStreamBasicDescription, CMSampleBuffer};
use objc2_foundation::{NSArray, NSError, NSObject};
use objc2_screen_capture_kit::{
    SCContentFilter, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamOutput, SCStreamOutputType,
};

use crate::recorder::{AudioSink, Clock, SharedSink};

const RATE: u32 = 48_000;
const CHANNELS: u16 = 2;

pub struct Ivars {
    sink: SharedSink,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "FramecapAudioOutput"]
    #[ivars = Ivars]
    struct AudioOutput;

    unsafe impl NSObjectProtocol for AudioOutput {}

    unsafe impl SCStreamOutput for AudioOutput {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        #[allow(non_snake_case)]
        unsafe fn stream_didOutputSampleBuffer_ofType(&self, _stream: &SCStream, buffer: &CMSampleBuffer, of_type: SCStreamOutputType) {
            if of_type == SCStreamOutputType::Audio
                && let Some(samples) = unsafe { interleaved(buffer) }
            {
                self.ivars().sink.lock().unwrap().push(&samples);
            }
        }
    }
);

impl AudioOutput {
    fn new(sink: SharedSink) -> Retained<Self> {
        let this = Self::alloc().set_ivars(Ivars { sink });
        unsafe { msg_send![super(this), init] }
    }
}

/// The buffer's float samples, interleaved as left, right, left, right.
/// ScreenCaptureKit sends 32-bit float, one plane per channel.
unsafe fn interleaved(buffer: &CMSampleBuffer) -> Option<Vec<f32>> {
    let frames = unsafe { buffer.num_samples() } as usize;
    let block = unsafe { buffer.data_buffer() }?;
    let len = unsafe { block.data_length() };
    if frames == 0 || len == 0 {
        return None;
    }
    let mut bytes = vec![0u8; len];
    let status = unsafe { block.copy_data_bytes(0, len, std::ptr::NonNull::new(bytes.as_mut_ptr().cast())?) };
    if status != 0 {
        return None;
    }
    let data: Vec<f32> = bytes.as_chunks::<4>().0.iter().map(|c| f32::from_ne_bytes(*c)).collect();
    let mut non_interleaved = true;
    let mut channels = (data.len() / frames).max(1);
    if let Some(fmt) = unsafe { buffer.format_description() } {
        let asbd = unsafe { CMAudioFormatDescriptionGetStreamBasicDescription(&fmt) };
        if !asbd.is_null() {
            let asbd = unsafe { &*asbd };
            channels = (asbd.mChannelsPerFrame as usize).max(1);
            // kAudioFormatFlagIsNonInterleaved
            non_interleaved = asbd.mFormatFlags & (1 << 5) != 0;
        }
    }
    let frames = frames.min(data.len() / channels);
    let mut out = Vec::with_capacity(frames * CHANNELS as usize);
    for i in 0..frames {
        for c in 0..CHANNELS as usize {
            let ch = c.min(channels - 1);
            let v = if non_interleaved { data[ch * frames + i] } else { data[i * channels + ch] };
            out.push(v);
        }
    }
    Some(out)
}

/// A running capture of the computer's sound; dropping it stops it.
struct Running {
    stream: Retained<SCStream>,
    _output: Retained<AudioOutput>,
    _queue: dispatch2::DispatchRetained<DispatchQueue>,
}

impl Drop for Running {
    fn drop(&mut self) {
        let (tx, rx) = sync_channel::<()>(1);
        let done = RcBlock::new(move |_err: *mut NSError| {
            let _ = tx.send(());
        });
        unsafe { self.stream.stopCaptureWithCompletionHandler(Some(&done)) };
        let _ = rx.recv_timeout(Duration::from_secs(3));
    }
}

fn shareable_content() -> Result<Retained<SCShareableContent>, String> {
    let (tx, rx) = sync_channel::<Result<Retained<SCShareableContent>, String>>(1);
    let handler = RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
        let r = if !error.is_null() {
            Err(unsafe { &*error }.localizedDescription().to_string())
        } else {
            unsafe { Retained::retain(content) }.ok_or_else(|| "no screens".to_string())
        };
        let _ = tx.send(r);
    });
    unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&handler) };
    rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "macOS didn't answer in time".to_string())?
}

pub fn start(path: &Path, clock: Arc<Clock>) -> Result<(SharedSink, Box<dyn std::any::Any>), String> {
    let config = unsafe { SCStreamConfiguration::new() };
    // Sound capture arrived in macOS 13.
    let supported: bool = unsafe { msg_send![&*config, respondsToSelector: sel!(setCapturesAudio:)] };
    if !supported {
        return Err("needs macOS 13 or later".into());
    }
    let content = shareable_content()?;
    let displays = unsafe { content.displays() };
    let display = displays.firstObject().ok_or("no screens")?;
    let sink: SharedSink = Arc::new(Mutex::new(AudioSink::create(path, RATE, CHANNELS, clock)?));
    unsafe {
        let filter = SCContentFilter::initWithDisplay_excludingWindows(SCContentFilter::alloc(), &display, &NSArray::new());
        config.setCapturesAudio(true);
        config.setExcludesCurrentProcessAudio(true);
        config.setSampleRate(RATE as _);
        config.setChannelCount(CHANNELS as _);
        // The picture isn't used: keep it tiny and rare.
        config.setWidth(2);
        config.setHeight(2);
        config.setMinimumFrameInterval(objc2_core_media::CMTime::new(1, 1));
        let stream = SCStream::initWithFilter_configuration_delegate(SCStream::alloc(), &filter, &config, None);
        let output = AudioOutput::new(sink.clone());
        let queue = DispatchQueue::new("FramecapAudio", DispatchQueueAttr::SERIAL);
        let protocol: &ProtocolObject<dyn SCStreamOutput> = ProtocolObject::from_ref(&*output);
        stream
            .addStreamOutput_type_sampleHandlerQueue_error(protocol, SCStreamOutputType::Audio, Some(&queue))
            .map_err(|e| e.localizedDescription().to_string())?;
        let (tx, rx) = sync_channel::<Result<(), String>>(1);
        let started = RcBlock::new(move |err: *mut NSError| {
            let r = if err.is_null() { Ok(()) } else { Err((*err).localizedDescription().to_string()) };
            let _ = tx.send(r);
        });
        stream.startCaptureWithCompletionHandler(Some(&started));
        rx.recv_timeout(Duration::from_secs(5)).map_err(|_| "macOS didn't start the sound in time".to_string())??;
        Ok((sink, Box::new(Running { stream, _output: output, _queue: queue })))
    }
}
