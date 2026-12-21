import { test } from "node:test";
import assert from "node:assert/strict";
import { kept, merge, playable, total } from "../videoModel.ts";

test("merge joins overlapping cuts", () => {
  assert.deepEqual(merge([[5, 6], [1, 2], [1.5, 3]]), [[1, 3], [5, 6]]);
});

test("kept removes cuts and trimmed ends", () => {
  assert.deepEqual(kept({ start: 0, end: 10, cuts: [] }), [[0, 10]]);
  assert.deepEqual(kept({ start: 1, end: 9, cuts: [[3, 4], [6, 7]] }), [[1, 3], [4, 6], [7, 9]]);
  assert.deepEqual(kept({ start: 2, end: 8, cuts: [[0, 3], [7, 12]] }), [[3, 7]]);
  assert.deepEqual(kept({ start: 0, end: 5, cuts: [[0, 5]] }), []);
  assert.equal(total(kept({ start: 1, end: 9, cuts: [[3, 4]] })), 7);
});

test("playable skips cut parts", () => {
  const segs = kept({ start: 1, end: 9, cuts: [[3, 4]] });
  assert.equal(playable(0, segs), 1);
  assert.equal(playable(2, segs), 2);
  assert.equal(playable(3.5, segs), 4);
  assert.equal(playable(9.5, segs), null);
});
