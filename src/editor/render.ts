import { fillHole } from "./smart.ts";
import { stampById, stampImage } from "./stamps.ts";
import { bounds, calloutBox, lensCircle, normRect, stepRadius, type Doc, type Frame, type Rect, type Shape } from "./model.ts";

export type Source = CanvasImageSource & { width: number; height: number };

export interface Handle {
  x: number;
  y: number;
  xKey: "x1" | "x2";
  yKey: "y1" | "y2";
}

/** Resize handles: line ends for lines and arrows, four corners for boxes. */
export function handlesFor(s: Shape): Handle[] {
  switch (s.kind) {
    case "arrow":
    case "line":
      return [
        { x: s.x1, y: s.y1, xKey: "x1", yKey: "y1" },
        { x: s.x2, y: s.y2, xKey: "x2", yKey: "y2" },
      ];
    case "callout":
      return [{ x: s.x2, y: s.y2, xKey: "x2", yKey: "y2" }];
    case "text":
    case "step":
    case "pen":
      return [];
    default:
      return [
        { x: s.x1, y: s.y1, xKey: "x1", yKey: "y1" },
        { x: s.x2, y: s.y1, xKey: "x2", yKey: "y1" },
        { x: s.x1, y: s.y2, xKey: "x1", yKey: "y2" },
        { x: s.x2, y: s.y2, xKey: "x2", yKey: "y2" },
      ];
  }
}

export const FONT = `600 {size}px "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif`;
export const fontFor = (size: number) => FONT.replace("{size}", String(size));

export function isLight(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 170;
}

