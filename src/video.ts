// The video editor: play a recording, trim its ends, cut parts out of the
// middle, and save it as an MP4 or an animated GIF.
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { ask, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, fileUrl, hydrateIcons, toast, type VideoInfo } from "./ipc.ts";
import { icon } from "./icons.ts";
import { kept, playable, total, type Edits, type Segment } from "./videoModel.ts";

hydrateIcons(document, icon);
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const id = new URLSearchParams(location.search).get("id") ?? "";
const video = $("video") as HTMLVideoElement;
const timeline = $("timeline");

let info: VideoInfo;
let edits: Edits = { start: 0, end: 0, cuts: [] };
let undoStack: Edits[] = [];
let redoStack: Edits[] = [];
let selection: Segment | null = null;
let busy = false;

const clock = (s: number) => {
  const t = Math.max(0, s);
  const m = Math.floor(t / 60);
  const sec = t % 60;
  return `${m}:${sec.toFixed(1).padStart(4, "0")}`;
};
const short = (s: number) => {
  const t = Math.max(0, Math.round(s));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};

function change(next: Edits) {
  undoStack.push(edits);
  redoStack = [];
  edits = next;
  selection = null;
  render();
}

// ---------------------------------------------------------------- timeline

const pct = (t: number) => `${(t / Math.max(0.001, info.durationS)) * 100}%`;
function timeAt(clientX: number) {
  const r = timeline.getBoundingClientRect();
  return Math.min(info.durationS, Math.max(0, ((clientX - r.left) / r.width) * info.durationS));
}

function render() {
  if (!info) return;
  const d = info.durationS;
  $("shade-l").style.width = pct(edits.start);
  $("shade-r").style.left = pct(edits.end);
  $("shade-r").style.width = pct(d - edits.end);
  $("h-start").style.left = pct(edits.start);
  $("h-end").style.left = pct(edits.end);
  const cuts = $("cuts");
  cuts.replaceChildren(
    ...edits.cuts.map(([a, b]) => {
      const el = document.createElement("div");
      el.className = "cutpart";
      el.style.left = pct(a);
      el.style.width = pct(b - a);
      el.title = "Cut out. Click to put it back.";
      return el;
    }),
  );
  const sel = $("sel");
  sel.hidden = !selection;
  if (selection) {
    sel.style.left = pct(selection[0]);
    sel.style.width = pct(selection[1] - selection[0]);
  }
  ($("cut") as HTMLButtonElement).disabled = !selection || busy;
  ($("keep") as HTMLButtonElement).disabled = !selection || busy;
  ($("undo") as HTMLButtonElement).disabled = !undoStack.length || busy;
  ($("redo") as HTMLButtonElement).disabled = !redoStack.length || busy;
  const changed = edits.start > 0.01 || edits.end < d - 0.01 || edits.cuts.length > 0;
  ($("reset") as HTMLButtonElement).disabled = !changed || busy;
  ($("apply") as HTMLButtonElement).disabled = !changed || busy;
  const k = total(kept(edits));
  $("kept").textContent = changed ? `Keeping ${short(k)} of ${short(d)}` : "";
  for (const b of ["save-mp4", "save-gif", "delete-capture", "new-video"]) ($(b) as HTMLButtonElement).disabled = busy;
  drawPlayhead();
}

function drawPlayhead() {
  if (!info) return;
  $("playhead").style.left = pct(video.currentTime);
  $("ph-knob").style.left = pct(video.currentTime);
  $("time").textContent = `${clock(video.currentTime)} / ${clock(info.durationS)}`;
  // Only swap the icon when it changes: replacing it every frame meant a
  // click's press and release landed on different elements, and Chromium
  // (Windows) then didn't count it as a click.
  const want = video.paused ? "play" : "pause";
  if (playIcon !== want) {
    playIcon = want;
    $("play").innerHTML = icon(want, 20);
    $("play").setAttribute("aria-label", video.paused ? "Play" : "Pause");
  }
}
let playIcon = "";

// Seeks at most once a frame, so dragging stays smooth on long videos.
let pendingSeek: number | null = null;
function seek(t: number) {
  if (pendingSeek === null) {
    requestAnimationFrame(() => {
      if (pendingSeek !== null) video.currentTime = pendingSeek;
      pendingSeek = null;
      drawPlayhead();
    });
  }
  pendingSeek = t;
}

// ---------------------------------------------------------------- ruler

