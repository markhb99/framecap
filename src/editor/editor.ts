import { getCurrentWindow } from "@tauri-apps/api/window";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, canvasToPng, hydrateIcons, toast } from "../ipc.ts";
import { icon } from "../icons.ts";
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
const wrap = document.getElementById("canvas-wrap") as HTMLElement;
const saveState = document.getElementById("save-state")!;
const zoomLabel = document.getElementById("zoom-label") as HTMLButtonElement;
const $ = (id: string) => document.getElementById(id) as HTMLElement;
hydrateIcons(document, icon);

// ---------------------------------------------------------------- toolbar

const TOOLS: { tool: Tool; label: string; key: string; help: string; sepAfter?: boolean }[] = [
  { tool: "select", label: "Select", key: "V", help: "Click a mark to select it, drag to move it, or drag a handle to resize. Double-click text to edit it.", sepAfter: true },
  { tool: "arrow", label: "Arrow", key: "A", help: "Drag to draw an arrow. Hold Shift for straight angles." },
  { tool: "line", label: "Line", key: "L", help: "Drag to draw a line. Hold Shift for straight angles." },
  { tool: "rect", label: "Box", key: "R", help: "Drag to draw a box. Hold Shift for a square." },
  { tool: "ellipse", label: "Ellipse", key: "E", help: "Drag to draw an ellipse. Hold Shift for a circle.", sepAfter: true },
  { tool: "highlight", label: "Highlight", key: "H", help: "Drag over text to highlight it like a marker pen." },
  { tool: "blur", label: "Blur", key: "B", help: "Drag over anything private to pixelate it. The original stays on your computer only.", sepAfter: true },
  { tool: "text", label: "Text", key: "T", help: "Click to add text. Ctrl+Enter or Esc to finish." },
  { tool: "step", label: "Step number", key: "N", help: "Click to drop numbered steps. They renumber themselves when you delete one.", sepAfter: true },
  { tool: "crop", label: "Crop", key: "C", help: "Drag to choose what to keep." },
];
const COLORS = ["#ef4444", "#f97316", "#facc15", "#22c55e", "#14b8a6", "#2563eb", "#8b5cf6", "#ec4899", "#111111", "#ffffff"];
const WIDTHS = [2, 4, 8];

// Thickness and text size follow the screen's pixel density, so a mark looks
// the same on a high-DPI screen as on a standard one.
const unit = Math.max(1, Math.round(window.devicePixelRatio || 1));

let tool: Tool = (localStorage.getItem("tool") as Tool) || "arrow";
if (tool === "crop" || !TOOLS.some((t) => t.tool === tool)) tool = "arrow";
let color = localStorage.getItem("color") || COLORS[0];
let widthIdx = Number(localStorage.getItem("width") ?? 1) || 1;

const toolButtons = new Map<Tool, HTMLButtonElement>();
const toolsEl = $("tools");
for (const t of TOOLS) {
  const b = document.createElement("button");
  b.innerHTML = icon(t.tool, 20);
  b.dataset.tip = `${t.label}  ${t.key}`;
  b.dataset.tipSide = "right";
  b.setAttribute("aria-label", t.label);
  b.addEventListener("click", () => setTool(t.tool));
  toolsEl.append(b);
  toolButtons.set(t.tool, b);
  if (t.sepAfter) {
    const sep = document.createElement("div");
    sep.className = "sep";
    toolsEl.append(sep);
  }
}

const colorsEl = $("colors");
const colorButtons: HTMLButtonElement[] = COLORS.map((c) => {
  const b = document.createElement("button");
  b.className = "swatch";
  b.style.background = c;
  b.setAttribute("aria-label", `Colour ${c}`);
  b.addEventListener("click", () => setColor(c));
  colorsEl.append(b);
  return b;
});
const widthsEl = $("widths");
const widthButtons: HTMLButtonElement[] = WIDTHS.map((w, i) => {
  const b = document.createElement("button");
  b.dataset.w = String(w);
  b.setAttribute("aria-label", ["Thin", "Medium", "Thick"][i]);
  b.addEventListener("click", () => setWidth(i));
  widthsEl.append(b);
  return b;
});

function syncToolbar() {
  for (const [t, b] of toolButtons) b.setAttribute("aria-pressed", String(t === tool));
  colorButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(COLORS[i] === color)));
  const sel = selected();
  const kind = sel?.kind ?? tool;
  const isText = kind === "text";
  widthButtons.forEach((b, i) => {
    b.setAttribute("aria-pressed", String(i === widthIdx));
    b.innerHTML = isText
      ? `<span class="t" style="font-size:${[11, 14, 18][i]}px">A</span>`
      : `<span class="bar" style="height:${WIDTHS[i] + 1}px"></span>`;
  });
  $("width-label").textContent = isText ? "Text size" : kind === "step" ? "Marker size" : "Thickness";
  const info = TOOLS.find((t) => t.tool === (sel ? "select" : tool))!;
  $("tool-name").textContent = sel ? `Selected ${TOOLS.find((t) => t.tool === sel.kind)?.label.toLowerCase() ?? "mark"}` : info.label;
  $("tool-help").textContent = sel ? "Change its colour or size below, drag to move it, or press Delete." : info.help;
  const cropping = tool === "crop";
  $("crop-section").hidden = !cropping;
  $("style-section").hidden = cropping || (tool === "select" && !sel);
  $("selection-section").hidden = !sel || tool !== "select";
  ($("clear-crop") as HTMLButtonElement).disabled = !doc?.crop;
  ($("undo") as HTMLButtonElement).disabled = !history?.canUndo;
  ($("redo") as HTMLButtonElement).disabled = !history?.canRedo;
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
  if (t !== "crop") localStorage.setItem("tool", t);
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
  localStorage.setItem("color", c);
  updateSelected({ color: c });
  syncToolbar();
}

