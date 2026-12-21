// Auto-redact: blurs emails, card numbers and faces in a new capture the
// moment it's taken, before it is copied or opened. The blurs are ordinary
// editor marks, so a wrong one can be removed in the editor.
import { api, canvasToPng } from "./ipc.ts";
import { recognizeLines } from "./ocr.ts";
import { findSensitive } from "./editor/redact.ts";
import { newId, type Doc, type Shape } from "./editor/model.ts";
import { renderFinal } from "./editor/render.ts";

export interface FaceRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What auto-redact hides. Phone numbers and the rest stay a manual choice. */
const AUTO_KINDS = new Set(["email", "card"]);

function loadImage(bytes: ArrayBuffer): Promise<HTMLImageElement> {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      res(img);
    };
    img.onerror = () => rej(new Error("Couldn't read the capture"));
    img.src = url;
  });
}

const blur = (r: FaceRect, unit: number): Shape => ({
  id: newId(),
  kind: "blur",
  x1: Math.round(r.x),
  y1: Math.round(r.y),
  x2: Math.round(r.x + r.w),
  y2: Math.round(r.y + r.h),
  color: "#ef4444",
  width: Math.max(2, Math.round(unit * 3)),
  blurMode: "pixelate",
});

/** Hides private details in capture `id`; returns how many were hidden. */
export async function autoRedact(id: string, faces: FaceRect[]): Promise<number> {
  const bytes = await api.readOriginal(id);
  const img = await loadImage(bytes);
  const unit = Math.max(1, Math.min(img.width, img.height) / 900);
  const lines = await recognizeLines(new Blob([bytes], { type: "image/png" }));
  const found = findSensitive(lines, Math.round(3 * unit)).filter((f) => AUTO_KINDS.has(f.kind));
  const shapes = [...found.map((f) => blur(f.rect, unit)), ...faces.map((f) => blur(f, unit))];
  if (!shapes.length) return 0;
  const doc: Doc = { version: 1, shapes, crop: null, frame: null };
  await api.saveEdit(id, JSON.stringify(doc), await canvasToPng(renderFinal(img, doc)));
  return shapes.length;
}
