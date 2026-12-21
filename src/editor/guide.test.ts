import { test } from "node:test";
import assert from "node:assert/strict";
import { fit, wrapText } from "../guide.ts";

test("wrapText breaks at words and keeps long words whole", () => {
  const m = (s: string) => s.length * 10;
  assert.deepEqual(wrapText(m, "Open the settings menu", 100), ["Open the", "settings", "menu"]);
  assert.deepEqual(wrapText(m, "Supercalifragilistic", 50), ["Supercalifragilistic"]);
  assert.deepEqual(wrapText(m, "One\nTwo", 500), ["One", "Two"]);
  assert.deepEqual(wrapText(m, "   ", 500), []);
});

test("fit shrinks to the box but never enlarges", () => {
  assert.deepEqual(fit(2000, 1000, 1000), { w: 1000, h: 500 });
  assert.deepEqual(fit(400, 300, 1000), { w: 400, h: 300 });
  assert.deepEqual(fit(1000, 1000, 800, 400), { w: 400, h: 400 });
});