export function withAlpha(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

function drawSmoothBlur(ctx: CanvasRenderingContext2D, img: Source, x: number, y: number, w: number, h: number) {
  // Shrink a lot, then scale back up smoothly: a strong, even blur that works
  // in every webview.
  const f = 14;
  const sw = Math.max(1, Math.ceil(w / f));
  const sh = Math.max(1, Math.ceil(h / f));
  // A fresh canvas each time: reusing one lets the browser draw a later,
  // already-cleared copy when many blurs are drawn at once.
  const scratch = document.createElement("canvas");
  scratch.width = sw;
  scratch.height = sh;
  const sctx = scratch.getContext("2d")!;
  sctx.imageSmoothingEnabled = true;
  sctx.imageSmoothingQuality = "high";
  sctx.drawImage(img, x, y, w, h, 0, 0, sw, sh);
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(scratch, 0, 0, sw, sh, x, y, w, h);
  ctx.restore();
}

function drawPixelate(ctx: CanvasRenderingContext2D, img: Source, r: Rect, mode: Shape["blurMode"] = "pixelate") {
  const x = Math.max(0, Math.floor(r.x));
  const y = Math.max(0, Math.floor(r.y));
  const w = Math.min(img.width - x, Math.ceil(r.w));
  const h = Math.min(img.height - y, Math.ceil(r.h));
  if (w < 1 || h < 1) return;
  if (mode === "redact") {
    ctx.save();
    ctx.fillStyle = "#111";
    ctx.fillRect(x, y, w, h);
    ctx.restore();
    return;
  }
  if (mode === "blur") {
    drawSmoothBlur(ctx, img, x, y, w, h);
    return;
  }
  // Big blocks so redacted text can't be read back.
  const block = Math.max(10, Math.round(Math.min(w, h) / 8));
  const sw = Math.max(1, Math.ceil(w / block));
  const sh = Math.max(1, Math.ceil(h / block));
  // A fresh canvas each time: reusing one lets the browser draw a later,
  // already-cleared copy when many blurs are drawn at once.
  const scratch = document.createElement("canvas");
  scratch.width = sw;
  scratch.height = sh;
  const sctx = scratch.getContext("2d")!;
  sctx.imageSmoothingEnabled = true;
  sctx.drawImage(img, x, y, w, h, 0, 0, sw, sh);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(scratch, 0, 0, sw, sh, x, y, w, h);
  ctx.restore();
}

function arrowHead(ctx: CanvasRenderingContext2D, tx: number, ty: number, angle: number, head: number) {
  ctx.beginPath();
  ctx.moveTo(tx, ty);
  ctx.lineTo(tx - head * Math.cos(angle - Math.PI / 7), ty - head * Math.sin(angle - Math.PI / 7));
  ctx.lineTo(tx - head * Math.cos(angle + Math.PI / 7), ty - head * Math.sin(angle + Math.PI / 7));
  ctx.closePath();
  ctx.fill();
}

function drawArrow(ctx: CanvasRenderingContext2D, s: Shape) {
  const angle = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
  const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
  const head = Math.min(len * (s.doubleHead ? 0.4 : 0.6), Math.max(14, s.width * 4));
  const inset = head * 0.8;
  const sx = s.doubleHead ? s.x1 + Math.cos(angle) * inset : s.x1;
  const sy = s.doubleHead ? s.y1 + Math.sin(angle) * inset : s.y1;
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(s.x2 - Math.cos(angle) * inset, s.y2 - Math.sin(angle) * inset);
  ctx.stroke();
  ctx.setLineDash([]);
  arrowHead(ctx, s.x2, s.y2, angle, head);
  if (s.doubleHead) arrowHead(ctx, s.x1, s.y1, angle + Math.PI, head);
}

function drawPen(ctx: CanvasRenderingContext2D, pts: number[]) {
  if (pts.length < 4) return;
  ctx.beginPath();
  ctx.moveTo(pts[0], pts[1]);
  // Smooth the stroke through the midpoints of the recorded points.
  for (let i = 2; i + 3 < pts.length; i += 2) {
    const mx = (pts[i] + pts[i + 2]) / 2;
    const my = (pts[i + 1] + pts[i + 3]) / 2;
    ctx.quadraticCurveTo(pts[i], pts[i + 1], mx, my);
  }
  ctx.lineTo(pts[pts.length - 2], pts[pts.length - 1]);
  ctx.stroke();
}

function drawCallout(ctx: CanvasRenderingContext2D, s: Shape) {
  const b = calloutBox(s);
  const r = Math.min(12, b.h / 3);
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const tipInside = s.x2 >= b.x && s.x2 <= b.x + b.w && s.y2 >= b.y && s.y2 <= b.y + b.h;
  ctx.beginPath();
  ctx.roundRect(b.x, b.y, b.w, b.h, r);
  if (!tipInside) {
    // A tail from the middle of the box to the point it calls out.
    const angle = Math.atan2(s.y2 - cy, s.x2 - cx);
    const base = Math.min(b.w, b.h) * 0.32;
    const nx = -Math.sin(angle) * base;
    const ny = Math.cos(angle) * base;
    ctx.moveTo(cx + nx, cy + ny);
    ctx.lineTo(s.x2, s.y2);
    ctx.lineTo(cx - nx, cy - ny);
    ctx.closePath();
  }
  ctx.fill("nonzero");
  const size = s.fontSize ?? 28;
  ctx.shadowColor = "transparent";
  ctx.fillStyle = isLight(s.color) ? "#111" : "#fff";
  ctx.font = fontFor(size);
  ctx.textBaseline = "top";
  (s.text ?? "").split("\n").forEach((line, i) => ctx.fillText(line, b.x + 14, b.y + 10 + i * size * 1.25));
}

function drawMagnify(ctx: CanvasRenderingContext2D, img: Source, s: Shape) {
  const { cx, cy, r } = lensCircle(s);
  const z = s.zoom ?? 2;
  const src = r / z;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.shadowColor = "rgba(0,0,0,0.35)";
  ctx.shadowBlur = 16;
  ctx.shadowOffsetY = 4;
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.clip();
  ctx.imageSmoothingEnabled = z < 3;
  ctx.drawImage(img, cx - src, cy - src, src * 2, src * 2, cx - r, cy - r, r * 2, r * 2);
  ctx.restore();
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.lineWidth = Math.max(3, s.width);
  ctx.strokeStyle = s.color;
  ctx.stroke();
  ctx.restore();
}

/** Dims everything outside the spotlight boxes. */
function drawSpotlights(ctx: CanvasRenderingContext2D, img: Source, spots: Shape[]) {
  if (!spots.length) return;
  ctx.save();
  ctx.fillStyle = "rgba(0, 0, 0, 0.55)";
  ctx.beginPath();
  ctx.rect(0, 0, img.width, img.height);
  for (const s of spots) {
    const r = normRect(s.x1, s.y1, s.x2, s.y2);
    ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(8, r.w / 4, r.h / 4));
  }
  ctx.fill("evenodd");
  ctx.restore();
}

