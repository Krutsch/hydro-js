import type { RendererHost } from "../dist/renderer.js";

type Texture = { bitmap: HTMLCanvasElement; pattern: CanvasPattern | null };
export type CanvasNode = {
  tag?: "plate" | "hatch";
  value?: string;
  children: CanvasNode[];
  props: Record<string, any>;
  parent?: CanvasRoot | CanvasNode;
  texture?: Texture;
};
export type CanvasRoot = { children: CanvasNode[] };

const sceneWidth = 720;
const sceneHeight = 416;
const mono = '"Courier New", monospace';

function makeHatch(context: CanvasRenderingContext2D): Texture {
  const bitmap = document.createElement("canvas");
  bitmap.width = bitmap.height = 10;
  const ink = bitmap.getContext("2d")!;
  ink.strokeStyle = "#4e3027";
  ink.lineWidth = 1.5;
  ink.beginPath();
  for (const offset of [-10, 0, 10]) {
    ink.moveTo(offset, 10);
    ink.lineTo(offset + 10, 0);
  }
  ink.stroke();
  return { bitmap, pattern: context.createPattern(bitmap, "repeat") };
}

function paintPlate(context: CanvasRenderingContext2D, node: CanvasNode) {
  const { x, y, width, height, fill, number, align, highlighted } = node.props;
  context.beginPath();
  context.roundRect(x, y, width, height, 8);
  context.fillStyle = fill;
  context.fill();
  context.strokeStyle = highlighted ? "#fffef8" : "#27332b";
  context.lineWidth = highlighted ? 3 : 1.5;
  context.stroke();

  const labelX = align === "left" ? x + 24 : x + width - 24;
  context.fillStyle = "#222923";
  context.textAlign = align;
  context.textBaseline = "top";
  context.font = `700 46px ${mono}`;
  context.fillText(number, labelX, y + 23);
  context.font = `700 24px ${mono}`;
  context.fillText(
    node.children.map((child) => child.value ?? "").join(""),
    labelX,
    y + 80,
  );
}

export function createCanvasHost(
  canvas: HTMLCanvasElement,
  onHover: (name?: string) => unknown,
) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D is unavailable");
  const root: CanvasRoot = { children: [] };
  const events = new AbortController();
  const options = { signal: events.signal };
  let frame: number | undefined;
  let closed = false;

  function paint() {
    frame = undefined;
    const density = window.devicePixelRatio;
    const width = Math.max(1, Math.round(canvas.clientWidth * density));
    const height = Math.max(1, Math.round(canvas.clientHeight * density));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context!.setTransform(width / sceneWidth, 0, 0, height / sceneHeight, 0, 0);
    context!.clearRect(0, 0, sceneWidth, sceneHeight);
    for (const node of root.children) {
      if (node.tag === "plate") paintPlate(context!, node);
      if (node.tag === "hatch" && node.texture?.pattern) {
        context!.fillStyle = node.texture.pattern;
        context!.fillRect(474, 274, 119, 46);
      }
    }
    context!.fillStyle = "#000";
  }

  function invalidate() {
    if (!closed && frame === undefined) frame = requestAnimationFrame(paint);
  }

  function remove(parent: CanvasRoot | CanvasNode, node: CanvasNode) {
    const index = parent.children.indexOf(node);
    if (index === -1) throw new Error("Node is not in the given parent");
    parent.children.splice(index, 1);
    delete node.parent;
    invalidate();
  }

  const host: RendererHost<CanvasRoot, CanvasNode, CanvasNode, CanvasNode> = {
    createElement(tag) {
      if (tag !== "plate" && tag !== "hatch") {
        throw new Error(`Unknown Canvas tag: ${tag}`);
      }
      const node: CanvasNode = {
        tag,
        children: [],
        props: Object.create(null),
      };
      if (tag === "hatch") node.texture = makeHatch(context);
      return node;
    },
    createText: (value) => ({ value, children: [], props: {} }),
    createAnchor: () => ({ children: [], props: {} }),
    insert(parent, node, before) {
      if (before !== null && before.parent !== parent) {
        throw new Error("Anchor is not in the given parent");
      }
      if (before === node) return;
      if (node.parent) remove(node.parent, node);
      const index =
        before === null
          ? parent.children.length
          : parent.children.indexOf(before);
      parent.children.splice(index, 0, node);
      node.parent = parent;
      invalidate();
    },
    remove,
    setText(node, value) {
      node.value = value;
      invalidate();
    },
    patchProp(node, name, _previous, next) {
      if (next === undefined) delete node.props[name];
      else node.props[name] = next;
      invalidate();
    },
    disposeNode(node) {
      if (!node.texture) return;
      const { bitmap } = node.texture;
      bitmap.width = bitmap.height = 0;
      delete node.texture;
    },
  };

  function hit(event: MouseEvent) {
    const bounds = canvas.getBoundingClientRect();
    const x = ((event.clientX - bounds.left) * sceneWidth) / bounds.width;
    const y = ((event.clientY - bounds.top) * sceneHeight) / bounds.height;
    return root.children.findLast((node) => {
      if (node.tag !== "plate") return false;
      const plate = node.props;
      return (
        x >= plate.x &&
        x < plate.x + plate.width &&
        y >= plate.y &&
        y < plate.y + plate.height
      );
    });
  }

  const resize = new ResizeObserver(invalidate);
  resize.observe(canvas);
  canvas.addEventListener(
    "pointermove",
    (event) => onHover(hit(event)?.props.name),
    options,
  );
  canvas.addEventListener("pointerleave", () => onHover(), options);
  canvas.addEventListener(
    "click",
    (event) => hit(event)?.props.onPress(),
    options,
  );

  return {
    host,
    root,
    close() {
      closed = true;
      events.abort();
      resize.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      context.setTransform(1, 0, 0, 1, 0, 0);
      context.clearRect(0, 0, canvas.width, canvas.height);
    },
  };
}
