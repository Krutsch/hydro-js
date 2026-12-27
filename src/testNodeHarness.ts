import type { TestRunner } from "./test.js";

type TestCase = {
  name: string;
  run: () => boolean | Promise<boolean>;
};

export async function runNodeTestSuite(
  runtimeName: string,
  registerTestSuite: (
    runner: TestRunner,
    sleep: (time: number) => Promise<unknown>,
  ) => void,
  skipReasons: Readonly<Record<string, string>> = {},
) {
  const tests: TestCase[] = [];
  const pendingSkips = new Map(Object.entries(skipReasons));
  let skipped = 0;
  const runner: TestRunner = {
    runtime: runtimeName,
    describe: (_name, fn) => fn(),
    it: (name, run) => {
      const reason = pendingSkips.get(name);
      if (reason !== undefined) {
        pendingSkips.delete(name);
        skipped++;
        console.log(`${runtimeName}: skipped: ${name} (${reason})`);
      } else {
        tests.push({ name, run });
      }
    },
  };
  const sleep = (time: number) =>
    new Promise((resolve) => setTimeout(resolve, time));

  registerTestSuite(runner, sleep);
  if (pendingSkips.size) {
    throw new Error(
      `${runtimeName}: unknown skipped tests: ${[...pendingSkips.keys()].join(", ")}`,
    );
  }

  let passed = 0;
  for (const test of tests) {
    try {
      if (await test.run()) {
        passed++;
      } else {
        console.error(`${runtimeName}: failed: ${test.name}`);
      }
    } catch (error) {
      console.error(`${runtimeName}: failed: ${test.name}`, error);
    }
    await sleep(0);
  }

  const failed = tests.length - passed;
  const summary = `${runtimeName}: ${passed}/${tests.length} tests passed`;
  console.log(skipped ? `${summary} (${skipped} skipped)` : summary);
  if (failed > 0) {
    (
      globalThis as typeof globalThis & { process: { exitCode: number } }
    ).process.exitCode = 1;
  }
}