export function drawShape(ctx: CanvasRenderingContext2D, img: Source, s: Shape) {
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.globalAlpha = s.opacity ?? 1;
  if (s.dashed) ctx.setLineDash([s.width * 2.5, s.width * 2]);
  const shadowed = s.shadow ?? (s.kind === "arrow" || s.kind === "callout");
  if (shadowed && s.kind !== "blur" && s.kind !== "highlight" && s.kind !== "spotlight") {
    ctx.shadowColor = "rgba(0,0,0,0.3)";
    ctx.shadowBlur = Math.max(4, s.width * 1.5);
    ctx.shadowOffsetY = Math.max(1, s.width / 3);
  }
  switch (s.kind) {
    case "arrow":
      drawArrow(ctx, s);
      break;
    case "pen":
      drawPen(ctx, s.points ?? []);
      break;
    case "callout":
      drawCallout(ctx, s);
      break;
    case "magnify":
      drawMagnify(ctx, img, s);
      break;
    case "spotlight": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = "rgba(255,255,255,0.7)";
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(8, r.w / 4, r.h / 4));
      ctx.stroke();
      break;
    }
    case "line":
      ctx.beginPath();
      ctx.moveTo(s.x1, s.y1);
      ctx.lineTo(s.x2, s.y2);
      ctx.stroke();
      break;
    case "rect": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.beginPath();
      ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(6, r.w / 4, r.h / 4));
      if (s.fill) {
        ctx.fillStyle = withAlpha(s.color, 0.22);
        ctx.fill();
      }
      ctx.stroke();
      break;
    }
    case "ellipse": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.beginPath();
      ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
      if (s.fill) {
        ctx.fillStyle = withAlpha(s.color, 0.22);
        ctx.fill();
      }
      ctx.stroke();
      break;
    }
    case "highlight": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.globalCompositeOperation = "multiply";
      ctx.fillStyle = withAlpha(s.color, 0.4);
      ctx.fillRect(r.x, r.y, r.w, r.h);
      break;
    }
    case "blur":
      drawPixelate(ctx, img, normRect(s.x1, s.y1, s.x2, s.y2), s.blurMode);
      break;
    case "stamp": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      if (r.w < 1 || r.h < 1) break;
      ctx.shadowColor = "transparent";
      if (s.image) {
        const im = stampImage(s.image);
        if (im) ctx.drawImage(im, r.x, r.y, r.w, r.h);
      } else {
        ctx.translate(r.x, r.y);
        stampById(s.stamp).draw(ctx, r.w, r.h);
      }
      break;
    }
    case "bar": {
      // Simplify: cover the words, then draw a soft rounded bar in their place.
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.shadowColor = "transparent";
      ctx.fillStyle = s.bg ?? "#ffffff";
      ctx.fillRect(r.x, r.y, r.w, r.h);
      const h = Math.max(3, r.h * 0.5);
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.roundRect(r.x + 1, r.y + (r.h - h) / 2, Math.max(2, r.w - 2), h, h / 2);
      ctx.fill();
      break;
    }
    case "label": {
      // Translate: cover the original words and write the translation in
      // their place, in the same colours, shrunk to fit if it's longer.
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.shadowColor = "transparent";
      ctx.fillStyle = s.bg ?? "#ffffff";
      ctx.fillRect(r.x - 1, r.y - 1, r.w + 2, r.h + 2);
      const text = s.text ?? "";
      const font = (px: number) => `500 ${px}px "Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, "Noto Sans", sans-serif`;
      let size = Math.max(8, s.fontSize ?? r.h * 0.8);
      ctx.font = font(size);
      const w = ctx.measureText(text).width;
      // A longer translation shrinks a little, then is squeezed to fit.
      if (w > r.w) size = Math.max(8, size * 0.75, (size * r.w) / w);
      ctx.font = font(size);
      ctx.fillStyle = s.color;
      ctx.textBaseline = "middle";
      ctx.fillText(text, r.x, r.y + r.h / 2, Math.max(r.w, 1));
      break;
    }
    case "text": {
      const size = s.fontSize ?? 28;
      ctx.font = fontFor(size);
      ctx.textBaseline = "top";
      ctx.lineWidth = Math.max(3, size / 7);
      ctx.strokeStyle = isLight(s.color) ? "rgba(0,0,0,0.85)" : "rgba(255,255,255,0.95)";
      const lines = (s.text ?? "").split("\n");
      lines.forEach((line, i) => {
        const y = s.y1 + 6 + i * size * 1.25;
        ctx.strokeText(line, s.x1 + 8, y);
        ctx.fillText(line, s.x1 + 8, y);
      });
      break;
    }
    case "step": {
      const r = stepRadius(s);
      ctx.shadowColor = "rgba(0,0,0,0.3)";
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(s.x1, s.y1, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowColor = "transparent";
      ctx.lineWidth = Math.max(2, r / 8);
      ctx.strokeStyle = "#fff";
      ctx.stroke();
      ctx.fillStyle = isLight(s.color) ? "#111" : "#fff";
      ctx.font = fontFor(Math.round(r * 1.1));
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(s.n ?? 1), s.x1, s.y1 + r * 0.06);
      break;
    }
  }
  ctx.restore();
}

