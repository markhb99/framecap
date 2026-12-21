// Trimming a video: the trimmed ends and cut-out parts become a list of
// kept segments, which is what FFmpeg joins.

export type Segment = [number, number];

export interface Edits {
  start: number;
  end: number;
  cuts: Segment[];
}

const MIN = 0.05;

/** Joins overlapping or touching ranges, sorted by start. */
export function merge(ranges: Segment[]): Segment[] {
  const sorted = ranges.map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as Segment).sort((x, y) => x[0] - y[0]);
  const out: Segment[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  return out;
}

/** The parts of [start, end] that aren't cut out. */
export function kept(e: Edits): Segment[] {
  const out: Segment[] = [];
  let t = e.start;
  for (const [a, b] of merge(e.cuts)) {
    if (b <= t) continue;
    if (a >= e.end) break;
    if (a - t >= MIN) out.push([t, Math.min(a, e.end)]);
    t = Math.max(t, b);
  }
  if (e.end - t >= MIN) out.push([t, e.end]);
  return out;
}

export const total = (segs: Segment[]) => segs.reduce((s, [a, b]) => s + (b - a), 0);

/** Where playback should be for time t: t itself, the start of the next kept
 * part, or null past the end. */
export function playable(t: number, segs: Segment[]): number | null {
  for (const [a, b] of segs) {
    if (t < a) return a;
    if (t < b - 0.02) return t;
  }
  return null;
}
