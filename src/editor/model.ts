// The editor's document: a list of shapes drawn over the original capture,
// plus an optional crop. Everything is in image pixels, so the original is
// never changed and every edit stays re-editable.

export type Tool =
  | "select"
  | "arrow"
  | "line"
  | "pen"
  | "rect"
  | "ellipse"
  | "highlight"
  | "blur"
  | "text"
  | "callout"
  | "step"
  | "spotlight"
  | "magnify"
  | "move"
  | "stamp"
  | "crop";

/** "bar" is made by Simplify and "label" by Translate, not drawn with a tool. */
export type ShapeKind = Exclude<Tool, "select" | "crop"> | "bar" | "label";

export interface Shape {
  id: string;
  kind: ShapeKind;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  color: string;
  width: number;
  text?: string;
  fontSize?: number;
  n?: number;
  /** Freehand points as [x, y, x, y, …]. */
  points?: number[];
  /** Boxes and ellipses: fill with a translucent version of the colour. */
  fill?: boolean;
  /** Soft drop shadow under the mark. */
  shadow?: boolean;
  dashed?: boolean;
  /** 0–1. */
  opacity?: number;
  /** Arrows: a head on both ends. */
  doubleHead?: boolean;
  /** Blur: how private areas are hidden. */
  blurMode?: BlurMode;
  /** Magnifier zoom factor. */
  zoom?: number;
  /** Smart Move: where the piece was cut from; x1…y2 is where it sits now. */
  src?: Rect;
  /** Simplify bars: the background colour they cover the text with. */
  bg?: string;
  /** Stamps: a built-in stamp's id, or an image as a data URL. */
  stamp?: string;
  image?: string;
}

export type BlurMode = "pixelate" | "blur" | "redact";

/** Presentation around the exported image. */
export interface Frame {
  padding: number;
  background: string;
  radius: number;
  shadow: boolean;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Doc {
  version: 1;
  shapes: Shape[];
  crop: Rect | null;
  frame?: Frame | null;
}

export const emptyDoc = (): Doc => ({ version: 1, shapes: [], crop: null, frame: null });

export function isEmpty(doc: Doc): boolean {
  return doc.shapes.length === 0 && doc.crop === null && !doc.frame;
}

export function parseDoc(json: string | null | undefined): Doc {
  if (!json) return emptyDoc();
  try {
    const d = JSON.parse(json);
    if (d && d.version === 1 && Array.isArray(d.shapes)) {
      return { version: 1, shapes: d.shapes, crop: d.crop ?? null, frame: d.frame ?? null };
    }
  } catch {
    /* fall through */
  }
  return emptyDoc();
}

let counter = 0;
export const newId = () => `s${Date.now().toString(36)}${(counter++).toString(36)}`;

/** Normalises a rectangle so width and height are positive. */
export function normRect(x1: number, y1: number, x2: number, y2: number): Rect {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  };
}

/** Radius of a step marker for a given stroke width. */
export const stepRadius = (s: Pick<Shape, "width">) => Math.max(14, s.width * 4);

/** The text box size is measured at render time; this estimate is for hit-testing. */
export function textBounds(s: Shape): Rect {
  const size = s.fontSize ?? 28;
  const lines = (s.text ?? "").split("\n");
  const longest = Math.max(1, ...lines.map((l) => l.length));
  return { x: s.x1, y: s.y1, w: longest * size * 0.6 + 16, h: lines.length * size * 1.25 + 12 };
}

/** The callout's speech box (its tail points at x2, y2). */
export function calloutBox(s: Shape): Rect {
  const t = textBounds(s);
  return { x: s.x1, y: s.y1, w: Math.max(t.w + 12, 80), h: t.h + 8 };
}

export function pointsBounds(pts: number[]): Rect {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let i = 0; i + 1 < pts.length; i += 2) {
    x0 = Math.min(x0, pts[i]);
    x1 = Math.max(x1, pts[i]);
    y0 = Math.min(y0, pts[i + 1]);
    y1 = Math.max(y1, pts[i + 1]);
  }
  return isFinite(x0) ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : { x: 0, y: 0, w: 0, h: 0 };
}

/** The magnifier lens: a circle filling the dragged box. */
export function lensCircle(s: Shape) {
  const r = normRect(s.x1, s.y1, s.x2, s.y2);
  return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, r: Math.max(4, Math.min(r.w, r.h) / 2) };
}

export function bounds(s: Shape): Rect {
  switch (s.kind) {
    case "text":
      return textBounds(s);
    case "callout": {
      const b = calloutBox(s);
      const x0 = Math.min(b.x, s.x2), y0 = Math.min(b.y, s.y2);
      return { x: x0, y: y0, w: Math.max(b.x + b.w, s.x2) - x0, h: Math.max(b.y + b.h, s.y2) - y0 };
    }
    case "pen":
      return pointsBounds(s.points ?? []);
    case "magnify": {
      const c = lensCircle(s);
      return { x: c.cx - c.r, y: c.cy - c.r, w: c.r * 2, h: c.r * 2 };
    }
    case "step": {
      const r = stepRadius(s);
      return { x: s.x1 - r, y: s.y1 - r, w: r * 2, h: r * 2 };
    }
    default:
      return normRect(s.x1, s.y1, s.x2, s.y2);
  }
}

function distToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Does point (px, py) touch the shape? `tol` is the grab tolerance in image pixels. */
export function hitTest(s: Shape, px: number, py: number, tol: number): boolean {
  switch (s.kind) {
    case "arrow":
    case "line":
      return distToSegment(px, py, s.x1, s.y1, s.x2, s.y2) <= tol + s.width / 2;
    case "rect": {
      // Hollow box: grab near the edge only, so you can click shapes inside it.
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      const inOuter =
        px >= r.x - tol && px <= r.x + r.w + tol && py >= r.y - tol && py <= r.y + r.h + tol;
      const inner = tol + s.width;
      const inInner =
        px > r.x + inner && px < r.x + r.w - inner && py > r.y + inner && py < r.y + r.h - inner;
      return inOuter && !inInner;
    }
    case "ellipse": {
      const r = normRect(s.x1, s.y1, s.x2, s.y2);
      const rx = r.w / 2;
      const ry = r.h / 2;
      if (rx < 1 || ry < 1) return false;
      const cx = r.x + rx;
      const cy = r.y + ry;
      const d = Math.hypot((px - cx) / rx, (py - cy) / ry);
      const band = (tol + s.width) / Math.min(rx, ry);
      return Math.abs(d - 1) <= band;
    }
    case "step": {
      return Math.hypot(px - s.x1, py - s.y1) <= stepRadius(s) + tol;
    }
    case "pen": {
      const p = s.points ?? [];
      for (let i = 0; i + 3 < p.length; i += 2) {
        if (distToSegment(px, py, p[i], p[i + 1], p[i + 2], p[i + 3]) <= tol + s.width / 2) return true;
      }
      return false;
    }
    case "magnify": {
      const c = lensCircle(s);
      return Math.hypot(px - c.cx, py - c.cy) <= c.r + tol;
    }
    case "spotlight": {
      // Like a box: grab by the edge so clicks inside reach other marks.
      return hitTest({ ...s, kind: "rect", width: 2 }, px, py, tol + 2);
    }
    case "callout": {
      const b = calloutBox(s);
      const inBox = px >= b.x - tol && px <= b.x + b.w + tol && py >= b.y - tol && py <= b.y + b.h + tol;
      return inBox || Math.hypot(px - s.x2, py - s.y2) <= tol + 6;
    }
    default: {
      const r = bounds(s);
      return px >= r.x - tol && px <= r.x + r.w + tol && py >= r.y - tol && py <= r.y + r.h + tol;
    }
  }
}

/** Front-most shape under the point, or null. */
export function shapeAt(shapes: Shape[], px: number, py: number, tol: number): Shape | null {
  for (let i = shapes.length - 1; i >= 0; i--) {
    if (hitTest(shapes[i], px, py, tol)) return shapes[i];
  }
  return null;
}

export function nextStepNumber(shapes: Shape[]): number {
  return shapes.reduce((m, s) => (s.kind === "step" ? Math.max(m, s.n ?? 0) : m), 0) + 1;
}

/** Re-numbers step markers 1, 2, 3… in the order they were added. */
export function renumberSteps(shapes: Shape[]): Shape[] {
  let n = 0;
  return shapes.map((s) => (s.kind === "step" ? { ...s, n: ++n } : s));
}

export function moveShape(s: Shape, dx: number, dy: number): Shape {
  const moved = { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
  if (s.points) moved.points = s.points.map((v, i) => v + (i % 2 === 0 ? dx : dy));
  return moved;
}

/** A copy offset a little, for duplicate and paste. */
export function duplicateShape(s: Shape, offset: number): Shape {
  return { ...moveShape(s, offset, offset), id: newId() };
}

/** Drops shapes too small to see, such as a click with the box tool. */
export function isMeaningful(s: Shape): boolean {
  if (s.kind === "text" || s.kind === "callout") return (s.text ?? "").trim().length > 0;
  if (s.kind === "pen") return (s.points?.length ?? 0) >= 4 && Math.max(pointsBounds(s.points!).w, pointsBounds(s.points!).h) >= 3;
  if (s.kind === "step") return true;
  return Math.hypot(s.x2 - s.x1, s.y2 - s.y1) >= 4;
}

/** Undo/redo over whole-document snapshots. */
export class History {
  private past: string[] = [];
  private future: string[] = [];
  private current: string;
  constructor(initial: string) {
    this.current = initial;
  }

  push(doc: Doc) {
    const next = JSON.stringify(doc);
    if (next === this.current) return;
    this.past.push(this.current);
    if (this.past.length > 200) this.past.shift();
    this.current = next;
    this.future = [];
  }
  undo(): Doc | null {
    const prev = this.past.pop();
    if (prev === undefined) return null;
    this.future.push(this.current);
    this.current = prev;
    return JSON.parse(prev);
  }
  redo(): Doc | null {
    const next = this.future.pop();
    if (next === undefined) return null;
    this.past.push(this.current);
    this.current = next;
    return JSON.parse(next);
  }
  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }
}
