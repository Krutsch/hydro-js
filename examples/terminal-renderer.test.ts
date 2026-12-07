import assert from "node:assert/strict";
import { test } from "node:test";
import { createRenderer, reactive, unset } from "hydro-js/renderer";
import {
  verifyBindingLifetime,
  verifyHostOrdering,
} from "../dist/testRendererContract.js";
import { createTerminalHost } from "./terminal-counter.js";

function terminalFixture() {
  const writes: string[] = [];
  const output = {
    columns: 80,
    write(data: string) {
      writes.push(data);
      return true;
    },
  };
  return {
    ...createTerminalHost(output as unknown as NodeJS.WriteStream),
    writes,
  };
}

test("terminal host preserves order and cleans up bindings", async () => {
  const terminal = terminalFixture();
  const { host, root } = terminal;
  const outside = host.createText("outside");
  host.insert(root, outside, null);
  try {
    verifyHostOrdering(host, root, () => root.children);
    await verifyBindingLifetime({
      host,
      root,
      tag: "action",
      props: { key: "+" },
      children: (node) => node.children ?? [],
      text: (node) => node.value,
      handler: (node) => node.props?.onPress,
      press: () => terminal.press("+"),
    });
    assert.deepEqual(root.children, [outside]);
  } finally {
    terminal.close();
  }
});

test("terminal close suppresses a queued redraw", async () => {
  const terminal = terminalFixture();
  const ui = createRenderer(terminal.host);
  const status = reactive("ready");
  const stop = ui.mount(terminal.root, () => ui.bind(status));
  try {
    await Promise.resolve();
    assert.equal(terminal.writes.at(-1), "ready");
    status("obsolete");
    stop();
    terminal.close();
    const written = terminal.writes.length;
    await Promise.resolve();
    assert.equal(terminal.writes.length, written);
  } finally {
    stop();
    unset(status);
  }
});
