// Translate the text in a screenshot and put the translation where the
// original words were. Reading (OCR) and translating both run on this
// computer; the language data and models download once per language.
import { createWorker, type Worker as OcrWorker } from "tesseract.js";
import type { OcrLine } from "./editor/redact.ts";

export interface Language {
  code: string;
  name: string;
  /** Tesseract's name for the language's OCR data. */
  ocr: string;
  /** Translation models to and from English. */
  toEn: string;
  fromEn?: string;
}

export const LANGUAGES: Language[] = [
  { code: "en", name: "English", ocr: "eng", toEn: "" },
  { code: "zh", name: "Chinese", ocr: "chi_sim", toEn: "Xenova/opus-mt-zh-en", fromEn: "Xenova/opus-mt-en-zh" },
  { code: "nl", name: "Dutch", ocr: "nld", toEn: "Xenova/opus-mt-nl-en", fromEn: "Xenova/opus-mt-en-nl" },
  { code: "fr", name: "French", ocr: "fra", toEn: "Xenova/opus-mt-fr-en", fromEn: "Xenova/opus-mt-en-fr" },
  { code: "de", name: "German", ocr: "deu", toEn: "Xenova/opus-mt-de-en", fromEn: "Xenova/opus-mt-en-de" },
  { code: "hi", name: "Hindi", ocr: "hin", toEn: "Xenova/opus-mt-hi-en", fromEn: "Xenova/opus-mt-en-hi" },
  { code: "it", name: "Italian", ocr: "ita", toEn: "Xenova/opus-mt-it-en", fromEn: "Xenova/opus-mt-en-it" },
  { code: "ja", name: "Japanese", ocr: "jpn", toEn: "Xenova/opus-mt-ja-en", fromEn: "Xenova/opus-mt-en-jap" },
  { code: "ko", name: "Korean", ocr: "kor", toEn: "Xenova/opus-mt-ko-en" },
  { code: "ru", name: "Russian", ocr: "rus", toEn: "Xenova/opus-mt-ru-en", fromEn: "Xenova/opus-mt-en-ru" },
  { code: "es", name: "Spanish", ocr: "spa", toEn: "Xenova/opus-mt-es-en", fromEn: "Xenova/opus-mt-en-es" },
  { code: "ar", name: "Arabic", ocr: "ara", toEn: "Xenova/opus-mt-ar-en", fromEn: "Xenova/opus-mt-en-ar" },
];

export const language = (code: string) => LANGUAGES.find((l) => l.code === code)!;

/** The models that turn `from` into `to`: one, or two through English. */
export function route(from: string, to: string): string[] {
  if (from === to) return [];
  const a = language(from);
  const b = language(to);
  if (from === "en") return b.fromEn ? [b.fromEn] : [];
  if (to === "en") return [a.toEn];
  return b.fromEn ? [a.toEn, b.fromEn] : [];
}

/** Lines worth translating: ones with letters, not just numbers or symbols. */
export function translatable(text: string): boolean {
  return /\p{L}{2,}/u.test(text);
}

// ---------------------------------------------------------------- OCR

const ocrWorkers = new Map<string, Promise<OcrWorker>>();

function ocrWorker(lang: string) {
  let w = ocrWorkers.get(lang);
  if (!w) {
    // English ships with Framecap; other languages download once and are
    // kept on this computer.
    w = createWorker(lang, 1, {
      workerPath: "/ocr/worker.min.js",
      corePath: "/ocr",
      langPath: lang === "eng" ? "/ocr/lang" : `https://cdn.jsdelivr.net/npm/@tesseract.js-data/${lang}/4.0.0_best_int`,
      gzip: true,
      workerBlobURL: false,
      cacheMethod: lang === "eng" ? "none" : "write",
    });
    w.catch(() => ocrWorkers.delete(lang));
    ocrWorkers.set(lang, w);
  }
  return w;
}

/** Each line of text in the image with its box, read as `lang`. */
export async function readLines(image: Blob, lang: string): Promise<OcrLine[]> {
  const w = await ocrWorker(language(lang).ocr);
  const res = await w.recognize(image, {}, { blocks: true });
  const lines: OcrLine[] = [];
  for (const block of res.data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        if (line.confidence < 30) continue;
        lines.push({ words: line.words.map((wd) => ({ text: wd.text, bbox: wd.bbox })) });
      }
    }
  }
  return lines;
}

// ---------------------------------------------------------------- translation

export type TranslateEvent =
  | { type: "download"; loaded: number; total: number }
  | { type: "progress"; done: number; total: number };

let worker: Worker | null = null;
let seq = 0;

function translator(): Worker {
  worker ??= new Worker(new URL("./translateWorker.ts", import.meta.url), { type: "module" });
  return worker;
}

function runModel(model: string, texts: string[], on: (e: TranslateEvent) => void): Promise<string[]> {
  const id = ++seq;
  const w = translator();
  return new Promise((resolve, reject) => {
    const handler = (ev: MessageEvent) => {
      const m = ev.data;
      if (m.type === "download") on(m);
      if (m.id !== id) return;
      if (m.type === "progress") on(m);
      else if (m.type === "done" || m.type === "error") {
        w.removeEventListener("message", handler);
        if (m.type === "done") resolve(m.out);
        else reject(new Error(m.message));
      }
    };
    w.addEventListener("message", handler);
    w.postMessage({ id, model, texts });
  });
}

/** Translates every text from one language to another. */
export async function translate(texts: string[], from: string, to: string, on: (e: TranslateEvent) => void): Promise<string[]> {
  let out = texts;
  for (const model of route(from, to)) out = await runModel(model, out, on);
  return out;
}
