// Copies the OCR engine and English language data into public/ocr so text
// recognition works offline, with nothing fetched from the internet.
import { cpSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const out = "public/ocr";
mkdirSync(join(out, "lang"), { recursive: true });

const tess = dirname(require.resolve("tesseract.js/package.json"));
const core = dirname(require.resolve("tesseract.js-core/package.json"));
const eng = dirname(require.resolve("@tesseract.js-data/eng/package.json"));

cpSync(join(tess, "dist/worker.min.js"), join(out, "worker.min.js"));
for (const f of [
  "tesseract-core-lstm.wasm.js",
  "tesseract-core-simd-lstm.wasm.js",
  "tesseract-core-relaxedsimd-lstm.wasm.js",
]) {
  if (existsSync(join(core, f))) cpSync(join(core, f), join(out, f));
}
cpSync(join(eng, "4.0.0_best_int/eng.traineddata.gz"), join(out, "lang/eng.traineddata.gz"));
console.log("OCR assets copied to", out);

// The engine that runs translation models, so it isn't fetched from a CDN.
// (The models themselves download once, the first time a language is used.)
const ortOut = "public/ort";
mkdirSync(ortOut, { recursive: true });
const hf = join("node_modules", "@huggingface", "transformers");
for (const f of ["ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"]) {
  cpSync(join(hf, "dist", f), join(ortOut, f));
}
console.log("Translation engine copied to", ortOut);
