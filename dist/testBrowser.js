import { runTests } from "@web/test-runner-mocha";
const mocha = globalThis;
const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));
window.requestIdleCallback =
    undefined;
runTests(async () => {
    const { registerTestSuite } = await import("./test.js");
    const runner = {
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
        runner.it("uses only the explicit Trusted Types policy on the first parse", async () => {
            const frame = document.createElement("iframe");
            frame.hidden = true;
            frame.src = new URL("../src/testTrustedTypes.html", import.meta.url).href;
            try {
                const loaded = new Promise((resolve) => {
                    frame.addEventListener("load", () => resolve(), { once: true });
                });
                document.body.append(frame);
                await loaded;
                return frame.contentDocument?.body?.dataset.passed === "true";
            }
            finally {
                frame.remove();
            }
        });
    }
});
