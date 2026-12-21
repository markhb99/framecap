import { listen } from "@tauri-apps/api/event";
import { api, fileUrl, prettyShortcut, type CaptureMeta } from "./ipc.ts";
import { runOcrQueue } from "./ocr.ts";

const grid = document.getElementById("grid")!;
const empty = document.getElementById("empty")!;
const search = document.getElementById("search") as HTMLInputElement;
const ocrStatus = document.getElementById("ocr-status")!;
const toastEl = document.getElementById("toast")!;

let query = "";
let emptyText = "";
let bust = Date.now();

function toast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  setTimeout(() => toastEl.classList.remove("show"), 1800);
}

function relativeTime(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return `Today, ${time}`;
  const y = new Date(today);
  y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday, ${time}`;
  return d.toLocaleDateString([], { month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" }) + `, ${time}`;
}

function card(c: CaptureMeta): HTMLElement {
  const el = document.createElement("div");
  el.className = "card";
  el.tabIndex = 0;
  el.setAttribute("role", "button");

  const thumb = document.createElement("div");
  thumb.className = "thumb";
  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = "";
  img.src = fileUrl(c.thumbPath, bust);
  thumb.append(img);

  const meta = document.createElement("div");
  meta.className = "meta";
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = c.sourceTitle || c.sourceApp || "Screen capture";
  const sub = document.createElement("div");
  sub.className = "muted";
  sub.textContent = `${relativeTime(c.createdAt)} · ${c.width}×${c.height}`;
  meta.append(title, sub);

  const actions = document.createElement("div");
  actions.className = "actions";
  const copyBtn = document.createElement("button");
  copyBtn.textContent = "Copy";
  copyBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    try {
      await api.copyCapture(c.id);
      toast("Copied to clipboard");
    } catch (err) {
      toast(`Couldn't copy: ${err}`);
    }
  });
  const delBtn = document.createElement("button");
  delBtn.textContent = "Delete";
  delBtn.className = "danger";
  delBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    await api.deleteCapture(c.id);
  });
  actions.append(copyBtn, delBtn);

  el.append(thumb, meta, actions);
  const open = () => void api.openCapture(c.id);
  el.addEventListener("click", open);
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") open();
  });
  return el;
}

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const items = await api.listCaptures(query);
  if (seq !== renderSeq) return; // a newer search started
  grid.replaceChildren(...items.map(card));
  empty.hidden = items.length > 0;
  if (!items.length) {
    empty.querySelector("h2")!.textContent = query ? "Nothing matches" : "No captures yet";
    document.getElementById("empty-text")!.textContent = query
      ? "Try fewer or different words. Text in new captures takes a few seconds to become searchable."
      : emptyText;
  }
}

let searchTimer: number | undefined;
search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    query = search.value.trim();
    void render();
  }, 120);
});
addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    search.focus();
  }
});

document.getElementById("capture-region")!.addEventListener("click", () => void api.startCapture("region"));
document.getElementById("capture-full")!.addEventListener("click", () => void api.startCapture("fullscreen"));

function ocr() {
  void runOcrQueue((remaining) => {
    ocrStatus.textContent = remaining ? `Reading text in ${remaining} capture${remaining === 1 ? "" : "s"}…` : "";
  }).catch((err) => {
    ocrStatus.textContent = `Text search unavailable: ${err}`;
  });
}

let refreshTimer: number | undefined;
void listen("library-changed", () => {
  bust = Date.now();
  clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => {
    void render();
    ocr();
  }, 150);
});
void listen<string>("capture-error", (e) => toast(`Capture failed: ${e.payload}`));

async function start() {
  const s = await api.getShortcuts();
  const region = prettyShortcut(s.region);
  const full = prettyShortcut(s.fullScreen);
  document.getElementById("hint")!.textContent =
    `Press ${region} anywhere to capture an area or a window, or ${full} for the whole screen.`;
  emptyText = `Press ${region} to capture an area. Every capture is saved here and its text becomes searchable.`;
  await render();
  ocr();
}

void start();
