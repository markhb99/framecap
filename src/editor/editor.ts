import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, canvasToPng, fileUrl, hydrateIcons, toast } from "../ipc.ts";
import { listen } from "@tauri-apps/api/event";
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
  duplicateShape,
  calloutBox,
  type BlurMode,
  type Doc,
  type Frame,
  type Rect,
  type Shape,
  type ShapeKind,
  type Tool,
} from "./model.ts";
import { BACKGROUNDS } from "./render.ts";
import { barColours, detectObject, textColours } from "./smart.ts";
import { STAMPS, customStamps, fileToStamp, onStampImageLoad, saveCustomStamps, stampById, stampImage } from "./stamps.ts";
import { findSensitive, KIND_LABELS, type Finding, type FindingKind } from "./redact.ts";
import { recognizeLines, recognizeText } from "../ocr.ts";
import { toHtml, toTsv, wordsToTable } from "./table.ts";
import { language, LANGUAGES, readLines, route, translatable, translate } from "../translate.ts";
import {
  isLight,
  drawCropShade,
  drawScene,
  drawSelection,
  pixelsOf,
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
  { tool: "pen", label: "Pen", key: "P", help: "Draw freehand. The stroke is smoothed as you go." },
  { tool: "rect", label: "Box", key: "R", help: "Drag to draw a box. Hold Shift for a square." },
  { tool: "ellipse", label: "Ellipse", key: "E", help: "Drag to draw an ellipse. Hold Shift for a circle.", sepAfter: true },
  { tool: "highlight", label: "Highlight", key: "H", help: "Drag over text to highlight it like a marker pen." },
  { tool: "blur", label: "Blur", key: "B", help: "Drag over anything private to pixelate it. The original stays on your computer only.", sepAfter: true },
  { tool: "text", label: "Text", key: "T", help: "Click to add text. Ctrl+Enter or Esc to finish." },
  { tool: "callout", label: "Callout", key: "O", help: "Drag from the thing you're pointing at to where the bubble should go, then type." },
  { tool: "step", label: "Step number", key: "N", help: "Click to drop numbered steps. They renumber themselves when you delete one." },
  { tool: "stamp", label: "Stamps", key: "K", help: "Pick a stamp below, then click to place it. Drag it to move it; drag a corner to resize.", sepAfter: true },
  { tool: "spotlight", label: "Spotlight", key: "S", help: "Drag around what matters. Everything else is dimmed." },
  { tool: "magnify", label: "Magnifier", key: "M", help: "Drag over a small detail to show it enlarged in a lens.", sepAfter: true },
  { tool: "move", label: "Smart Move", key: "G", help: "Click a button, icon or word to lift it out of the screenshot, or drag a box around anything. Drag it somewhere else and the gap fills in. Drag a corner to resize; hold Shift to keep its shape.", sepAfter: true },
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
/** The stamp to place next: a built-in stamp's id, or an image's data URL. */
let currentStamp = localStorage.getItem("stamp") || "check";
/** The stamp just placed: picking another one then sets the next stamp rather than swapping this one. */
let placedStamp: string | null = null;

interface StyleState {
  fill: boolean;
  dashed: boolean;
  doubleHead: boolean;
  shadow: boolean;
  opacity: number;
  blurMode: BlurMode;
  zoom: number;
}
const DEFAULT_STYLE: StyleState = { fill: false, dashed: false, doubleHead: false, shadow: true, opacity: 1, blurMode: "pixelate", zoom: 2 };
let style: StyleState = { ...DEFAULT_STYLE, ...JSON.parse(localStorage.getItem("style") || "{}") };

type Opt = "color" | "width" | "fill" | "ends" | "dashed" | "blurmode" | "zoom" | "opacity" | "shadow";
const LINES: ShapeKind[] = ["arrow", "line", "pen", "rect", "ellipse"];
const OPTIONS: Record<Opt, ShapeKind[]> = {
  color: ["arrow", "line", "pen", "rect", "ellipse", "highlight", "text", "callout", "step", "magnify"],
  width: ["arrow", "line", "pen", "rect", "ellipse", "text", "callout", "step", "magnify"],
  fill: ["rect", "ellipse"],
  ends: ["arrow"],
  dashed: LINES,
  blurmode: ["blur"],
  zoom: ["magnify"],
  opacity: [...LINES, "highlight", "text", "callout", "step", "move", "stamp"],
  shadow: [...LINES, "text", "callout", "step", "move"],
};
const applies = (o: Opt, kind: string) => (OPTIONS[o] as string[]).includes(kind);

/** The current style options that apply to a new mark of this kind. */
function styleFor(kind: ShapeKind): Partial<Shape> {
  const out: Partial<Shape> = {};
  if (applies("fill", kind)) out.fill = style.fill;
  if (applies("ends", kind)) out.doubleHead = style.doubleHead;
  if (applies("dashed", kind)) out.dashed = style.dashed;
  if (applies("blurmode", kind)) out.blurMode = style.blurMode;
  if (applies("zoom", kind)) out.zoom = style.zoom;
  if (applies("opacity", kind) && style.opacity < 1) out.opacity = style.opacity;
  if (applies("shadow", kind)) out.shadow = style.shadow;
  return out;
}

function setOption<K extends keyof StyleState>(key: K, value: StyleState[K]) {
  style = { ...style, [key]: value };
  localStorage.setItem("style", JSON.stringify(style));
  const sel = selected();
  if (sel) updateSelected({ [key]: value } as Partial<Shape>);
  syncToolbar();
}

function bindSegmented<K extends keyof StyleState>(id: string, key: K, parse: (v: string) => StyleState[K]) {
  $(id).querySelectorAll<HTMLButtonElement>("button").forEach((b) =>
    b.addEventListener("click", () => setOption(key, parse(b.dataset.v!))),
  );
}
bindSegmented("opt-fill", "fill", (v) => v === "1");
bindSegmented("opt-ends", "doubleHead", (v) => v === "1");
bindSegmented("opt-dashed", "dashed", (v) => v === "1");
bindSegmented("opt-blurmode", "blurMode", (v) => v as BlurMode);
bindSegmented("opt-zoom", "zoom", (v) => Number(v));
const opacityInput = $("opt-opacity") as HTMLInputElement;
opacityInput.addEventListener("input", () => {
  style = { ...style, opacity: Number(opacityInput.value) / 100 };
  $("opacity-value").textContent = `${opacityInput.value}%`;
  const sel = selected();
  if (sel) {
    doc = { ...doc, shapes: doc.shapes.map((x) => (x.id === sel.id ? { ...x, opacity: style.opacity } : x)) };
    draw();
  }
});
opacityInput.addEventListener("change", () => {
  localStorage.setItem("style", JSON.stringify(style));
  if (selected()) commit();
});
($("opt-shadow") as HTMLInputElement).addEventListener("change", (e) =>
  setOption("shadow", (e.target as HTMLInputElement).checked),
);

function pressSegmented(id: string, value: string) {
  $(id).querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.v === value)));
}

