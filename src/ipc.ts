import { convertFileSrc, invoke } from "@tauri-apps/api/core";

export interface CaptureMeta {
  id: string;
  createdAt: number;
  width: number;
  height: number;
  sourceApp: string;
  sourceTitle: string;
  hasEdits: boolean;
  hasOcr: boolean;
  imagePath: string;
  thumbPath: string;
}

export interface WindowHit {
  rect: { x: number; y: number; w: number; h: number };
  app: string;
  title: string;
}

export interface OverlayData {
  imagePath: string;
  width: number;
  height: number;
  windows: WindowHit[];
}

/** A file URL the webview can load, with a cache-buster for files that change. */
export const fileUrl = (path: string, bust?: number) =>
  convertFileSrc(path) + (bust ? `?v=${bust}` : "");

const enc = (s: string) => encodeURIComponent(s);

export const api = {
  listCaptures: (query?: string) => invoke<CaptureMeta[]>("list_captures", { query: query || null }),
  getCapture: (id: string) =>
    invoke<{ meta: CaptureMeta; annotations: string | null }>("get_capture", { id }),
  readOriginal: (id: string) => invoke<ArrayBuffer>("read_original", { id }),
  saveEdit: (id: string, annotations: string, png: Uint8Array) => {
    const json = new TextEncoder().encode(annotations);
    const body = new Uint8Array(4 + json.length + png.length);
    new DataView(body.buffer).setUint32(0, json.length, true);
    body.set(json, 4);
    body.set(png, 4 + json.length);
    return invoke<void>("save_edit", body, { headers: { "x-capture-id": enc(id) } });
  },
  copyImage: (png: Uint8Array) => invoke<void>("copy_image", png),
  copyCapture: (id: string) => invoke<void>("copy_capture", { id }),
  exportImage: (path: string, png: Uint8Array) =>
    invoke<void>("export_image", png, { headers: { "x-path": enc(path) } }),
  deleteCapture: (id: string) => invoke<void>("delete_capture", { id }),
  pendingOcr: () => invoke<{ id: string; path: string }[]>("pending_ocr"),
  setOcrText: (id: string, text: string) => invoke<void>("set_ocr_text", { id, text }),
  openCapture: (id: string) => invoke<void>("open_capture", { id }),
  startCapture: (mode: "region" | "fullscreen") => invoke<void>("start_capture", { mode }),
  getShortcuts: () => invoke<{ region: string; fullScreen: string }>("get_shortcuts"),
  getOverlay: (token: string) => invoke<OverlayData>("get_overlay", { token }),
  finishRegion: (token: string, rect: WindowHit["rect"] | null) =>
    invoke<string>("finish_region", { token, rect }),
  cancelRegion: (token: string) => invoke<void>("cancel_region", { token }),
};

/** Shows "CommandOrControl+Shift+1" as ⌘⇧1 on a Mac and Ctrl+Shift+1 elsewhere. */
export function prettyShortcut(s: string): string {
  const mac = /Mac/i.test(navigator.platform);
  const parts = s.split("+").map((p) => {
    switch (p) {
      case "CommandOrControl":
        return mac ? "⌘" : "Ctrl";
      case "Shift":
        return mac ? "⇧" : "Shift";
      case "Alt":
        return mac ? "⌥" : "Alt";
      default:
        return p;
    }
  });
  return parts.join(mac ? "" : "+");
}

export async function canvasToPng(c: HTMLCanvasElement): Promise<Uint8Array> {
  const blob = await new Promise<Blob>((res, rej) =>
    c.toBlob((b) => (b ? res(b) : rej(new Error("Could not encode image"))), "image/png"),
  );
  return new Uint8Array(await blob.arrayBuffer());
}
