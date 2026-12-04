import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const distDir = dirname(fileURLToPath(import.meta.url));
const rootDir = dirname(distDir);

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
};
const writeBaselinePath = flag("--write-baseline");
const baselinePath = flag("--baseline");
const maxRegressionPercent = flag("--max-regression-percent");
const asJson = args.includes("--json");
const engine = flag("--dom") ?? "happy-dom";

async function createWindow(engine: string) {
  const markup = `<!doctype html><html lang="en"><head></head><body></body></html>`;
  const url = "https://localhost:8080";
  switch (engine) {
    case "happy-dom": {
      const { Window } = await import("happy-dom");
      const window = new Window({ url });
      window.document.write(markup);
      await window.happyDOM.waitUntilComplete();
      return window;
    }
    case "jsdom": {
      const { JSDOM } = await import("jsdom");
      return new JSDOM(markup, { url }).window;
    }
    case "linkedom":
    case "linkedom/cached": {
      const { parseHTML } =
        engine === "linkedom"
          ? await import("linkedom")
          : await import("linkedom/cached");
      return parseHTML(markup).window;
    }
    default:
      throw new Error(`Unknown DOM engine: ${engine}`);
  }
}

const window = await createWindow(engine);
Object.assign(globalThis, {
  window,
  document: window.document,
  MouseEvent: window.MouseEvent ?? window.Event,
  MutationObserver: window.MutationObserver,
});

const { runPerfScenarios, formatPerfReport, toPerfBaseline, diffPerf } =
  await import("./benchmark.perf.js");
type PerfBaseline = Awaited<
  ReturnType<typeof import("./benchmark.perf.js").toPerfBaseline>
>;

const report = await runPerfScenarios({
  rows: process.env.PERF_ROWS ? Number(process.env.PERF_ROWS) : 1000,
  manyRows: process.env.PERF_MANY_ROWS
    ? Number(process.env.PERF_MANY_ROWS)
    : 10000,
  ...(process.env.PERF_REPEATS
    ? { repeats: Number(process.env.PERF_REPEATS) }
    : {}),
  ...(process.env.PERF_WARMUPS
    ? { warmups: Number(process.env.PERF_WARMUPS) }
    : {}),
  now: () => performance.now(),
  cleanup: () => (globalThis as any).gc?.(),
});

if (writeBaselinePath) {
  const target = resolve(rootDir, writeBaselinePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(
    target,
    JSON.stringify(toPerfBaseline(report), null, 2) + "\n",
  );
}

let baseline: PerfBaseline | undefined;
if (baselinePath) {
  baseline = JSON.parse(
    await readFile(resolve(rootDir, baselinePath), "utf8"),
  ) as PerfBaseline;
}

const tolerance =
  maxRegressionPercent !== undefined ? Number(maxRegressionPercent) : 15;
const diff = baseline ? diffPerf(report, baseline, tolerance) : undefined;
const failures = diff?.failures ?? [];

if (asJson) {
  console.log(
    JSON.stringify({ engine, report, deltas: diff?.deltas, failures }, null, 2),
  );
} else {
  console.log(`DOM engine: ${engine}`);
  console.log(formatPerfReport(report, baseline, failures, tolerance));
}

process.exit(report.pass && !failures.length ? 0 : 1);
