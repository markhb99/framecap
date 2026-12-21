import { test } from "node:test";
import assert from "node:assert/strict";
import { barColours, detectObject, fillHole, type Pixels } from "./smart.ts";

function canvas(w: number, h: number, paint: (x: number, y: number) => [number, number, number]): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = paint(x, y);
      data.set([r, g, b, 255], (y * w + x) * 4);
    }
  return { data, width: w, height: h };
}

// A light page with a blue "button" at 40..100 × 30..50 and a gap-separated label.
const page = canvas(200, 120, (x, y) => {
  if (x >= 40 && x < 100 && y >= 30 && y < 50) return [40, 100, 230];
  if (y >= 80 && y < 90 && ((x >= 20 && x < 30) || (x >= 33 && x < 45))) return [20, 20, 20];
  return [246, 247, 249];
});

test("detects a button under a click", () => {
  const r = detectObject(page, 70, 40)!;
  assert.ok(r);
  assert.ok(Math.abs(r.x - 38) <= 1 && Math.abs(r.y - 28) <= 1, JSON.stringify(r));
  assert.ok(Math.abs(r.w - 64) <= 2 && Math.abs(r.h - 24) <= 2, JSON.stringify(r));
});

test("joins letters a few pixels apart into one word", () => {
  const r = detectObject(page, 25, 85)!;
  assert.ok(r.x <= 20 && r.x + r.w >= 45, JSON.stringify(r));
});

test("clicking empty page finds nothing", () => {
  assert.equal(detectObject(page, 170, 110), null);
});

test("fills a hole with the surrounding background", () => {
  const { data } = fillHole(page, { x: 38, y: 28, w: 64, h: 24 });
  for (let i = 0; i < data.length; i += 4) {
    assert.ok(Math.abs(data[i] - 246) <= 1 && Math.abs(data[i + 2] - 249) <= 1);
  }
});

test("bar colours sit between text and background", () => {
  const { bg, bar } = barColours(page, { x: 20, y: 80, w: 25, h: 10 });
  assert.equal(bg, "#f6f7f9");
  const v = parseInt(bar.slice(1, 3), 16);
  assert.ok(v > 20 && v < 246);
});