// ---- Smart Move: holes are filled from the original pixels, cached per image.
const pixelCache = new WeakMap<object, ImageData>();
const holeCache = new WeakMap<object, Map<string, HTMLCanvasElement>>();

export function pixelsOf(img: Source): ImageData {
  let d = pixelCache.get(img);
  if (!d) {
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(img, 0, 0);
    d = g.getImageData(0, 0, img.width, img.height);
    pixelCache.set(img, d);
  }
  return d;
}

function holeFor(img: Source, r: Rect): HTMLCanvasElement {
  let m = holeCache.get(img);
  if (!m) holeCache.set(img, (m = new Map()));
  const key = `${r.x},${r.y},${r.w},${r.h}`;
  let c = m.get(key);
  if (!c) {
    const fill = fillHole(pixelsOf(img), r);
    c = document.createElement("canvas");
    c.width = Math.max(1, fill.rect.w);
    c.height = Math.max(1, fill.rect.h);
    if (fill.rect.w && fill.rect.h) c.getContext("2d")!.putImageData(new ImageData(fill.data, fill.rect.w, fill.rect.h), 0, 0);
    m.set(key, c);
  }
  return c;
}

/** Lifts Smart Move pieces: fills where they were, then draws them where they are. */
function drawMoves(ctx: CanvasRenderingContext2D, img: Source, moves: Shape[]) {
  for (const s of moves) if (s.src) ctx.drawImage(holeFor(img, s.src), s.src.x, s.src.y);
  for (const s of moves) {
    if (!s.src) continue;
    const d = normRect(s.x1, s.y1, s.x2, s.y2);
    ctx.save();
    ctx.globalAlpha = s.opacity ?? 1;
    if (s.shadow) {
      ctx.shadowColor = "rgba(0,0,0,0.28)";
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 3;
    }
    ctx.drawImage(img, s.src.x, s.src.y, s.src.w, s.src.h, d.x, d.y, d.w, d.h);
    ctx.restore();
  }
}

/** Draws the capture and its shapes in image coordinates. */
export function drawScene(ctx: CanvasRenderingContext2D, img: Source, shapes: Shape[]) {
  ctx.drawImage(img, 0, 0);
  const moves = shapes.filter((s) => s.kind === "move");
  if (moves.length) drawMoves(ctx, img, moves);
  // Blurs hide the original pixels first, so a magnifier can't reveal them.
  const blurs = shapes.filter((s) => s.kind === "blur");
  for (const s of blurs) drawShape(ctx, img, s);
  let lensSource: Source = img;
  if (blurs.length && shapes.some((s) => s.kind === "magnify")) {
    base ??= document.createElement("canvas");
    base.width = img.width;
    base.height = img.height;
    const bctx = base.getContext("2d")!;
    bctx.drawImage(img, 0, 0);
    for (const s of blurs) drawShape(bctx, img, s);
    lensSource = base;
  }
  drawSpotlights(ctx, img, shapes.filter((s) => s.kind === "spotlight"));
  for (const s of shapes) if (s.kind !== "blur" && s.kind !== "move") drawShape(ctx, lensSource, s);
}
let base: HTMLCanvasElement | null = null;

