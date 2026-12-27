import { JSDOM } from "jsdom";
import { runNodeTestSuite } from "./testNodeHarness.js";

const { window } = new JSDOM(`<!doctype html>
  <html lang="en">
    <head>
    </head>
    <body>
    </body>
  </html>`);

Object.assign(globalThis, { window, document: window.document });

const { registerTestSuite } = await import("./test.js");
await runNodeTestSuite("JSDOM", registerTestSuite);
