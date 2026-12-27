export async function runNodeTestSuite(runtimeName, registerTestSuite, skipReasons = {}) {
    const tests = [];
    const pendingSkips = new Map(Object.entries(skipReasons));
    let skipped = 0;
    const runner = {
        runtime: runtimeName,
        describe: (_name, fn) => fn(),
        it: (name, run) => {
            const reason = pendingSkips.get(name);
            if (reason !== undefined) {
                pendingSkips.delete(name);
                skipped++;
                console.log(`${runtimeName}: skipped: ${name} (${reason})`);
            }
            else {
                tests.push({ name, run });
            }
        },
    };
    const sleep = (time) => new Promise((resolve) => setTimeout(resolve, time));
    registerTestSuite(runner, sleep);
    if (pendingSkips.size) {
        throw new Error(`${runtimeName}: unknown skipped tests: ${[...pendingSkips.keys()].join(", ")}`);
    }
    let passed = 0;
    for (const test of tests) {
        try {
            if (await test.run()) {
                passed++;
            }
            else {
                console.error(`${runtimeName}: failed: ${test.name}`);
            }
        }
        catch (error) {
            console.error(`${runtimeName}: failed: ${test.name}`, error);
        }
        await sleep(0);
    }
    const failed = tests.length - passed;
    const summary = `${runtimeName}: ${passed}/${tests.length} tests passed`;
    console.log(skipped ? `${summary} (${skipped} skipped)` : summary);
    if (failed > 0) {
        globalThis.process.exitCode = 1;
    }
}
