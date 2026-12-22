// Turns speech into text off the main thread. The model downloads from
// Hugging Face the first time and stays in the browser cache; the sound
// never leaves the computer.
import { env, pipeline } from "@huggingface/transformers";
import { pieces, type Segment } from "./transcribeModel.ts";

env.allowLocalModels = false;
env.useBrowserCache = true;
const wasm = env.backends.onnx.wasm!;
wasm.wasmPaths = "/ort/";
wasm.numThreads = 1;

type Asr = (audio: Float32Array, opts: object) => Promise<{ text: string; chunks?: { text: string; timestamp: [number, number | null] }[] }>;
const loaded = new Map<string, Promise<Asr>>();

function load(model: string) {
  let p = loaded.get(model);
  if (!p) {
    const files = new Map<string, [number, number]>();
    const make = pipeline as unknown as (task: string, model: string, opts: object) => Promise<Asr>;
    p = make("automatic-speech-recognition", model, {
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

onmessage = async (ev: MessageEvent<{ model: string; audio: Float32Array }>) => {
  const { model, audio } = ev.data;
  try {
    const asr = await load(model);
    postMessage({ type: "ready" });
    const parts = pieces(audio, 16000);
    const out: Segment[] = [];
    for (let i = 0; i < parts.length; i++) {
      const [a, b] = parts[i];
      const piece = audio.slice(a, b);
      const off = a / 16000;
      const end = b / 16000;
      let r = await asr(piece, { return_timestamps: true });
      // With timestamps Whisper sometimes gives nothing for a piece that
      // ends mid-sentence; then take its words without the finer times.
      if (!r.text.trim() || !r.chunks?.length) {
        r = await asr(piece, {});
        r.chunks = undefined;
      }
      for (const c of r.chunks ?? [{ text: r.text, timestamp: [0, (b - a) / 16000] as [number, number] }]) {
        const text = c.text.trim();
        if (!text) continue;
        out.push({ start: off + c.timestamp[0], end: Math.min(end, off + (c.timestamp[1] ?? (b - a) / 16000)), text });
      }
      postMessage({ type: "progress", done: i + 1, total: parts.length, segments: out });
    }
    postMessage({ type: "done", segments: out });
  } catch (err) {
    postMessage({ type: "error", message: String(err instanceof Error ? err.message : err) });
  }
};
