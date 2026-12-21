import { getCurrentWindow } from "@tauri-apps/api/window";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, canvasToPng } from "../ipc.ts";
import {
  History,
  isEmpty,
  isMeaningful,
  moveShape,
  newId,
  nextStepNumber,
  normRect,
  parseDoc,
  renumberSteps,
  shapeAt,
  type Doc,
  type Rect,
  type Shape,
  type Tool,
} from "./model.ts";
import {
  drawCropShade,
  drawScene,
  drawSelection,
  fontFor,
  handlesFor,
  renderFinal,
  type Handle,
} from "./render.ts";

const id = new URLSearchParams(location.search).get("id") ?? "";
const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const stage = document.getElementById("stage") as HTMLElement;
const textInput = document.getElementById("text-input") as HTMLTextAreaElement;
const statusEl = document.getElementById("status")!;
const toastEl = document.getElementById("toast")!;

// ---------------------------------------------------------------- toolbar

const ICONS: Record<string, string> = {
  select: '<path d="M5 3l14 8-6 1.5L10 19z"/>',
  arrow: '<path d="M5 19L19 5M10 5h9v9"/>',
  line: '<path d="M5 19L19 5"/>',
  rect: '<rect x="4" y="6" width="16" height="12" rx="2"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="8.5" ry="6.5"/>',
  highlight: '<path d="M4 20h16M7 15l7-9 4 3-7 9H7z"/>',
  blur: '<path d="M4 4h4v4H4zM12 4h4v4h-4zM8 8h4v4H8zM16 8h4v4h-4zM4 12h4v4H4zM12 12h4v4h-4zM8 16h4v4H8zM16 16h4v4h-4z"/>',
  text: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  step: '<circle cx="12" cy="12" r="8.5"/><path d="M11 9l2-1v8"/>',
  crop: '<path d="M7 3v14h14M3 7h14v14"/>',
  undo: '<path d="M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3"/>',
  redo: '<path d="M15 14l5-5-5-5M20 9H10a6 6 0 000 12h3"/>',
};
const svg = (name: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

const TOOLS: { tool: Tool; label: string; key: string }[] = [
  { tool: "select", label: "Select and move", key: "V" },
  { tool: "arrow", label: "Arrow", key: "A" },
  { tool: "line", label: "Line", key: "L" },
  { tool: "rect", label: "Box", key: "R" },
  { tool: "ellipse", label: "Ellipse", key: "E" },
  { tool: "highlight", label: "Highlight", key: "H" },
  { tool: "blur", label: "Blur (pixelate)", key: "B" },
  { tool: "text", label: "Text", key: "T" },
  { tool: "step", label: "Step number", key: "N" },
  { tool: "crop", label: "Crop", key: "C" },
];
const COLORS = ["#ef4444", "#f97316", "#facc15", "#22c55e", "#2f7df6", "#8b5cf6", "#111111", "#ffffff"];
const WIDTHS = [2, 4, 8];

// Thickness and text size follow the screen's pixel density, so a mark looks
// the same on a Retina screen as on a standard one.
const unit = Math.max(1, Math.round(window.devicePixelRatio || 1));

let tool: Tool = "arrow";
let color = COLORS[0];
let widthIdx = 1;

const toolButtons = new Map<Tool, HTMLButtonElement>();
const toolsEl = document.getElementById("tools")!;
for (const t of TOOLS) {
  const b = document.createElement("button");
  b.className = "icon";
  b.innerHTML = svg(t.tool);
  b.title = `${t.label} (${t.key})`;
  b.setAttribute("aria-label", t.label);
  b.addEventListener("click", () => setTool(t.tool));
  toolsEl.append(b);
  toolButtons.set(t.tool, b);
}
(document.getElementById("undo") as HTMLButtonElement).innerHTML = svg("undo");
(document.getElementById("redo") as HTMLButtonElement).innerHTML = svg("redo");

const colorsEl = document.getElementById("colors")!;
const colorButtons: HTMLButtonElement[] = COLORS.map((c) => {
  const b = document.createElement("button");
  b.className = "swatch";
  b.style.background = c;
  b.setAttribute("aria-label", `Colour ${c}`);
  b.addEventListener("click", () => setColor(c));
  colorsEl.append(b);
  return b;
});
const widthsEl = document.getElementById("widths")!;
const widthButtons: HTMLButtonElement[] = WIDTHS.map((w, i) => {
  const b = document.createElement("button");
  b.className = "width-btn";
  b.innerHTML = `<span style="height:${w + 1}px"></span>`;
  b.setAttribute("aria-label", ["Thin", "Medium", "Thick"][i]);
  b.addEventListener("click", () => setWidth(i));
  widthsEl.append(b);
  return b;
});

function syncToolbar() {
  for (const [t, b] of toolButtons) b.setAttribute("aria-pressed", String(t === tool));
  colorButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(COLORS[i] === color)));
  widthButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(i === widthIdx)));
  const cropping = tool === "crop";
  document.getElementById("crop-actions")!.hidden = !cropping;
  colorsEl.hidden = cropping;
  widthsEl.hidden = cropping;
  (document.getElementById("clear-crop") as HTMLButtonElement).disabled = !doc.crop;
  (document.getElementById("undo") as HTMLButtonElement).disabled = !history.canUndo;
  (document.getElementById("redo") as HTMLButtonElement).disabled = !history.canRedo;
  canvas.style.cursor = tool === "select" ? "default" : tool === "text" ? "text" : "crosshair";
}

