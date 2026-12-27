import { parseHTML } from "linkedom";
import { runNodeTestSuite } from "./testNodeHarness.js";
const { window, document } = parseHTML(`<!doctype html>
  <html lang="en">
    <head></head>
    <body></body>
  </html>`);
Object.assign(globalThis, { window, document });
const { registerTestSuite } = await import("./test.js");
const noFocus = "no document.activeElement";
const noSelect = "no writable select.value or native multiple selection";
await runNodeTestSuite("LinkeDOM", registerTestSuite, {
    "validates initial one-way control values while preserving edits": "no input.defaultValue or dirty-value tracking",
    "refreshes a same-source listener without losing the focused element": noFocus,
    "refreshes a JSX listener on the same focused element": noFocus,
    "updateDOM does not remove focus": noFocus,
    "fills empty roots in place without blurring a focused root": noFocus,
    "binds a two-way single select": noSelect,
    "binds every selection in a native multiple select": noSelect,
    "initializes a multiple select after wiring interpolated options": noSelect,
    "initializes a compiled select after its options are wired": noSelect,
    "dispatches tracked capture listeners before target listeners": "no capture phase for native events",
    "replacing elements will not stop their state": "no HTMLMediaElement.currentTime",
});
