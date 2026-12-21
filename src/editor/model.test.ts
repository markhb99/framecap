import { test } from "node:test";
import assert from "node:assert/strict";
import {
  History,
  emptyDoc,
  hitTest,
  isMeaningful,
  nextStepNumber,
  parseDoc,
  renumberSteps,
  shapeAt,
  type Shape,
} from "./model.ts";

const base = { color: "#f00", width: 4 };
const rect: Shape = { id: "r", kind: "rect", x1: 10, y1: 10, x2: 110, y2: 60, ...base };
const arrow: Shape = { id: "a", kind: "arrow", x1: 0, y1: 0, x2: 100, y2: 100, ...base };
const step = (id: string, n: number): Shape => ({ id, kind: "step", x1: 50, y1: 50, x2: 50, y2: 50, n, ...base });

test("hollow boxes are grabbed by the edge only", () => {
  assert.equal(hitTest(rect, 10, 30, 4), true);
  assert.equal(hitTest(rect, 60, 35, 4), false);
  assert.equal(hitTest(rect, 200, 200, 4), false);
});

test("arrows are grabbed near the line", () => {
  assert.equal(hitTest(arrow, 50, 52, 4), true);
  assert.equal(hitTest(arrow, 50, 80, 4), false);
});

test("front-most shape wins", () => {
  const s = step("s", 1);
  assert.equal(shapeAt([arrow, s], 50, 50, 4)?.id, "s");
  assert.equal(shapeAt([s, arrow], 50, 50, 4)?.id, "a");
});

test("step numbers continue and renumber", () => {
  assert.equal(nextStepNumber([]), 1);
  assert.equal(nextStepNumber([step("a", 1), step("b", 4)]), 5);
  assert.deepEqual(renumberSteps([step("a", 3), rect, step("b", 7)]).filter((s) => s.kind === "step").map((s) => s.n), [1, 2]);
});

test("clicks without a drag do not leave tiny shapes", () => {
  assert.equal(isMeaningful({ ...rect, x2: 11, y2: 11 }), false);
  assert.equal(isMeaningful({ ...rect, kind: "text", text: "  " }), false);
  assert.equal(isMeaningful(rect), true);
});

test("undo and redo restore snapshots", () => {
  const h = new History(JSON.stringify(emptyDoc()));
  const d1 = { ...emptyDoc(), shapes: [rect] };
  const d2 = { ...emptyDoc(), shapes: [rect, arrow] };
  h.push(d1);
  h.push(d2);
  h.push(d2);
  assert.equal(h.undo()?.shapes.length, 1);
  assert.equal(h.undo()?.shapes.length, 0);
  assert.equal(h.undo(), null);
  assert.equal(h.redo()?.shapes.length, 1);
});

test("bad saved data falls back to an empty document", () => {
  assert.deepEqual(parseDoc("{oops"), emptyDoc());
  assert.deepEqual(parseDoc(null), emptyDoc());
  assert.equal(parseDoc(JSON.stringify({ version: 1, shapes: [rect], crop: null })).shapes.length, 1);
});