// ---------------------------------------------------------------- document

let img: ImageBitmap;
let doc: Doc;
let history: History;
let selectedId: string | null = null;

const strokeWidth = () => WIDTHS[widthIdx] * unit;
const fontSize = () => [16, 22, 32][widthIdx] * unit;
const selected = () => doc.shapes.find((s) => s.id === selectedId) ?? null;

function commit() {
  doc = { ...doc, shapes: renumberSteps(doc.shapes) };
  history.push(doc);
  syncToolbar();
  scheduleSave();
  draw();
}

function setTool(t: Tool) {
  finishTextEdit();
  tool = t;
  if (t !== "select") selectedId = null;
  layout();
  syncToolbar();
}

function updateSelected(patch: Partial<Shape>) {
  const s = selected();
  if (!s) return;
  doc = { ...doc, shapes: doc.shapes.map((x) => (x.id === s.id ? { ...x, ...patch } : x)) };
  commit();
}

function setColor(c: string) {
  color = c;
  updateSelected({ color: c });
  syncToolbar();
}

function setWidth(i: number) {
  widthIdx = i;
  const s = selected();
  if (s) updateSelected(s.kind === "text" ? { fontSize: fontSize() } : { width: strokeWidth() });
  syncToolbar();
}

// ---------------------------------------------------------------- view

/** The part of the image on screen: the crop, or all of it while cropping. */
function viewRect(): Rect {
  if (tool !== "crop" && doc.crop) return doc.crop;
  return { x: 0, y: 0, w: img.width, h: img.height };
}

let k = 1; // image pixels per CSS pixel

function layout() {
  const v = viewRect();
  canvas.width = Math.round(v.w);
  canvas.height = Math.round(v.h);
  const availW = stage.clientWidth - 48;
  const availH = stage.clientHeight - 48;
  const dpr = window.devicePixelRatio || 1;
  // Show at actual size when it fits, otherwise shrink to fit.
  const scale = Math.min(1 / dpr, availW / v.w, availH / v.h) * 1;
  const cssW = Math.max(1, v.w * Math.max(scale, 0.01));
  const cssH = Math.max(1, v.h * Math.max(scale, 0.01));
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  k = v.w / cssW;
  statusEl.textContent = `${Math.round((doc.crop ?? v).w)} × ${Math.round((doc.crop ?? v).h)} px · ${Math.round((1 / k) * dpr * 100)}%`;
  draw();
}

let draft: Shape | null = null;
let cropDraft: Rect | null = null;

