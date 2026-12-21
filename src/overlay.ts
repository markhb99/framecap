import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, fileUrl, type WindowHit } from "./ipc.ts";

type R = WindowHit["rect"];

const token = new URLSearchParams(location.search).get("token") ?? "";
const img = document.getElementById("frozen") as HTMLImageElement;
const shade = document.getElementById("shade") as HTMLCanvasElement;
const sizeEl = document.getElementById("size") as HTMLDivElement;
const hint = document.getElementById("hint") as HTMLDivElement;
const ctx = shade.getContext("2d")!;

// Windows arrive in image pixels; `windows` holds them in CSS pixels for
// drawing, and `pxRects` keeps the exact pixels for capturing.
let windows: WindowHit[] = [];
let pxRects: R[] = [];
const sx = () => img.naturalWidth / innerWidth || 1;
const sy = () => img.naturalHeight / innerHeight || 1;
function toPx(r: R): R {
  return { x: r.x * sx(), y: r.y * sy(), w: r.w * sx(), h: r.h * sy() };
}
function toCss(r: R): R {
  return { x: r.x / sx(), y: r.y / sy(), w: r.w / sx(), h: r.h / sy() };
}
let hovered: WindowHit | null = null;
let dragStart: { x: number; y: number } | null = null;
let selection: R | null = null;
let done = false;
let cursor: { x: number; y: number } | null = null;
/** Fixed-size mode: the box size in image pixels. */
let fixed: [number, number] | null = null;

/** The fixed-size box centred on the pointer and kept on screen, in CSS pixels. */
function fixedBox(cx: number, cy: number): R {
  const w = Math.min(fixed![0] / sx(), innerWidth);
  const h = Math.min(fixed![1] / sy(), innerHeight);
  const x = Math.max(0, Math.min(innerWidth - w, cx - w / 2));
  const y = Math.max(0, Math.min(innerHeight - h, cy - h / 2));
  return { x, y, w, h };
}

const LOUPE = 128; // magnifier size in CSS pixels
const LOUPE_PX = 16; // screen pixels shown across it

/** A magnified view of the pixels under the cursor, for exact selections. */
function drawLoupe(cx: number, cy: number) {
  const scale = img.naturalWidth / innerWidth || 1;
  const ix = Math.round(cx * scale);
  const iy = Math.round(cy * scale);
  let lx = cx + 24;
  let ly = cy + 24;
  if (lx + LOUPE > innerWidth - 4) lx = cx - 24 - LOUPE;
  if (ly + LOUPE + 22 > innerHeight - 4) ly = cy - 24 - LOUPE - 22;
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(lx, ly, LOUPE, LOUPE, 10);
  ctx.fillStyle = "#000";
  ctx.fill();
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, ix - LOUPE_PX / 2, iy - LOUPE_PX / 2, LOUPE_PX, LOUPE_PX, lx, ly, LOUPE, LOUPE);
  const cell = LOUPE / LOUPE_PX;
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = 1;
  for (let i = 1; i < LOUPE_PX; i++) {
    ctx.beginPath();
    ctx.moveTo(lx + i * cell, ly);
    ctx.lineTo(lx + i * cell, ly + LOUPE);
    ctx.moveTo(lx, ly + i * cell);
    ctx.lineTo(lx + LOUPE, ly + i * cell);
    ctx.stroke();
  }
  ctx.strokeStyle = ACCENT;
  ctx.lineWidth = 2;
  ctx.strokeRect(lx + LOUPE / 2 - cell / 2, ly + LOUPE / 2 - cell / 2, cell, cell);
  ctx.restore();
  ctx.save();
  ctx.strokeStyle = ACCENT;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.roundRect(lx, ly, LOUPE, LOUPE, 10);
  ctx.stroke();
  ctx.fillStyle = "rgba(20,20,24,0.88)";
  ctx.beginPath();
  ctx.roundRect(lx, ly + LOUPE + 4, LOUPE, 20, 6);
  ctx.fill();
  ctx.fillStyle = "#fff";
  ctx.font = "11px -apple-system, 'Segoe UI', sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(`${ix}, ${iy}`, lx + LOUPE / 2, ly + LOUPE + 14);
  ctx.restore();
}

/** Capture accent: bright amber, readable on light and dark screens. */
const ACCENT = "#ffb000";

