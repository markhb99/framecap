// Talk over screenshots: show the chosen captures one at a time, draw on
// them, and record the picture with the microphone as a video.
import { listen } from "@tauri-apps/api/event";
import { api, fileUrl, hydrateIcons, toast, type RecSound, type RecStatus } from "./ipc.ts";
import { icon } from "./icons.ts";

hydrateIcons(document, icon);
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const ids = (new URLSearchParams(location.search).get("ids") ?? "").split(",").filter(Boolean);
const canvas = $("canvas") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const stage = $("stage");

const COLORS = ["#ef4444", "#facc15", "#22c55e", "#2563eb", "#ffffff"];
let color = COLORS[0];
let penOn = false;
let index = 0;
const images: (HTMLImageElement | null)[] = ids.map(() => null);
/** Strokes per screenshot, in image pixels. */
const strokes: { color: string; points: number[] }[][] = ids.map(() => []);
let titles: string[] = [];

// ---------------------------------------------------------------- drawing

function fitRect() {
  const im = images[index];
  const W = canvas.width;
  const H = canvas.height;
  if (!im) return { x: 0, y: 0, w: W, h: H, k: 1 };
  const pad = 24 * devicePixelRatio;
  const k = Math.min((W - pad * 2) / im.naturalWidth, (H - pad * 2) / im.naturalHeight, 2);
  const w = im.naturalWidth * k;
  const h = im.naturalHeight * k;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h, k };
}

function draw() {
  const W = Math.round(stage.clientWidth * devicePixelRatio);
  const H = Math.round(stage.clientHeight * devicePixelRatio);
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W;
    canvas.height = H;
  }
  ctx.fillStyle = "#111318";
  ctx.fillRect(0, 0, W, H);
  const im = images[index];
  if (!im) return;
  const r = fitRect();
  ctx.save();
  ctx.shadowColor = "rgba(0,0,0,.5)";
  ctx.shadowBlur = 30;
  ctx.drawImage(im, r.x, r.y, r.w, r.h);
  ctx.restore();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const s of strokes[index]) {
    ctx.strokeStyle = s.color;
    ctx.lineWidth = Math.max(3, 5 * devicePixelRatio);
    ctx.beginPath();
    for (let i = 0; i < s.points.length; i += 2) {
      const x = r.x + s.points[i] * r.k;
      const y = r.y + s.points[i + 1] * r.k;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function toImage(e: PointerEvent) {
  const b = canvas.getBoundingClientRect();
  const r = fitRect();
  return [((e.clientX - b.left) * devicePixelRatio - r.x) / r.k, ((e.clientY - b.top) * devicePixelRatio - r.y) / r.k];
}
let drawing: { color: string; points: number[] } | null = null;
canvas.addEventListener("pointerdown", (e) => {
  if (!penOn || e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  drawing = { color, points: toImage(e) };
  strokes[index].push(drawing);
});
canvas.addEventListener("pointermove", (e) => {
  if (!drawing) return;
  drawing.points.push(...toImage(e));
  draw();
});
canvas.addEventListener("pointerup", () => (drawing = null));

function setPen(on: boolean) {
  penOn = on;
  $("pen").setAttribute("aria-pressed", String(on));
  canvas.style.cursor = on ? "crosshair" : "default";
}
$("pen").addEventListener("click", () => setPen(!penOn));
const sw = $("swatches");
const swButtons = COLORS.map((c) => {
  const b = document.createElement("button");
  b.className = "sw";
  b.style.background = c;
  b.setAttribute("aria-label", `Colour ${c}`);
  b.addEventListener("click", () => {
    color = c;
    setPen(true);
    syncSwatches();
  });
  sw.append(b);
  return b;
});
const syncSwatches = () => swButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(COLORS[i] === color)));
syncSwatches();
$("clear").addEventListener("click", () => {
  strokes[index] = [];
  draw();
});

// ---------------------------------------------------------------- slides

function go(i: number) {
  index = Math.max(0, Math.min(ids.length - 1, i));
  $("count").textContent = `${index + 1} of ${ids.length}`;
  ($("prev") as HTMLButtonElement).disabled = index === 0;
  ($("next") as HTMLButtonElement).disabled = index === ids.length - 1;
  draw();
}
$("prev").addEventListener("click", () => go(index - 1));
$("next").addEventListener("click", () => go(index + 1));
addEventListener("keydown", (e) => {
  if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") {
    e.preventDefault();
    go(index + 1);
  } else if (e.key === "ArrowLeft" || e.key === "PageUp") go(index - 1);
  else if (e.key.toLowerCase() === "p") setPen(!penOn);
  else if (e.key === "Escape") setPen(false);
});
new ResizeObserver(draw).observe(stage);

// ---------------------------------------------------------------- recording

let sound: RecSound = { mic: true, system: false, cursor: true, effects: false, transcribe: false };
void api.recSound().then((s) => {
  sound = s;
  $("mic").setAttribute("aria-pressed", String(s.mic));
});
$("mic").addEventListener("click", () => {
  sound = { ...sound, mic: !sound.mic };
  $("mic").setAttribute("aria-pressed", String(sound.mic));
  void api.setRecSound(sound);
});

$("rec").addEventListener("click", async () => {
  const r = stage.getBoundingClientRect();
  document.body.dataset.state = "countdown";
  $("status").textContent = "Starting…";
  try {
    await api.presentRecord({ x: r.left, y: r.top, w: r.width, h: r.height }, titles[0] ? `Walkthrough: ${titles[0]}` : "Walkthrough");
  } catch (e) {
    document.body.dataset.state = "ready";
    $("status").textContent = "";
    toast(`Couldn't start recording: ${e}`, false);
  }
});
let paused = false;
$("pause").addEventListener("click", () => void api.recControl(paused ? "resume" : "pause"));
$("stop").addEventListener("click", () => void api.recControl("stop"));
$("cancel").addEventListener("click", () => void api.recControl("cancel"));

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
void listen<RecStatus>("rec-status", ({ payload: s }) => {
  document.body.dataset.state = s.state;
  paused = s.state === "paused";
  if ($("pause").dataset.shown !== (paused ? "play" : "pause")) {
    $("pause").dataset.shown = paused ? "play" : "pause";
    $("pause").innerHTML = icon(paused ? "play" : "pause", 18);
  }
  $("status").textContent =
    s.state === "countdown"
      ? `Recording in ${s.seconds}…`
      : s.state === "saving"
        ? "Saving…"
        : `${paused ? "Paused" : "● Recording"} ${clock(s.seconds)}`;
  if (s.warnings.length) $("status").title = s.warnings.join("\n");
});
void listen("capture-error", (e) => {
  document.body.dataset.state = "ready";
  toast(String(e.payload), false);
});

// ---------------------------------------------------------------- start

async function start() {
  const metas = await Promise.all(ids.map((id) => api.getCapture(id).then((d) => d.meta)));
  titles = metas.map((m) => m.sourceTitle || m.sourceApp || "");
  await Promise.all(
    metas.map(
      (m, i) =>
        new Promise<void>((res) => {
          const im = new Image();
          im.onload = () => {
            images[i] = im;
            if (i === index) draw();
            res();
          };
          im.onerror = () => res();
          im.src = fileUrl(m.imagePath);
        }),
    ),
  );
  go(0);
}
void start();
