// Stamps: ready-made symbols and labels to drop on a capture, drawn as
// vectors so they stay crisp at any size, plus images the person adds.

export interface StampDef {
  id: string;
  label: string;
  /** Width ÷ height; symbols are square, labels wider. */
  aspect: number;
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void;
}

const FONT_STACK = `"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif`;

/** A round badge in `bg` with a white glyph drawn in a 100 × 100 box. */
function badge(bg: string, glyph: (ctx: CanvasRenderingContext2D) => void) {
  return (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    ctx.save();
    ctx.scale(w / 100, h / 100);
    ctx.shadowColor = "rgba(0,0,0,0.28)";
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;
    ctx.beginPath();
    ctx.arc(50, 50, 46, 0, Math.PI * 2);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.lineWidth = 5;
    ctx.strokeStyle = "#fff";
    ctx.stroke();
    ctx.strokeStyle = "#fff";
    ctx.fillStyle = "#fff";
    ctx.lineWidth = 11;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    glyph(ctx);
    ctx.restore();
  };
}

const stroke = (d: string) => (ctx: CanvasRenderingContext2D) => ctx.stroke(new Path2D(d));
const text = (t: string, size: number, y = 52) => (ctx: CanvasRenderingContext2D) => {
  ctx.font = `800 ${size}px ${FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(t, 50, y);
};

/** A shape (no badge) from SVG path data in a 100 × 100 box. */
function shape(fill: string, d: string, outline = "#ffffff") {
  return (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    ctx.save();
    ctx.scale(w / 100, h / 100);
    const p = new Path2D(d);
    ctx.shadowColor = "rgba(0,0,0,0.28)";
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;
    ctx.fillStyle = fill;
    ctx.fill(p);
    ctx.shadowColor = "transparent";
    ctx.lineWidth = 5;
    ctx.lineJoin = "round";
    ctx.strokeStyle = outline;
    ctx.stroke(p);
    ctx.restore();
  };
}

/** A rounded label such as NEW or TIP. */
function pill(label: string, bg: string, fg = "#fff") {
  return (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    ctx.save();
    ctx.shadowColor = "rgba(0,0,0,0.25)";
    ctx.shadowBlur = h * 0.12;
    ctx.shadowOffsetY = h * 0.05;
    ctx.beginPath();
    ctx.roundRect(h * 0.04, h * 0.06, w - h * 0.08, h * 0.88, h * 0.44);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.shadowColor = "transparent";
    ctx.lineWidth = Math.max(1, h * 0.05);
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.stroke();
    ctx.fillStyle = fg;
    ctx.font = `800 ${Math.round(h * 0.46)}px ${FONT_STACK}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, w / 2, h * 0.52);
    ctx.restore();
  };
}

const POINTER = "M30 12 L30 78 L45 64 L56 88 L67 83 L56 59 L76 59 Z";

