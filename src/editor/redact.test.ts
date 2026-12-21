import { test } from "node:test";
import assert from "node:assert/strict";
import { findSensitive, luhn, type OcrLine } from "./redact.ts";

function line(...texts: string[]): OcrLine {
  let x = 0;
  return {
    words: texts.map((t) => {
      const w = { text: t, bbox: { x0: x, y0: 10, x1: x + t.length * 8, y1: 24 } };
      x += t.length * 8 + 6;
      return w;
    }),
  };
}

test("luhn", () => {
  assert.equal(luhn("4111111111111111"), true);
  assert.equal(luhn("4111111111111112"), false);
});

test("finds emails, cards, phones, IPs and keys", () => {
  const found = findSensitive([
    line("Contact", "jane.doe@example.com", "today"),
    line("Card:", "4111", "1111", "1111", "1111", "exp", "12/29"),
    line("Call", "+61", "412", "345", "678"),
    line("Server", "192.168.10.42", "is", "down"),
    line("token", "sk_live_51Hxxxxxxxxxxxxxxxxxxxx"),
    line("Order", "total", "$129.00", "on", "21/12/2026"),
  ]);
  const kinds = found.map((f) => f.kind);
  assert.deepEqual(kinds, ["email", "card", "phone", "ip", "key"]);
  const card = found[1];
  // The card box covers all four groups but not "Card:" or "exp".
  assert.ok(card.rect.x > 30 && card.rect.w > 4 * 32);
});

test("plain prices and dates are left alone", () => {
  assert.equal(findSensitive([line("Total", "$1,234.56", "due", "2026-12-21")]).length, 0);
});
