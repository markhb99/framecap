import { listen } from "@tauri-apps/api/event";
import { api, fileUrl, hydrateIcons, prettyShortcut, toast, type CaptureMeta, type CaptureMode, type Preset, type PresetMode, type Settings } from "./ipc.ts";
import { icon } from "./icons.ts";
import { runOcrQueue } from "./ocr.ts";
import { openGuideDialog } from "./guideDialog.ts";
import { autoRedact, type FaceRect } from "./autoRedact.ts";
import { parseDescription } from "./describe.ts";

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
  if (c.durationMs) {
    const play = document.createElement("span");
    play.className = "play";
    play.innerHTML = icon("play", 22);
    const len = document.createElement("span");
    len.className = "duration";
    len.textContent = clock(c.durationMs / 1000);
    thumb.append(play, len);
  }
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
    ...(c.durationMs ? [] : [mk("copy", "Copy", () => void copyCapture(c.id))]),
    mk("trash", "Delete", () => deleteWithUndo(c.id), "danger"),
  );

  const pick = document.createElement("button");
  pick.className = "pick";
  pick.setAttribute("aria-label", "Pick for a guide");
  pick.dataset.tip = "Pick for a guide";
  pick.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePick(c.id);
  });

  el.append(thumb, meta, actions, pick);
  el.addEventListener("click", (e) => {
    // Ctrl/Cmd/Shift-click picks; once picking, a plain click picks too.
    if (e.ctrlKey || e.metaKey || e.shiftKey || picked.length) togglePick(c.id);
    else void api.openCapture(c.id);
  });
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
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && !c.durationMs) void copyCapture(c.id);
  });
  return el;
}

// ---------------------------------------------------------------- pick for a guide

/** Captures picked for a guide, in the order they were picked. */
let picked: string[] = [];
const known = new Map<string, CaptureMeta>();

function togglePick(id: string) {
  picked = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
  syncPicks();
}
function clearPicks() {
  picked = [];
  syncPicks();
}
let combining = false;
function syncPicks() {
  picked = picked.filter((id) => known.has(id) && !pendingDeletes.has(id));
  document.body.classList.toggle("picking", picked.length > 0);
  sections.querySelectorAll<HTMLElement>(".card").forEach((card) => {
    const n = picked.indexOf(card.dataset.id ?? "");
    card.classList.toggle("picked", n >= 0);
    const pick = card.querySelector<HTMLElement>(".pick")!;
    pick.textContent = n >= 0 ? String(n + 1) : "";
    card.setAttribute("aria-pressed", String(n >= 0));
  });
  $("pickbar").hidden = picked.length === 0;
  $("pick-count").textContent = `${picked.length} picked`;
  $<HTMLButtonElement>("pick-compare").disabled = picked.filter((id) => !known.get(id)?.durationMs).length !== 2;
  $<HTMLButtonElement>("pick-combine").disabled = combining || picked.filter((id) => known.get(id)?.durationMs).length < 2;
}

/** Joins the picked videos, in the order they were picked. */
async function combineVideos() {
  const ids = picked.filter((id) => known.get(id)?.durationMs);
  if (ids.length < 2) {
    toast("Pick two or more videos to combine, in the order they should play.", false);
    return;
  }
  combining = true;
  syncPicks();
  toast(`Joining ${ids.length} videos… This can take a little while.`);
  try {
    await api.combineVideos(ids);
    clearPicks();
    toast("Combined. The new video is in your library and open in the video editor.");
  } catch (e) {
    toast(`Couldn't combine them: ${e}`, false);
  } finally {
    combining = false;
    syncPicks();
  }
}
function makeGuide() {
  if (!picked.length) {
    toast("Pick the captures for your guide first: click the circle on each one, or Ctrl-click them, in order.");
    document.body.classList.add("picking-hint");
    setTimeout(() => document.body.classList.remove("picking-hint"), 4000);
    return;
  }
  const pics = picked.map((id) => known.get(id)!).filter((c) => !c.durationMs);
  if (!pics.length) {
    toast("Guides are made from pictures. Pick some screenshots, not videos.", false);
    return;
  }
  void openGuideDialog(pics, clearPicks);
}

/** Opens the presenter with the picked screenshots, to record a walkthrough. */
function talkOver() {
  const ids = picked.filter((id) => !known.get(id)?.durationMs);
  if (!ids.length) {
    toast("Pick the screenshots to talk over first: click the circle on each one, in order.");
    return;
  }
  void api.openPresenter(ids).then(clearPicks);
}

