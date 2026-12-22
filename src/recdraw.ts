// The see-through window over the area being recorded. While drawing is on
// it takes the mouse; the marks are sent to the recorder, which lays them
// over the video (this window itself is kept out of the recording).
import { listen } from "@tauri-apps/api/event";
import { api, hydrateIcons } from "./ipc.ts";
import { icon } from "./icons.ts";

hydrateIcons(document, icon);
const canvas = document.getElementById("ink") as HTMLCanvasElement;
const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
const body = document.body;

type Tool = "arrow" | "rect" | "pen" | "step";
type Mark = { tool: Tool; color: string; pts: [number, number][]; n?: number };
const marks: Mark[] = [];
let tool: Tool = "arrow";
let color = "#ef2b2d";
let live: Mark | null = null;
let on = false;

function fit() {
  const dpr = devicePixelRatio || 1;
  canvas.width = Math.round(innerWidth * dpr);
  canvas.height = Math.round(innerHeight * dpr);
  render();
  send();
}
addEventListener("resize", fit);

function arrow(m: Mark, w: number) {
  const [a, b] = [m.pts[0], m.pts[m.pts.length - 1]];
  const ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
  const head = Math.max(14, w * 3.4);
  ctx.beginPath();
  ctx.moveTo(a[0], a[1]);
  ctx.lineTo(b[0] - Math.cos(ang) * head * 0.6, b[1] - Math.sin(ang) * head * 0.6);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(b[0], b[1]);
  ctx.lineTo(b[0] - head * Math.cos(ang - 0.45), b[1] - head * Math.sin(ang - 0.45));
  ctx.lineTo(b[0] - head * Math.cos(ang + 0.45), b[1] - head * Math.sin(ang + 0.45));
  ctx.closePath();
  ctx.fill();
}

function draw(m: Mark) {
  const w = 5;
  ctx.strokeStyle = ctx.fillStyle = m.color;
  ctx.lineWidth = w;
  ctx.lineCap = ctx.lineJoin = "round";
  ctx.shadowColor = "rgba(0,0,0,0.35)";
  ctx.shadowBlur = 4;
  const [a, b] = [m.pts[0], m.pts[m.pts.length - 1]];
  if (m.tool === "arrow") arrow(m, w);
  else if (m.tool === "rect") {
    ctx.beginPath();
    ctx.roundRect(Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(b[0] - a[0]), Math.abs(b[1] - a[1]), 6);
    ctx.stroke();
  } else if (m.tool === "pen") {
    ctx.beginPath();
    m.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.stroke();
  } else {
    const r = 17;
    ctx.beginPath();
    ctx.arc(a[0], a[1], r, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.fillStyle = "#fff";
    ctx.font = "700 19px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(m.n), a[0], a[1] + 1);
  }
  ctx.shadowBlur = 0;
}

function render() {
  const dpr = canvas.width / Math.max(1, innerWidth);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  for (const m of marks) draw(m);
  if (live) draw(live);
}

// Send the marks to the recorder: only the box that holds them, at most a
// few times a second while drawing.
let sendTimer = 0;
let lastSent = 0;
function send() {
  clearTimeout(sendTimer);
  const wait = Math.max(0, 150 - (performance.now() - lastSent));
  sendTimer = window.setTimeout(() => {
    lastSent = performance.now();
    const all = live ? [...marks, live] : marks;
    if (!all.length) {
      void api.recInk(canvas.width, canvas.height, 0, 0, 0, 0, new Uint8Array());
      return;
    }
    const dpr = canvas.width / Math.max(1, innerWidth);
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const m of all)
      for (const [x, y] of m.pts) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x);
        y1 = Math.max(y1, y);
      }
    const pad = 30;
    const bx = Math.max(0, Math.floor((x0 - pad) * dpr));
    const by = Math.max(0, Math.floor((y0 - pad) * dpr));
    const bw = Math.min(canvas.width, Math.ceil((x1 + pad) * dpr)) - bx;
    const bh = Math.min(canvas.height, Math.ceil((y1 + pad) * dpr)) - by;
    if (bw <= 0 || bh <= 0) return;
    const px = ctx.getImageData(bx, by, bw, bh).data;
    void api.recInk(canvas.width, canvas.height, bx, by, bw, bh, new Uint8Array(px.buffer));
  }, wait);
}

const nextStep = () => marks.filter((m) => m.tool === "step").length + 1;

canvas.addEventListener("pointerdown", (e) => {
  if (!on || e.button !== 0) return;
  canvas.setPointerCapture(e.pointerId);
  live = { tool, color, pts: [[e.clientX, e.clientY]] };
  if (tool === "step") {
    live.n = nextStep();
    marks.push(live);
    live = null;
    render();
    send();
  }
});
canvas.addEventListener("pointermove", (e) => {
  if (!live) return;
  const p: [number, number] = [e.clientX, e.clientY];
  if (live.tool === "pen") live.pts.push(p);
  else live.pts[1] = p;
  render();
  send();
});
const finish = () => {
  if (!live) return;
  const [a, b] = [live.pts[0], live.pts[live.pts.length - 1]];
  if (live.pts.length > 1 && Math.hypot(b[0] - a[0], b[1] - a[1]) > 4) marks.push(live);
  live = null;
  render();
  send();
};
canvas.addEventListener("pointerup", finish);
canvas.addEventListener("pointercancel", finish);

function setTool(t: Tool) {
  tool = t;
  document.querySelectorAll<HTMLElement>("[data-tool]").forEach((b) => b.classList.toggle("on", b.dataset.tool === t));
}
function setColor(c: string) {
  color = c;
  document.querySelectorAll<HTMLElement>("[data-color]").forEach((b) => b.classList.toggle("on", b.dataset.color === c));
}
document.querySelectorAll<HTMLElement>("[data-tool]").forEach((b) => b.addEventListener("click", () => setTool(b.dataset.tool as Tool)));
document.querySelectorAll<HTMLElement>("[data-color]").forEach((b) => b.addEventListener("click", () => setColor(b.dataset.color!)));
const undo = () => {
  marks.pop();
  render();
  send();
};
const clear = () => {
  marks.length = 0;
  render();
  send();
};
document.getElementById("undo")!.addEventListener("click", undo);
document.getElementById("clear")!.addEventListener("click", clear);
document.getElementById("done")!.addEventListener("click", () => void api.recDraw(false));
addEventListener("keydown", (e) => {
  if (e.key === "Escape") void api.recDraw(false);
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") undo();
  else if (e.key === "c" || e.key === "C") clear();
  else {
    const t = ({ a: "arrow", b: "rect", p: "pen", n: "step" } as Record<string, Tool>)[e.key.toLowerCase()];
    if (t) setTool(t);
  }
});

void listen<boolean>("draw-mode", ({ payload }) => {
  on = payload;
  body.dataset.on = String(on);
});
body.dataset.on = "true";
on = true;
fit();