const toolButtons = new Map<Tool, HTMLButtonElement>();
const toolsEl = $("tools");
for (const t of TOOLS) {
  const b = document.createElement("button");
  b.innerHTML = icon(t.tool, 20);
  b.dataset.tool = t.tool;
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
  const isText = kind === "text" || kind === "callout";
  widthButtons.forEach((b, i) => {
    b.setAttribute("aria-pressed", String(i === widthIdx));
    b.innerHTML = isText
      ? `<span class="t" style="font-size:${[11, 14, 18][i]}px">A</span>`
      : `<span class="bar" style="height:${WIDTHS[i] + 1}px"></span>`;
  });
  $("width-label").textContent = isText ? "Text size" : kind === "step" ? "Marker size" : kind === "magnify" ? "Border" : "Thickness";
  document.querySelectorAll<HTMLElement>("#style-section [data-for]").forEach((el) => {
    el.hidden = !applies(el.dataset.for as Opt, kind);
  });
  const v = (key: keyof Shape, fallback: unknown) => (sel ? (sel[key] ?? fallback) : fallback);
  pressSegmented("opt-fill", v("fill", style.fill) ? "1" : "0");
  pressSegmented("opt-ends", v("doubleHead", style.doubleHead) ? "1" : "0");
  pressSegmented("opt-dashed", v("dashed", style.dashed) ? "1" : "0");
  pressSegmented("opt-blurmode", String(v("blurMode", style.blurMode)));
  pressSegmented("opt-zoom", String(v("zoom", style.zoom)));
  const op = Math.round(Number(v("opacity", style.opacity)) * 100);
  opacityInput.value = String(op);
  $("opacity-value").textContent = `${op}%`;
  ($("opt-shadow") as HTMLInputElement).checked = Boolean(v("shadow", sel ? kind === "arrow" || kind === "callout" : style.shadow));
  const info = TOOLS.find((t) => t.tool === (sel ? "select" : tool))!;
  const selName = sel?.kind === "bar" ? "simplified word" : sel?.kind === "label" ? "translated line" : sel?.kind === "move" ? "moved piece" : sel?.kind === "stamp" ? "stamp" : TOOLS.find((t) => t.tool === sel?.kind)?.label.toLowerCase();
  $("tool-name").textContent = sel ? `Selected ${selName ?? "mark"}` : info.label;
  $("tool-help").textContent = !sel
    ? info.help
    : sel.kind === "stamp"
      ? "Drag to move it or a corner to resize. Pick a stamp below to swap it, or press Delete."
      : "Change its colour or size below, drag to move it, or press Delete.";
  const cropping = tool === "crop";
  $("crop-section").hidden = !cropping;
  $("style-section").hidden = cropping || (tool === "select" && !sel);
  $("selection-section").hidden = !sel || tool !== "select";
  $("stamp-section").hidden = !(tool === "stamp" || sel?.kind === "stamp");
  syncStampPicker();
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

// ---------------------------------------------------------------- stamps

const isImageStamp = (v: string) => v.startsWith("data:");

/** Width ÷ height of a stamp choice; images use their own shape. */
function stampAspect(v: string) {
  if (!isImageStamp(v)) return stampById(v).aspect;
  const im = stampImage(v);
  return im && im.naturalHeight ? im.naturalWidth / im.naturalHeight : 1;
}

/** A new stamp of the current choice, centred on (x, y). */
function newStamp(x: number, y: number): Shape {
  const aspect = stampAspect(currentStamp);
  // Labels are shorter than symbols so they read as tags, not banners.
  const h = (aspect > 1.5 ? 40 : 64) * unit * Math.max(1, Math.min(img.width, img.height) / 1400);
  const w = h * aspect;
  const kind = isImageStamp(currentStamp) ? { image: currentStamp } : { stamp: currentStamp };
  return {
    id: newId(), kind: "stamp", x1: x - w / 2, y1: y - h / 2, x2: x + w / 2, y2: y + h / 2,
    color, width: 0, ...kind, ...styleFor("stamp"),
  };
}

function pickStamp(v: string) {
  currentStamp = v;
  localStorage.setItem("stamp", v);
  const sel = selected();
  if (sel?.kind === "stamp" && sel.id !== placedStamp) {
    // Swap the selected stamp, keeping its height and centre.
    const r = normRect(sel.x1, sel.y1, sel.x2, sel.y2);
    const w = r.h * stampAspect(v);
    const cx = r.x + r.w / 2;
    updateSelected({
      x1: cx - w / 2, x2: cx + w / 2, y1: r.y, y2: r.y + r.h,
      stamp: isImageStamp(v) ? undefined : v, image: isImageStamp(v) ? v : undefined,
    });
  } else syncToolbar();
}

const stampButtons: [string, HTMLButtonElement][] = [];

function stampButton(v: string, label: string, wide: boolean) {
  const b = document.createElement("button");
  b.className = wide ? "stamp-btn wide" : "stamp-btn";
  b.setAttribute("aria-label", label);
  b.dataset.tip = label;
  if (isImageStamp(v)) {
    const im = document.createElement("img");
    im.src = v;
    im.alt = "";
    b.append(im);
  } else {
    const def = stampById(v);
    const dpr = window.devicePixelRatio || 1;
    const h = wide ? 22 : 30;
    const w = wide ? Math.round(h * def.aspect) : 30;
    const c = document.createElement("canvas");
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    c.style.width = `${w}px`;
    c.style.height = `${h}px`;
    const cx = c.getContext("2d")!;
    cx.scale(dpr, dpr);
    def.draw(cx, w, h);
    b.append(c);
  }
  b.addEventListener("click", () => pickStamp(v));
  stampButtons.push([v, b]);
  return b;
}

function buildStampPicker() {
  stampButtons.length = 0;
  const symbols = $("stamp-symbols");
  const labels = $("stamp-labels");
  symbols.replaceChildren(...STAMPS.filter((d) => d.aspect <= 1.5).map((d) => stampButton(d.id, d.label, false)));
  labels.replaceChildren(...STAMPS.filter((d) => d.aspect > 1.5).map((d) => stampButton(d.id, d.label, true)));
  const mine = $("stamp-mine");
  const list = customStamps();
  mine.replaceChildren(
    ...list.map((src, i) => {
      const cell = document.createElement("div");
      cell.className = "stamp-own";
      const b = stampButton(src, `Your image ${i + 1}`, false);
      const x = document.createElement("button");
      x.className = "stamp-remove";
      x.setAttribute("aria-label", "Remove this image");
      x.textContent = "×";
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        saveCustomStamps(list.filter((_, j) => j !== i));
        if (currentStamp === src) currentStamp = "check";
        buildStampPicker();
        syncStampPicker();
      });
      cell.append(b, x);
      return cell;
    }),
  );
  $("stamp-mine-empty").hidden = list.length > 0;
}