/** Boxes everything that changed between the two picked screenshots. */
async function compareTwo() {
  const ids = picked.filter((id) => !known.get(id)?.durationMs);
  if (ids.length !== 2) {
    toast("Pick exactly two screenshots to compare.", false);
    return;
  }
  const btn = $<HTMLButtonElement>("pick-compare");
  btn.disabled = true;
  try {
    const r = await api.compareCaptures(ids[0], ids[1]);
    if (!r.id) {
      toast(r.sizeDiffers ? "No changes in the part they share (they're different sizes)." : "These two look the same: nothing changed.");
      return;
    }
    clearPicks();
    const what = r.count === 1 ? "1 change" : `${r.count} changes`;
    toast(r.sizeDiffers ? `Found ${what}. They're different sizes, so only the top-left part they share was compared.` : `Found ${what}, boxed in red.`);
  } catch (e) {
    toast(`Couldn't compare them: ${e}`, false);
  } finally {
    syncPicks();
  }
}

/** 75 seconds as 1:15. */
function clock(s: number) {
  const t = Math.max(0, Math.round(s));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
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
  if (!c.durationMs) item("copy", "Copy image", () => void copyCapture(c.id), prettyShortcut("CommandOrControl+C"));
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
  const plan = query ? parseDescription(query) : null;
  const [allRaw, foundRaw] = await Promise.all([
    api.listCaptures(),
    plan ? api.searchCaptures({ words: plan.words, from: plan.from, to: plan.to, video: plan.video, edited: plan.edited }) : null,
  ]);
  if (seq !== renderSeq) return;
  const all = allRaw.filter((c) => !pendingDeletes.has(c.id));
  known.clear();
  for (const c of all) known.set(c.id, c);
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
  const count = items.length ? `${items.length} capture${items.length === 1 ? "" : "s"}` : "";
  const understood = plan?.understood.length ? plan.understood.join(" · ") : "";
  $("view-count").textContent = [count, understood].filter(Boolean).join(" · ");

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
  syncPicks();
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
$("make-guide").addEventListener("click", makeGuide);
$("pick-guide").addEventListener("click", makeGuide);
$("pick-clear").addEventListener("click", clearPicks);
$("pick-video").addEventListener("click", talkOver);
$("pick-compare").addEventListener("click", () => void compareTwo());
$("pick-combine").addEventListener("click", () => void combineVideos());
$("mode-video").addEventListener("click", () => capture("video"));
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
    else if (picked.length && $("settings-backdrop").hidden) clearPicks();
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
  $<HTMLInputElement>("set-cursor").checked = settings.captureCursor;
  $<HTMLInputElement>("set-redact").checked = settings.autoRedact;
  $<HTMLInputElement>("set-fixed-w").value = String(settings.fixedWidth);
  $<HTMLInputElement>("set-fixed-h").value = String(settings.fixedHeight);
  renderPresetEditor();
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
  } catch (err) {
    // Settings are saved even when a preset's hotkey is taken.
    settings = await api.getSettings();
    toast(String(err), false, undefined, 6000);
  }
  updateTimerLabel();
  renderPresetList();
}
$<HTMLInputElement>("set-cursor").addEventListener("change", (e) => {
  settings.captureCursor = (e.target as HTMLInputElement).checked;
  void saveSettings();
});
$<HTMLInputElement>("set-redact").addEventListener("change", (e) => {
  settings.autoRedact = (e.target as HTMLInputElement).checked;
  void saveSettings();
});
for (const [id, key] of [["set-fixed-w", "fixedWidth"], ["set-fixed-h", "fixedHeight"]] as const) {
  $<HTMLInputElement>(id).addEventListener("change", (e) => {
    const v = Math.round(Number((e.target as HTMLInputElement).value));
    if (Number.isFinite(v) && v >= 16) settings[key] = Math.min(16000, v);
    (e.target as HTMLInputElement).value = String(settings[key]);
    void saveSettings();
  });
}

// ---------------------------------------------------------------- presets

const MODE_LABELS: Record<PresetMode, string> = {
  region: "Area or window",
  fullscreen: "Full screen",
  scroll: "Scrolling",
  text: "Grab text",
  fixed: "Fixed size",
  repeat: "Repeat last area",
};
const MODE_ICONS: Record<PresetMode, string> = {
  region: "area",
  fullscreen: "screen",
  scroll: "scroll",
  text: "grab_text",
  fixed: "fixed",
  repeat: "repeat",
};
const AFTER_LABELS = { editor: "Open the editor", copy: "Copy to clipboard", library: "Just save it" } as const;

/** "CommandOrControl+Alt+KeyP" → "Ctrl+Alt+P". */
function prettyAccel(accel: string): string {
  if (!accel) return "";
  return prettyShortcut(accel.replace(/Key([A-Z])\b/g, "$1").replace(/Digit(\d)\b/g, "$1"));
}

