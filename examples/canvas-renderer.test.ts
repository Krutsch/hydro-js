import { assert } from "@esm-bundle/chai";
import { createRenderer, reactive, unset } from "../dist/renderer.js";
import {
  verifyBindingLifetime,
  verifyHostOrdering,
} from "../dist/testRendererContract.js";
import { createCanvasHost } from "./canvas-host.js";

declare function describe(name: string, body: () => void): void;
declare function it(name: string, body: () => unknown): void;

function canvasFixture(onHover: (name?: string) => unknown) {
  const canvas = document.createElement("canvas");
  canvas.width = 720;
  canvas.height = 416;
  document.body.append(canvas);
  const adapter = createCanvasHost(canvas, onHover);
  return {
    ...adapter,
    canvas,
    dispose() {
      adapter.close();
      canvas.remove();
    },
  };
}

describe("Canvas renderer adapter", () => {
  it("preserves node order, replaces handlers, and stops dispatch after unmount", async () => {
    const adapter = canvasFixture(() => {});
    const { canvas, host, root } = adapter;
    const outside = host.createText("outside");
    host.insert(root, outside, null);
    try {
      verifyHostOrdering(host, root, () => root.children);
      await verifyBindingLifetime({
        host,
        root,
        tag: "plate",
        props: {
          x: 0,
          y: 0,
          width: 150,
          height: 150,
          fill: "#000",
          number: "01",
          align: "left",
        },
        children: (node) => node.children,
        text: (node) => node.value,
        handler: (plate) => plate.props.onPress,
        press() {
          const bounds = canvas.getBoundingClientRect();
          canvas.dispatchEvent(
            new MouseEvent("click", {
              clientX: bounds.left + bounds.width / 10,
              clientY: bounds.top + bounds.height / 10,
            }),
          );
        },
      });
      assert.strictEqual(root.children[0], outside);
    } finally {
      adapter.dispose();
    }
  });

  it("releases retired bitmaps and detaches the pointer handler on close", async () => {
    let hovers = 0;
    const { canvas, host, root, dispose } = canvasFixture(() => hovers++);
    const ui = createRenderer(host);
    const visible = reactive(true);
    const stop = ui.mount(root, () =>
      ui.block(visible, (show) => (show ? ui.h("hatch") : null)),
    );
    const hover = () => canvas.dispatchEvent(new PointerEvent("pointermove"));
    const [first] = root.children;
    const original = first.texture!.bitmap;
    try {
      assert.isAbove(original.width, 0);
      hover();
      assert.strictEqual(hovers, 1);

      visible(false);
      await Promise.resolve();
      assert.deepEqual([original.width, original.height], [0, 0]);
      assert.isUndefined(first.texture);
      visible(true);
      await Promise.resolve();
      const [replacement] = root.children;
      const next = replacement.texture!.bitmap;
      assert.notStrictEqual(next, original);
      assert.isAbove(next.width, 0);

      stop();
      stop();
      assert.deepEqual([next.width, next.height], [0, 0]);
      assert.isUndefined(replacement.texture);
      assert.isEmpty(root.children);
    } finally {
      stop();
      unset(visible);
      dispose();
    }
    hover();
    assert.strictEqual(hovers, 1);
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#aabbcc";
    context.fillRect(0, 0, 1, 1);
    await new Promise(requestAnimationFrame);
    assert.deepEqual(
      [...context.getImageData(0, 0, 1, 1).data],
      [170, 187, 204, 255],
    );
  });
});

