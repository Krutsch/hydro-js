import { argv, stdin, stdout } from "node:process";
import {
  clearLine,
  cursorTo,
  emitKeypressEvents,
  type Key,
} from "node:readline";
import { pathToFileURL } from "node:url";
import {
  createRenderer,
  getValue,
  reactive,
  unset,
  type RendererHost,
} from "hydro-js/renderer";

type TerminalNode = {
  tag?: string;
  value?: string;
  children?: TerminalNode[];
  props?: Record<string, any>;
  parent?: TerminalRoot | TerminalNode;
};
type TerminalRoot = { children: TerminalNode[] };
type Output = NodeJS.WriteStream;

function textContent(node: TerminalNode): string {
  return node.children
    ? node.children.map(textContent).join("")
    : (node.value ?? "");
}

export function createTerminalHost(output: Output) {
  const root: TerminalRoot = { children: [] };
  let queued = false;
  let closed = false;
  let painted = false;

  function eraseLine() {
    cursorTo(output, 0);
    clearLine(output, 0);
  }

  function redraw() {
    if (queued || closed) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (closed) return;
      const labels = root.children
        .map((node) => ({
          text: textContent(node),
          key: node.props?.key,
        }))
        .filter(({ text }) => text);
      const full = labels.map(({ text }) => text).join("  ");
      const compact = labels
        .map(({ text, key }) => (key ? `[${key}]` : text))
        .join(" ");
      const width = (output.columns || 80) - 1;
      const status = (labels[0]?.text ?? "").slice(0, width);
      eraseLine();
      output.write(
        full.length <= width
          ? full
          : compact.length <= width
            ? compact
            : status,
      );
      painted = true;
    });
  }

  function remove(parent: TerminalRoot | TerminalNode, node: TerminalNode) {
    const position = parent.children!.indexOf(node);
    if (position === -1) throw new Error("Node is not in the given parent");
    parent.children!.splice(position, 1);
    delete node.parent;
    redraw();
  }

  const host: RendererHost<
    TerminalRoot,
    TerminalNode,
    TerminalNode,
    TerminalNode
  > = {
    createElement: (tag) => ({ tag, children: [], props: Object.create(null) }),
    createText: (value) => ({ value }),
    createAnchor: () => ({}),
    insert(parent, node, before) {
      if (before !== null && before.parent !== parent) {
        throw new Error("Anchor is not in the given parent");
      }
      if (node === before) return;
      if (node.parent) remove(node.parent, node);
      const position =
        before === null
          ? parent.children!.length
          : parent.children!.indexOf(before);
      parent.children!.splice(position, 0, node);
      node.parent = parent;
      redraw();
    },
    remove,
    setText(node, value) {
      node.value = value;
      redraw();
    },
    patchProp(node, name, _previous, next) {
      if (next === undefined) delete node.props![name];
      else node.props![name] = next;
      redraw();
    },
  };

  return {
    host,
    root,
    redraw,
    press(key: string) {
      const action = root.children.find(
        (node) => node.tag === "action" && node.props!.key === key,
      );
      action?.props!.onPress?.();
    },
    close() {
      closed = true;
      if (painted) eraseLine();
    },
  };
}

async function run() {
  if (!stdin.isTTY || !stdout.isTTY) {
    console.error("Run the terminal counter in an interactive terminal.");
    process.exitCode = 1;
    return;
  }

  const terminal = createTerminalHost(stdout);
  const ui = createRenderer(terminal.host);
  const count = reactive(0);
  const {
    promise: done,
    resolve: exit,
    reject: fail,
  } = Promise.withResolvers<number>();
  let acceptingKeys = true;
  function finish(code: number) {
    acceptingKeys = false;
    exit(code);
  }
  const quit = () => finish(0);
  const interrupt = () => finish(130);
  const terminate = () => finish(143);
  const wasRaw = stdin.isRaw;

  function keypress(character: string, key: Key) {
    if (!acceptingKeys) return;
    if (key.ctrl && key.name === "c") return interrupt();
    if (key.ctrl || key.meta) return;
    const action =
      key.name === "up"
        ? "+"
        : key.name === "down"
          ? "-"
          : character === "+" || character === "-"
            ? character
            : key.name;
    try {
      if (action) terminal.press(action);
    } catch (error) {
      acceptingKeys = false;
      fail(error);
    }
  }

  const unmount = ui.mount(terminal.root, () => [
    ui.h("label", null, "Counter: ", ui.bind(count)),
    ui.h(
      "action",
      {
        key: "+",
        onPress: () => count((value?: number) => (value ?? 0) + 1),
      },
      "[+] Increase",
    ),
    ui.h(
      "action",
      {
        key: "-",
        onPress: () => count((value?: number) => (value ?? 0) - 1),
      },
      "[-] Decrease",
    ),
    ui.h(
      "action",
      { key: "r", onPress: () => count(0) },
      ui.block(count, (value?: number) => (value ? "[r] Reset" : null)),
    ),
    ui.h("action", { key: "q", onPress: quit }, "[q] Quit"),
  ]);

  let finalCount: number | undefined;
  try {
    emitKeypressEvents(stdin);
    stdin.on("keypress", keypress);
    stdin.once("end", quit);
    stdout.on("resize", terminal.redraw);
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", terminate);
    stdin.setRawMode(true);
    stdin.resume();
    process.exitCode = await done;
    finalCount = getValue(count);
  } finally {
    stdin.off("keypress", keypress);
    stdin.off("end", quit);
    stdout.off("resize", terminal.redraw);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    stdin.pause();
    try {
      if (stdin.isRaw !== wasRaw) stdin.setRawMode(wasRaw);
    } finally {
      try {
        unmount();
      } finally {
        unset(count);
        terminal.close();
      }
    }
  }
  stdout.write(`Counter: ${finalCount}\n`);
}

if (
  import.meta.main ??
  (argv[1] && import.meta.url === pathToFileURL(argv[1]).href)
) {
  await run();
}
