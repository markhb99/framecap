// Pure helpers for transcripts: splitting long sound into pieces the
// speech model can take, and turning results into text.

export type Segment = { start: number; end: number; text: string };

/**
 * Splits samples into pieces of at most `max` seconds (Whisper hears 30 s
 * at a time), cutting at the quietest moment near each piece's end so words
 * aren't chopped in half. Returns [from, to) sample ranges; silent pieces
 * are left out.
 */
export function pieces(audio: Float32Array, rate: number, max = 28, look = 4): [number, number][] {
  const out: [number, number][] = [];
  const win = Math.round(rate * 0.1);
  let a = 0;
  while (a < audio.length) {
    let b = Math.min(audio.length, a + max * rate);
    if (b < audio.length) {
      let best = b;
      let quiet = Infinity;
      for (let w = b - win; w >= b - look * rate && w > a; w -= win) {
        let e = 0;
        for (let i = w; i < w + win; i++) e += audio[i] * audio[i];
        if (e < quiet) {
          quiet = e;
          best = w + Math.round(win / 2);
        }
      }
      b = best;
    }
    let peak = 0;
    for (let i = a; i < b; i += 4) peak = Math.max(peak, Math.abs(audio[i]));
    if (peak > 0.01) out.push([a, b]);
    a = b;
  }
  return out;
}

export function clock(s: number) {
  const t = Math.max(0, Math.floor(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** Whisper's markers for no speech, which aren't worth keeping. */
const NOISE = /^[[(].*[\])]$/;

export function clean(segs: Segment[]): Segment[] {
  return segs.filter((s) => !NOISE.test(s.text.trim()));
}

/** Plain text in paragraphs, or one timed line per segment. */
export function toText(segs: Segment[], times: boolean): string {
  const kept = clean(segs);
  if (times) return kept.map((s) => `[${clock(s.start)}] ${s.text.trim()}`).join("\n");
  const paras: string[] = [];
  let cur = "";
  let last = -Infinity;
  for (const s of kept) {
    // A pause of 2 s or more starts a new paragraph.
    if (cur && s.start - last >= 2) {
      paras.push(cur);
      cur = "";
    }
    cur = cur ? `${cur} ${s.text.trim()}` : s.text.trim();
    last = s.end;
  }
  if (cur) paras.push(cur);
  return paras.join("\n\n");
}