async function visitPreview(
  shared: boolean,
  verify: (doc: Document, view: Window) => Promise<void>,
) {
  const frame = document.createElement("iframe");
  const url = new URL("./canvas-layers.html", import.meta.url);
  if (shared) url.searchParams.set("view", "shared");
  frame.src = url.href;
  frame.width = "660";
  frame.height = "760";
  try {
    const loaded = new Promise((resolve) =>
      frame.addEventListener("load", resolve, { once: true }),
    );
    document.body.append(frame);
    await loaded;
    await verify(frame.contentDocument!, frame.contentWindow!);
  } catch (error) {
    const scripts = frame
      .contentWindow!.performance.getEntriesByType("resource")
      .filter(
        (entry) =>
          (entry as PerformanceResourceTiming).initiatorType === "script",
      )
      .map(
        (entry) =>
          `${new URL(entry.name).pathname} (${(entry as PerformanceResourceTiming).responseStatus})`,
      );
    throw new Error(
      `${(error as Error).message}; iframe scripts: ${scripts.join(", ")}`,
      { cause: error },
    );
  } finally {
    frame.remove();
  }
}

async function waitFor(check: () => boolean, message: string) {
  const deadline = performance.now() + 3000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const colors = {
  jade: "169,225,142,255",
  coral: "255,153,125,255",
  blank: "0,0,0,0",
};

function frontPixel(doc: Document) {
  const canvas = doc.querySelector<HTMLCanvasElement>("#scene")!;
  return canvas
    .getContext("2d")!
    .getImageData(
      Math.round((canvas.width * 355) / 720),
      Math.round((canvas.height * 213) / 416),
      1,
      1,
    )
    .data.join(",");
}

describe("Layer Stack preview", () => {
  it("keeps Canvas-only mode free of the DOM renderer", async () => {
    await visitPreview(false, async (doc, view) => {
      await waitFor(
        () => frontPixel(doc) === colors.coral,
        "Canvas-only preview did not paint",
      );
      const paths = view.performance
        .getEntriesByType("resource")
        .map((entry) => new URL(entry.name).pathname);
      assert.isTrue(doc.querySelector<HTMLElement>("#dom-view")!.hidden);
      assert.include(paths, "/dist/renderer.js");
      assert.notInclude(paths, "/dist/library.js");
    });
  });

  it("shares state across independent DOM and Canvas mounts", async () => {
    await visitPreview(true, async (doc) => {
      const root = doc.querySelector<HTMLElement>("#dom-content")!;
      const output = () => root.querySelector("output");
      const swap = () => root.querySelector("button")!;
      const domMount = doc.querySelector<HTMLButtonElement>("#dom-mount")!;
      const sceneMount = doc.querySelector<HTMLButtonElement>("#mount")!;
      const jade = doc.querySelector<HTMLInputElement>(
        '[name="front"][value="jade"]',
      )!;
      const coral = doc.querySelector<HTMLInputElement>(
        '[name="front"][value="coral"]',
      )!;
      const waitForLayer = (layer: string) =>
        waitFor(
          () =>
            output()?.textContent === layer &&
            output()!.dataset.layer === layer,
          `DOM layer did not update to ${layer}`,
        );
      const waitForPixel = (layer: keyof typeof colors) =>
        waitFor(
          () => frontPixel(doc) === colors[layer],
          `Canvas layer did not update to ${layer}`,
        );

      await waitForLayer("coral");
      await waitForPixel("coral");
      swap().click();
      await waitForPixel("jade");
      await waitForLayer("jade");
      coral.click();
      await waitForLayer("coral");
      const retiredOutput = output()!;
      const retiredSwap = swap();

      domMount.click();
      assert.isEmpty(root.children);
      jade.click();
      await waitForPixel("jade");
      assert.strictEqual(retiredOutput.textContent, "coral");
      assert.strictEqual(retiredOutput.dataset.layer, "coral");
      retiredSwap.click();
      assert.isTrue(jade.checked);
      domMount.click();
      await waitForLayer("jade");

      const liveOutput = output();
      sceneMount.click();
      await waitForPixel("blank");
      swap().click();
      await waitForLayer("coral");
      assert.strictEqual(output(), liveOutput);
      assert.strictEqual(frontPixel(doc), colors.blank);
      sceneMount.click();
      await waitForPixel("coral");
    });
  });
});