export const STAMPS: StampDef[] = [
  { id: "check", label: "Done", aspect: 1, draw: badge("#22c55e", stroke("M28 52 L44 67 L73 36")) },
  { id: "cross", label: "Wrong", aspect: 1, draw: badge("#ef4444", stroke("M33 33 L67 67 M67 33 L33 67")) },
  {
    id: "warning",
    label: "Warning",
    aspect: 1,
    draw: (ctx, w, h) => {
      shape("#f59e0b", "M50 8 L95 88 Q97 92 92 92 L8 92 Q3 92 5 88 Z")(ctx, w, h);
      ctx.save();
      ctx.scale(w / 100, h / 100);
      ctx.fillStyle = "#fff";
      text("!", 52, 64)(ctx);
      ctx.restore();
    },
  },
  { id: "info", label: "Info", aspect: 1, draw: badge("#2563eb", text("i", 60, 54)) },
  { id: "question", label: "Question", aspect: 1, draw: badge("#8b5cf6", text("?", 58, 54)) },
  { id: "plus", label: "Add", aspect: 1, draw: badge("#14b8a6", stroke("M50 28 L50 72 M28 50 L72 50")) },
  { id: "minus", label: "Remove", aspect: 1, draw: badge("#64748b", stroke("M28 50 L72 50")) },
  {
    id: "star",
    label: "Star",
    aspect: 1,
    draw: shape("#facc15", "M50 6 L62 36 L94 38 L69 59 L77 91 L50 73 L23 91 L31 59 L6 38 L38 36 Z"),
  },
  {
    id: "heart",
    label: "Like",
    aspect: 1,
    draw: shape("#ec4899", "M50 88 C20 66 6 50 6 32 C6 16 18 8 30 8 C40 8 47 14 50 22 C53 14 60 8 70 8 C82 8 94 16 94 32 C94 50 80 66 50 88 Z"),
  },
  { id: "pointer", label: "Pointer", aspect: 1, draw: shape("#ffffff", POINTER, "#111111") },
  {
    id: "click",
    label: "Click here",
    aspect: 1,
    draw: (ctx, w, h) => {
      ctx.save();
      ctx.scale(w / 100, h / 100);
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 6;
      ctx.lineCap = "round";
      for (const [r, a] of [[18, 1], [30, 0.55]] as const) {
        ctx.globalAlpha = a;
        ctx.beginPath();
        ctx.arc(30, 14, r, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
      shape("#ffffff", POINTER, "#111111")(ctx, w, h);
    },
  },
  {
    id: "smile",
    label: "Happy",
    aspect: 1,
    draw: badge("#facc15", (ctx) => {
      ctx.strokeStyle = "#7c4a03";
      ctx.fillStyle = "#7c4a03";
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.arc(36, 40, 6, 0, Math.PI * 2);
      ctx.arc(64, 40, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(50, 52, 22, 0.15 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
    }),
  },
  {
    id: "sad",
    label: "Unhappy",
    aspect: 1,
    draw: badge("#fb923c", (ctx) => {
      ctx.strokeStyle = "#5a2a02";
      ctx.fillStyle = "#5a2a02";
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.arc(36, 40, 6, 0, Math.PI * 2);
      ctx.arc(64, 40, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(50, 80, 22, 1.2 * Math.PI, 1.8 * Math.PI);
      ctx.stroke();
    }),
  },
  { id: "new", label: "NEW", aspect: 2.2, draw: pill("NEW", "#ef4444") },
  { id: "tip", label: "TIP", aspect: 2.2, draw: pill("TIP", "#f59e0b", "#3b2300") },
  { id: "note", label: "NOTE", aspect: 2.6, draw: pill("NOTE", "#2563eb") },
  { id: "done", label: "DONE", aspect: 2.6, draw: pill("DONE", "#16a34a") },
  { id: "beta", label: "BETA", aspect: 2.6, draw: pill("BETA", "#8b5cf6") },
  { id: "important", label: "IMPORTANT", aspect: 4.6, draw: pill("IMPORTANT", "#b91c1c") },
];

export const stampById = (id: string | undefined) => STAMPS.find((s) => s.id === id) ?? STAMPS[0];

// ---- The person's own image stamps, kept on this computer.

const KEY = "customStamps";
const MAX_SIDE = 320;
const MAX_COUNT = 24;

export function customStamps(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "[]");
    return Array.isArray(v) ? v.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

export function saveCustomStamps(list: string[]) {
  localStorage.setItem(KEY, JSON.stringify(list.slice(0, MAX_COUNT)));
}

/** Shrinks an image file to stamp size and returns it as a PNG data URL. */
export async function fileToStamp(file: File): Promise<string> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL("image/png");
}

// Image stamps load asynchronously; the editor redraws when one arrives.
const images = new Map<string, HTMLImageElement>();
let onLoad: () => void = () => {};
export function onStampImageLoad(fn: () => void) {
  onLoad = fn;
}
export function stampImage(src: string): HTMLImageElement | null {
  let im = images.get(src);
  if (!im) {
    im = new Image();
    im.onload = () => onLoad();
    im.src = src;
    images.set(src, im);
  }
  return im.complete && im.naturalWidth ? im : null;
}
