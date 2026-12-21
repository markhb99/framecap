import { bounds, normRect, stepRadius, type Doc, type Rect, type Shape } from "./model.ts";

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
    case "text":
    case "step":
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

function isLight(hex: string): boolean {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 170;
}

function withAlpha(hex: string, a: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

let scratch: HTMLCanvasElement | null = null;

function drawPixelate(ctx: CanvasRenderingContext2D, img: Source, r: Rect) {
  const x = Math.max(0, Math.floor(r.x));
  const y = Math.max(0, Math.floor(r.y));
  const w = Math.min(img.width - x, Math.ceil(r.w));
  const h = Math.min(img.height - y, Math.ceil(r.h));
  if (w < 1 || h < 1) return;
  // Big blocks so redacted text can't be read back.
  const block = Math.max(10, Math.round(Math.min(w, h) / 8));
  const sw = Math.max(1, Math.ceil(w / block));
  const sh = Math.max(1, Math.ceil(h / block));
  scratch ??= document.createElement("canvas");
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

function drawArrow(ctx: CanvasRenderingContext2D, s: Shape) {
  const angle = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
  const len = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
  const head = Math.min(len * 0.6, Math.max(14, s.width * 4));
  const bx = s.x2 - Math.cos(angle) * head * 0.8;
  const by = s.y2 - Math.sin(angle) * head * 0.8;
  ctx.beginPath();
  ctx.moveTo(s.x1, s.y1);
  ctx.lineTo(bx, by);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(s.x2, s.y2);
  ctx.lineTo(s.x2 - head * Math.cos(angle - Math.PI / 7), s.y2 - head * Math.sin(angle - Math.PI / 7));
  ctx.lineTo(s.x2 - head * Math.cos(angle + Math.PI / 7), s.y2 - head * Math.sin(angle + Math.PI / 7));
  ctx.closePath();
  ctx.fill();
}

export function drawShape(ctx: CanvasRenderingContext2D, img: Source, s: Shape) {
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineWidth = s.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  switch (s.kind) {
    case "arrow":
      ctx.shadowColor = "rgba(0,0,0,0.25)";
      ctx.shadowBlur = 4;
      ctx.shadowOffsetY = 1;
      drawArrow(ctx, s);
      break;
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
      ctx.stroke();
      break;
    }
    case "ellipse": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      ctx.beginPath();
      ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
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
      drawPixelate(ctx, img, normRect(s.x1, s.y1, s.x2, s.y2));
      break;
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

/** Draws the capture and its shapes in image coordinates. */
export function drawScene(ctx: CanvasRenderingContext2D, img: Source, shapes: Shape[]) {
  ctx.drawImage(img, 0, 0);
  for (const s of shapes) drawShape(ctx, img, s);
}

/** The finished image, cropped, as a canvas. */
export function renderFinal(img: Source, doc: Doc): HTMLCanvasElement {
  const crop = doc.crop ?? { x: 0, y: 0, w: img.width, h: img.height };
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(crop.w));
  c.height = Math.max(1, Math.round(crop.h));
  const ctx = c.getContext("2d")!;
  ctx.translate(-Math.round(crop.x), -Math.round(crop.y));
  drawScene(ctx, img, doc.shapes);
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
