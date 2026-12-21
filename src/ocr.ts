// Reads the text in every capture so the library can be searched by it.
// Runs entirely on this computer with bundled language data.
import { createWorker, type Worker } from "tesseract.js";
import { api } from "./ipc.ts";
import type { OcrLine } from "./editor/redact.ts";

let worker: Promise<Worker> | null = null;
let running = false;

function getWorker() {
  worker ??= createWorker("eng", 1, {
    workerPath: "/ocr/worker.min.js",
    corePath: "/ocr",
    langPath: "/ocr/lang",
    gzip: true,
    workerBlobURL: false,
    cacheMethod: "none",
  });
  return worker;
}

/** Works through captures that have no text yet, one at a time. */
export async function runOcrQueue(onProgress: (remaining: number) => void) {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const jobs = await api.pendingOcr();
      onProgress(jobs.length);
      if (jobs.length === 0) break;
      const w = await getWorker();
      for (const job of jobs) {
        let text = "";
        try {
          const bytes = await api.readOriginal(job.id);
          const res = await w.recognize(new Blob([bytes], { type: "image/png" }));
          text = res.data.text.replace(/\s+/g, " ").trim();
        } catch (err) {
          console.warn("OCR failed for", job.id, err);
        }
        // Store even an empty result so a failing image isn't retried forever.
        await api.setOcrText(job.id, text).catch(() => undefined);
      }
    }
  } finally {
    running = false;
  }
}

/** The words in an image, line by line, with their boxes in image pixels. */
export async function recognizeLines(image: Blob): Promise<OcrLine[]> {
  const w = await getWorker();
  const res = await w.recognize(image, {}, { blocks: true });
  const lines: OcrLine[] = [];
  for (const block of res.data.blocks ?? []) {
    for (const para of block.paragraphs) {
      for (const line of para.lines) {
        lines.push({ words: line.words.map((wd) => ({ text: wd.text, bbox: wd.bbox })) });
      }
    }
  }
  return lines;
}

/** All the text in an image, keeping line breaks. */
export async function recognizeText(image: Blob): Promise<string> {
  const w = await getWorker();
  const res = await w.recognize(image);
  return res.data.text.replace(/\n{3,}/g, "\n\n").trim();
}
