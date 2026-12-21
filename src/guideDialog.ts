// The "Make a guide" dialog: choose a template, add a title and a caption for
// each capture, watch the preview, then save the result as a new capture.

import { api, canvasToPng, fileUrl, toast, type CaptureMeta } from "./ipc.ts";
import { icon } from "./icons.ts";
import { ACCENTS, renderGuide, TEMPLATES, type Template } from "./guide.ts";

interface Item {
  meta: CaptureMeta;
  image: ImageBitmap;
  caption: string;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
};

let open = false;

/** Opens the dialog for these captures, in this order. `done` runs after a guide is made. */
export async function openGuideDialog(caps: CaptureMeta[], done: () => void) {
  if (open || !caps.length) return;
  open = true;
  let items: Item[];
  try {
    items = await Promise.all(
      caps.map(async (meta) => ({
        meta,
        image: await createImageBitmap(new Blob([await api.readImage(meta.id)], { type: "image/png" })),
        caption: "",
      })),
    );
  } catch (err) {
    open = false;
    toast(`Couldn't load those captures: ${err}`, false);
    return;
  }

  let template = (localStorage.getItem("guideTemplate") as Template) || "steps";
  if (!TEMPLATES.some((t) => t.id === template)) template = "steps";
  if (items.length === 2 && !localStorage.getItem("guideTemplate")) template = "compare";
  let accent = localStorage.getItem("guideAccent") || ACCENTS[0];
  let title = "";

  const backdrop = el("div", "modal-backdrop");
  const modal = el("div", "modal guide-modal");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", "Make a guide");
  const header = el("header");
  const h2 = el("h2", "", "Make a guide");
  const close = el("button", "ghost icon-only");
  close.innerHTML = icon("close", 18);
  close.setAttribute("aria-label", "Close");
  header.append(h2, close);

  const body = el("div", "guide-body");
  const side = el("div", "guide-side");
  const previewWrap = el("div", "guide-preview");

  // Template
  side.append(el("h3", "", "Template"));
  const tplRow = el("div", "guide-templates");
  const tplButtons = TEMPLATES.map((t) => {
    const b = el("button", "guide-tpl");
    b.dataset.tpl = t.id;
    b.innerHTML = `<span class="tpl-art tpl-${t.id}"><i></i><i></i><i></i><i></i></span>`;
    b.append(el("span", "tpl-label", t.label));
    b.title = t.help;
    b.addEventListener("click", () => {
      template = t.id;
      localStorage.setItem("guideTemplate", t.id);
      sync();
    });
    tplRow.append(b);
    return b;
  });
  const tplHelp = el("p", "muted small guide-help");
  side.append(tplRow, tplHelp);

  // Title and colour
  side.append(el("h3", "", "Title"));
  const titleInput = el("input", "guide-title");
  titleInput.type = "text";
  titleInput.placeholder = "How to … (optional)";
  titleInput.addEventListener("input", () => {
    title = titleInput.value;
    schedule();
  });
  side.append(titleInput);
  side.append(el("h3", "", "Colour"));
  const swatches = el("div", "guide-swatches");
  const swatchButtons = ACCENTS.map((c) => {
    const b = el("button", "guide-swatch");
    b.style.background = c;
    b.setAttribute("aria-label", `Colour ${c}`);
    b.addEventListener("click", () => {
      accent = c;
      localStorage.setItem("guideAccent", c);
      sync();
    });
    swatches.append(b);
    return b;
  });
  side.append(swatches);

  // Steps
  const stepsHead = el("h3", "", "Steps");
  const stepList = el("div", "guide-steps");
  const compareNote = el("p", "muted small guide-help");
  side.append(stepsHead, compareNote, stepList);

  const footer = el("footer", "guide-footer");
  const sizeNote = el("span", "muted small");
  const spacer = el("span", "spacer");
  const cancel = el("button", "", "Cancel");
  const create = el("button", "primary", "Create guide");
  footer.append(sizeNote, spacer, cancel, create);

  body.append(side, previewWrap);
  modal.append(header, body, footer);
  backdrop.append(modal);
  document.body.append(backdrop);
  titleInput.focus();

  function buildSteps() {
    stepList.replaceChildren(
      ...items.map((it, i) => {
        const row = el("div", "guide-step");
        const num = el("span", "guide-num", String(i + 1));
        num.style.background = accent;
        const th = el("img", "guide-thumb");
        th.src = fileUrl(it.meta.thumbPath);
        th.alt = "";
        const cap = el("textarea", "guide-caption");
        cap.rows = 2;
        cap.value = it.caption;
        cap.placeholder = template === "compare" ? (i === 0 ? "Before" : "After") : `What to do in step ${i + 1}`;
        cap.addEventListener("input", () => {
          it.caption = cap.value;
          schedule();
        });
        const tools = el("div", "guide-step-tools");
        const mk = (label: string, text: string, fn: () => void, disabled = false) => {
          const b = el("button", "ghost icon-only", text);
          b.setAttribute("aria-label", label);
          b.title = label;
          b.disabled = disabled;
          b.addEventListener("click", fn);
          tools.append(b);
        };
        mk("Move up", "↑", () => move(i, -1), i === 0);
        mk("Move down", "↓", () => move(i, 1), i === items.length - 1);
        mk("Leave out", "×", () => {
          items.splice(i, 1);
          if (!items.length) finish();
          else sync();
        });
        row.append(num, th, cap, tools);
        return row;
      }),
    );
  }

  function move(i: number, d: number) {
    const j = i + d;
    if (j < 0 || j >= items.length) return;
    [items[i], items[j]] = [items[j], items[i]];
    sync();
  }

  let canvas: HTMLCanvasElement | null = null;
  function preview() {
    canvas = renderGuide(
      items.map((it, i) => ({
        image: it.image,
        caption: it.caption || (template === "compare" ? (i === 0 ? "Before" : "After") : ""),
      })),
      { template, title, accent },
    );
    canvas.className = "guide-canvas";
    previewWrap.replaceChildren(canvas);
    sizeNote.textContent = `${canvas.width} × ${canvas.height}`;
  }
  let timer = 0;
  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(preview, 160);
  }

  function sync() {
    for (const b of tplButtons) b.setAttribute("aria-pressed", String(b.dataset.tpl === template));
    swatchButtons.forEach((b, i) => b.setAttribute("aria-pressed", String(ACCENTS[i] === accent)));
    tplHelp.textContent = TEMPLATES.find((t) => t.id === template)!.help;
    compareNote.hidden = !(template === "compare" && items.length !== 2);
    compareNote.textContent =
      items.length < 2 ? "Pick two captures for before and after." : `Only the first two are used. Put the before one first.`;
    stepsHead.textContent = template === "compare" ? "Captures" : `Steps (${items.length})`;
    buildSteps();
    preview();
  }

  function finish() {
    clearTimeout(timer);
    backdrop.remove();
    removeEventListener("keydown", onKey, true);
    for (const it of items) it.image.close();
    open = false;
  }
  function onKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.stopPropagation();
      finish();
    }
  }
  addEventListener("keydown", onKey, true);
  close.addEventListener("click", finish);
  cancel.addEventListener("click", finish);
  backdrop.addEventListener("mousedown", (e) => {
    if (e.target === backdrop) finish();
  });
  create.addEventListener("click", async () => {
    create.disabled = true;
    create.textContent = "Creating…";
    try {
      clearTimeout(timer);
      preview();
      const png = await canvasToPng(canvas!);
      const name = title.trim() || (template === "compare" ? "Before and after" : "Step-by-step guide");
      await api.addImage(png, name);
      finish();
      done();
      toast("Guide created. It's in your library and open in the editor.");
    } catch (err) {
      create.disabled = false;
      create.textContent = "Create guide";
      toast(`Couldn't create the guide: ${err}`, false);
    }
  });

  sync();
}