const STRIP_FRAMES = 40; // as made by video_strip
let stripUrl = "";

function renderRuler() {
  if (!info) return;
  const d = info.durationS;
  const w = timeline.clientWidth || 1;
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800];
  const step = steps.find((x) => (x / d) * w >= 64) ?? steps[steps.length - 1];
  const label = (t: number) => (step < 1 ? clock(t).replace(/^0:0?/, "") + "s" : short(t));
  const ticks: HTMLElement[] = [];
  for (let i = 0; i * step <= d + 1e-6; i++) {
    for (const [t, major] of [[i * step, true], [(i + 0.5) * step, false]] as [number, boolean][]) {
      if (t > d + 1e-6) continue;
      const el = document.createElement("div");
      el.className = `tick${major ? " major" : ""}${i === 0 && major ? " first" : ""}`;
      el.style.left = pct(t);
      if (major && (t / d) * w < w - 28) {
        const sp = document.createElement("span");
        sp.textContent = label(t);
        el.append(sp);
      }
      ticks.push(el);
    }
  }
  $("ticks").replaceChildren(...ticks);
}
new ResizeObserver(() => renderRuler()).observe(timeline);

const ruler = $("ruler");
let scrubbing = false;
ruler.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !info) return;
  e.preventDefault();
  ruler.setPointerCapture(e.pointerId);
  scrubbing = true;
  ruler.classList.add("scrubbing");
  if (!video.paused) video.pause();
  seek(timeAt(e.clientX));
  showPeek(e.clientX);
});
ruler.addEventListener("pointermove", (e) => {
  if (!info) return;
  if (scrubbing) seek(timeAt(e.clientX));
  showPeek(e.clientX);
});
const stopScrub = () => {
  scrubbing = false;
  ruler.classList.remove("scrubbing");
};
ruler.addEventListener("pointerup", stopScrub);
ruler.addEventListener("lostpointercapture", stopScrub);
ruler.addEventListener("pointerleave", () => !scrubbing && hidePeek());

// ---------------------------------------------------------------- preview

// A frame from the filmstrip and its time, shown above the pointer.
function showPeek(clientX: number, t = timeAt(clientX)) {
  if (!info) return;
  const peek = $("peek");
  const frame = $("peek-frame");
  const ratio = info.width > 0 && info.height > 0 ? info.width / info.height : 16 / 9;
  const fw = Math.round(Math.min(200, Math.max(120, 112 * ratio)));
  const fh = Math.round(fw / ratio);
  frame.style.width = `${fw}px`;
  frame.style.height = `${fh}px`;
  if (stripUrl) {
    const i = Math.min(STRIP_FRAMES - 1, Math.max(0, Math.floor((t / Math.max(0.001, info.durationS)) * STRIP_FRAMES)));
    frame.style.backgroundImage = `url("${stripUrl}")`;
    frame.style.backgroundSize = `${fw * STRIP_FRAMES}px ${fh}px`;
    frame.style.backgroundPosition = `${-i * fw}px 0`;
  }
  $("peek-time").textContent = clock(t);
  peek.hidden = false;
  const wrap = $("tl-wrap").getBoundingClientRect();
  const pw = fw + 10;
  const x = Math.min(wrap.width - pw, Math.max(0, clientX - wrap.left - pw / 2));
  peek.style.left = `${x}px`;
}
function hidePeek() {
  $("peek").hidden = true;
}

type Drag = { kind: "start" | "end" } | { kind: "select"; from: number; moved: boolean };
let drag: Drag | null = null;
let dragBase: Edits | null = null;