function renderPresetList() {
  const list = $("preset-list");
  list.replaceChildren();
  for (const p of settings?.presets ?? []) {
    const b = document.createElement("button");
    b.className = "nav-item";
    b.innerHTML = `<span data-icon="${MODE_ICONS[p.mode] ?? "bolt"}"></span><span class="name"></span><kbd class="count"></kbd>`;
    b.querySelector(".name")!.textContent = p.name;
    b.querySelector("kbd")!.textContent = prettyAccel(p.shortcut);
    b.dataset.tip = `${MODE_LABELS[p.mode]}${p.delay ? `, ${p.delay}s delay` : ""} · ${AFTER_LABELS[p.after]}`;
    b.addEventListener("click", () => void api.runPreset(p.id));
    list.append(b);
  }
  hydrateIcons(list, (n) => icon(n, 16));
}

const options = (labels: Record<string, string>, value: string) =>
  Object.entries(labels)
    .map(([v, l]) => `<option value="${v}"${v === value ? " selected" : ""}>${l}</option>`)
    .join("");

let recording: { stop: () => void } | null = null;

function renderPresetEditor() {
  const box = $("preset-editor");
  box.replaceChildren();
  settings.presets.forEach((p, i) => {
    const card = document.createElement("div");
    card.className = "preset-card";
    card.innerHTML = `
      <div class="full"><input type="text" class="p-name" aria-label="Preset name" maxlength="60" />
        <button class="ghost icon-only danger-text p-del" aria-label="Delete preset" data-tip="Delete preset"><span data-icon="trash"></span></button></div>
      <label class="field">Capture<select class="p-mode">${options(MODE_LABELS, p.mode)}</select></label>
      <label class="field">Delay<select class="p-delay">${options({ 0: "None", 1: "1 second", 3: "3 seconds", 5: "5 seconds", 10: "10 seconds" }, String(p.delay))}</select></label>
      <label class="field">Then<select class="p-after">${options(AFTER_LABELS, p.after)}</select></label>
      <div class="opts"><label><input type="checkbox" class="p-cursor" /> Include mouse pointer</label><span class="grow"></span>
        <span class="muted small">Hotkey</span><button class="hotkey-btn p-key"></button></div>`;
    const name = card.querySelector<HTMLInputElement>(".p-name")!;
    name.value = p.name;
    card.querySelector<HTMLInputElement>(".p-cursor")!.checked = p.cursor;
    const keyBtn = card.querySelector<HTMLButtonElement>(".p-key")!;
    const showKey = () => (keyBtn.textContent = p.shortcut ? prettyAccel(p.shortcut) : "None · click to set");
    showKey();
    const update = (patch: Partial<Preset>) => {
      settings.presets[i] = { ...settings.presets[i], ...patch };
      Object.assign(p, patch);
      void saveSettings();
    };
    name.addEventListener("change", () => update({ name: name.value.trim() || "Preset" }));
    card.querySelector<HTMLSelectElement>(".p-mode")!.addEventListener("change", (e) => update({ mode: (e.target as HTMLSelectElement).value as PresetMode }));
    card.querySelector<HTMLSelectElement>(".p-delay")!.addEventListener("change", (e) => update({ delay: Number((e.target as HTMLSelectElement).value) }));
    card.querySelector<HTMLSelectElement>(".p-after")!.addEventListener("change", (e) => update({ after: (e.target as HTMLSelectElement).value as Preset["after"] }));
    card.querySelector<HTMLInputElement>(".p-cursor")!.addEventListener("change", (e) => update({ cursor: (e.target as HTMLInputElement).checked }));
    card.querySelector(".p-del")!.addEventListener("click", () => {
      settings.presets.splice(i, 1);
      void saveSettings().then(renderPresetEditor);
    });
    keyBtn.addEventListener("click", () => {
      recording?.stop();
      keyBtn.classList.add("recording");
      keyBtn.textContent = "Press keys… (Esc cancels, Backspace clears)";
      const onKey = (e: KeyboardEvent) => {
        e.preventDefault();
        e.stopPropagation();
        if (["Control", "Meta", "Alt", "Shift"].includes(e.key)) return;
        if (e.key === "Escape") return stop();
        if (e.key === "Backspace" || e.key === "Delete") {
          stop();
          return update({ shortcut: "" }), showKey();
        }
        const mods = [e.ctrlKey || e.metaKey ? "CommandOrControl" : "", e.altKey ? "Alt" : "", e.shiftKey ? "Shift" : ""].filter(Boolean);
        const fn = /^F\d+$/.test(e.code);
        if (!mods.length && !fn) {
          keyBtn.textContent = "Add Ctrl, Alt or Shift…";
          return;
        }
        stop();
        update({ shortcut: [...mods, e.code].join("+") });
        showKey();
      };
      const stop = () => {
        removeEventListener("keydown", onKey, true);
        keyBtn.classList.remove("recording");
        recording = null;
        showKey();
      };
      addEventListener("keydown", onKey, true);
      recording = { stop };
    });
    box.append(card);
  });
  hydrateIcons(box, (n) => icon(n, 16));
}

