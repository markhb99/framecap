// Turns the words read from a screenshot of a table back into rows and
// columns, ready to paste into Excel, Numbers or Google Sheets.

import type { OcrLine, OcrWord } from "./redact.ts";

interface Cell {
  x0: number;
  x1: number;
  text: string;
}

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Groups words into rows by where they sit vertically. */
function rows(words: OcrWord[]): OcrWord[][] {
  const h = median(words.map((w) => w.bbox.y1 - w.bbox.y0)) || 10;
  const sorted = [...words].sort((a, b) => a.bbox.y0 + a.bbox.y1 - (b.bbox.y0 + b.bbox.y1));
  const out: { mid: number; words: OcrWord[] }[] = [];
  for (const w of sorted) {
    const mid = (w.bbox.y0 + w.bbox.y1) / 2;
    const row = out[out.length - 1];
    if (row && Math.abs(mid - row.mid) < h * 0.55) {
      row.words.push(w);
      row.mid = (row.mid * (row.words.length - 1) + mid) / row.words.length;
    } else out.push({ mid, words: [w] });
  }
  return out.map((r) => r.words.sort((a, b) => a.bbox.x0 - b.bbox.x0));
}

/** Splits a row into cells wherever the gap between words is wide. */
function cells(row: OcrWord[], gap: number): Cell[] {
  const out: Cell[] = [];
  for (const w of row) {
    const last = out[out.length - 1];
    if (last && w.bbox.x0 - last.x1 < gap) {
      last.text += " " + w.text;
      last.x1 = Math.max(last.x1, w.bbox.x1);
    } else out.push({ x0: w.bbox.x0, x1: w.bbox.x1, text: w.text });
  }
  return out;
}

/** The table in the words, as rows of cell text. */
export function wordsToTable(lines: OcrLine[]): string[][] {
  const words = lines.flatMap((l) => l.words).filter((w) => w.text.trim());
  if (!words.length) return [];
  const h = median(words.map((w) => w.bbox.y1 - w.bbox.y0)) || 10;
  // Words in one cell are a space apart; cells are much further apart.
  const gap = h * 1.6;
  const grid = rows(words).map((r) => cells(r, gap));

  // Columns: where cells from the rows that have several line up. A cell
  // that spans the whole table, like a title, doesn't decide the columns.
  const spans: { x0: number; x1: number }[] = [];
  for (const row of grid) {
    if (row.length < 2) continue;
    for (const c of row) spans.push({ x0: c.x0, x1: c.x1 });
  }
  spans.sort((a, b) => a.x0 - b.x0);
  const cols: { x0: number; x1: number }[] = [];
  for (const s of spans) {
    const last = cols[cols.length - 1];
    if (last && s.x0 <= last.x1 + h * 0.3) last.x1 = Math.max(last.x1, s.x1);
    else cols.push({ ...s });
  }
  if (cols.length < 2) return grid.map((r) => [r.map((c) => c.text).join(" ")]);

  return grid.map((row) => {
    const out: string[] = cols.map(() => "");
    for (const c of row) {
      // The column this cell overlaps most, or the nearest one.
      let best = 0;
      let score = -Infinity;
      cols.forEach((col, i) => {
        const overlap = Math.min(c.x1, col.x1) - Math.max(c.x0, col.x0);
        const s = overlap > 0 ? overlap : -Math.min(Math.abs(c.x0 - col.x1), Math.abs(col.x0 - c.x1));
        if (s > score) {
          score = s;
          best = i;
        }
      });
      out[best] = out[best] ? `${out[best]} ${c.text}` : c.text;
    }
    return out;
  });
}

/** Tab-separated text: what spreadsheets paste as cells. */
export function toTsv(table: string[][]): string {
  return table.map((r) => r.map((c) => c.replace(/[\t\n]/g, " ")).join("\t")).join("\n");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** An HTML table: what Excel and Word paste with proper cells. */
export function toHtml(table: string[][]): string {
  const body = table.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
  return `<table>${body}</table>`;
}
