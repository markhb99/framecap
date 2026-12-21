import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDescription } from "../describe.ts";

// Monday 21 December 2026, 3 pm local time.
const now = new Date(2026, 11, 21, 15, 0, 0);
const day = (y: number, m: number, d: number) => new Date(y, m, d).getTime();

test("invoice from last week", () => {
  const p = parseDescription("invoice from last week", now);
  assert.deepEqual(p.words, [["invoice", "bill", "receipt", "statement"]]);
  assert.equal(p.from, day(2026, 11, 14));
  assert.equal(p.to, day(2026, 11, 21));
  assert.deepEqual(p.understood, ["last week"]);
});

test("kinds, weekdays and months", () => {
  const v = parseDescription("slack videos on friday", now);
  assert.equal(v.video, true);
  assert.equal(v.from, day(2026, 11, 18));
  assert.deepEqual(v.words, [["slack"]]);
  const m = parseDescription("edited screenshots in march", now);
  assert.equal(m.edited, true);
  assert.equal(m.video, false);
  assert.equal(m.from, day(2026, 2, 1));
  assert.equal(m.to, day(2026, 3, 1));
  assert.equal(parseDescription("may I see errors", now).from, undefined);
  const y = parseDescription("error yesterday", now);
  assert.equal(y.from, day(2026, 11, 20));
  assert.deepEqual(y.words[0].slice(0, 2), ["error", "failed"]);
});

test("ranges and plain text", () => {
  const p = parseDescription("dashboard in the last 3 days", now);
  assert.equal(p.from, now.getTime() - 3 * 86_400_000);
  assert.deepEqual(p.words[0][0], "dashboard");
  const plain = parseDescription("Order #42 total", now);
  assert.deepEqual(plain.words.map((w) => w[0]), ["order", "42", "total"]);
  assert.equal(plain.from, undefined);
});

import { route, translatable } from "../translate.ts";

test("translation routes go through English when needed", () => {
  assert.deepEqual(route("de", "en"), ["Xenova/opus-mt-de-en"]);
  assert.deepEqual(route("en", "fr"), ["Xenova/opus-mt-en-fr"]);
  assert.deepEqual(route("de", "fr"), ["Xenova/opus-mt-de-en", "Xenova/opus-mt-en-fr"]);
  assert.deepEqual(route("en", "ko"), []);
  assert.equal(translatable("1,234.00 $"), false);
  assert.equal(translatable("Rechnung"), true);
});
