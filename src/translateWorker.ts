// Runs translation models off the main thread so the editor stays smooth.
// Models download from Hugging Face the first time a language pair is used
// and are kept in the browser cache after that; text never leaves the
// computer.
import { env, pipeline, type TranslationPipeline } from "@huggingface/transformers";

env.allowLocalModels = false;
env.useBrowserCache = true;
// The engine ships with Framecap (see scripts/copy-ocr-assets.mjs).
const wasm = env.backends.onnx.wasm!;
wasm.wasmPaths = "/ort/";
wasm.numThreads = 1;

const loaded = new Map<string, Promise<TranslationPipeline>>();

function load(model: string) {
  let p = loaded.get(model);
  if (!p) {
    const files = new Map<string, [number, number]>();
    // Typed loosely: the library's full option types are too complex for tsc.
    const make = pipeline as unknown as (task: string, model: string, opts: object) => Promise<TranslationPipeline>;
    p = make("translation", model, {
      dtype: "q8",
      progress_callback: (e: { status: string; file?: string; loaded?: number; total?: number }) => {
        if (e.status === "progress" && e.file && e.total) {
          files.set(e.file, [e.loaded ?? 0, e.total]);
          let got = 0;
          let all = 0;
          for (const [a, b] of files.values()) {
            got += a;
            all += b;
          }
          postMessage({ type: "download", loaded: got, total: all });
        }
      },
    });
    p.catch(() => loaded.delete(model));
    loaded.set(model, p);
  }
  return p;
}

onmessage = async (ev: MessageEvent<{ id: number; model: string; texts: string[] }>) => {
  const { id, model, texts } = ev.data;
  try {
    const t = await load(model);
    const out: string[] = [];
    for (let i = 0; i < texts.length; i++) {
      const r = (await t(texts[i])) as { translation_text: string }[];
      out.push(r[0]?.translation_text ?? texts[i]);
      postMessage({ type: "progress", id, done: i + 1, total: texts.length });
    }
    postMessage({ type: "done", id, out });
  } catch (err) {
    postMessage({ type: "error", id, message: String(err instanceof Error ? err.message : err) });
  }
};