function draw() {
  const v = viewRect();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.translate(-v.x, -v.y);
  const shapes = draft ? [...doc.shapes, draft] : doc.shapes;
  const editingId = textEditing?.id;
  drawScene(ctx, img, editingId ? shapes.filter((s) => s.id !== editingId) : shapes);
  const s = selected();
  if (s && tool === "select" && !textEditing) drawSelection(ctx, s, k);
  if (tool === "crop") {
    const r = cropDraft ?? doc.crop;
    if (r) drawCropShade(ctx, img.width, img.height, r, k);
  }
}

function toImage(e: PointerEvent | MouseEvent) {
  const r = canvas.getBoundingClientRect();
  const v = viewRect();
  return {
    x: ((e.clientX - r.left) / r.width) * v.w + v.x,
    y: ((e.clientY - r.top) / r.height) * v.h + v.y,
  };
}

// ---------------------------------------------------------------- pointer

type Drag =
  | { kind: "draw"; sx: number; sy: number }
  | { kind: "move"; lx: number; ly: number; moved: boolean }
  | { kind: "resize"; handle: Handle }
  | { kind: "crop"; sx: number; sy: number };
let drag: Drag | null = null;

function handleAt(s: Shape, x: number, y: number): Handle | null {
  return handlesFor(s).find((h) => Math.hypot(h.x - x, h.y - y) <= 9 * k) ?? null;
}

/** Shift keeps lines at 45° steps and boxes square. */
function constrain(sx: number, sy: number, x: number, y: number, kind: string, shift: boolean) {
  if (!shift) return { x, y };
  const dx = x - sx;
  const dy = y - sy;
  if (kind === "arrow" || kind === "line") {
    const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const len = Math.hypot(dx, dy);
    return { x: sx + Math.cos(a) * len, y: sy + Math.sin(a) * len };
  }
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: sx + Math.sign(dx || 1) * m, y: sy + Math.sign(dy || 1) * m };
}

canvas.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  if (textEditing) {
    finishTextEdit();
    return;
  }
  canvas.setPointerCapture(e.pointerId);
  const p = toImage(e);

  if (tool === "crop") {
    drag = { kind: "crop", sx: p.x, sy: p.y };
    cropDraft = { x: p.x, y: p.y, w: 0, h: 0 };
    return;
  }
  if (tool === "select") {
    const s = selected();
    const h = s && handleAt(s, p.x, p.y);
    if (s && h) {
      drag = { kind: "resize", handle: h };
      return;
    }
    const hit = shapeAt(doc.shapes, p.x, p.y, 6 * k);
    selectedId = hit?.id ?? null;
    if (hit) drag = { kind: "move", lx: p.x, ly: p.y, moved: false };
    draw();
    return;
  }
  if (tool === "text") {
    const hit = shapeAt(doc.shapes.filter((s) => s.kind === "text"), p.x, p.y, 4 * k);
    if (hit) startTextEdit(hit);
    else
      startTextEdit({ id: newId(), kind: "text", x1: p.x, y1: p.y - fontSize() * 0.7, x2: p.x, y2: p.y, color, width: strokeWidth(), fontSize: fontSize(), text: "" });
    return;
  }
  if (tool === "step") {
    const s: Shape = { id: newId(), kind: "step", x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, width: strokeWidth(), n: nextStepNumber(doc.shapes) };
    doc = { ...doc, shapes: [...doc.shapes, s] };
    commit();
    return;
  }
  draft = { id: newId(), kind: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, width: strokeWidth() };
  drag = { kind: "draw", sx: p.x, sy: p.y };
});

canvas.addEventListener("pointermove", (e) => {
  const p = toImage(e);
  if (!drag) {
    if (tool === "select") {
      const s = selected();
      canvas.style.cursor = s && handleAt(s, p.x, p.y) ? "nwse-resize" : shapeAt(doc.shapes, p.x, p.y, 6 * k) ? "move" : "default";
    }
    return;
  }
  switch (drag.kind) {
    case "draw": {
      if (!draft) return;
      const q = constrain(drag.sx, drag.sy, p.x, p.y, draft.kind, e.shiftKey);
      draft = { ...draft, x2: q.x, y2: q.y };
      break;
    }
    case "move": {
      const s = selected();
      if (!s) return;
      const dx = p.x - drag.lx;
      const dy = p.y - drag.ly;
      drag = { ...drag, lx: p.x, ly: p.y, moved: true };
      doc = { ...doc, shapes: doc.shapes.map((x) => (x.id === s.id ? moveShape(x, dx, dy) : x)) };
      break;
    }
    case "resize": {
      const s = selected();
      if (!s) return;
      const h = drag.handle;
      doc = { ...doc, shapes: doc.shapes.map((x) => (x.id === s.id ? { ...x, [h.xKey]: p.x, [h.yKey]: p.y } : x)) };
      break;
    }
    case "crop": {
      const x = Math.max(0, Math.min(img.width, p.x));
      const y = Math.max(0, Math.min(img.height, p.y));
      cropDraft = normRect(drag.sx, drag.sy, x, y);
      break;
    }
  }
  draw();
});

