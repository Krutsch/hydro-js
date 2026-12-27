import assert from "node:assert/strict";
import { Window } from "happy-dom";
import * as reactivity from "hydro-js/reactivity";
import { getValue, reactive, unset } from "./renderer.js";
import { runNodeTestSuite } from "./testNodeHarness.js";
const earlySignal = reactive(0);
const window = new Window({ url: "https://localhost:8080" });
window.document.write(`
  <!doctype html>
  <html lang="en">
    <head>
      <title>Hello SSR</title>
    </head>
    <body>
    </body>
  </html>
`);
Object.assign(globalThis, { window, document: window.document });
await window.happyDOM.waitUntilComplete();
const library = await import("hydro-js");
assert.equal(library.reactive, reactive);
assert.equal(library.getValue, getValue);
assert.equal(library.unset, unset);
for (const name of [
    "reactive",
    "observe",
    "unobserve",
    "unset",
    "getValue",
    "ternary",
    "watchEffect",
    "setAsyncUpdate",
    "setGlobalSchedule",
    "hydro",
]) {
    assert.ok(Object.hasOwn(reactivity, name), `Missing hydro-js/reactivity.${name}`);
    assert.ok(Object.hasOwn(library, name), `Missing hydro-js.${name}`);
    assert.equal(library[name], reactivity[name], `hydro-js/reactivity.${name}`);
}
const label = library.html `<span>${earlySignal}</span>`;
const stop = library.render(label, undefined, false);
try {
    library.setAsyncUpdate(earlySignal, false);
    assert.equal(label.textContent, "0");
    earlySignal(1);
    assert.equal(label.textContent, "1");
    assert.equal(getValue(earlySignal), 1);
}
finally {
    stop();
    unset(earlySignal);
    library.setGlobalSchedule(true);
}
const duplicateLibrary = await import(new URL("./library.js?duplicate", import.meta.url).href);
const minifiedLibrary = await import(new URL("./library.min.js", import.meta.url).href);
assert.equal(minifiedLibrary.reactive, reactive);
const sharedSignal = reactive("before");
library.setAsyncUpdate(sharedSignal, false);
const originalView = library.html `<span>${sharedSignal}</span>`;
const duplicateView = duplicateLibrary.html `<span>${sharedSignal}</span>`;
const minifiedView = minifiedLibrary.html `<span>${sharedSignal}</span>`;
const stopOriginal = library.render(originalView, undefined, false);
const stopDuplicate = duplicateLibrary.render(duplicateView, undefined, false);
const stopMinified = minifiedLibrary.render(minifiedView, undefined, false);
try {
    sharedSignal("after");
    assert.equal(originalView.textContent, "after");
    assert.equal(duplicateView.textContent, "after");
    assert.equal(minifiedView.textContent, "after");
}
finally {
    stopOriginal();
    stopDuplicate();
    stopMinified();
    unset(sharedSignal);
    library.setGlobalSchedule(true);
}
const standaloneLibrary = await import(new URL("./library.standalone.min.js", import.meta.url).href);
assert.notEqual(standaloneLibrary.reactive, reactive);
const standaloneSignal = standaloneLibrary.reactive("before");
standaloneLibrary.setAsyncUpdate(standaloneSignal, false);
const standaloneView = standaloneLibrary.html `<span>${standaloneSignal}</span>`;
const stopStandalone = standaloneLibrary.render(standaloneView, undefined, false);
try {
    standaloneSignal("after");
    assert.equal(standaloneView.textContent, "after");
    // A signal of another reactivity copy is not ours to unset, but must not throw.
    unset(standaloneSignal);
    assert.equal(standaloneLibrary.getValue(standaloneSignal), "after");
}
finally {
    stopStandalone();
    standaloneLibrary.unset(standaloneSignal);
}
const { registerTestSuite } = await import("./test.js");
await runNodeTestSuite("happy-dom", registerTestSuite);
