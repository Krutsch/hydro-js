import { createRenderer, getValue, reactive, unset } from "../dist/renderer.js";
import { buildCanvasScene, type PlateName } from "./canvas-scene.js";
import { createCanvasHost } from "./canvas-host.js";

const query = <Element extends HTMLElement>(selector: string) =>
  document.querySelector<Element>(selector)!;

const canvas = query<HTMLCanvasElement>("#scene");
const order = query<HTMLFieldSetElement>("#order");
const hatch = query<HTMLInputElement>("#hatch");
const mountButton = query<HTMLButtonElement>("#mount");
const status = query<HTMLOutputElement>("#scene-status");
const radios = [...order.querySelectorAll<HTMLInputElement>("input")];
const front = reactive(
  radios.find((radio) => radio.checked)!.value as PlateName,
);
const showHatch = reactive(hatch.checked);
const hover = reactive<PlateName | "">("");
let stopCanvas: (() => void) | undefined;
let disposeDOMView: (() => void) | undefined;

function selectFront(name: PlateName) {
  for (const radio of radios) radio.checked = radio.value === name;
  front(name);
}

function mountScene() {
  const adapter = createCanvasHost(canvas, (name = "") =>
    hover(name as PlateName | ""),
  );
  const ui = createRenderer(adapter.host);

  try {
    const unmount = ui.mount(adapter.root, () =>
      buildCanvasScene(ui, { front, showHatch, hover, selectFront }),
    );
    return () => {
      try {
        unmount();
      } finally {
        adapter.close();
        hover("");
      }
    };
  } catch (error) {
    adapter.close();
    throw error;
  }
}

function setMounted(mounted: boolean) {
  if (mounted) stopCanvas = mountScene();
  else {
    stopCanvas?.();
    stopCanvas = undefined;
  }
  order.disabled = hatch.disabled = !mounted;
  canvas.toggleAttribute("data-mounted", mounted);
  status.toggleAttribute("data-mounted", mounted);
  status.value = mounted ? "Scene mounted" : "Scene unmounted";
  mountButton.textContent = mounted ? "Unmount scene" : "Mount scene";
}

async function enableDOMView() {
  const { html, render } = await import("../dist/library.js");
  const section = query("#dom-view");
  const outlet = query("#dom-content");
  const toggleButton = query<HTMLButtonElement>("#dom-mount");
  const swap = () => selectFront(getValue(front) === "jade" ? "coral" : "jade");
  let unmount: (() => void) | undefined;

  function toggle() {
    if (unmount) {
      unmount();
      unmount = undefined;
    } else {
      const view = html`
        <div class="dom-state">
          <p>
            Front layer
            <output class="dom-layer" data-layer="${front}">${front}</output>
          </p>
          <button type="button" onclick="${swap}">Swap front layer</button>
        </div>
      `;
      const anchor = document.createElement("span");
      outlet.append(anchor);
      unmount = render(view, anchor, false) as () => void;
    }
    toggleButton.textContent = unmount ? "Unmount DOM view" : "Mount DOM view";
  }

  toggle();
  section.hidden = false;
  toggleButton.addEventListener("click", toggle);
  return () => {
    toggleButton.removeEventListener("click", toggle);
    unmount?.();
  };
}

order.addEventListener("change", (event) =>
  selectFront((event.target as HTMLInputElement).value as PlateName),
);
hatch.addEventListener("change", () => showHatch(hatch.checked));
mountButton.addEventListener("click", () => setMounted(!stopCanvas));
window.addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  disposeDOMView?.();
  setMounted(false);
  unset(front);
  unset(showHatch);
  unset(hover);
});
setMounted(true);
mountButton.disabled = false;
if (new URLSearchParams(location.search).get("view") === "shared") {
  disposeDOMView = await enableDOMView();
}