function syncStampPicker() {
  const sel = selected();
  const active = sel?.kind === "stamp" && sel.id !== placedStamp ? (sel.image ?? sel.stamp ?? "") : currentStamp;
  for (const [v, b] of stampButtons) b.setAttribute("aria-pressed", String(v === active));
}

const stampFile = $("stamp-file") as HTMLInputElement;
$("stamp-add").addEventListener("click", () => stampFile.click());
stampFile.addEventListener("change", async () => {
  const files = [...(stampFile.files ?? [])];
  stampFile.value = "";
  if (!files.length) return;
  try {
    const added: string[] = [];
    for (const f of files) added.push(await fileToStamp(f));
    saveCustomStamps([...customStamps(), ...added]);
    buildStampPicker();
    pickStamp(added[added.length - 1]);
    toast(added.length > 1 ? `Added ${added.length} images to your stamps.` : "Added to your stamps. Click the capture to place it.");
  } catch {
    toast("That file couldn't be used as a stamp. Try a PNG or JPG.", false);
  }
});
onStampImageLoad(() => {
  if (doc) draw();
});
buildStampPicker();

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
  if (s) updateSelected(s.kind === "text" || s.kind === "callout" ? { fontSize: fontSize() } : { width: strokeWidth() });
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
  framePreview();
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
  if (s && (tool === "select" || (tool === s.kind && (tool === "move" || tool === "stamp"))) && !textEditing) drawSelection(ctx, s, k);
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
    placedStamp = null;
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
    const hit = shapeAt(doc.shapes.filter((s) => s.kind === "text" || s.kind === "callout"), p.x, p.y, 4 * k);
    if (hit) startTextEdit(hit);
    else
      startTextEdit({ id: newId(), kind: "text", x1: p.x, y1: p.y - fontSize() * 0.7, x2: p.x, y2: p.y, color, width: strokeWidth(), fontSize: fontSize(), text: "", ...styleFor("text") });
    return;
  }
  if (tool === "move") {
    // A corner of the selected piece resizes it.
    const cur = selected();
    const h = cur?.kind === "move" ? handleAt(cur, p.x, p.y) : null;
    if (h) {
      drag = { kind: "resize", handle: h };
      return;
    }
    // Grab a piece that's already lifted, or start choosing a new one.
    const hit = shapeAt(doc.shapes.filter((s) => s.kind === "move"), p.x, p.y, 4 * k);
    if (hit) {
      selectedId = hit.id;
      drag = { kind: "move", lx: p.x, ly: p.y, moved: false };
      draw();
      return;
    }
    selectedId = null;
    draft = { id: newId(), kind: "rect", x1: p.x, y1: p.y, x2: p.x, y2: p.y, color: "#2f7df6", width: 1.5 * unit, dashed: true, shadow: false };
    drag = { kind: "draw", sx: p.x, sy: p.y };
    return;
  }
  if (tool === "stamp") {
    // A corner of the selected stamp resizes it; a stamp itself drags.
    const cur = selected();
    const h = cur?.kind === "stamp" ? handleAt(cur, p.x, p.y) : null;
    if (h) {
      drag = { kind: "resize", handle: h };
      return;
    }
    const hit = shapeAt(doc.shapes.filter((s) => s.kind === "stamp"), p.x, p.y, 2 * k);
    if (hit) {
      selectedId = hit.id;
      placedStamp = null;
      drag = { kind: "move", lx: p.x, ly: p.y, moved: false };
      syncToolbar();
      draw();
      return;
    }
    const s = newStamp(p.x, p.y);
    doc = { ...doc, shapes: [...doc.shapes, s] };
    selectedId = placedStamp = s.id;
    commit();
    return;
  }
  if (tool === "step") {
    const s: Shape = { id: newId(), kind: "step", x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, width: strokeWidth(), n: nextStepNumber(doc.shapes), ...styleFor("step") };
    doc = { ...doc, shapes: [...doc.shapes, s] };
    commit();
    return;
  }
  draft = { id: newId(), kind: tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, color, width: strokeWidth(), ...styleFor(tool) };
  if (tool === "pen") draft.points = [p.x, p.y];
  if (tool === "callout") {
    // While dragging, preview the pointer as a line from the target.
    draft = { ...draft, kind: "line", dashed: true, width: Math.max(2, strokeWidth() / 2) };
  }
  drag = { kind: "draw", sx: p.x, sy: p.y };
});

