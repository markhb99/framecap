import { listen } from "@tauri-apps/api/event";
import { api, fileUrl, hydrateIcons, prettyShortcut, toast, type CaptureMeta, type CaptureMode, type Settings } from "./ipc.ts";
import { icon } from "./icons.ts";
import { runOcrQueue } from "./ocr.ts";

type View = "all" | "today" | "week" | "edited";
const VIEW_TITLES: Record<View, string> = { all: "All captures", today: "Today", week: "Last 7 days", edited: "Edited" };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

hydrateIcons(document, icon);

const sections = $("sections");
const empty = $("empty");
const search = $<HTMLInputElement>("search");

let view: View = (localStorage.getItem("view") as View) || "all";
let query = "";
let bust = Date.now();
let regionKey = "";

// ---------------------------------------------------------------- dates

const DAY = 86_400_000;
const startOfToday = () => new Date(new Date().toDateString()).getTime();

function inView(c: CaptureMeta, v: View): boolean {
  switch (v) {
    case "today":
      return c.createdAt >= startOfToday();
    case "week":
      return c.createdAt >= startOfToday() - 6 * DAY;
    case "edited":
      return c.hasEdits;
    default:
      return true;
  }
}

function groupLabel(ms: number): string {
  const today = startOfToday();
  if (ms >= today) return "Today";
  if (ms >= today - DAY) return "Yesterday";
  if (ms >= today - 6 * DAY) return "Earlier this week";
  const d = new Date(ms);
  return d.toLocaleDateString([], { month: "long", year: "numeric" });
}

function timeLabel(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (ms >= startOfToday() - DAY) return time;
  return `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

// ---------------------------------------------------------------- cards

function card(c: CaptureMeta): HTMLElement {
  const el = document.createElement("div");
  el.className = "card";
  el.tabIndex = 0;
  el.setAttribute("role", "button");
  el.dataset.id = c.id;
  const name = c.sourceTitle || c.sourceApp || "Screen capture";
  el.setAttribute("aria-label", `${name}, ${timeLabel(c.createdAt)}`);

  const thumb = document.createElement("div");
  thumb.className = "thumb";
  const img = document.createElement("img");
  img.loading = "lazy";
  img.decoding = "async";
  img.alt = "";
  img.src = fileUrl(c.thumbPath, bust);
  thumb.append(img);

  const meta = document.createElement("div");
  meta.className = "meta";
  const title = document.createElement("div");
  title.className = "title";
  title.textContent = name;
  title.title = [c.sourceApp, c.sourceTitle].filter(Boolean).join(" · ");
  const sub = document.createElement("div");
  sub.className = "sub";
  const when = document.createElement("span");
  when.textContent = timeLabel(c.createdAt);
  const size = document.createElement("span");
  size.textContent = `· ${c.width}×${c.height}`;
  sub.append(when, size);
  if (c.hasEdits) {
    const b = document.createElement("span");
    b.className = "badge";
    b.innerHTML = icon("edited", 14);
    b.title = "Edited";
    sub.append(b);
  }
  meta.append(title, sub);

  const actions = document.createElement("div");
  actions.className = "actions";
  const mk = (ic: string, label: string, fn: () => void, cls = "") => {
    const b = document.createElement("button");
    b.innerHTML = icon(ic, 15);
    b.setAttribute("aria-label", label);
    b.dataset.tip = label;
    if (cls) b.className = cls;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      fn();
    });
    return b;
  };
  actions.append(
    mk("open", "Open in editor", () => void api.openCapture(c.id)),
    mk("copy", "Copy", () => void copyCapture(c.id)),
    mk("trash", "Delete", () => deleteWithUndo(c.id), "danger"),
  );

  el.append(thumb, meta, actions);
  el.addEventListener("click", () => void api.openCapture(c.id));
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showMenu(e.clientX, e.clientY, c);
  });
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter") void api.openCapture(c.id);
    if (e.key === "Delete" || e.key === "Backspace") {
      const next = (el.nextElementSibling ?? el.previousElementSibling) as HTMLElement | null;
      deleteWithUndo(c.id);
      next?.focus();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") void copyCapture(c.id);
  });
  return el;
}

async function copyCapture(id: string) {
  try {
    await api.copyCapture(id);
    toast("Copied to clipboard");
  } catch (err) {
    toast(`Couldn't copy: ${err}`, false);
  }
}

