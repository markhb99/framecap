import { test } from "node:test";
import assert from "node:assert/strict";
import { toHtml, toTsv, wordsToTable } from "./table.ts";
import type { OcrLine } from "./redact.ts";

/** Words at given x positions on a row at y; 8px per letter, 14px tall. */
function row(y: number, ...cells: [number, string][]): OcrLine {
  const words = cells.flatMap(([x, text]) => {
    let cx = x;
    return text.split(" ").map((t) => {
      const w = { text: t, bbox: { x0: cx, y0: y, x1: cx + t.length * 8, y1: y + 14 } };
      cx += t.length * 8 + 5;
      return w;
    });
  });
  return { words };
}

test("reads rows and columns, keeping multi-word cells together", () => {
  const lines = [
    row(10, [0, "Invoices for March"]),
    row(40, [0, "Customer"], [200, "Amount"], [320, "Status"]),
    row(70, [0, "Jane Doe"], [216, "129.00"], [320, "Paid"]),
    row(100, [0, "Acme Pty Ltd"], [208, "1,450.50"], [320, "Overdue now"]),
    row(130, [0, "Bob"], [320, "Draft"]),
  ];
  const t = wordsToTable(lines);
  assert.deepEqual(t, [
    ["Invoices for March", "", ""],
    ["Customer", "Amount", "Status"],
    ["Jane Doe", "129.00", "Paid"],
    ["Acme Pty Ltd", "1,450.50", "Overdue now"],
    ["Bob", "", "Draft"],
  ]);
  assert.equal(toTsv(t).split("\n")[2], "Jane Doe\t129.00\tPaid");
  assert.ok(toHtml([["a<b", "c"]]).includes("<td>a&lt;b</td>"));
});

test("plain text stays one column", () => {
  assert.deepEqual(wordsToTable([row(0, [0, "just some words"]), row(30, [0, "and more"])]), [["just some words"], ["and more"]]);
  assert.deepEqual(wordsToTable([]), []);
});