/** Thin full-screen guide lines through the cursor. */
function drawCrosshair(cx: number, cy: number) {
  ctx.save();
  ctx.lineWidth = 1;
  for (const [style, off] of [["rgba(0,0,0,0.55)", 1], [ACCENT, 0]] as const) {
    ctx.strokeStyle = style;
    ctx.beginPath();
    ctx.moveTo(0, Math.round(cy) + 0.5 + off);
    ctx.lineTo(innerWidth, Math.round(cy) + 0.5 + off);
    ctx.moveTo(Math.round(cx) + 0.5 + off, 0);
    ctx.lineTo(Math.round(cx) + 0.5 + off, innerHeight);
    ctx.stroke();
  }
  ctx.restore();
}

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
    ctx.strokeStyle = "rgba(0,0,0,0.45)";
    ctx.lineWidth = 1;
    ctx.strokeRect(hole.x - 1.5, hole.y - 1.5, hole.w + 3, hole.h + 3);
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = selection ? 2 : 3;
    ctx.strokeRect(hole.x + 0.5, hole.y + 0.5, hole.w - 1, hole.h - 1);
    const px = fixed
      ? { x: 0, y: 0, w: Math.min(fixed[0], img.naturalWidth), h: Math.min(fixed[1], img.naturalHeight) }
      : selection
        ? toPx(hole)
        : (pxRects[windows.indexOf(hovered!)] ?? toPx(hole));
    sizeEl.hidden = false;
    sizeEl.textContent = `${Math.round(px.w)} × ${Math.round(px.h)}`;
    const above = hole.y > 30;
    sizeEl.style.left = `${Math.max(4, hole.x)}px`;
    sizeEl.style.top = `${above ? hole.y - 26 : hole.y + 6}px`;
  } else {
    sizeEl.hidden = true;
  }
  if (cursor) {
    if (!dragStart) drawCrosshair(cursor.x, cursor.y);
    if (!fixed) drawLoupe(cursor.x, cursor.y);
  }
}

function windowAt(x: number, y: number): WindowHit | null {
  return windows.find((w) => x >= w.rect.x && x <= w.rect.x + w.rect.w && y >= w.rect.y && y <= w.rect.y + w.rect.h) ?? null;
}

/** `rect` is in image pixels; null captures the whole screen. */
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
  cursor = { x: e.clientX, y: e.clientY };
  if (fixed) {
    selection = fixedBox(e.clientX, e.clientY);
    hovered = null;
    draw();
    return;
  }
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
  if (fixed) {
    const p = toPx(fixedBox(e.clientX, e.clientY));
    const [fw, fh] = fixed;
    const w = Math.min(fw, img.naturalWidth), h = Math.min(fh, img.naturalHeight);
    const x = Math.max(0, Math.min(img.naturalWidth - w, Math.round(p.x)));
    const y = Math.max(0, Math.min(img.naturalHeight - h, Math.round(p.y)));
    void finish({ x, y, w, h });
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
    const p = toPx(selection);
    void finish({ x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.w), h: Math.round(p.h) });
  } else {
    // A click takes exactly the window under the cursor, or the whole screen.
    const w = windowAt(e.clientX, e.clientY);
    void finish(w ? pxRects[windows.indexOf(w)] : null);
  }
});

addEventListener("keydown", (e) => {
  if (e.key === "Escape") void cancel();
  if (e.key === "Enter") void finish(null);
});
addEventListener("contextmenu", (e) => e.preventDefault());
addEventListener("resize", () => {
  windows = windows.map((w, i) => ({ ...w, rect: toCss(pxRects[i]) }));
  resize();
});

async function start() {
  try {
    const data = await api.getOverlay(token);
    if (data.mode === "text") hint.textContent = "Grab text: drag over the words you want · Click a window · Esc to cancel";
    if (data.fixed) {
      fixed = data.fixed;
      hint.textContent = `Fixed size ${fixed[0]} × ${fixed[1]}: move the box and click to capture · Esc to cancel`;
    }
    if (data.mode === "video") hint.textContent = "Record video: drag over an area, click a window, or press Enter for the whole screen · Esc to cancel";
    if (data.mode === "scroll") hint.textContent = "Scrolling capture: drag over the part that scrolls, or click a window · Esc to cancel";
    img.src = fileUrl(data.imagePath);
    await img.decode().catch(() => undefined);
    pxRects = data.windows.map((w) => w.rect);
    windows = data.windows.map((w) => ({ ...w, rect: toCss(w.rect) }));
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
