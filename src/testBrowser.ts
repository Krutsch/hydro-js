import { runTests } from "@web/test-runner-mocha";
import type { TestRunner } from "./test.js";

type MochaGlobals = {
  describe: TestRunner["describe"];
  it: (name: string, fn: () => void | Promise<void>) => void;
};

const mocha = globalThis as typeof globalThis & MochaGlobals;
const sleep = (time: number) =>
  new Promise((resolve) => setTimeout(resolve, time));

(window as unknown as { requestIdleCallback: unknown }).requestIdleCallback =
  undefined;

runTests(async () => {
  const { registerTestSuite } = await import("./test.js");
  const runner: TestRunner = {
    runtime: "browser",
    describe: mocha.describe,
    it: (name, run) => {
      mocha.it(name, async () => {
        const passed = await run();
        await sleep(0);
        if (!passed) {
          throw new Error(`Test failed: ${name}`);
        }
      });
    },
  };
  registerTestSuite(runner, sleep);
  if ("trustedTypes" in window) {
    runner.it(
      "uses only the explicit Trusted Types policy on the first parse",
      async () => {
        const frame = document.createElement("iframe");
        frame.hidden = true;
        frame.src = new URL(
          "../src/testTrustedTypes.html",
          import.meta.url,
        ).href;
        try {
          const loaded = new Promise<void>((resolve) => {
            frame.addEventListener("load", () => resolve(), { once: true });
          });
          document.body.append(frame);
          await loaded;
          return frame.contentDocument?.body?.dataset.passed === "true";
        } finally {
          frame.remove();
        }
      },
    );
  }
});