canvas.addEventListener("pointermove", (e) => {
  const p = toImage(e);
  if (!drag) {
    if (tool === "select") {
      const s = selected();
      canvas.style.cursor = s && handleAt(s, p.x, p.y) ? "nwse-resize" : shapeAt(doc.shapes, p.x, p.y, 6 * k) ? "move" : "default";
    } else if (tool === "move") {
      const s = selected();
      const onPiece = shapeAt(doc.shapes.filter((x) => x.kind === "move"), p.x, p.y, 4 * k);
      canvas.style.cursor = s?.kind === "move" && handleAt(s, p.x, p.y) ? "nwse-resize" : onPiece ? "move" : "crosshair";
    } else if (tool === "stamp") {
      const s = selected();
      const onStamp = shapeAt(doc.shapes.filter((x) => x.kind === "stamp"), p.x, p.y, 2 * k);
      canvas.style.cursor = s?.kind === "stamp" && handleAt(s, p.x, p.y) ? "nwse-resize" : onStamp ? "move" : "copy";
    }
    return;
  }
  switch (drag.kind) {
    case "draw": {
      if (!draft) return;
      if (draft.points) {
        const pts = draft.points;
        if (Math.hypot(p.x - pts[pts.length - 2], p.y - pts[pts.length - 1]) >= 1.5 * k) {
          draft = { ...draft, points: [...pts, p.x, p.y], x2: p.x, y2: p.y };
        }
        break;
      }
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
      let { x, y } = p;
      if (s.kind === "stamp" || (e.shiftKey && (s.kind === "move" || s.kind === "rect" || s.kind === "ellipse" || s.kind === "blur"))) {
        // Shift keeps the shape: follow the drag along the box's diagonal.
        const ox = h.xKey === "x1" ? s.x2 : s.x1;
        const oy = h.yKey === "y1" ? s.y2 : s.y1;
        const src = s.src ?? normRect(s.x1, s.y1, s.x2, s.y2);
        const ratio = src.w / Math.max(1, src.h);
        const dx = x - ox, dy = y - oy;
        const len = Math.max(Math.abs(dx), Math.abs(dy) * ratio);
        x = ox + Math.sign(dx || 1) * len;
        y = oy + Math.sign(dy || 1) * (len / ratio);
      }
      doc = { ...doc, shapes: doc.shapes.map((sh) => (sh.id === s.id ? { ...sh, [h.xKey]: x, [h.yKey]: y } : sh)) };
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
  if (d.kind === "draw" && draft && tool === "callout") {
    const tip = { x: draft.x1, y: draft.y1 };
    const moved = Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) > 12;
    const raw = moved ? { x: draft.x2, y: draft.y2 } : { x: tip.x + 40 * unit, y: tip.y - 70 * unit };
    const box = { x: Math.max(0, Math.min(img.width - 160 * unit, raw.x)), y: Math.max(0, Math.min(img.height - 50 * unit, raw.y)) };
    draft = null;
    startTextEdit({
      id: newId(), kind: "callout", x1: box.x, y1: box.y, x2: tip.x, y2: tip.y,
      color, width: strokeWidth(), fontSize: fontSize(), text: "", ...styleFor("callout"),
    });
    return;
  }
  if (d.kind === "draw" && draft && tool === "move") {
    const box = normRect(draft.x1, draft.y1, draft.x2, draft.y2);
    draft = null;
    const clicked = box.w < 6 && box.h < 6;
    const found = clicked ? detectObject(pixelsOf(img), box.x, box.y) : box;
    const r = found && {
      x: Math.max(0, Math.round(found.x)),
      y: Math.max(0, Math.round(found.y)),
      w: Math.round(Math.min(found.w, img.width - found.x)),
      h: Math.round(Math.min(found.h, img.height - found.y)),
    };
    if (!r || r.w < 4 || r.h < 4) {
      draw();
      if (clicked) toast("Nothing to lift there. Drag a box around it instead.", false);
      return;
    }
    const piece: Shape = {
      id: newId(), kind: "move", x1: r.x, y1: r.y, x2: r.x + r.w, y2: r.y + r.h, src: r,
      color, width: 0, ...styleFor("move"), shadow: false,
    };
    doc = { ...doc, shapes: [...doc.shapes, piece] };
    selectedId = piece.id;
    commit();
    toast("Lifted out. Drag it anywhere.");
    return;
  }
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
  if (hit?.kind === "text" || hit?.kind === "callout") startTextEdit(hit);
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
  textInput.style.background = "";
  if (s.kind === "callout") {
    textInput.style.left = `${r.left - wr.left + (s.x1 - v.x + 8) / k}px`;
    textInput.style.top = `${r.top - wr.top + (s.y1 - v.y + 4) / k}px`;
    textInput.style.background = s.color;
    textInput.style.color = isLight(s.color) ? "#111" : "#fff";
  }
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
  let s = { ...textEditing, text: textInput.value.replace(/\s+$/, "") };
  if (s.kind === "callout") {
    // Keep the bubble inside the picture.
    const b = calloutBox(s);
    s = { ...s, x1: Math.max(0, Math.min(img.width - b.w, s.x1)), y1: Math.max(0, Math.min(img.height - b.h, s.y1)) };
  }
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
  syncFrame();
  layout();
  syncToolbar();
}
function redo() {
  const d = history.redo();
  if (!d) return;
  doc = d;
  selectedId = null;
  scheduleSave();
  syncFrame();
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

function duplicateSelected() {
  const s = selected();
  if (!s) return;
  const copy = duplicateShape(s, 16 * unit);
  doc = { ...doc, shapes: [...doc.shapes, copy] };
  selectedId = copy.id;
  commit();
}
$("duplicate").addEventListener("click", duplicateSelected);

// ---------------------------------------------------------------- Smart Redact

const originalBlob = () => api.readOriginal(id).then((b) => new Blob([b], { type: "image/png" }));
let findings: Finding[] = [];

async function scanForPrivateInfo() {
  const btn = $("redact-scan") as HTMLButtonElement;
  const results = $("redact-results");
  btn.disabled = true;
  btn.lastChild!.textContent = "Reading the image…";
  try {
    const lines = await recognizeLines(await originalBlob());
    // Skip anything already hidden by a blur.
    const blurs = doc.shapes.filter((s) => s.kind === "blur").map((s) => normRect(s.x1, s.y1, s.x2, s.y2));
    const covered = (r: Rect) =>
      blurs.some((b) => r.x >= b.x - 2 && r.y >= b.y - 2 && r.x + r.w <= b.x + b.w + 2 && r.y + r.h <= b.y + b.h + 2);
    const faces = await api.detectFaces(id).catch(() => []);
    const faceFindings: Finding[] = faces.map((r) => ({ kind: "face", text: "", rect: r }));
    findings = [...findSensitive(lines, 3 * unit), ...faceFindings].filter((f) => !covered(f.rect));
    renderFindings();
  } catch (err) {
    toast(`Couldn't read the image: ${err}`, false);
  } finally {
    btn.disabled = false;
    btn.lastChild!.textContent = "Find private info";
  }
  results.hidden = false;
}

function renderFindings() {
  const results = $("redact-results");
  results.replaceChildren();
  if (!findings.length) {
    const p = document.createElement("div");
    p.className = "muted small";
    p.textContent = "Nothing private found. You can still hide anything by hand with the Blur tool.";
    results.append(p);
    return;
  }
  const counts = new Map<FindingKind, number>();
  for (const f of findings) counts.set(f.kind, (counts.get(f.kind) ?? 0) + 1);
  for (const [kind, n] of counts) {
    const row = document.createElement("label");
    row.className = "found";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    box.dataset.kind = kind;
    const name = document.createElement("span");
    name.textContent = KIND_LABELS[kind];
    const count = document.createElement("span");
    count.className = "n";
    count.textContent = String(n);
    row.append(box, name, count);
    results.append(row);
  }
  const apply = document.createElement("button");
  apply.className = "primary full";
  apply.textContent = `Hide ${findings.length} item${findings.length === 1 ? "" : "s"}`;
  apply.addEventListener("click", () => {
    const kinds = new Set(
      [...results.querySelectorAll<HTMLInputElement>("input[data-kind]")].filter((b) => b.checked).map((b) => b.dataset.kind),
    );
    const chosen = findings.filter((f) => kinds.has(f.kind));
    if (!chosen.length) return;
    const shapes: Shape[] = chosen.map((f) => ({
      id: newId(), kind: "blur", x1: f.rect.x, y1: f.rect.y, x2: f.rect.x + f.rect.w, y2: f.rect.y + f.rect.h,
      color, width: strokeWidth(), blurMode: style.blurMode,
    }));
    // Blurs go underneath the other marks so arrows stay visible.
    doc = { ...doc, shapes: [...shapes, ...doc.shapes] };
    commit();
    toast(`Hid ${chosen.length} item${chosen.length === 1 ? "" : "s"}`);
    findings = [];
    results.hidden = true;
  });
  results.append(apply);
}
$("redact-scan").addEventListener("click", () => void scanForPrivateInfo());

/** Simplify: replaces every word with a soft bar in its own colours. */
async function simplifyText() {
  const btn = $("simplify") as HTMLButtonElement;
  btn.disabled = true;
  btn.lastChild!.textContent = "Reading the image…";
  try {
    const lines = await recognizeLines(await originalBlob());
    const px = pixelsOf(img);
    const taken = new Set(doc.shapes.filter((s) => s.kind === "bar").map((s) => `${s.x1},${s.y1}`));
    const bars: Shape[] = [];
    for (const line of lines) {
      for (const w of line.words) {
        if (!w.text.trim()) continue;
        const r = { x: w.bbox.x0 - 1, y: w.bbox.y0 - 1, w: w.bbox.x1 - w.bbox.x0 + 2, h: w.bbox.y1 - w.bbox.y0 + 2 };
        if (r.w < 3 || r.h < 4 || taken.has(`${r.x},${r.y}`)) continue;
        const { bg, bar } = barColours(px, r);
        bars.push({ id: newId(), kind: "bar", x1: r.x, y1: r.y, x2: r.x + r.w, y2: r.y + r.h, color: bar, bg, width: 0 });
      }
    }
    if (!bars.length) {
      toast("No text found to simplify.", false);
      return;
    }
    doc = { ...doc, shapes: [...doc.shapes, ...bars] };
    selectedId = null;
    commit();
    toast(`Simplified ${bars.length} word${bars.length === 1 ? "" : "s"}. Press Ctrl+Z to undo.`);
  } catch (err) {
    toast(`Couldn't read the image: ${err}`, false);
  } finally {
    btn.disabled = false;
    btn.lastChild!.textContent = "Simplify text";
  }
}
$("simplify").addEventListener("click", () => void simplifyText());

$("copy-text").addEventListener("click", async () => {
  const btn = $("copy-text") as HTMLButtonElement;
  btn.disabled = true;
  btn.lastChild!.textContent = "Reading the image…";
  try {
    const text = await recognizeText(await originalBlob());
    if (!text) toast("No text found in this capture", false);
    else {
      await api.copyText(text);
      toast(`Copied ${text.split(/\s+/).length} words`);
    }
  } catch (err) {
    toast(`Couldn't read the image: ${err}`, false);
  } finally {
    btn.disabled = false;
    btn.lastChild!.textContent = "Copy all text";
  }
});

$("copy-table-top").addEventListener("click", () => $("copy-table").click());
$("copy-table").addEventListener("click", async () => {
  const btn = $("copy-table") as HTMLButtonElement;
  const top = $("copy-table-top") as HTMLButtonElement;
  btn.disabled = top.disabled = true;
  btn.lastChild!.textContent = "Reading the table…";
  try {
    const table = wordsToTable(await recognizeLines(await originalBlob()));
    if (!table.length) toast("No text found in this capture", false);
    else {
      await api.copyTable(toHtml(table), toTsv(table));
      const cols = Math.max(...table.map((r) => r.length));
      toast(`Copied ${table.length} row${table.length === 1 ? "" : "s"} × ${cols} column${cols === 1 ? "" : "s"}. Paste into Excel.`);
    }
  } catch (err) {
    toast(`Couldn't read the image: ${err}`, false);
  } finally {
    btn.disabled = top.disabled = false;
    btn.lastChild!.textContent = "Copy as table";
  }
});

// ---------------------------------------------------------------- translate

const trFrom = $("tr-from") as HTMLSelectElement;
const trTo = $("tr-to") as HTMLSelectElement;
for (const l of LANGUAGES) {
  trFrom.append(new Option(l.name, l.code));
  trTo.append(new Option(l.name, l.code));
}
trFrom.value = localStorage.getItem("framecap.trFrom") ?? "de";
trTo.value = localStorage.getItem("framecap.trTo") ?? "en";

const mb = (n: number) => `${Math.round(n / 1e6)} MB`;

async function translateInPlace() {
  const from = trFrom.value;
  const to = trTo.value;
  const status = $("tr-status");
  const btn = $("translate") as HTMLButtonElement;
  if (from === to) {
    toast("Pick two different languages.", false);
    return;
  }
  if (!route(from, to).length) {
    toast(`Translating into ${language(to).name} isn't available yet. Try English.`, false);
    return;
  }
  localStorage.setItem("framecap.trFrom", from);
  localStorage.setItem("framecap.trTo", to);
  btn.disabled = true;
  status.hidden = false;
  status.textContent = `Reading the ${language(from).name} text…`;
  try {
    const joiner = from === "zh" || from === "ja" ? "" : " ";
    // Split each line where the words are far apart (table columns), so
    // every cell is translated and placed on its own.
    const read = await readLines(await originalBlob(), from);
    const all = read.flatMap((l) => l.words);
    const hs = all.map((w) => w.bbox.y1 - w.bbox.y0).sort((a, b) => a - b);
    const lineH = hs[Math.floor(hs.length / 2)] || 16;
    const pieces: { words: typeof all; text: string }[] = [];
    for (const line of read) {
      let cur: typeof all = [];
      const flush = () => {
        const text = cur.map((w) => w.text).join(joiner).trim();
        if (cur.length && translatable(text)) pieces.push({ words: cur, text });
        cur = [];
      };
      for (const w of line.words) {
        const last = cur[cur.length - 1];
        if (last && w.bbox.x0 - last.bbox.x1 > lineH * 1.6) flush();
        cur.push(w);
      }
      flush();
    }
    if (!pieces.length) {
      toast(`No ${language(from).name} text found.`, false);
      return;
    }
    const out = await translate(
      pieces.map((x) => x.text),
      from,
      to,
      (e) => {
        status.textContent =
          e.type === "download"
            ? e.loaded < e.total
              ? `Downloading the ${language(from).name} → ${language(to).name} translator (one time): ${mb(e.loaded)} of ${mb(e.total)}`
              : "Getting the translator ready…"
            : `Translating ${e.done} of ${e.total}…`;
      },
    );
    const px = pixelsOf(img);
    const shapes: Shape[] = [];
    pieces.forEach((x, i) => {
      const ws = x.words;
      const r = {
        x: Math.min(...ws.map((w) => w.bbox.x0)) - 2,
        y: Math.min(...ws.map((w) => w.bbox.y0)) - 2,
        w: 0,
        h: 0,
      };
      r.w = Math.max(...ws.map((w) => w.bbox.x1)) + 2 - r.x;
      r.h = Math.max(...ws.map((w) => w.bbox.y1)) + 2 - r.y;
      const { bg, ink } = textColours(px, r);
      // One text size for lines of the same size, so the result looks even.
      const size = Math.round(Math.min(r.h, lineH + 4));
      shapes.push({ id: newId(), kind: "label", x1: r.x, y1: r.y, x2: r.x + r.w, y2: r.y + r.h, color: ink, bg, width: 0, text: out[i], fontSize: size });
    });
    doc = { ...doc, shapes: [...doc.shapes, ...shapes] };
    selectedId = null;
    commit();
    toast(`Translated ${shapes.length} piece${shapes.length === 1 ? "" : "s"} of text into ${language(to).name}. Press Ctrl+Z to undo.`);
  } catch (err) {
    console.warn("translate failed", err);
    toast(`Couldn't translate: ${err instanceof Error ? err.message : err}. The first use of a language needs the internet.`, false);
  } finally {
    btn.disabled = false;
    status.hidden = true;
  }
}
$("translate").addEventListener("click", () => void translateInPlace());

// ---------------------------------------------------------------- export style

const bgEl = $("bg-swatches");
const bgButtons = Object.entries(BACKGROUNDS).map(([name, stops]) => {
  const b = document.createElement("button");
  b.className = "bg-swatch" + (name === "none" ? " none" : "");
  b.setAttribute("aria-label", name === "none" ? "No background" : `${name} background`);
  if (name === "none") b.textContent = "None";
  else b.style.background = `linear-gradient(135deg, ${stops[0]}, ${stops[1]})`;
  b.dataset.bg = name;
  b.addEventListener("click", () => setFrame(name === "none" ? null : { ...(doc.frame ?? defaultFrame()), background: name }));
  bgEl.append(b);
  return b;
});
const defaultFrame = (): Frame => ({ padding: 48 * unit, background: "ocean", radius: 10 * unit, shadow: true });
const padInput = $("frame-pad") as HTMLInputElement;
const radiusInput = $("frame-radius") as HTMLInputElement;
const frameShadow = $("frame-shadow") as HTMLInputElement;

function setFrame(f: Frame | null, record = true) {
  doc = { ...doc, frame: f };
  if (record) {
    history.push(doc);
    scheduleSave();
  }
  syncFrame();
  layout();
}
function syncFrame() {
  const f = doc.frame;
  bgButtons.forEach((b) => b.setAttribute("aria-pressed", String((f?.background ?? "none") === b.dataset.bg)));
  $("frame-controls").hidden = !f;
  if (!f) return;
  padInput.value = String(Math.round(f.padding / unit));
  radiusInput.value = String(Math.round(f.radius / unit));
  frameShadow.checked = f.shadow;
  $("pad-value").textContent = `${padInput.value}px`;
  $("radius-value").textContent = `${radiusInput.value}px`;
}
padInput.addEventListener("input", () => doc.frame && setFrame({ ...doc.frame, padding: Number(padInput.value) * unit }, false));
radiusInput.addEventListener("input", () => doc.frame && setFrame({ ...doc.frame, radius: Number(radiusInput.value) * unit }, false));
for (const el of [padInput, radiusInput]) el.addEventListener("change", () => setFrame(doc.frame ?? null));
frameShadow.addEventListener("change", () => doc.frame && setFrame({ ...doc.frame, shadow: frameShadow.checked }));

/** Shows the export style around the canvas with CSS, matching the export. */
function framePreview() {
  const f = tool === "crop" ? null : doc.frame;
  wrap.classList.toggle("framed", Boolean(f));
  if (!f) {
    wrap.style.background = "";
    wrap.style.padding = "";
    canvas.style.borderRadius = "";
    canvas.style.boxShadow = "";
    return;
  }
  const stops = BACKGROUNDS[f.background] ?? [];
  wrap.style.background = stops.length ? `linear-gradient(135deg, ${stops[0]}, ${stops[1]})` : "";
  wrap.style.padding = `${Math.max(0, f.padding / k)}px`;
  canvas.style.borderRadius = `${f.radius / k}px`;
  canvas.style.boxShadow = f.shadow ? `0 ${Math.min(20, f.padding * 0.25) / k}px ${Math.min(60, f.padding * 0.8) / k}px rgba(0,0,0,.35)` : "none";
}

// ---------------------------------------------------------------- shortcuts sheet

const SHEET: [string, [string, string][]][] = [
  ["Tools", TOOLS.map((t) => [t.label, t.key] as [string, string])],
  ["Edit", [["Undo", "Ctrl+Z"], ["Redo", "Ctrl+Shift+Z"], ["Duplicate", "Ctrl+D"], ["Delete mark", "Delete"], ["Nudge", "Arrow keys"], ["Nudge further", "Shift+Arrows"], ["Straight lines, squares", "Hold Shift"], ["Finish text", "Ctrl+Enter"]]],
  ["View and export", [["Zoom in / out", "Ctrl+= / Ctrl+−"], ["Fit to window", "Ctrl+0"], ["Actual size", "Ctrl+1"], ["Copy image", "Ctrl+C"], ["Save as", "Ctrl+S"], ["New capture", "Ctrl+N"], ["Library", "Ctrl+L"], ["This list", "?"]]],
];
function openSheet() {
  const body = $("sheet-body");
  body.replaceChildren();
  const mac = /Mac/i.test(navigator.platform);
  for (const [title, rows] of SHEET) {
    const h = document.createElement("h4");
    h.textContent = title;
    body.append(h);
    for (const [label, key] of rows) {
      const row = document.createElement("div");
      row.className = "k";
      const l = document.createElement("span");
      l.textContent = label;
      const kb = document.createElement("kbd");
      kb.textContent = mac ? key.replace(/Ctrl\+/g, "⌘").replace(/Shift\+/g, "⇧") : key;
      row.append(l, kb);
      body.append(row);
    }
  }
  $("sheet").hidden = false;
}
$("shortcuts").addEventListener("click", openSheet);
$("sheet-close").addEventListener("click", () => ($("sheet").hidden = true));
$("sheet").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) $("sheet").hidden = true;
});