// ---------------------------------------------------------------- delete with undo

const pendingDeletes = new Map<string, number>();

/** Hides the capture at once and deletes it for good after a few seconds,
 * unless the person clicks Undo. */
function deleteWithUndo(id: string) {
  if (pendingDeletes.has(id)) return;
  const timer = window.setTimeout(() => {
    pendingDeletes.delete(id);
    void api.deleteCapture(id);
  }, 6000);
  pendingDeletes.set(id, timer);
  void render();
  toast("Capture deleted", true, {
    label: "Undo",
    run: () => {
      clearTimeout(pendingDeletes.get(id));
      pendingDeletes.delete(id);
      void render();
    },
  }, 6000);
}
// Finish any pending deletes if the window goes away.
addEventListener("beforeunload", () => {
  for (const [id, t] of pendingDeletes) {
    clearTimeout(t);
    void api.deleteCapture(id);
  }
});

// ---------------------------------------------------------------- context menu

let menuEl: HTMLDivElement | null = null;
function closeMenu() {
  menuEl?.remove();
  menuEl = null;
}
function showMenu(x: number, y: number, c: CaptureMeta) {
  closeMenu();
  const m = document.createElement("div");
  m.className = "ctx-menu";
  m.setAttribute("role", "menu");
  const item = (ic: string, label: string, run: () => void, key = "", cls = "") => {
    const b = document.createElement("button");
    b.setAttribute("role", "menuitem");
    b.innerHTML = icon(ic, 16);
    const span = document.createElement("span");
    span.textContent = label;
    b.append(span);
    if (key) {
      const k = document.createElement("kbd");
      k.textContent = key;
      b.append(k);
    }
    if (cls) b.className = cls;
    b.addEventListener("click", () => {
      closeMenu();
      run();
    });
    m.append(b);
  };
  item("open", "Open in editor", () => void api.openCapture(c.id), "Enter");
  item("copy", "Copy image", () => void copyCapture(c.id), prettyShortcut("CommandOrControl+C"));
  m.append(document.createElement("hr"));
  item("trash", "Delete", () => deleteWithUndo(c.id), "Del", "danger");
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  menuEl = m;
  (m.querySelector("button") as HTMLButtonElement).focus();
}
addEventListener("click", closeMenu);
addEventListener("blur", closeMenu);
addEventListener("scroll", closeMenu, true);

// ---------------------------------------------------------------- render

