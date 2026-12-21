import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, fileUrl, type WindowHit } from "./ipc.ts";

type R = WindowHit["rect"];

const token = new URLSearchParams(location.search).get("token") ?? "";
const img = document.getElementById("frozen") as HTMLImageElement;
const shade = document.getElementById("shade") as HTMLCanvasElement;
const sizeEl = document.getElementById("size") as HTMLDivElement;
const hint = document.getElementById("hint") as HTMLDivElement;
const ctx = shade.getContext("2d")!;

let windows: WindowHit[] = [];
let hovered: WindowHit | null = null;
let dragStart: { x: number; y: number } | null = null;
let selection: R | null = null;
let done = false;

function resize() {
  const dpr = window.devicePixelRatio || 1;
  shade.width = Math.round(innerWidth * dpr);
  shade.height = Math.round(innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}

function draw() {
  ctx.clearRect(0, 0, innerWidth, innerHeight);
  const hole = selection ?? hovered?.rect ?? null;
  ctx.fillStyle = "rgba(0, 0, 0, 0.38)";
  ctx.beginPath();
  ctx.rect(0, 0, innerWidth, innerHeight);
  if (hole) ctx.rect(hole.x, hole.y, hole.w, hole.h);
  ctx.fill("evenodd");
  if (hole) {
    ctx.strokeStyle = selection ? "#ffffff" : "#2f7df6";
    ctx.lineWidth = selection ? 1.5 : 3;
    ctx.strokeRect(hole.x + 0.5, hole.y + 0.5, hole.w - 1, hole.h - 1);
    const scale = img.naturalWidth / innerWidth || 1;
    sizeEl.hidden = false;
    sizeEl.textContent = `${Math.round(hole.w * scale)} × ${Math.round(hole.h * scale)}`;
    const above = hole.y > 30;
    sizeEl.style.left = `${Math.max(4, hole.x)}px`;
    sizeEl.style.top = `${above ? hole.y - 26 : hole.y + 6}px`;
  } else {
    sizeEl.hidden = true;
  }
}

function windowAt(x: number, y: number): WindowHit | null {
  return windows.find((w) => x >= w.rect.x && x <= w.rect.x + w.rect.w && y >= w.rect.y && y <= w.rect.y + w.rect.h) ?? null;
}

async function finish(rect: R | null) {
  if (done) return;
  done = true;
  try {
    await api.finishRegion(token, rect);
  } catch (err) {
    console.error(err);
    await api.cancelRegion(token);
  }
}

async function cancel() {
  if (done) return;
  done = true;
  await api.cancelRegion(token);
}

addEventListener("pointermove", (e) => {
  if (dragStart) {
    selection = {
      x: Math.min(dragStart.x, e.clientX),
      y: Math.min(dragStart.y, e.clientY),
      w: Math.abs(e.clientX - dragStart.x),
      h: Math.abs(e.clientY - dragStart.y),
    };
    hint.style.opacity = "0";
  } else {
    hovered = windowAt(e.clientX, e.clientY);
  }
  draw();
});

addEventListener("pointerdown", (e) => {
  if (e.button !== 0) {
    void cancel();
    return;
  }
  dragStart = { x: e.clientX, y: e.clientY };
  selection = null;
});

addEventListener("pointerup", (e) => {
  if (!dragStart) return;
  const moved = Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) > 4;
  dragStart = null;
  if (moved && selection && selection.w >= 2 && selection.h >= 2) {
    void finish(selection);
  } else {
    // A click takes the window under the cursor, or the whole screen.
    const w = windowAt(e.clientX, e.clientY);
    void finish(w ? w.rect : null);
  }
});

addEventListener("keydown", (e) => {
  if (e.key === "Escape") void cancel();
  if (e.key === "Enter") void finish(null);
});
addEventListener("contextmenu", (e) => e.preventDefault());
addEventListener("resize", resize);

async function start() {
  try {
    const data = await api.getOverlay(token);
    windows = data.windows;
    img.src = fileUrl(data.imagePath);
    await img.decode().catch(() => undefined);
    resize();
    const win = getCurrentWindow();
    await win.show();
    await win.setFocus();
  } catch (err) {
    console.error(err);
    await cancel();
  }
}

void start();
