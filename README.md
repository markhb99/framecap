# Framecap

A fast, private screenshot and screen recording tool for Windows and Mac.
Capture an area, a window or the whole screen, mark it up, record a video, and
find any capture later by the text in it.

Working name; easy to change in `src-tauri/tauri.conf.json`.

## What it does today

- **Capture anywhere with a hotkey.** `Ctrl+Shift+1` (`⌘⇧1` on Mac) freezes the
  screen: drag to select an area, click a window to take just that window, or
  press Enter for the whole screen. `Ctrl+Shift+2` (`⌘⇧2`) takes the whole
  screen at once. Both are also in the tray/menu-bar icon.
- **Scrolling capture** (`Ctrl+Alt+S`, `⌘⌥S`): select the part of a page
  that scrolls, or click its window. Framecap scrolls it and stitches one tall
  image, leaving toolbars and sticky headers in once. Press Done or Esc to stop
  early. On a Mac, allow Framecap under System Settings > Privacy & Security >
  Accessibility so it can scroll for you; without that, scroll the page
  yourself while the bar shows and press Done.
- **Grab Text** (`Ctrl+Alt+T`, `⌘⌥T`): drag over any words on screen and
  they're read on your computer and copied to the clipboard, ready to edit.
- **Fixed-size capture**: a box of an exact size (1280 × 720 by default,
  change it in Settings) follows the mouse; click to take it.
- **Repeat last area** (`Ctrl+Alt+R`, `⌘⌥R`) takes the same area again at once.
- **Mouse pointer**: turn on "Include the mouse pointer" in Settings, or per
  preset, and the pointer is drawn into the capture where it was.
- **Menus**: press the hotkey while a menu is open (or use the "Menu (3 second
  delay)" preset) and click the menu to take just it. On Windows an open
  cascade of menus is taken as one.
- **Presets**: saved ways of capturing (mode, delay, pointer, and whether to open
  the editor, copy or just save), each with an optional hotkey. Run them from
  the sidebar, the tray menu or their hotkey; edit them in Settings.
- **Smart Move** (`G` in the editor): click a button, icon or word to lift it
  out, or drag a box around anything, then drag it elsewhere. The gap behind it
  is filled in from its surroundings.
- **Simplify**: turns every word into a soft bar in its own colours, so a
  screenshot shows the layout without details that go out of date.
- **Stamps** (`K` in the editor): ticks, crosses, warnings, stars, pointers,
  faces and labels such as NEW, TIP and DONE, drawn as vectors so they stay
  sharp at any size. Add your own images (a logo or signature) to the set.
- **Step-by-step guides**: pick captures in the library (click the circle on
  each, or Ctrl/Cmd-click them in order), then **Make a guide**. Choose Step by
  step, Grid or Before / after, add a title and a line for each step, and the
  guide is saved as a new capture you can mark up, copy or export.
- **Record video** (`Ctrl+Alt+V`, `⌘⌥V`, or *Record video* in the sidebar
  and tray): select an area, click a window or press Enter for the whole
  screen, then press Record. A small bar outside the recorded area shows the
  time, with pause, stop and cancel; press the hotkey again to stop. Turn the
  microphone, system sound and mouse pointer on or off on the bar, and turn on
  *click effects* for a yellow highlight round the pointer and a ring at every
  click. *Draw* on the bar lets you draw arrows, boxes, pen marks and step
  numbers on the screen while recording (they go into the video; *Done* or Esc
  hands the mouse back to your apps, *C* clears the marks). System
  sound needs macOS 13 or later on a Mac; Framecap asks for the microphone
  and screen-and-audio permissions the first time.
- **Video editor**: recordings open with a filmstrip timeline. Drag the yellow
  handles to trim the ends (or play to a spot and click *Start here* / *End
  here*, keys `I` and `O`), drag across the timeline to highlight a part, then
  *Cut out selection* or *Keep only selection* (click a red part to put it back).
  Hover the film for a preview frame, drag the time ruler to scrub, change
  playback speed, and step frame by frame with `,` and `.`. Undo/redo, play, and *Save
  trims* to replace the library copy, or *Save MP4…* to save a trimmed copy.
- **Your logo on videos**: *Logo* in the video editor. Pick an image once,
  choose the corner, size and how see-through it is. It shows on the video and
  is added to every MP4 and GIF you save (the library copy stays clean).
- **Transcribe**: *Transcribe* in the video editor writes down what's said, on
  this computer (the speech model downloads once, about 80 MB). Click a line to
  jump there, *Copy text* to paste it into Notepad, Word or an email, or save
  it as a .txt, with or without times. Transcripts are searchable in the
  library. Turn on the transcribe switch on the recording bar to start it
  automatically when a new recording opens (off by default).
- **Video in video**: *Video in video* in the editor lays another library video
  over this one. Drag it where you want it, size it, choose when it starts and
  whether its sound is mixed in. It's added to the MP4 and GIF you save.
