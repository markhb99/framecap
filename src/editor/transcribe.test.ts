import { test } from "node:test";
import assert from "node:assert/strict";
import { pieces, toText } from "../transcribeModel.ts";

test("long sound is split at quiet moments, silence skipped", () => {
  const rate = 100;
  const audio = new Float32Array(rate * 70).map((_, i) => 0.5 * Math.sin(i));
  // A quiet gap at 26-27 s, and silence from 60 s.
  audio.fill(0, 26 * rate, 27 * rate);
  audio.fill(0, 60 * rate);
  const p = pieces(audio, rate);
  assert.ok(p[0][1] >= 26 * rate && p[0][1] <= 27 * rate, `cut at ${p[0][1]}`);
  for (const [a, b] of p) assert.ok(b - a <= 28 * rate);
  assert.ok(p.every(([a]) => a < 60 * rate), "silent tail left out");
  assert.equal(p[p.length - 1][1] <= 70 * rate, true);
});

test("transcript text with and without times", () => {
  const segs = [
    { start: 0, end: 2, text: " Hello there." },
    { start: 2.2, end: 4, text: " This is Framecap." },
    { start: 7, end: 9, text: "[BLANK_AUDIO]" },
    { start: 65, end: 67, text: " New part." },
  ];
  assert.equal(toText(segs, false), "Hello there. This is Framecap.\n\nNew part.");
  assert.equal(toText(segs, true), "[0:00] Hello there.\n[0:02] This is Framecap.\n[1:05] New part.");
});
