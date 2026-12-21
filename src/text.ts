// Grab Text: shows the words read from a selected area, copied to the
// clipboard as soon as they're ready.
import { api, fileUrl, hydrateIcons, toast } from "./ipc.ts";
import { icon } from "./icons.ts";
import { recognizeText } from "./ocr.ts";
import { getCurrentWindow } from "@tauri-apps/api/window";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const path = new URLSearchParams(location.search).get("img") ?? "";
const textEl = $<HTMLTextAreaElement>("text");
const statusEl = $("status");
const copyBtn = $<HTMLButtonElement>("copy");
const joinEl = $<HTMLInputElement>("join");
let raw = "";

hydrateIcons(document, (n) => icon(n, 18));

/** Joins wrapped lines, keeping blank lines as paragraph breaks. */
function joinLines(s: string) {
  return s
    .split(/\n{2,}/)
    .map((p) => p.replace(/-\n(?=\w)/g, "").replace(/\s*\n\s*/g, " ").trim())
    .join("\n\n");
}

/** Small screen text reads far better enlarged, with a margin around it. */
async function prepare(blob: Blob): Promise<Blob> {
  const bmp = await createImageBitmap(blob);
  const scale = bmp.width * bmp.height < 1_500_000 ? (bmp.height < 400 ? 3 : 2) : 1;
  const pad = 16 * scale;
  const c = document.createElement("canvas");
  c.width = bmp.width * scale + pad * 2;
  c.height = bmp.height * scale + pad * 2;
  const g = c.getContext("2d")!;
  // Pad with the colour of the top-left pixel so the edge doesn't read as a line.
  g.drawImage(bmp, 0, 0, 1, 1, 0, 0, c.width, c.height);
  g.imageSmoothingQuality = "high";
  g.drawImage(bmp, pad, pad, bmp.width * scale, bmp.height * scale);
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/png"));
}

async function copy(quiet = false) {
  const text = textEl.value;
  if (!text.trim()) return;
  await api.copyText(text);
  if (!quiet) toast("Text copied");
}

joinEl.addEventListener("change", () => {
  textEl.value = joinEl.checked ? joinLines(raw) : raw;
});
copyBtn.addEventListener("click", () => void copy());
$("close").addEventListener("click", () => void getCurrentWindow().destroy());
$("again").addEventListener("click", () => {
  void api.startCapture("text").then(() => getCurrentWindow().destroy());
});
addEventListener("keydown", (e) => {
  if (e.key === "Escape") void getCurrentWindow().destroy();
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void copy();
});

async function start() {
  const src = fileUrl(path);
  const img = $<HTMLImageElement>("source");
  img.src = src;
  try {
    const blob = await (await fetch(src)).blob();
    raw = await recognizeText(await prepare(blob));
    textEl.value = raw;
    copyBtn.disabled = !raw;
    if (raw) {
      await copy(true);
      const words = raw.split(/\s+/).filter(Boolean).length;
      statusEl.textContent = `${words} word${words === 1 ? "" : "s"} found and copied to the clipboard.`;
    } else {
      statusEl.textContent = "No text found in this area. Try a larger or sharper selection.";
      textEl.placeholder = "No text found";
    }
  } catch (err) {
    console.error(err);
    statusEl.textContent = "Couldn't read this area.";
  }
  textEl.focus();
}

void start();
