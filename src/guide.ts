// Step-by-step guides: several captures laid out on one image with numbers
// and captions, ready to paste into docs, tickets or an email.

export type Template = "steps" | "grid" | "compare";

export interface GuideItem {
  image: CanvasImageSource & { width: number; height: number };
  caption: string;
}

export interface GuideOptions {
  template: Template;
  title: string;
  accent: string;
}

export const TEMPLATES: { id: Template; label: string; help: string }[] = [
  { id: "steps", label: "Step by step", help: "One capture under another, each with a number and what to do." },
  { id: "grid", label: "Grid", help: "Two columns of numbered captures. Good for an overview." },
  { id: "compare", label: "Before / after", help: "Two captures side by side with an arrow between them." },
];

export const ACCENTS = ["#2f7df6", "#16a34a", "#f97316", "#e11d48", "#7c3aed", "#111827"];

const FONT_STACK = `"Segoe UI", -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif`;
const INK = "#111827";
const BG = "#f4f5f7";

/** Splits text into lines that fit `max` pixels wide in the current font. */
export function wrapText(measure: (s: string) => number, text: string, max: number): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n/)) {
    const words = para.split(/\s+/).filter(Boolean);
    let line = "";
    for (const w of words) {
      const next = line ? `${line} ${w}` : w;
      if (measure(next) <= max || !line) line = next;
      else {
        out.push(line);
        line = w;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/** Fits a w × h image inside a box without enlarging it. */
export function fit(w: number, h: number, maxW: number, maxH = Infinity) {
  const s = Math.min(1, maxW / w, maxH / h);
  return { w: Math.round(w * s), h: Math.round(h * s) };
}

interface Ctx {
  g: CanvasRenderingContext2D;
  u: number; // size unit: 1 at a 1400 px wide guide
  accent: string;
}

function font(c: Ctx, size: number, weight = 600) {
  c.g.font = `${weight} ${Math.round(size * c.u)}px ${FONT_STACK}`;
}

function lines(c: Ctx, text: string, size: number, weight: number, max: number) {
  font(c, size, weight);
  return wrapText((s) => c.g.measureText(s).width, text, max);
}

function badge(c: Ctx, x: number, y: number, n: number) {
  const { g, u } = c;
  const r = 20 * u;
  g.beginPath();
  g.arc(x + r, y + r, r, 0, Math.PI * 2);
  g.fillStyle = c.accent;
  g.fill();
  font(c, 20, 700);
  g.fillStyle = "#fff";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(String(n), x + r, y + r + 1 * u);
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  return r * 2;
}

/** Draws a capture with rounded corners, a hairline border and a soft shadow. */
function shot(c: Ctx, im: GuideItem["image"], x: number, y: number, w: number, h: number) {
  const { g, u } = c;
  const rad = 10 * u;
  g.save();
  g.shadowColor = "rgba(15, 23, 42, 0.16)";
  g.shadowBlur = 24 * u;
  g.shadowOffsetY = 6 * u;
  g.beginPath();
  g.roundRect(x, y, w, h, rad);
  g.fillStyle = "#fff";
  g.fill();
  g.restore();
  g.save();
  g.beginPath();
  g.roundRect(x, y, w, h, rad);
  g.clip();
  g.imageSmoothingQuality = "high";
  g.drawImage(im, x, y, w, h);
  g.restore();
  g.beginPath();
  g.roundRect(x + 0.5, y + 0.5, w - 1, h - 1, rad);
  g.strokeStyle = "rgba(15, 23, 42, 0.12)";
  g.lineWidth = 1;
  g.stroke();
}

/** Draws the title block; returns the y below it. */
function title(c: Ctx, text: string, x: number, y: number, max: number) {
  if (!text.trim()) return y;
  const ls = lines(c, text.trim(), 40, 700, max);
  c.g.fillStyle = INK;
  let yy = y;
  for (const l of ls) {
    yy += 48 * c.u;
    c.g.fillText(l, x, yy);
  }
  c.g.fillStyle = c.accent;
  c.g.fillRect(x, yy + 18 * c.u, 64 * c.u, 5 * c.u);
  return yy + 56 * c.u;
}

function captionBlock(c: Ctx, n: number | null, text: string, x: number, y: number, max: number, size = 24) {
  const bw = n == null ? 0 : badge(c, x, y, n) + 14 * c.u;
  const ls = text.trim() ? lines(c, text.trim(), size, 600, max - bw) : [];
  c.g.fillStyle = INK;
  const lh = size * 1.3 * c.u;
  // Centre a one-line caption on the badge.
  let yy = y + (ls.length <= 1 ? 20 * c.u + size * 0.36 * c.u : size * c.u);
  for (const l of ls) {
    c.g.fillText(l, x + bw, yy);
    yy += lh;
  }
  const textH = ls.length ? (ls.length <= 1 ? 40 * c.u : ls.length * lh) : 0;
  return Math.max(n == null ? 0 : 40 * c.u, textH);
}

function measureCaption(c: Ctx, n: number | null, text: string, max: number, size = 24) {
  const bw = n == null ? 0 : 54 * c.u;
  const count = text.trim() ? lines(c, text.trim(), size, 600, max - bw).length : 0;
  const textH = count ? (count <= 1 ? 40 * c.u : count * size * 1.3 * c.u) : 0;
  return Math.max(n == null ? 0 : 40 * c.u, textH);
}

function measureTitle(c: Ctx, text: string, max: number) {
  if (!text.trim()) return 0;
  return lines(c, text.trim(), 40, 700, max).length * 48 * c.u + 56 * c.u;
}

/** Lays the captures out with the chosen template and returns the finished image. */
export function renderGuide(items: GuideItem[], opts: GuideOptions): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  const g = canvas.getContext("2d")!;
  if (!items.length) {
    canvas.width = canvas.height = 1;
    return canvas;
  }
  const widest = Math.max(...items.map((i) => i.image.width));
  let W: number;
  if (opts.template === "steps") W = Math.max(1000, Math.min(2000, widest + 160));
  else W = Math.max(1200, Math.min(2400, widest * 2 + 220));
  const c: Ctx = { g, u: W / 1400, accent: opts.accent };
  const pad = 72 * c.u;
  const inner = W - pad * 2;

  // Measure first, then draw at the final size.
  type Placed = { x: number; y: number; w: number; h: number; capY: number; capW: number };
  const placed: Placed[] = [];
  let y = pad + measureTitle(c, opts.title, inner);
  if (opts.template === "steps") {
    for (const it of items) {
      const capH = measureCaption(c, 0, it.caption, inner);
      const s = fit(it.image.width, it.image.height, inner);
      placed.push({ x: pad, y: y + capH + 18 * c.u, w: s.w, h: s.h, capY: y, capW: inner });
      y += capH + 18 * c.u + s.h + 56 * c.u;
    }
    y -= 56 * c.u;
  } else {
    const list = opts.template === "compare" ? items.slice(0, 2) : items;
    const gap = (opts.template === "compare" ? 96 : 48) * c.u;
    const cellW = (inner - gap) / 2;
    const maxH = opts.template === "compare" ? Infinity : cellW * 0.8;
    for (let i = 0; i < list.length; i += 2) {
      const row = list.slice(i, i + 2);
      const capH = Math.max(...row.map((it) => measureCaption(c, 0, it.caption, cellW)));
      const sizes = row.map((it) => fit(it.image.width, it.image.height, cellW, maxH));
      const rowH = Math.max(...sizes.map((s) => s.h));
      row.forEach((_, j) => {
        const s = sizes[j];
        const cx = pad + j * (cellW + gap);
        placed.push({ x: cx + (cellW - s.w) / 2, y: y + capH + 18 * c.u + (opts.template === "compare" ? (rowH - s.h) / 2 : 0), w: s.w, h: s.h, capY: y, capW: cellW });
      });
      y += capH + 18 * c.u + rowH + 56 * c.u;
    }
    y -= 56 * c.u;
  }
  canvas.width = Math.round(W);
  canvas.height = Math.round(y + pad);

  g.fillStyle = BG;
  g.fillRect(0, 0, canvas.width, canvas.height);
  title(c, opts.title, pad, pad - 12 * c.u, inner);
  const list = opts.template === "compare" ? items.slice(0, 2) : items;
  placed.forEach((p, i) => {
    const capX = opts.template === "steps" ? pad : p.x - (p.capW - p.w) / 2;
    captionBlock(c, opts.template === "compare" ? null : i + 1, list[i].caption, capX, p.capY, p.capW);
    shot(c, list[i].image, p.x, p.y, p.w, p.h);
  });
  if (opts.template === "compare" && placed.length === 2) {
    // An arrow in the gap, pointing from before to after.
    const a = placed[0], b = placed[1];
    const midY = Math.max(a.y, b.y) + Math.min(a.h, b.h) / 2;
    const x0 = pad + (inner - 96 * c.u) / 2 + 18 * c.u;
    const x1 = x0 + 60 * c.u;
    g.strokeStyle = opts.accent;
    g.fillStyle = opts.accent;
    g.lineWidth = 7 * c.u;
    g.lineCap = "round";
    g.beginPath();
    g.moveTo(x0, midY);
    g.lineTo(x1 - 14 * c.u, midY);
    g.stroke();
    g.beginPath();
    g.moveTo(x1 + 4 * c.u, midY);
    g.lineTo(x1 - 20 * c.u, midY - 16 * c.u);
    g.lineTo(x1 - 20 * c.u, midY + 16 * c.u);
    g.closePath();
    g.fill();
  }
  return canvas;
}
