// Smart Redact: finds private details in the text read from a capture, and
// returns the boxes to hide. Everything runs on this computer.

export interface OcrWord {
  text: string;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}
export interface OcrLine {
  words: OcrWord[];
}
export type FindingKind = "email" | "phone" | "card" | "ip" | "key" | "iban" | "face";
export interface Finding {
  kind: FindingKind;
  text: string;
  rect: { x: number; y: number; w: number; h: number };
}

export const KIND_LABELS: Record<FindingKind, string> = {
  email: "Email addresses",
  phone: "Phone numbers",
  card: "Card numbers",
  ip: "IP addresses",
  key: "Passwords, keys and tokens",
  iban: "Bank account numbers",
  face: "Faces",
};

export function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return digits.length >= 12 && sum % 10 === 0;
}

const PATTERNS: { kind: FindingKind; re: RegExp; check?: (m: string) => boolean }[] = [
  { kind: "email", re: /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi },
  { kind: "card", re: /\b(?:\d[ -]?){12,18}\d\b/g, check: (m) => luhn(m.replace(/\D/g, "")) },
  { kind: "iban", re: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,3})?\b/g },
  { kind: "ip", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g },
  {
    kind: "key",
    re: /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abprs]|AKIA|AIza|eyJ)[A-Za-z0-9_\-.]{12,}|\b(?=[A-Za-z0-9_\-]{28,}\b)(?=[A-Za-z0-9_\-]*\d)(?=[A-Za-z0-9_\-]*[A-Za-z])[A-Za-z0-9_\-]{28,}\b/g,
  },
  {
    kind: "phone",
    re: /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,4}\)[\s.-]?)?\d{2,4}(?:[\s.-]?\d{2,4}){2,4}/g,
    check: (m) => {
      const n = m.replace(/\D/g, "").length;
      const dateLike = /^\d{4}[-./]\d{1,2}[-./]\d{1,2}$|^\d{1,2}[-./]\d{1,2}[-./]\d{2,4}$/.test(m.trim());
      return n >= 8 && n <= 15 && !dateLike;
    },
  },
];

/** Finds private details line by line and maps them back to word boxes. */
export function findSensitive(lines: OcrLine[], pad = 3): Finding[] {
  const out: Finding[] = [];
  for (const line of lines) {
    const words = line.words.filter((w) => w.text.trim());
    if (!words.length) continue;
    // Join the words, remembering where each one starts and ends.
    let text = "";
    const spans: [number, number][] = [];
    for (const w of words) {
      if (text) text += " ";
      spans.push([text.length, text.length + w.text.length]);
      text += w.text;
    }
    const taken: [number, number][] = [];
    for (const p of PATTERNS) {
      for (const m of text.matchAll(p.re)) {
        const start = m.index ?? 0;
        const end = start + m[0].length;
        if (p.check && !p.check(m[0])) continue;
        if (taken.some(([a, b]) => start < b && end > a)) continue; // an earlier kind already covers it
        taken.push([start, end]);
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        words.forEach((w, i) => {
          const [a, b] = spans[i];
          if (a < end && b > start) {
            x0 = Math.min(x0, w.bbox.x0);
            y0 = Math.min(y0, w.bbox.y0);
            x1 = Math.max(x1, w.bbox.x1);
            y1 = Math.max(y1, w.bbox.y1);
          }
        });
        if (!isFinite(x0)) continue;
        out.push({
          kind: p.kind,
          text: m[0],
          rect: { x: x0 - pad, y: y0 - pad, w: x1 - x0 + pad * 2, h: y1 - y0 + pad * 2 },
        });
      }
    }
  }
  return out;
}
