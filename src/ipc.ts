import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export interface CaptureMeta {
  id: string;
  createdAt: number;
  width: number;
  height: number;
  sourceApp: string;
  sourceTitle: string;
  hasEdits: boolean;
  hasOcr: boolean;
  imagePath: string;
  thumbPath: string;
  /** Videos only: length in milliseconds (0 for pictures) and the MP4. */
  durationMs: number;
  videoPath: string | null;
}

export interface RecSound {
  mic: boolean;
  system: boolean;
  cursor: boolean;
  effects: boolean;
  transcribe: boolean;
}

export interface RecStatus {
  state: "countdown" | "recording" | "paused" | "saving";
  seconds: number;
  warnings: string[];
}

export interface UpdateInfo {
  version: string;
  current: string;
  notes?: string | null;
}

export interface VideoInfo {
  id: string;
  path: string;
  durationS: number;
  width: number;
  height: number;
  hasAudio: boolean;
  title: string;
  createdAt: number;
  poster: string;
}

/** A logo ready to burn into a video: RGBA pixels and where they go. */
export interface LogoPixels {
  w: number;
  h: number;
  x: number;
  y: number;
  rgba: number[];
}

/** Another video shown on top: where (in the main video's pixels), and when
 * it starts in the finished video. */
export interface PipPlacement {
  id: string;
  x: number;
  y: number;
  w: number;
  start: number;
  sound: boolean;
}

/** A kept part of a video, [start, end] in seconds. */
export type Segment = [number, number];

export interface Settings {
  hideOnMinimize: boolean;
  copyAfterCapture: boolean;
  openEditorAfterCapture: boolean;
  captureDelay: number;
  showLibraryOnStart: boolean;
  captureCursor: boolean;
  fixedWidth: number;
  fixedHeight: number;
  presets: Preset[];
  recordMic: boolean;
  recordSystem: boolean;
  recordCursor: boolean;
  autoRedact: boolean;
}

export type PresetMode = "region" | "fullscreen" | "scroll" | "text" | "fixed" | "repeat";

export interface Preset {
  id: string;
  name: string;
  mode: PresetMode;
  delay: number;
  cursor: boolean;
  after: "editor" | "copy" | "library";
  /** A Tauri accelerator such as "CommandOrControl+Alt+1", or "". */
  shortcut: string;
}

export interface WindowHit {
  rect: { x: number; y: number; w: number; h: number };
  app: string;
  title: string;
}

export type CaptureMode = "region" | "fullscreen" | "text" | "scroll" | "fixed" | "repeat" | "video";

export interface OverlayData {
  imagePath: string;
  mode: CaptureMode;
  /** Fixed-size mode: the box in image pixels. */
  fixed: [number, number] | null;
  width: number;
  height: number;
  windows: WindowHit[];
}

/** A file URL the webview can load, with a cache-buster for files that change. */
export const fileUrl = (path: string, bust?: number) =>
  convertFileSrc(path) + (bust ? `?v=${bust}` : "");

const enc = (s: string) => encodeURIComponent(s);