async function newCapture() {
  finishTextEdit();
  if (saveTimer !== undefined) await saveNow();
  await saving;
  await api.startCapture("region");
}
$("new-capture").addEventListener("click", () => void newCapture());

$("delete-capture").addEventListener("click", async () => {
  const yes = await ask("Delete this capture? This can't be undone.", {
    title: "Delete capture",
    kind: "warning",
    okLabel: "Delete",
    cancelLabel: "Keep",
  });
  if (!yes) return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  await api.deleteCapture(id); // also closes this window
});

// ---------------------------------------------------------------- library + recent strip

async function leaveTo(fn: () => Promise<void>) {
  finishTextEdit();
  if (saveTimer !== undefined) await saveNow();
  await saving;
  await fn();
}
$("open-library").addEventListener("click", () => void api.openLibrary());
$("strip-library").addEventListener("click", () => void api.openLibrary());

let stripBust = Date.now();
async function renderStrip() {
  const items = (await api.listCaptures()).slice(0, 40);
  const box = $("strip-items");
  box.replaceChildren(
    ...items.map((c) => {
      const b = document.createElement("button");
      b.className = "strip-item";
      b.dataset.tip = c.sourceTitle || c.sourceApp || "Screen capture";
      if (c.id === id) b.setAttribute("aria-current", "true");
      const im = document.createElement("img");
      im.alt = "";
      im.loading = "lazy";
      im.src = fileUrl(c.thumbPath, stripBust);
      b.append(im);
      b.addEventListener("click", () => {
        if (c.id !== id) void leaveTo(() => api.switchCapture(c.id));
      });
      return b;
    }),
  );
  box.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView({ inline: "nearest" });
}
let stripTimer: number | undefined;
void listen("library-changed", () => {
  stripBust = Date.now();
  clearTimeout(stripTimer);
  stripTimer = window.setTimeout(() => void renderStrip(), 400);
});
function setStripHidden(hidden: boolean) {
  document.body.classList.toggle("strip-hidden", hidden);
  localStorage.setItem("stripHidden", hidden ? "1" : "");
  $("strip-toggle").setAttribute("aria-label", hidden ? "Show recent captures" : "Hide recent captures");
  $("strip-toggle").dataset.tip = hidden ? "Show recent captures" : "Hide recent captures";
  layout();
}
$("strip-toggle").addEventListener("click", () => setStripHidden(!document.body.classList.contains("strip-hidden")));
document.body.classList.toggle("strip-hidden", Boolean(localStorage.getItem("stripHidden")));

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
  } else if (mod && key === "l") {
    e.preventDefault();
    void api.openLibrary();
  } else if (mod && key === "n") {
    e.preventDefault();
    void newCapture();
  } else if (mod && key === "d") {
    e.preventDefault();
    duplicateSelected();
  } else if (e.key === "?") {
    openSheet();
  } else if (e.key === "Escape" && !$("sheet").hidden) {
    $("sheet").hidden = true;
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
    syncFrame();
    layout();
    void renderStrip();
    canvas.tabIndex = 0;
    canvas.focus();
  } catch (err) {
    $("doc-title").textContent = `Couldn't open this capture: ${err}`;
  }
}

void start();