- **Save a frame** (`F`) as a screenshot, and **New video** saves the highlighted
  part (or everything you're keeping) as a new video, leaving the original.
- **Combine videos**: pick videos in the library, in order, and click *Combine
  videos*. Different sizes are fitted with black bars.
- **Animated GIFs**: *GIF…* in the video editor saves the kept parts as a GIF
  at the width and smoothness you choose, with colours tuned to the clip.
- **Talk over screenshots**: pick captures in the library, then *Talk over
  them*. Step through them with Next/Back (or the arrow keys), draw on them
  with the pen, and your voice and the slides are recorded as one video.
- **Open the library from anywhere** with `Ctrl+Alt+L` (`⌘⌥L`).
- **Editor** with arrow (one or two heads), line, freehand pen, box and
  ellipse (outline or filled), highlighter, blur (pixelate, smooth blur or
  black bar), text, speech-bubble callouts, numbered steps, spotlight (dims
  everything else), magnifier lens and crop. Every mark has colour, size,
  opacity, dashed lines and drop shadow options, and stays re-editable: the
  original capture is never changed. Undo/redo, duplicate (Ctrl+D), Shift for
  straight lines and squares, arrow keys to nudge, zoom, and a shortcut sheet (?).
- **Smart Redact** reads the capture on your computer and finds email
  addresses, phone and card numbers, IP addresses, bank numbers and API keys,
  then hides the ones you pick in one click.
- **Copy all text** from any capture (OCR, offline).
- **Export style**: gradient background, padding, rounded corners and shadow,
  ready for docs and slides.
- **Copy** (`Ctrl/⌘+C`) puts the finished image on the clipboard; **Save as**
  (`Ctrl/⌘+S`) writes PNG or JPEG.
- **Library** of every capture, newest first, with edits saved automatically.
- **Search by text in the image.** Each capture is read with OCR on your
  computer (no internet, nothing uploaded), so typing "invoice declined" finds
  the screenshot with those words. App names and window titles are searchable too.
- **Search by description**: "invoice from last week", "videos from today" or
  "edited screenshots with kaffee" understand dates, kinds and words together.
- **Auto-redact on capture** (Settings › Capturing): email addresses, card
  numbers and faces are blurred the moment you snap, before the capture is
  copied or opened. Faces are found on your computer with the SeetaFace model.
- **Translate** in the editor: reads the words, translates them on your
  computer and puts the translation in their place, in the same spot and
  colours. Twelve languages; each one downloads once, then works offline.
- **Copy as table** (top bar of the editor): copies a table in a screenshot as rows and columns, ready
  to paste into Excel or Numbers.
- **Compare two captures**: pick two in the library and click *Compare*. A new
  capture boxes everything that changed in red.
- **Automatic updates**: Framecap checks for a new version when it starts and
  every 12 hours. Click *Install and restart* on the banner, or *Check now* in
  Settings. Updates are signed and checked before they install.

## Install a test build

Every push to `main` publishes installers on the repo's
[Releases](https://github.com/markhb99/framecap/releases) page:

- **Windows:** `Framecap-<version>-windows-setup.exe`
- **Mac:** `Framecap-<version>-mac.dmg` (or `-mac-app.zip` if the disk image
  gives you trouble: double-click the zip and drag Framecap to Applications)

The builds are not code-signed yet, so:

- **Windows:** SmartScreen may warn. Click *More info*, then *Run anyway*.
- **Mac:** open the `.dmg` and drag Framecap to Applications. The app is
  not notarised by Apple yet, so the first time macOS may say it "can't be
  opened" or "is damaged". Either open System Settings › Privacy & Security
  and click **Open Anyway** next to Framecap, or run this once in Terminal:
  `xattr -cr /Applications/Framecap.app`. Then allow **Screen Recording**
  when asked, and reopen Framecap.

## Develop

Needs Node 22+ and Rust (stable). On Linux, also the
[Tauri system libraries](https://tauri.app/start/prerequisites/).

```sh
npm install
# Recording needs FFmpeg: put one at src-tauri/binaries/ffmpeg-<target triple>
# (for example ffmpeg-x86_64-pc-windows-msvc.exe), or have it on your PATH.
npm run tauri dev      # run the app with live reload
npm test               # editor logic tests
cd src-tauri && cargo test
npm run tauri build    # installers for the current OS
```

## How it's built

- **Tauri 2**: a Rust core with a web UI, one codebase for Windows and Mac,
  much smaller and lighter than Electron.
- **Capture**: [`xcap`](https://github.com/nashaofu/xcap) for screens and
  windows (Windows Graphics/GDI, macOS CoreGraphics), and its video recorder
  (DXGI on Windows, ScreenCaptureKit on Mac) for recordings.
- **Video**: frames go to a small FFmpeg built by CI (`.github/workflows/ffmpeg.yml`)
  that ships beside the app and encodes H.264 with the system's own encoder
  (Media Foundation or VideoToolbox). Sound is recorded with `cpal` (microphone,
  and Windows system sound) and ScreenCaptureKit (Mac system sound).
- **Library**: SQLite with FTS5 full-text search, files in the app's data folder.
- **OCR**: Tesseract (WebAssembly) with bundled English data, fully offline.
- **Editor**: a canvas editor in TypeScript; annotations are stored as JSON
  next to the original image.
- **Faces**: [`rustface`](https://github.com/atomashpolskiy/rustface) with the
  SeetaFace frontal model (BSD) built in.
- **Translate**: Opus-MT models run with Transformers.js in a worker,
  downloaded once from Hugging Face.
- **Updates**: `tauri-plugin-updater`; CI signs the installers and publishes
  `latest.json` with each release.

| Path | What |
|---|---|
| `src-tauri/src/lib.rs` | App setup, hotkeys, tray, commands |
| `src-tauri/src/capture.rs` | Screen/window capture and cropping |
| `src-tauri/src/library.rs` | Capture database and search |
| `src-tauri/src/recorder.rs`, `video.rs`, `ffmpeg.rs` | Recording, sound, video edits |
| `src/video.ts`, `src/recbar.ts`, `src/present.ts` | Video editor, recording bar, talk-over |
| `src/overlay.ts` | Area/window selection screen |
| `src/editor/` | Markup editor |
| `src/library.ts`, `src/ocr.ts` | Library window and text recognition |

## Next up

Webcam in recordings, share destinations, sending captures to a phone, and
code signing.