canvas.addEventListener("pointerup", () => {
  const d = drag;
  drag = null;
  if (!d) return;
  if (d.kind === "draw" && draft) {
    const s = draft;
    draft = null;
    if (isMeaningful(s)) {
      doc = { ...doc, shapes: [...doc.shapes, s] };
      commit();
    } else draw();
  } else if (d.kind === "move") {
    if (d.moved) commit();
  } else if (d.kind === "resize") {
    commit();
  } else if (d.kind === "crop") {
    const r = cropDraft;
    cropDraft = null;
    if (r && r.w >= 8 && r.h >= 8) {
      doc = { ...doc, crop: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) } };
      tool = "select";
      history.push(doc);
      scheduleSave();
      layout();
      syncToolbar();
    } else draw();
  }
});

canvas.addEventListener("dblclick", (e) => {
  const p = toImage(e);
  const hit = shapeAt(doc.shapes, p.x, p.y, 6 * k);
  if (hit?.kind === "text") startTextEdit(hit);
});

// ---------------------------------------------------------------- text editing

let textEditing: Shape | null = null;

function startTextEdit(s: Shape) {
  textEditing = s;
  selectedId = s.id;
  const r = canvas.getBoundingClientRect();
  const sr = stage.getBoundingClientRect();
  const v = viewRect();
  const size = (s.fontSize ?? fontSize()) / k;
  textInput.hidden = false;
  textInput.value = s.text ?? "";
  textInput.style.left = `${r.left - sr.left + (s.x1 - v.x) / k}px`;
  textInput.style.top = `${r.top - sr.top + (s.y1 - v.y) / k}px`;
  textInput.style.font = fontFor(size);
  textInput.style.color = s.color;
  autosizeText();
  draw();
  requestAnimationFrame(() => textInput.focus());
}

function autosizeText() {
  textInput.style.height = "auto";
  textInput.style.width = "auto";
  textInput.style.height = `${textInput.scrollHeight + 2}px`;
  textInput.style.width = `${Math.max(80, textInput.scrollWidth + 12)}px`;
}

function finishTextEdit() {
  if (!textEditing) return;
  const s = { ...textEditing, text: textInput.value.replace(/\s+$/, "") };
  textEditing = null;
  textInput.hidden = true;
  const others = doc.shapes.filter((x) => x.id !== s.id);
  const existed = others.length !== doc.shapes.length;
  if (isMeaningful(s)) {
    doc = { ...doc, shapes: existed ? doc.shapes.map((x) => (x.id === s.id ? s : x)) : [...doc.shapes, s] };
    selectedId = s.id;
    commit();
  } else {
    if (existed) {
      doc = { ...doc, shapes: others };
      commit();
    }
    selectedId = null;
    draw();
  }
  canvas.focus();
}

textInput.addEventListener("input", autosizeText);
textInput.addEventListener("blur", () => finishTextEdit());
textInput.addEventListener("keydown", (e) => {
  e.stopPropagation();
  if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) {
    e.preventDefault();
    finishTextEdit();
  }
});

// ---------------------------------------------------------------- saving

let saveTimer: number | undefined;
let saving: Promise<void> = Promise.resolve();

function scheduleSave() {
  statusEl.dataset.saved = "no";
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void saveNow(), 500);
}