let renderSeq = 0;
async function render() {
  const seq = ++renderSeq;
  const [allRaw, foundRaw] = await Promise.all([api.listCaptures(), query ? api.listCaptures(query) : null]);
  if (seq !== renderSeq) return;
  const all = allRaw.filter((c) => !pendingDeletes.has(c.id));
  const found = foundRaw?.filter((c) => !pendingDeletes.has(c.id)) ?? null;

  for (const v of ["all", "today", "week", "edited"] as View[]) {
    const n = all.filter((c) => inView(c, v)).length;
    $(`count-${v}`).textContent = n ? String(n) : "";
  }
  document.querySelectorAll<HTMLButtonElement>(".nav-item[data-view]").forEach((b) => {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });

  const items = (found ?? all).filter((c) => inView(c, view));
  $("view-title").textContent = query ? `Results for “${query}”` : VIEW_TITLES[view];
  $("view-count").textContent = items.length ? `${items.length} capture${items.length === 1 ? "" : "s"}` : "";

  // Keep keyboard focus on the same card across refreshes.
  const focusedId = (document.activeElement as HTMLElement | null)?.dataset?.id;
  const groups = new Map<string, CaptureMeta[]>();
  for (const c of items) {
    const g = groupLabel(c.createdAt);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(c);
  }
  const frag = document.createDocumentFragment();
  for (const [label, list] of groups) {
    const h = document.createElement("div");
    h.className = "section-title";
    h.textContent = label;
    const grid = document.createElement("div");
    grid.className = "grid";
    grid.append(...list.map(card));
    frag.append(h, grid);
  }
  sections.replaceChildren(frag);
  if (focusedId) sections.querySelector<HTMLElement>(`[data-id="${focusedId}"]`)?.focus();

  empty.hidden = items.length > 0;
  if (!items.length) {
    const searching = Boolean(query);
    $("empty-title").textContent = searching ? "Nothing matches" : all.length ? "Nothing here yet" : "No captures yet";
    $("empty-text").textContent = searching
      ? "Try fewer or different words. Text in a new capture becomes searchable a few seconds after you take it."
      : `Press ${regionKey} anywhere to capture an area or a window. Every capture is saved here, and the text in it becomes searchable.`;
    $("empty-capture").hidden = searching;
  }
}

function setView(v: View) {
  view = v;
  localStorage.setItem("view", v);
  void render();
}

// ---------------------------------------------------------------- controls

document.querySelectorAll<HTMLButtonElement>(".nav-item[data-view]").forEach((b) =>
  b.addEventListener("click", () => setView(b.dataset.view as View)),
);

let searchTimer: number | undefined;
search.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    query = search.value.trim();
    void render();
  }, 120);
});

const capture = (mode: CaptureMode, delay?: number) => void api.startCapture(mode, delay);
$("capture-region").addEventListener("click", () => capture("region"));
$("mode-window").addEventListener("click", () => capture("region"));
$("capture-full").addEventListener("click", () => capture("fullscreen"));
$("mode-scroll").addEventListener("click", () => capture("scroll"));
$("mode-text").addEventListener("click", () => capture("text"));
$("empty-capture").addEventListener("click", () => capture("region"));

const timerMenu = $("timer-menu");
$("mode-timer").addEventListener("click", (e) => {
  e.stopPropagation();
  timerMenu.hidden = !timerMenu.hidden;
});
timerMenu.querySelectorAll<HTMLButtonElement>("[data-delay]").forEach((b) =>
  b.addEventListener("click", () => {
    timerMenu.hidden = true;
    capture("region", Number(b.dataset.delay));
  }),
);
addEventListener("click", () => (timerMenu.hidden = true));

function setCardSize(small: boolean) {
  document.body.classList.toggle("small-cards", small);
  $("size-s").setAttribute("aria-pressed", String(small));
  $("size-l").setAttribute("aria-pressed", String(!small));
  localStorage.setItem("smallCards", small ? "1" : "");
}
$("size-s").addEventListener("click", () => setCardSize(true));
$("size-l").addEventListener("click", () => setCardSize(false));
setCardSize(Boolean(localStorage.getItem("smallCards")));

$("open-folder").addEventListener("click", () => void api.openDataFolder().catch((e) => toast(String(e), false)));

addEventListener("keydown", (e) => {
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "f") {
    e.preventDefault();
    search.focus();
    search.select();
  } else if (mod && e.key.toLowerCase() === "n") {
    e.preventDefault();
    capture("region");
  } else if (e.key === "Escape") {
    if (menuEl) closeMenu();
    else if (!$("settings-backdrop").hidden) closeSettings();
    else if (document.activeElement === search && search.value) {
      search.value = "";
      query = "";
      void render();
    }
  }
});

// ---------------------------------------------------------------- settings

let settings: Settings;
const bindings: [string, keyof Settings][] = [
  ["set-show", "showLibraryOnStart"],
  ["set-tray", "hideOnMinimize"],
  ["set-editor", "openEditorAfterCapture"],
  ["set-copy", "copyAfterCapture"],
];

