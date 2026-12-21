// Image smarts for Smart Move and Simplify: finding an object under a click,
// filling the hole it leaves, and picking colours for simplified text.
// Pure functions over RGBA pixels, so they're easy to test.

import type { Rect } from "./model.ts";

export interface Pixels {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

type RGB = [number, number, number];

const at = (p: Pixels, x: number, y: number): RGB => {
  const i = (y * p.width + x) * 4;
  return [p.data[i], p.data[i + 1], p.data[i + 2]];
};
const dist = (a: RGB, b: RGB) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
const clampRect = (p: Pixels, r: Rect): Rect => {
  const x = Math.max(0, Math.floor(r.x));
  const y = Math.max(0, Math.floor(r.y));
  const x2 = Math.min(p.width, Math.ceil(r.x + r.w));
  const y2 = Math.min(p.height, Math.ceil(r.y + r.h));
  return { x, y, w: Math.max(0, x2 - x), h: Math.max(0, y2 - y) };
};

/** The most common colour (to 4 bits a channel) among the given pixels. */
function modeColour(pixels: RGB[]): RGB {
  const counts = new Map<number, { n: number; sum: RGB }>();
  let best: { n: number; sum: RGB } | null = null;
  for (const c of pixels) {
    const key = ((c[0] >> 4) << 8) | ((c[1] >> 4) << 4) | (c[2] >> 4);
    const e = counts.get(key) ?? { n: 0, sum: [0, 0, 0] as RGB };
    e.n++;
    e.sum[0] += c[0];
    e.sum[1] += c[1];
    e.sum[2] += c[2];
    counts.set(key, e);
    if (!best || e.n > best.n) best = e;
  }
  if (!best) return [255, 255, 255];
  return [Math.round(best.sum[0] / best.n), Math.round(best.sum[1] / best.n), Math.round(best.sum[2] / best.n)];
}

/** The pixels in a one-pixel ring just outside `r`. */
function ring(p: Pixels, r: Rect, gap = 1): RGB[] {
  const out: RGB[] = [];
  const x0 = Math.max(0, r.x - gap), y0 = Math.max(0, r.y - gap);
  const x1 = Math.min(p.width - 1, r.x + r.w - 1 + gap), y1 = Math.min(p.height - 1, r.y + r.h - 1 + gap);
  for (let x = x0; x <= x1; x++) {
    out.push(at(p, x, y0), at(p, x, y1));
  }
  for (let y = y0 + 1; y < y1; y++) {
    out.push(at(p, x0, y), at(p, x1, y));
  }
  return out;
}

/**
 * Fills `r` as if what was there had been lifted off: each pixel blends the
 * colours on the surrounding edges, weighted by how close each edge is.
 * Works well on the flat and gradient backgrounds of most interfaces.
 */
export function fillHole(p: Pixels, rect: Rect): { data: Uint8ClampedArray<ArrayBuffer>; rect: Rect } {
  const r = clampRect(p, rect);
  const out = new Uint8ClampedArray(r.w * r.h * 4);
  if (!r.w || !r.h) return { data: out, rect: r };
  const left = Math.max(0, r.x - 1), right = Math.min(p.width - 1, r.x + r.w);
  const top = Math.max(0, r.y - 1), bottom = Math.min(p.height - 1, r.y + r.h);
  // Edge pixels that belong to something else (a border line, nearby text)
  // would smear across the hole; use the surrounding background for those.
  const bg = modeColour(ring(p, r, 1));
  const edge = (x: number, y: number): RGB => {
    const c = at(p, x, y);
    return dist(c, bg) > 60 ? bg : c;
  };
  for (let j = 0; j < r.h; j++) {
    const y = r.y + j;
    const L = edge(left, y), R = edge(right, y);
    for (let i = 0; i < r.w; i++) {
      const x = r.x + i;
      const T = edge(x, top), B = edge(x, bottom);
      const dl = i + 1, dr = r.w - i, dt = j + 1, db = r.h - j;
      const wl = 1 / dl, wr = 1 / dr, wt = 1 / dt, wb = 1 / db;
      const sum = wl + wr + wt + wb;
      const o = (j * r.w + i) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (L[c] * wl + R[c] * wr + T[c] * wt + B[c] * wb) / sum;
      out[o + 3] = 255;
    }
  }
  return { data: out, rect: r };
}

/**
 * The bounds of the thing under (x, y): pixels that stand out from the local
 * background, joined across small gaps so a word or a button comes out whole.
 */
export function detectObject(p: Pixels, x: number, y: number, maxW = 700, maxH = 400): Rect | null {
  x = Math.round(x);
  y = Math.round(y);
  if (x < 0 || y < 0 || x >= p.width || y >= p.height) return null;
  const win = clampRect(p, { x: x - maxW / 2, y: y - maxH / 2, w: maxW, h: maxH });
  // The colour right around the click tells us what was clicked on.
  const near: RGB[] = [];
  for (let yy = Math.max(0, y - 20); yy <= Math.min(p.height - 1, y + 20); yy += 2)
    for (let xx = Math.max(0, x - 20); xx <= Math.min(p.width - 1, x + 20); xx += 2) near.push(at(p, xx, yy));
  const local = modeColour(near);

  // Clicked on a filled shape, such as a button: take the whole shape, if it
  // is enclosed (doesn't run off into the page).
  if (dist(at(p, x, y), local) <= 36) {
    const shape = floodBounds(p, win, x, y, (c) => dist(c, local) <= 30);
    if (shape && !shape.edge && shape.w >= 8 && shape.h >= 8 && shape.w * shape.h < win.w * win.h * 0.4) {
      return clampRect(p, { x: shape.x - 1, y: shape.y - 1, w: shape.w + 2, h: shape.h + 2 });
    }
  }
  const bg = local;
  const fg = new Uint8Array(win.w * win.h);
  for (let j = 0; j < win.h; j++)
    for (let i = 0; i < win.w; i++) fg[j * win.w + i] = dist(at(p, win.x + i, win.y + j), bg) > 36 ? 1 : 0;
  // Join letters and icon parts that are a few pixels apart, more across
  // than down so separate lines of text stay separate.
  const GAP = 5;
  const GAPY = 2;
  const grown = new Uint8Array(win.w * win.h);
  for (let j = 0; j < win.h; j++)
    for (let i = 0; i < win.w; i++) {
      if (!fg[j * win.w + i]) continue;
      for (let dj = -GAPY; dj <= GAPY; dj++)
        for (let di = -GAP; di <= GAP; di++) {
          const a = i + di, b = j + dj;
          if (a >= 0 && b >= 0 && a < win.w && b < win.h) grown[b * win.w + a] = 1;
        }
    }
  let sx = x - win.x, sy = y - win.y;
  if (!grown[sy * win.w + sx]) {
    // Clicked just beside it: take the nearest thing within a few pixels.
    let found = false;
    for (let r = 1; r <= 10 && !found; r++)
      for (let dj = -r; dj <= r && !found; dj++)
        for (let di = -r; di <= r && !found; di++) {
          const a = sx + di, b = sy + dj;
          if (a >= 0 && b >= 0 && a < win.w && b < win.h && grown[b * win.w + a]) {
            sx = a;
            sy = b;
            found = true;
          }
        }
    if (!found) return null;
  }
  // Flood fill the joined region and take its bounds.
  let minX = sx, maxX = sx, minY = sy, maxY = sy;
  const stack = [sy * win.w + sx];
  grown[stack[0]] = 2;
  while (stack.length) {
    const k = stack.pop()!;
    const i = k % win.w, j = (k - i) / win.w;
    if (i < minX) minX = i;
    if (i > maxX) maxX = i;
    if (j < minY) minY = j;
    if (j > maxY) maxY = j;
    for (const n of [k - 1, k + 1, k - win.w, k + win.w]) {
      if (n < 0 || n >= grown.length) continue;
      if ((n === k - 1 && i === 0) || (n === k + 1 && i === win.w - 1)) continue;
      if (grown[n] === 1) {
        grown[n] = 2;
        stack.push(n);
      }
    }
  }
  // The growth added GAP on every side; take back all but a small margin.
  const px = GAP - 2, py = 0;
  const r = clampRect(p, { x: win.x + minX + px, y: win.y + minY + py, w: maxX - minX + 1 - px * 2, h: maxY - minY + 1 - py * 2 });
  // Filling the whole search area means it ran into the page itself; give up.
  if (r.w < 3 || r.h < 3 || r.w >= win.w - 2 * GAP || r.h >= win.h - 2 * GAPY) return null;
  return r;
}

/** Bounds of the connected pixels from (x, y) that pass `same`, within `win`. */
function floodBounds(p: Pixels, win: Rect, x: number, y: number, same: (c: RGB) => boolean) {
  const seen = new Uint8Array(win.w * win.h);
  const start = (y - win.y) * win.w + (x - win.x);
  const stack = [start];
  seen[start] = 1;
  let minX = x, maxX = x, minY = y, maxY = y, edge = false, count = 0;
  while (stack.length) {
    const k = stack.pop()!;
    const i = k % win.w, j = (k - i) / win.w;
    const ax = win.x + i, ay = win.y + j;
    count++;
    if (ax < minX) minX = ax;
    if (ax > maxX) maxX = ax;
    if (ay < minY) minY = ay;
    if (ay > maxY) maxY = ay;
    if (i === 0 || j === 0 || i === win.w - 1 || j === win.h - 1) edge = true;
    const next = [i > 0 ? k - 1 : -1, i < win.w - 1 ? k + 1 : -1, j > 0 ? k - win.w : -1, j < win.h - 1 ? k + win.w : -1];
    for (const n of next) {
      if (n < 0 || seen[n]) continue;
      const ni = n % win.w, nj = (n - ni) / win.w;
      if (!same(at(p, win.x + ni, win.y + nj))) continue;
      seen[n] = 1;
      stack.push(n);
    }
  }
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, edge, count };
}

