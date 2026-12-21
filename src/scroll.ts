// The small bar shown while a scrolling capture runs.
import { listen } from "@tauri-apps/api/event";
import { api } from "./ipc.ts";

interface Status {
  height: number;
  width: number;
  manual: boolean;
  finishing: boolean;
}

const title = document.getElementById("title")!;
const sub = document.getElementById("sub")!;
const done = document.getElementById("done") as HTMLButtonElement;

void listen<Status>("scroll-status", ({ payload: s }) => {
  if (s.finishing) {
    title.textContent = "Finishing…";
    sub.textContent = `${s.width} × ${s.height} px`;
    done.disabled = true;
    return;
  }
  title.textContent = s.manual ? "Scroll the page now" : "Scrolling…";
  sub.textContent = s.manual
    ? `Scroll slowly, then press Done · ${s.height} px so far`
    : `${s.height} px so far · stops at the end, or press Done`;
});

done.addEventListener("click", () => void api.scrollControl("done"));
document.getElementById("cancel")!.addEventListener("click", () => void api.scrollControl("cancel"));
addEventListener("keydown", (e) => {
  if (e.key === "Escape") void api.scrollControl("cancel");
  if (e.key === "Enter") void api.scrollControl("done");
});