async function openSettings() {
  settings = await api.getSettings();
  for (const [id, key] of bindings) $<HTMLInputElement>(id).checked = Boolean(settings[key]);
  $<HTMLSelectElement>("set-delay").value = String(settings.captureDelay);
  $<HTMLInputElement>("set-login").checked = await api.getLaunchAtLogin().catch(() => false);
  $("settings-backdrop").hidden = false;
  $("settings-close").focus();
}
function closeSettings() {
  $("settings-backdrop").hidden = true;
}
async function saveSettings() {
  try {
    settings = await api.setSettings(settings);
    updateTimerLabel();
  } catch (err) {
    toast(`Couldn't save settings: ${err}`, false);
  }
}
for (const [id, key] of bindings) {
  $<HTMLInputElement>(id).addEventListener("change", (e) => {
    (settings as unknown as Record<string, boolean>)[key] = (e.target as HTMLInputElement).checked;
    void saveSettings();
  });
}
$<HTMLSelectElement>("set-delay").addEventListener("change", (e) => {
  settings.captureDelay = Number((e.target as HTMLSelectElement).value);
  void saveSettings();
});
$<HTMLInputElement>("set-login").addEventListener("change", async (e) => {
  const box = e.target as HTMLInputElement;
  try {
    box.checked = await api.setLaunchAtLogin(box.checked);
  } catch (err) {
    box.checked = !box.checked;
    toast(`Couldn't change this: ${err}`, false);
  }
});
$("open-settings").addEventListener("click", () => void openSettings());
$("settings-close").addEventListener("click", closeSettings);
$("settings-backdrop").addEventListener("click", (e) => {
  if (e.target === e.currentTarget) closeSettings();
});

function updateTimerLabel() {
  $("timer-label").textContent = settings?.captureDelay ? `${settings.captureDelay}s timer` : "Timer";
}

// ---------------------------------------------------------------- OCR + events

function ocr() {
  const status = $("ocr-status");
  void runOcrQueue((remaining) => {
    status.classList.toggle("busy", remaining > 0);
    $("ocr-text").textContent = remaining
      ? `Reading text in ${remaining} capture${remaining === 1 ? "" : "s"}…`
      : "Text search ready";
  }).catch((err) => {
    $("ocr-text").textContent = `Text search unavailable: ${err}`;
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
void listen<string>("capture-error", (e) => toast(`Capture failed: ${e.payload}`, false));
void listen("capture-saved", () => toast("Capture saved to the library"));
void listen("open-settings", () => void openSettings());

async function start() {
  const s = await api.getShortcuts();
  regionKey = prettyShortcut(s.region);
  const fullKey = prettyShortcut(s.fullScreen);
  $("kbd-region").textContent = regionKey;
  $("kbd-search").textContent = prettyShortcut("CommandOrControl+F");
  $("set-kbd-region").textContent = regionKey;
  $("set-kbd-full").textContent = fullKey;
  const libKey = prettyShortcut(s.library);
  $("set-kbd-lib").textContent = libKey;
  const scrollKey = prettyShortcut(s.scroll);
  const textKey = prettyShortcut(s.text);
  $("set-kbd-scroll").textContent = scrollKey;
  $("set-kbd-text").textContent = textKey;
  $("mode-scroll").dataset.tip = `Capture a long page by scrolling it (${scrollKey})`;
  $("mode-text").dataset.tip = `Select an area and copy its words (${textKey})`;
  $("capture-full").dataset.tip = `Capture the whole screen (${fullKey})`;
  $("capture-region").dataset.tip = "Drag to select an area, or click a window";
  $("hotkey-hint").textContent = `${regionKey} area or window · ${fullKey} full screen · ${libKey} library`;
  settings = await api.getSettings();
  updateTimerLabel();
  await render();
  ocr();
}

void start();