const hex = (c: RGB) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("");

/** Colours for replacing a word with a bar: its background, and a soft tone of its text. */
export function barColours(p: Pixels, rect: Rect): { bg: string; bar: string } {
  const r = clampRect(p, rect);
  if (!r.w || !r.h) return { bg: "#ffffff", bar: "#c8ccd4" };
  const bg = modeColour(ring(p, r, 1));
  let ink = bg;
  let far = -1;
  for (let y = r.y; y < r.y + r.h; y++)
    for (let x = r.x; x < r.x + r.w; x++) {
      const c = at(p, x, y);
      const d = dist(c, bg);
      if (d > far) {
        far = d;
        ink = c;
      }
    }
  const mix = (t: number): RGB => [0, 1, 2].map((i) => ink[i] * t + bg[i] * (1 - t)) as RGB;
  return { bg: hex(bg), bar: hex(mix(0.42)) };
}

/** The background behind some text and the colour of the text itself. */
export function textColours(p: Pixels, rect: Rect): { bg: string; ink: string } {
  const r = clampRect(p, rect);
  if (!r.w || !r.h) return { bg: "#ffffff", ink: "#111111" };
  const bg = modeColour(ring(p, r, 1));
  let ink = bg;
  let far = -1;
  for (let y = r.y; y < r.y + r.h; y++)
    for (let x = r.x; x < r.x + r.w; x++) {
      const c = at(p, x, y);
      const d = dist(c, bg);
      if (d > far) {
        far = d;
        ink = c;
      }
    }
  // Faint text on a busy background: fall back to plain black or white.
  if (far < 60) ink = (bg[0] * 299 + bg[1] * 587 + bg[2] * 114) / 1000 > 140 ? [17, 17, 17] : [250, 250, 250];
  return { bg: hex(bg), ink: hex(ink) };
}
