// The editor's document: a list of shapes drawn over the original capture,
// plus an optional crop. Everything is in image pixels, so the original is
// never changed and every edit stays re-editable.

export type Tool =
  | "select"
  | "arrow"
  | "line"
  | "rect"
  | "ellipse"
  | "highlight"
  | "blur"
  | "text"
  | "step"
  | "crop";

export type ShapeKind = Exclude<Tool, "select" | "crop">;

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
}

export const emptyDoc = (): Doc => ({ version: 1, shapes: [], crop: null });

export function isEmpty(doc: Doc): boolean {
  return doc.shapes.length === 0 && doc.crop === null;
}

export function parseDoc(json: string | null | undefined): Doc {
  if (!json) return emptyDoc();
  try {
    const d = JSON.parse(json);
    if (d && d.version === 1 && Array.isArray(d.shapes)) {
      return { version: 1, shapes: d.shapes, crop: d.crop ?? null };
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

export function bounds(s: Shape): Rect {
  switch (s.kind) {
    case "text":
      return textBounds(s);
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
  return { ...s, x1: s.x1 + dx, y1: s.y1 + dy, x2: s.x2 + dx, y2: s.y2 + dy };
}

/** Drops shapes too small to see, such as a click with the box tool. */
export function isMeaningful(s: Shape): boolean {
  if (s.kind === "text") return (s.text ?? "").trim().length > 0;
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