$("add-preset").addEventListener("click", () => {
  settings.presets.push({
    id: `p${Date.now().toString(36)}`,
    name: "New preset",
    mode: "region",
    delay: 0,
    cursor: false,
    after: "editor",
    shortcut: "",
  });
  void saveSettings().then(() => {
    renderPresetEditor();
    const cards = document.querySelectorAll<HTMLInputElement>(".preset-card .p-name");
    cards[cards.length - 1]?.select();
  });
});
$("manage-presets").addEventListener("click", () => {
  void openSettings().then(() => $("presets-heading").scrollIntoView({ block: "start" }));
});
$("run-repeat").addEventListener("click", () => capture("repeat"));
void listen<Settings>("settings-changed", (e) => {
  settings = e.payload;
  renderPresetList();
});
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
void listen<[string, boolean, number]>("capture-saved", (e) => {
  const [, copied, hidden] = e.payload ?? ["", false, 0];
  const base = copied ? "Copied to the clipboard and saved to the library" : "Capture saved to the library";
  toast(hidden ? `${base}. Hid ${hidden} private item${hidden === 1 ? "" : "s"}.` : base);
});
// A new capture to clean up before it's copied or opened.
void listen<{ id: string; faces: FaceRect[] }>("auto-redact", async ({ payload }) => {
  let hidden = 0;
  try {
    hidden = await autoRedact(payload.id, payload.faces ?? []);
  } catch (err) {
    console.warn("auto-redact failed", err);
  }
  await api.autoRedactDone(payload.id, hidden).catch(() => undefined);
});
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
  const repeatKey = prettyShortcut(s.repeat);
  $("set-kbd-repeat").textContent = repeatKey;
  $("kbd-repeat").textContent = repeatKey;
  const videoKey = prettyShortcut(s.video);
  $("kbd-video").textContent = videoKey;
  $("set-kbd-video").textContent = videoKey;
  $("mode-video").dataset.tip = `Record an area, a window or the screen, with sound. ${videoKey} again stops it.`;
  $("mode-scroll").dataset.tip = `Capture a long page by scrolling it (${scrollKey})`;
  $("mode-text").dataset.tip = `Select an area and copy its words (${textKey})`;
  $("capture-full").dataset.tip = `Capture the whole screen (${fullKey})`;
  $("capture-region").dataset.tip = "Drag to select an area, or click a window";
  $("hotkey-hint").textContent = `${regionKey} area or window · ${fullKey} full screen · ${libKey} library`;
  settings = await api.getSettings();
  updateTimerLabel();
  renderPresetList();
  await render();
  ocr();
}

void start();

// ---------------------------------------------------------------- updates

let updateBusy = false;

/** Looks for a newer Framecap. Quietly does nothing when offline. */
async function checkForUpdate(fromButton = false) {
  const status = $("update-status");
  if (fromButton) status.textContent = "Checking…";
  try {
    const u = await api.checkUpdate();
    if (u) {
      $("update-text").textContent = `Framecap ${u.version} is ready to install (you have ${u.current}).`;
      $("update-bar").hidden = false;
      status.textContent = `Version ${u.version} is available.`;
    } else if (fromButton) {
      status.textContent = "You have the latest version.";
    }
  } catch (e) {
    console.warn("update check failed", e);
    if (fromButton) status.textContent = `Couldn't check for updates: ${e}`;
  }
}

async function installUpdate() {
  if (updateBusy) return;
  updateBusy = true;
  const go = $<HTMLButtonElement>("update-go");
  const later = $<HTMLButtonElement>("update-later");
  go.disabled = later.disabled = true;
  $("update-text").textContent = "Downloading the update…";
  const off = await listen<number>("update-progress", ({ payload: f }) => {
    $("update-text").textContent = f >= 0 ? `Downloading the update… ${Math.round(f * 100)}%` : "Downloading the update…";
  });
  try {
    await api.installUpdate();
    $("update-text").textContent = "Installing. Framecap will restart in a moment…";
  } catch (e) {
    console.warn("update failed", e);
    $("update-text").textContent = "The update didn't install. Check your internet connection and try again.";
    go.disabled = later.disabled = false;
    go.textContent = "Try again";
  } finally {
    off();
    updateBusy = false;
  }
}

$("update-go").addEventListener("click", () => void installUpdate());
$("update-later").addEventListener("click", () => ($("update-bar").hidden = true));
$("check-updates").addEventListener("click", () => void checkForUpdate(true));
// Check soon after starting, then twice a day for copies left running.
window.setTimeout(() => void checkForUpdate(), 4000);
window.setInterval(() => void checkForUpdate(), 12 * 60 * 60 * 1000);