export const api = {
  searchCaptures: (filter: { words: string[][]; from?: number; to?: number; video?: boolean; edited?: boolean }) =>
    invoke<CaptureMeta[]>("search_captures", { filter }),
  listCaptures: (query?: string) => invoke<CaptureMeta[]>("list_captures", { query: query || null }),
  getCapture: (id: string) =>
    invoke<{ meta: CaptureMeta; annotations: string | null }>("get_capture", { id }),
  readOriginal: (id: string) => invoke<ArrayBuffer>("read_original", { id }),
  saveEdit: (id: string, annotations: string, png: Uint8Array) => {
    const json = new TextEncoder().encode(annotations);
    const body = new Uint8Array(4 + json.length + png.length);
    new DataView(body.buffer).setUint32(0, json.length, true);
    body.set(json, 4);
    body.set(png, 4 + json.length);
    return invoke<void>("save_edit", body, { headers: { "x-capture-id": enc(id) } });
  },
  copyImage: (png: Uint8Array) => invoke<void>("copy_image", png),
  copyCapture: (id: string) => invoke<void>("copy_capture", { id }),
  copyText: (text: string) => invoke<void>("copy_text", { text }),
  readImage: (id: string) => invoke<ArrayBuffer>("read_image", { id }),
  /** Stores a made image (such as a step-by-step guide) as a new capture and opens it. */
  addImage: (png: Uint8Array, title: string) =>
    invoke<string>("add_image", png, { headers: { "x-title": enc(title) } }),
  exportImage: (path: string, png: Uint8Array) =>
    invoke<void>("export_image", png, { headers: { "x-path": enc(path) } }),
  deleteCapture: (id: string) => invoke<void>("delete_capture", { id }),
  pendingOcr: () => invoke<{ id: string; path: string }[]>("pending_ocr"),
  setOcrText: (id: string, text: string) => invoke<void>("set_ocr_text", { id, text }),
  openCapture: (id: string) => invoke<void>("open_capture", { id }),
  openLibrary: () => invoke<void>("open_library"),
  switchCapture: (id: string) => invoke<void>("switch_capture", { id }),
  startCapture: (mode: CaptureMode, delay?: number) =>
    invoke<void>("start_capture", { mode, delay: delay ?? null }),
  getSettings: () => invoke<Settings>("get_settings"),
  setSettings: (s: Settings) => invoke<Settings>("set_settings", { new: s }),
  getLaunchAtLogin: () => invoke<boolean>("get_launch_at_login"),
  setLaunchAtLogin: (enabled: boolean) => invoke<boolean>("set_launch_at_login", { enabled }),
  openDataFolder: () => invoke<void>("open_data_folder"),
  getShortcuts: () => invoke<{ region: string; fullScreen: string; library: string; text: string; scroll: string; repeat: string; video: string }>("get_shortcuts"),
  runPreset: (id: string) => invoke<void>("run_preset", { id }),
  scrollControl: (action: "done" | "cancel") => invoke<void>("scroll_control", { action }),
  getOverlay: (token: string) => invoke<OverlayData>("get_overlay", { token }),
  finishRegion: (token: string, rect: WindowHit["rect"] | null) =>
    invoke<string>("finish_region", { token, rect }),
  cancelRegion: (token: string) => invoke<void>("cancel_region", { token }),
  recSound: () => invoke<RecSound>("rec_sound"),
  setRecSound: (sound: RecSound) => invoke<void>("set_rec_sound", { sound }),
  recStart: () => invoke<void>("rec_start"),
  videoSpeech: (id: string) => invoke<ArrayBuffer>("video_speech", { id }),
  saveTranscript: (id: string, json: string, text: string) => invoke<void>("save_transcript", { id, json, text }),
  loadTranscript: (id: string) => invoke<string | null>("load_transcript", { id }),
  takeAutoTranscribe: (id: string) => invoke<boolean>("take_auto_transcribe", { id }),
  saveTextFile: (path: string, text: string) => invoke<void>("save_text_file", { path, text }),
  recDraw: (on: boolean) => invoke<void>("rec_draw", { on }),
  /** The marks' box (x, y, w, h) inside a full drawing of fullW × fullH. */
  recInk: (fullW: number, fullH: number, x: number, y: number, w: number, h: number, rgba: Uint8Array) =>
    invoke<void>("rec_ink", rgba, {
      headers: { fw: String(fullW), fh: String(fullH), x: String(x), y: String(y), w: String(w), h: String(h) },
    }),
  recControl: (action: "pause" | "resume" | "stop" | "cancel") => invoke<void>("rec_control", { action }),
  openPresenter: (ids: string[]) => invoke<void>("open_presenter", { ids }),
  presentRecord: (stage: { x: number; y: number; w: number; h: number }, title: string) =>
    invoke<void>("present_record", { stage, title }),
  compareCaptures: (a: string, b: string) =>
    invoke<{ id: string | null; count: number; changed: number; sizeDiffers: boolean }>("compare_captures", { a, b }),
  copyTable: (html: string, text: string) => invoke<void>("copy_table", { html, text }),
  autoRedactDone: (id: string, hidden: number) => invoke<void>("auto_redact_done", { id, hidden }),
  detectFaces: (id: string) => invoke<{ x: number; y: number; w: number; h: number }[]>("detect_faces", { id }),
  checkUpdate: () => invoke<UpdateInfo | null>("check_update"),
  installUpdate: () => invoke<void>("install_update"),
  videoInfo: (id: string) => invoke<VideoInfo>("video_info", { id }),
  videoStrip: (id: string) => invoke<string>("video_strip", { id }),
  exportVideo: (
    id: string,
    segments: Segment[],
    path: string,
    kind: "mp4" | "gif",
    gifWidth?: number,
    gifFps?: number,
    logo?: LogoPixels | null,
    pip?: PipPlacement | null,
  ) => invoke<void>("export_video", { id, segments, path, kind, gifWidth: gifWidth ?? null, gifFps: gifFps ?? null, logo: logo ?? null, pip: pip ?? null }),
  saveVideoEdits: (id: string, segments: Segment[]) => invoke<void>("save_video_edits", { id, segments }),
  saveVideoFrame: (id: string, at: number) => invoke<string>("save_video_frame", { id, at }),
  combineVideos: (ids: string[]) => invoke<string>("combine_videos", { ids }),
  saveVideoClip: (id: string, segments: Segment[]) => invoke<string>("save_video_clip", { id, segments }),
};

/** Shows "CommandOrControl+Shift+1" as ⌘⇧1 on a Mac and Ctrl+Shift+1 elsewhere. */
export function prettyShortcut(s: string): string {
  const mac = /Mac/i.test(navigator.platform);
  const parts = s.split("+").map((p) => {
    switch (p) {
      case "CommandOrControl":
        return mac ? "⌘" : "Ctrl";
      case "Shift":
        return mac ? "⇧" : "Shift";
      case "Alt":
        return mac ? "⌥" : "Alt";
      default:
        return p;
    }
  });
  return parts.join(mac ? "" : "+");
}

export async function canvasToPng(c: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((res, rej) =>
    c.toBlob((b) => (b ? res(b) : rej(new Error("Could not encode image"))), "image/png"),
  );
  return new Uint8Array(await blob.arrayBuffer());
}

/** Fills every element with a data-icon attribute with that icon. */
export function hydrateIcons(root: ParentNode = document, iconFn: (n: string) => string) {
  root.querySelectorAll<HTMLElement>("[data-icon]").forEach((el) => {
    el.innerHTML = iconFn(el.dataset.icon!);
  });
}

let toastTimer: number | undefined;
export function toast(msg: string, ok = true, action?: { label: string; run: () => void }, ms = 2000) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.innerHTML = ok
    ? '<svg class="ic" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>'
    : "";
  const span = document.createElement("span");
  span.textContent = msg;
  el.append(span);
  if (action) {
    const b = document.createElement("button");
    b.className = "toast-action";
    b.textContent = action.label;
    b.addEventListener("click", () => {
      action.run();
      el.classList.remove("show");
    });
    el.append(b);
  }
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove("show"), ms);
}