function setWidth(i: number) {
  widthIdx = i;
  localStorage.setItem("width", String(i));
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
let zoom: number | "fit" = "fit"; // 1 = 100%, one image pixel per screen pixel

function fitScale(v: Rect) {
  const dpr = window.devicePixelRatio || 1;
  const availW = stage.clientWidth - 56;
  const availH = stage.clientHeight - 56;
  return Math.min(1 / dpr, availW / v.w, availH / v.h);
}

function layout() {
  const v = viewRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(v.w);
  canvas.height = Math.round(v.h);
  const scale = Math.max(0.02, zoom === "fit" ? fitScale(v) : zoom / dpr);
  const cssW = Math.max(1, v.w * scale);
  const cssH = Math.max(1, v.h * scale);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  k = v.w / cssW;
  zoomLabel.textContent = `${Math.round(scale * dpr * 100)}%`;
  const size = doc.crop ?? { w: img.width, h: img.height };
  $("d-size").textContent = `${Math.round(size.w)} × ${Math.round(size.h)} px`;
  draw();
}

function setZoom(z: number | "fit") {
  const dpr = window.devicePixelRatio || 1;
  const current = zoom === "fit" ? fitScale(viewRect()) * dpr : zoom;
  zoom = z === "fit" ? "fit" : Math.min(8, Math.max(0.1, z));
  if (z !== "fit" && Math.abs((zoom as number) - current) < 0.001) return;
  layout();
}
const ZOOM_STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.5, 2, 3, 4, 6, 8];
function zoomStep(dir: 1 | -1) {
  const dpr = window.devicePixelRatio || 1;
  const current = zoom === "fit" ? fitScale(viewRect()) * dpr : zoom;
  const next = dir > 0 ? ZOOM_STEPS.find((z) => z > current + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001);
  if (next) setZoom(next);
}
$("zoom-in").addEventListener("click", () => zoomStep(1));
$("zoom-out").addEventListener("click", () => zoomStep(-1));
zoomLabel.addEventListener("click", () => setZoom("fit"));
stage.addEventListener(
  "wheel",
  (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    zoomStep(e.deltaY < 0 ? 1 : -1);
  },
  { passive: false },
);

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
    if (hit) {
      drag = { kind: "move", lx: p.x, ly: p.y, moved: false };
      // Picking a mark makes its colour and size the current ones.
      color = hit.color;
    }
    syncToolbar();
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
  const wr = wrap.getBoundingClientRect();
  const v = viewRect();
  const size = (s.fontSize ?? fontSize()) / k;
  textInput.hidden = false;
  textInput.value = s.text ?? "";
  textInput.style.left = `${r.left - wr.left + (s.x1 - v.x) / k}px`;
  textInput.style.top = `${r.top - wr.top + (s.y1 - v.y) / k}px`;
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
  saveState.textContent = "Saving…";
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
      saveState.textContent = "Saved to library";
    } catch (err) {
      saveState.textContent = "Not saved";
      toast(`Couldn't save: ${err}`, false);
    }
  });
  await saving;
}

async function copy() {
  finishTextEdit();
  try {
    await api.copyImage(await canvasToPng(renderFinal(img, doc)));
    toast("Copied to clipboard");
  } catch (err) {
    toast(`Couldn't copy: ${err}`, false);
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
    toast(`Couldn't save: ${err}`, false);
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
function deleteSelected() {
  if (!selectedId) return;
  doc = { ...doc, shapes: doc.shapes.filter((s) => s.id !== selectedId) };
  selectedId = null;
  commit();
}
$("delete-shape").addEventListener("click", deleteSelected);
$("front").addEventListener("click", () => {
  const s = selected();
  if (!s) return;
  doc = { ...doc, shapes: [...doc.shapes.filter((x) => x.id !== s.id), s] };
  commit();
});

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
  } else if (mod && (e.key === "=" || e.key === "+")) {
    e.preventDefault();
    zoomStep(1);
  } else if (mod && e.key === "-") {
    e.preventDefault();
    zoomStep(-1);
  } else if (mod && e.key === "0") {
    e.preventDefault();
    setZoom("fit");
  } else if (mod && e.key === "1") {
    e.preventDefault();
    setZoom(1);
  } else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) {
    e.preventDefault();
    deleteSelected();
  } else if (e.key === "Escape") {
    if (tool === "crop") setTool("select");
    selectedId = null;
    syncToolbar();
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
    const when = new Date(detail.meta.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    const source = detail.meta.sourceTitle || detail.meta.sourceApp;
    const title = source || "Screen capture";
    $("doc-title").textContent = title;
    $("d-source").textContent = [detail.meta.sourceApp, detail.meta.sourceTitle].filter(Boolean).join(" · ") || "Screen";
    $("d-source").title = $("d-source").textContent ?? "";
    $("d-when").textContent = when;
    saveState.textContent = isEmpty(doc) ? "" : "Saved to library";
    void getCurrentWindow().setTitle(`${title} · Framecap`);
    syncToolbar();
    layout();
    canvas.tabIndex = 0;
    canvas.focus();
  } catch (err) {
    $("doc-title").textContent = `Couldn't open this capture: ${err}`;
  }
}

void start();