// The handles are small, so a press near one (or near either end of the
// timeline) grabs it. One listener on the timeline does it all, which works
// the same in every webview.
const GRAB_PX = 14;
function handleNear(clientX: number): "start" | "end" | null {
  const r = timeline.getBoundingClientRect();
  const x = clientX - r.left;
  const sx = (edits.start / Math.max(0.001, info.durationS)) * r.width;
  const ex = (edits.end / Math.max(0.001, info.durationS)) * r.width;
  const ds = Math.min(Math.abs(x - sx), x <= GRAB_PX && edits.start < 0.01 ? 0 : Infinity);
  const de = Math.min(Math.abs(x - ex), x >= r.width - GRAB_PX && edits.end > info.durationS - 0.01 ? 0 : Infinity);
  if (ds > GRAB_PX && de > GRAB_PX) return null;
  return ds <= de ? "start" : "end";
}
timeline.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !info || busy) return;
  e.preventDefault();
  timeline.setPointerCapture(e.pointerId);
  dragBase = edits;
  const near = handleNear(e.clientX);
  if (near) {
    if (!video.paused) video.pause();
    drag = { kind: near };
    timeline.classList.add("trimming");
    return;
  }
  drag = { kind: "select", from: timeAt(e.clientX), moved: false };
  video.currentTime = drag.from;
});
timeline.addEventListener("pointermove", (e) => {
  if (!info) return;
  if (!drag) {
    const near = handleNear(e.clientX);
    timeline.style.cursor = near ? "ew-resize" : "";
    timeline.classList.toggle("near-start", near === "start");
    timeline.classList.toggle("near-end", near === "end");
  }
  showPeek(e.clientX, drag?.kind === "start" ? edits.start : drag?.kind === "end" ? edits.end : undefined);
});
timeline.addEventListener("pointerleave", () => {
  timeline.classList.remove("near-start", "near-end");
  if (!drag) hidePeek();
});
timeline.addEventListener("pointermove", (e) => {
  if (!drag || !info) return;
  const t = timeAt(e.clientX);
  if (drag.kind === "start") {
    edits = { ...edits, start: Math.min(t, edits.end - 0.2) };
    seek(edits.start);
  } else if (drag.kind === "end") {
    edits = { ...edits, end: Math.max(t, edits.start + 0.2) };
    seek(edits.end);
  } else if (drag.kind === "select") {
    if (Math.abs(t - drag.from) * (timeline.clientWidth / info.durationS) > 3) drag.moved = true;
    if (drag.moved) selection = [Math.min(drag.from, t), Math.max(drag.from, t)];
    seek(t);
  }
  render();
});
function endDrag() {
  if (!drag) return;
  timeline.classList.remove("trimming");
  if ((drag.kind === "start" || drag.kind === "end") && dragBase && dragBase !== edits) {
    undoStack.push(dragBase);
    redoStack = [];
  }
  if (drag.kind === "select" && !drag.moved) {
    selection = null;
    const at = drag.from;
    const hit = edits.cuts.findIndex(([a, b]) => at >= a && at <= b);
    if (hit >= 0) {
      drag = null;
      dragBase = null;
      change({ ...edits, cuts: edits.cuts.filter((_, i) => i !== hit) });
      toast("Put that part back");
      return;
    }
  }
  drag = null;
  dragBase = null;
  render();
}
timeline.addEventListener("pointerup", endDrag);
timeline.addEventListener("pointercancel", endDrag);
timeline.addEventListener("lostpointercapture", endDrag);

// Trim to the playhead: play or step to the spot, then press I or O (or the
// buttons), for anyone who'd rather not drag.
function trimHere(which: "start" | "end") {
  if (!info || busy) return;
  const t = video.currentTime;
  if (which === "start") {
    if (t >= edits.end - 0.2) return toast("The start has to be before the end.", false);
    change({ ...edits, start: t });
  } else {
    if (t <= edits.start + 0.2) return toast("The end has to be after the start.", false);
    change({ ...edits, end: t });
  }
}
$("trim-start").addEventListener("click", () => trimHere("start"));
$("trim-end").addEventListener("click", () => trimHere("end"));

$("cut").addEventListener("click", cutSelection);
function cutSelection() {
  if (!selection) return;
  change({ ...edits, cuts: [...edits.cuts, selection] });
}
$("keep").addEventListener("click", () => {
  if (!selection) return;
  const [a, b] = selection;
  change({ start: Math.max(edits.start, a), end: Math.min(edits.end, b), cuts: edits.cuts });
});
$("reset").addEventListener("click", () => change({ start: 0, end: info.durationS, cuts: [] }));
$("undo").addEventListener("click", undo);
$("redo").addEventListener("click", redo);
function undo() {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push(edits);
  edits = prev;
  selection = null;
  render();
}
function redo() {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push(edits);
  edits = next;
  render();
}

// ---------------------------------------------------------------- playback