/** The finished image, cropped, as a canvas. */
export function renderFinal(img: Source, doc: Doc): HTMLCanvasElement {
  const crop = doc.crop ?? { x: 0, y: 0, w: img.width, h: img.height };
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(crop.w));
  c.height = Math.max(1, Math.round(crop.h));
  const ctx = c.getContext("2d")!;
  ctx.translate(-Math.round(crop.x), -Math.round(crop.y));
  // Draw at full size, so marks near the crop edge still read correctly.
  const full = document.createElement("canvas");
  full.width = img.width;
  full.height = img.height;
  drawScene(full.getContext("2d")!, img, doc.shapes);
  ctx.drawImage(full, 0, 0);
  return doc.frame ? applyFrame(c, doc.frame) : c;
}

export const BACKGROUNDS: Record<string, string[]> = {
  ocean: ["#4f8cff", "#7c5cff"],
  sunset: ["#ff7a59", "#ffbd5c"],
  mint: ["#2bd2a8", "#5bc0ff"],
  berry: ["#ec4899", "#8b5cf6"],
  slate: ["#e7eaf0", "#c9d0db"],
  night: ["#1f2937", "#111827"],
  white: ["#ffffff", "#ffffff"],
  none: [],
};

/** Padding, background, rounded corners and shadow around the image. */
export function applyFrame(src: HTMLCanvasElement, f: Frame): HTMLCanvasElement {
  const pad = Math.max(0, Math.round(f.padding));
  const c = document.createElement("canvas");
  c.width = src.width + pad * 2;
  c.height = src.height + pad * 2;
  const ctx = c.getContext("2d")!;
  const stops = BACKGROUNDS[f.background] ?? [];
  if (stops.length && pad > 0) {
    const g = ctx.createLinearGradient(0, 0, c.width, c.height);
    g.addColorStop(0, stops[0]);
    g.addColorStop(1, stops[1]);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, c.width, c.height);
  }
  const radius = Math.min(f.radius, src.width / 2, src.height / 2);
  if (f.shadow && pad > 0) {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.35)";
    ctx.shadowBlur = Math.min(60, pad * 0.8);
    ctx.shadowOffsetY = Math.min(20, pad * 0.25);
    ctx.fillStyle = "#000";
    ctx.beginPath();
    ctx.roundRect(pad, pad, src.width, src.height, radius);
    ctx.fill();
    ctx.restore();
  }
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(pad, pad, src.width, src.height, radius);
  ctx.clip();
  ctx.drawImage(src, pad, pad);
  ctx.restore();
  return c;
}

/** Selection outline and handles, drawn at screen scale `k` (image px per screen px). */
export function drawSelection(ctx: CanvasRenderingContext2D, s: Shape, k: number) {
  const b = bounds(s);
  const pad = 4 * k;
  ctx.save();
  ctx.lineWidth = 1.5 * k;
  ctx.setLineDash([5 * k, 4 * k]);
  ctx.strokeStyle = "#2f7df6";
  ctx.strokeRect(b.x - pad, b.y - pad, b.w + pad * 2, b.h + pad * 2);
  ctx.setLineDash([]);
  for (const h of handlesFor(s)) {
    ctx.beginPath();
    ctx.arc(h.x, h.y, 5.5 * k, 0, Math.PI * 2);
    ctx.fillStyle = "#fff";
    ctx.fill();
    ctx.lineWidth = 2 * k;
    ctx.stroke();
  }
  ctx.restore();
}

/** Dims everything outside the crop box while cropping. */
export function drawCropShade(ctx: CanvasRenderingContext2D, w: number, h: number, r: Rect, k: number) {
  ctx.save();
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.beginPath();
  ctx.rect(0, 0, w, h);
  ctx.rect(r.x, r.y, r.w, r.h);
  ctx.fill("evenodd");
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 1.5 * k;
  ctx.setLineDash([6 * k, 4 * k]);
  ctx.strokeRect(r.x, r.y, r.w, r.h);
  ctx.restore();
}