async function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = undefined;
  const snapshot = doc;
  saving = saving.then(async () => {
    try {
      if (isEmpty(snapshot)) await api.saveEdit(id, "null", new Uint8Array());
      else await api.saveEdit(id, JSON.stringify(snapshot), await canvasToPng(renderFinal(img, snapshot)));
      statusEl.dataset.saved = "yes";
    } catch (err) {
      toast(`Couldn't save: ${err}`);
    }
  });
  await saving;
}

let toastTimer: number | undefined;
function toast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("show"), 1800);
}

async function copy() {
  finishTextEdit();
  try {
    await api.copyImage(await canvasToPng(renderFinal(img, doc)));
    toast("Copied to clipboard");
  } catch (err) {
    toast(`Couldn't copy: ${err}`);
  }
}

async function saveAs() {
  finishTextEdit();
  const stamp = new Date().toISOString().slice(0, 19).replace("T", " ").replace(/:/g, ".");
  const path = await saveDialog({
    defaultPath: `Capture ${stamp}.png`,
    filters: [
      { name: "PNG image", extensions: ["png"] },
      { name: "JPEG image", extensions: ["jpg", "jpeg"] },
    ],
  });
  if (!path) return;
  try {
    await api.exportImage(path, await canvasToPng(renderFinal(img, doc)));
    toast("Saved");
  } catch (err) {
    toast(`Couldn't save: ${err}`);
  }
}

function undo() {
  const d = history.undo();
  if (!d) return;
  doc = d;
  selectedId = null;
  scheduleSave();
  layout();
  syncToolbar();
}
function redo() {
  const d = history.redo();
  if (!d) return;
  doc = d;
  selectedId = null;
  scheduleSave();
  layout();
  syncToolbar();
}

document.getElementById("undo")!.addEventListener("click", undo);
document.getElementById("redo")!.addEventListener("click", redo);
document.getElementById("copy")!.addEventListener("click", () => void copy());
document.getElementById("saveas")!.addEventListener("click", () => void saveAs());
document.getElementById("clear-crop")!.addEventListener("click", () => {
  doc = { ...doc, crop: null };
  history.push(doc);
  scheduleSave();
  layout();
  syncToolbar();
});

// ---------------------------------------------------------------- keyboard

addEventListener("keydown", (e) => {
  if (textEditing) return;
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (mod && key === "z") {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && key === "y") {
    e.preventDefault();
    redo();
  } else if (mod && key === "c") {
    e.preventDefault();
    void copy();
  } else if (mod && key === "s") {
    e.preventDefault();
    void saveAs();
  } else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
    e.preventDefault();
    doc = { ...doc, shapes: doc.shapes.filter((s) => s.id !== selectedId) };
    selectedId = null;
    commit();
  } else if (e.key === "Escape") {
    if (tool === "crop") setTool("select");
    selectedId = null;
    draw();
  } else if (e.key.startsWith("Arrow") && selectedId) {
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) * unit;
    const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
    const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
    doc = { ...doc, shapes: doc.shapes.map((s) => (s.id === selectedId ? moveShape(s, dx, dy) : s)) };
    commit();
  } else if (!mod && !e.altKey) {
    const t = TOOLS.find((x) => x.key.toLowerCase() === key);
    if (t) setTool(t.tool);
  }
});

addEventListener("resize", () => layout());

// Save any pending change before the window closes.
void getCurrentWindow().onCloseRequested(async () => {
  finishTextEdit();
  if (saveTimer !== undefined) await saveNow();
  await saving;
});

// ---------------------------------------------------------------- start

async function start() {
  try {
    const [detail, bytes] = await Promise.all([api.getCapture(id), api.readOriginal(id)]);
    img = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    doc = parseDoc(detail.annotations);
    history = new History(JSON.stringify(doc));
    const when = new Date(detail.meta.createdAt).toLocaleString();
    const source = detail.meta.sourceTitle || detail.meta.sourceApp;
    void getCurrentWindow().setTitle(source ? `${source} · ${when}` : `Capture · ${when}`);
    syncToolbar();
    layout();
    canvas.tabIndex = 0;
    canvas.focus();
  } catch (err) {
    statusEl.textContent = `Couldn't open this capture: ${err}`;
  }
}

void start();