function togglePlay() {
  if (!info) return;
  if (video.paused) {
    const segs = kept(edits);
    const at = playable(video.currentTime, segs);
    video.currentTime = at ?? segs[0]?.[0] ?? 0;
    video.play().catch((err) => {
      console.warn("play failed", err);
      toast(`The video wouldn't play: ${err instanceof Error ? err.message : err}`, false);
    });
  } else video.pause();
}
// If the library didn't know how long the video is, use what the player says.
video.addEventListener("loadedmetadata", () => {
  if (!info || !Number.isFinite(video.duration) || video.duration <= 0) return;
  if (info.durationS > 0.1 && Math.abs(info.durationS - video.duration) < 0.5) return drawPlayhead();
  const whole = edits.end >= info.durationS - 0.01;
  info = { ...info, durationS: video.duration };
  edits = { ...edits, start: Math.min(edits.start, video.duration), end: whole ? video.duration : Math.min(edits.end, video.duration) };
  render();
  renderRuler();
});
$("play").addEventListener("click", togglePlay);
const speed = $("speed") as HTMLSelectElement;
speed.addEventListener("change", () => (video.playbackRate = Number(speed.value) || 1));
function toggleMute() {
  video.muted = !video.muted;
  $("mute").innerHTML = icon(video.muted ? "close" : "speaker", 18);
  $("mute").setAttribute("aria-pressed", String(video.muted));
}
$("mute").addEventListener("click", toggleMute);
video.addEventListener("click", togglePlay);
video.addEventListener("play", drawPlayhead);
video.addEventListener("error", () => {
  if (video.getAttribute("src")) toast(`This video can't be played here (error ${video.error?.code ?? "?"}). Saving still works.`, false);
});
video.addEventListener("pause", drawPlayhead);
// Skip the parts that are cut out while playing.
function tick() {
  if (info && !video.paused) {
    const at = playable(video.currentTime, kept(edits));
    if (at === null) {
      video.pause();
      video.currentTime = edits.end;
    } else if (at - video.currentTime > 0.03) video.currentTime = at;
  }
  drawPlayhead();
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

// ---------------------------------------------------------------- saving

function setBusy(on: boolean, text = "Working…") {
  busy = on;
  $("busy").hidden = !on;
  $("busy-text").textContent = text;
  $("busy-fill").style.width = "0%";
  render();
}
void listen<[string, number]>("video-progress", ({ payload: [vid, f] }) => {
  if (vid === id) $("busy-fill").style.width = `${Math.round(f * 100)}%`;
});

const baseName = () =>
  (info.title || "Recording").replace(/[\\/:*?"<>|]+/g, " ").trim().slice(0, 60) || "Recording";

async function saveMp4() {
  if (busy) return;
  const path = await saveDialog({ defaultPath: `${baseName()}.mp4`, filters: [{ name: "MP4 video", extensions: ["mp4"] }] });
  if (!path) return;
  setBusy(true, "Saving the MP4…");
  try {
    await api.exportVideo(id, kept(edits), path, "mp4");
    toast("Saved the MP4");
  } catch (e) {
    toast(`Couldn't save: ${e}`, false);
  } finally {
    setBusy(false);
  }
}
$("save-mp4").addEventListener("click", () => void saveMp4());

const gifPop = $("gif-pop");
function gifNote() {
  const w = Number(($("gif-width") as HTMLSelectElement).value) || info.width;
  const fps = Number(($("gif-fps") as HTMLSelectElement).value);
  const secs = total(kept(edits));
  const h = Math.round((info.height * Math.min(w, info.width)) / info.width);
  // Screen recordings compress well; this is a rough guide only.
  const mb = (Math.min(w, info.width) * h * fps * secs * 0.08) / 8 / 1e6;
  const size = mb < 1 ? "less than 1 MB" : `about ${Math.round(mb)} MB`;
  $("gif-note").textContent = `${short(secs)} long, ${size}. GIFs have no sound.`;
}
/** Only offer widths smaller than the video itself, plus its own size. */
function gifWidths() {
  const sel = $("gif-width") as HTMLSelectElement;
  let fits = false;
  for (const o of Array.from(sel.options)) {
    const w = Number(o.value);
    o.hidden = w >= info.width;
    if (w === 0) o.textContent = `Original size (${info.width} px)`;
    if (!o.hidden && w > 0 && o.selected) fits = true;
  }
  if (!fits) {
    const best = Array.from(sel.options).filter((o) => !o.hidden && Number(o.value) > 0 && Number(o.value) <= 800).pop();
    sel.value = best ? best.value : "0";
  }
}
$("save-gif").addEventListener("click", () => {
  gifPop.hidden = !gifPop.hidden;
  gifWidths();
  gifNote();
});
$("gif-width").addEventListener("change", gifNote);
$("gif-fps").addEventListener("change", gifNote);
$("gif-cancel").addEventListener("click", () => (gifPop.hidden = true));
$("gif-go").addEventListener("click", async () => {
  gifPop.hidden = true;
  const path = await saveDialog({ defaultPath: `${baseName()}.gif`, filters: [{ name: "Animated GIF", extensions: ["gif"] }] });
  if (!path) return;
  const w = Number(($("gif-width") as HTMLSelectElement).value) || info.width;
  const fps = Number(($("gif-fps") as HTMLSelectElement).value);
  setBusy(true, "Making the GIF…");
  try {
    await api.exportVideo(id, kept(edits), path, "gif", Math.min(w, info.width), fps);
    toast("Saved the GIF");
  } catch (e) {
    toast(`Couldn't make the GIF: ${e}`, false);
  } finally {
    setBusy(false);
  }
});

$("apply").addEventListener("click", async () => {
  const ok = await ask("Replace the video in your library with the trimmed version? The parts you cut out can't be brought back.", {
    title: "Save trims",
    kind: "warning",
    okLabel: "Replace",
    cancelLabel: "Keep editing",
  });
  if (!ok) return;
  setBusy(true, "Saving the trimmed video…");
  // Let go of the file so it can be replaced (Windows locks open files).
  video.pause();
  video.removeAttribute("src");
  video.load();
  try {
    await api.saveVideoEdits(id, kept(edits));
    undoStack = [];
    redoStack = [];
    await load();
    toast(`Trimmed. The video in your library is now ${short(info.durationS)} long.`);
  } catch (e) {
    await load();
    toast(`Couldn't save the trims: ${e}`, false);
  } finally {
    setBusy(false);
  }
});

$("delete-capture").addEventListener("click", async () => {
  const ok = await ask("Delete this video from your library?", { title: "Delete video", kind: "warning", okLabel: "Delete" });
  if (!ok) return;
  video.removeAttribute("src");
  video.load();
  await api.deleteCapture(id);
  await getCurrentWindow().close();
});
$("open-library").addEventListener("click", () => void api.openLibrary());
$("new-video").addEventListener("click", () => void api.startCapture("video"));

addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  const target = e.target as HTMLElement;
  if (target.tagName === "SELECT" || target.tagName === "INPUT") return;
  if (e.key === " ") {
    e.preventDefault();
    togglePlay();
  } else if ((e.key === "Delete" || e.key === "Backspace") && selection) cutSelection();
  else if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) undo();
  else if ((mod && e.key.toLowerCase() === "y") || (mod && e.shiftKey && e.key.toLowerCase() === "z")) redo();
  else if (mod && e.key.toLowerCase() === "s") {
    e.preventDefault();
    void saveMp4();
  } else if (e.key === "Escape") {
    if (!gifPop.hidden) gifPop.hidden = true;
    else if (selection) {
      selection = null;
      render();
    }
  } else if (!mod && e.key.toLowerCase() === "m") toggleMute();
  else if (e.key === "," || e.key === ".") {
    video.pause();
    seek(Math.max(0, Math.min(info.durationS, video.currentTime + (e.key === "," ? -1 : 1) / 30)));
  } else if (e.key === "Home") seek(edits.start);
  else if (e.key === "End") seek(edits.end);
  else if (!mod && e.key.toLowerCase() === "i") trimHere("start");
  else if (!mod && e.key.toLowerCase() === "o") trimHere("end");
  else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    video.currentTime = Math.max(0, Math.min(info.durationS, video.currentTime + (e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 5 : 0.5)));
  }
});

// ---------------------------------------------------------------- start

async function load() {
  info = await api.videoInfo(id);
  edits = { start: 0, end: info.durationS, cuts: [] };
  selection = null;
  $("doc-title").textContent = info.title;
  document.title = `${info.title} · Framecap`;
  video.poster = fileUrl(info.poster, Date.now());
  video.src = fileUrl(info.path, Date.now());
  video.playbackRate = Number(speed.value) || 1;
  render();
  renderRuler();
  try {
    const strip = await api.videoStrip(id);
    stripUrl = fileUrl(strip);
    $("strip").style.backgroundImage = `url("${stripUrl}")`;
  } catch (e) {
    console.warn("no filmstrip", e);
  }
}

load().catch((e) => toast(`Couldn't open this video: ${e}`, false));
