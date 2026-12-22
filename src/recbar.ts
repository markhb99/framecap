// The small bar for a video recording: Record, sound switches, then the
// timer with Pause, Stop and Cancel. It's left out of the video itself.
import { listen } from "@tauri-apps/api/event";
import { api, hydrateIcons, type RecStatus, type RecSound } from "./ipc.ts";
import { icon } from "./icons.ts";

hydrateIcons(document, icon);
const $ = (id: string) => document.getElementById(id) as HTMLElement;
const body = document.body;
const size = new URLSearchParams(location.search).get("size") ?? "";
$("sub").textContent = size ? `${size} area` : "";

let sound: RecSound = { mic: true, system: true, cursor: true, effects: false, transcribe: false };
function syncToggles() {
  $("mic").setAttribute("aria-pressed", String(sound.mic));
  $("sys").setAttribute("aria-pressed", String(sound.system));
  $("ptr").setAttribute("aria-pressed", String(sound.cursor));
  $("fx").setAttribute("aria-pressed", String(sound.effects));
  $("tr").setAttribute("aria-pressed", String(sound.transcribe));
}
void api.recSound().then((s) => {
  sound = s;
  syncToggles();
});
const flip = (key: keyof RecSound) => () => {
  sound = { ...sound, [key]: !sound[key] };
  syncToggles();
  void api.setRecSound(sound);
};
$("mic").addEventListener("click", flip("mic"));
$("sys").addEventListener("click", flip("system"));
$("ptr").addEventListener("click", flip("cursor"));
$("fx").addEventListener("click", flip("effects"));
$("tr").addEventListener("click", flip("transcribe"));

const time = (s: number) => {
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

$("rec").addEventListener("click", () => {
  body.dataset.state = "countdown";
  $("time").textContent = "3";
  $("sub").textContent = "Starting…";
  void api.recStart().catch((e) => {
    body.dataset.state = "ready";
    $("sub").textContent = String(e);
  });
});
let drawing = false;
$("draw").addEventListener("click", () => {
  void api.recDraw(!drawing).catch((e) => ($("sub").textContent = String(e)));
});
void listen<boolean>("draw-mode", ({ payload }) => {
  drawing = payload;
  $("draw").setAttribute("aria-pressed", String(drawing));
});
let paused = false;
$("pause").addEventListener("click", () => void api.recControl(paused ? "resume" : "pause"));
$("stop").addEventListener("click", () => void api.recControl("stop"));
$("cancel").addEventListener("click", () => void api.recControl("cancel"));
addEventListener("keydown", (e) => {
  if (e.key === "Escape") void api.recControl("cancel");
  if (e.key === "Enter" && body.dataset.state === "ready") $("rec").click();
});

void listen<RecStatus>("rec-status", ({ payload: s }) => {
  body.dataset.state = s.state;
  paused = s.state === "paused";
  if ($("pause").dataset.shown !== (paused ? "play" : "pause")) {
    $("pause").dataset.shown = paused ? "play" : "pause";
    $("pause").innerHTML = icon(paused ? "play" : "pause", 18);
  }
  $("pause").dataset.tip = paused ? "Resume" : "Pause";
  if (s.state === "countdown") {
    $("time").textContent = String(s.seconds);
    $("sub").textContent = "Recording starts…";
  } else if (s.state === "saving") {
    $("time").textContent = time(s.seconds);
    $("sub").textContent = "Saving…";
  } else {
    $("time").textContent = time(s.seconds);
    $("sub").textContent = s.warnings.length ? s.warnings.join(" · ") : paused ? "Paused" : "Recording";
  }
});
