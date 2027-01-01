import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, type Browser, type Page } from "playwright-core";
import type { reactiveObject } from "../dist/library.js";
import type { createDirectTablePerfTrials } from "../dist/benchmark.perf.js";

type Trial = ReturnType<typeof createDirectTablePerfTrials>[number];
type Sample = Awaited<ReturnType<Trial["sample"]>>;
type Builder = "html" | "h";
type Timing = { work: number; sweep: number };
type Control = { probes(): WeakRef<object>[]; free(): void };
type Port = Control & {
  sweep(): number;
  unset(): void;
  finished(keepsOriginal: boolean): boolean;
};
type ListenerControl = Control & {
  callback(index: number): () => void;
  swap_and_remove(button: Node): void;
  release(): void;
};
// The page loads either Wasm build at the same URL.
type AuditModule = {
  default(): Promise<{ memory: WebAssembly.Memory }>;
  DomHandleControl: new (count: number) => Control & { release(): void };
  DomListenerControl: new (count: number) => ListenerControl;
  DomPortAudit: {
    new (workload: string, count: number): Port;
    for_timing(workload: string, count: number): Port;
    connected_moves_preserve_focus(): boolean;
  };
  DirectTableAudit: new (builder: Builder) => {
    tbody(): HTMLTableSectionElement;
    run(rows: object[]): void;
    add(rows: object[]): void;
    update_every_10th(): void;
    swap(left: number, right: number): void;
    remove_at(index: number): void;
    clear(): void;
    sweep(): void;
    free(): void;
  };
};

declare global {
  var audit: {
    module: AuditModule;
    memory: WebAssembly.Memory;
    probes: WeakRef<object>[];
    control?: InstanceType<AuditModule["DomHandleControl"]>;
    port?: Port;
    listeners?: ListenerControl;
    unmounts?: Array<() => void>;
    clearSignal?: () => void;
    cleanup?: () => void;
  };
  var runTableTrial: (
    index: number,
    builder: Builder,
    seed: number,
  ) => Promise<Sample>;
  var runTiming: (workload: string, count: number) => Timing;
}

const args = process.argv.slice(2);
const perf = args.includes("--perf");
const tablePerf = args.includes("--table-perf");
const walkerControl = args.includes("--walker-control");
const count = Number(
  args.find((arg) => !arg.startsWith("--")) ??
    (tablePerf ? (process.env.PERF_ROWS ?? 1000) : perf ? 5000 : 1500),
);
assert(Number.isSafeInteger(count) && count > 0 && count <= 100_000);
assert(!walkerControl || perf, "--walker-control requires --perf");
assert(!tablePerf || !perf, "Choose either --table-perf or --perf");

const packageDirectory = new URL(
  perf || tablePerf ? "./target/web-dom-perf/" : "./target/web-dom-audit/",
  import.meta.url,
);
const assets = new Map<string, [string, string | Buffer]>([
  [
    "/",
    [
      "text/html",
      "<!doctype html><title>Hydro web-sys ownership audit</title><body></body>",
    ],
  ],
  [
    "/hydro_mock.js",
    [
      "text/javascript",
      await readFile(new URL("hydro_mock.js", packageDirectory)),
    ],
  ],
  [
    "/hydro_mock_bg.wasm",
    [
      "application/wasm",
      await readFile(new URL("hydro_mock_bg.wasm", packageDirectory)),
    ],
  ],
  [
    "/dist/library.js",
    [
      "text/javascript",
      await readFile(new URL("../dist/library.js", import.meta.url)),
    ],
  ],
  [
    "/dist/reactivity.js",
    [
      "text/javascript",
      await readFile(new URL("../dist/reactivity.js", import.meta.url)),
    ],
  ],
]);
if (tablePerf) {
  assets.set("/dist/benchmark.perf.js", [
    "text/javascript",
    await readFile(new URL("../dist/benchmark.perf.js", import.meta.url)),
  ]);
}
const server = createServer((request, response) => {
  const asset = assets.get(request.url ?? "");
  if (asset) {
    response.writeHead(200, { "Content-Type": asset[0] }).end(asset[1]);
  } else {
    response.writeHead(404).end();
  }
});

await new Promise<void>((resolve, reject) => {
  server.once("error", reject).listen(0, "127.0.0.1", resolve);
});

let browser;
try {
  browser = await chromium.launch({ args: ["--js-flags=--expose-gc"] });
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}/`;
  if (tablePerf) {
    await runTablePerformance(browser, origin);
  } else if (perf) {
    await runPerformance(browser, origin);
  } else {
    await runMemoryAudit(browser, origin);
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runMemoryAudit(browser: Browser, origin: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await page.goto(origin);
  await page.evaluate(async () => {
    const module: AuditModule = await import(
      new URL("/hydro_mock.js", location.href).href
    );
    const { memory } = await module.default();
    globalThis.audit = { module, memory, probes: [] };
  });

  async function measure() {
    await page.evaluate(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        globalThis.gc!();
      }
    });
    const { nodes, jsEventListeners } = await cdp.send("Memory.getDOMCounters");
    return {
      ...(await page.evaluate(() => ({
        alive: audit.probes.filter((probe) => probe.deref() !== undefined)
          .length,
        wasmBytes: audit.memory.buffer.byteLength,
      }))),
      nodes,
      jsEventListeners,
    };
  }

  const baseline = await measure();
  await page.evaluate((iterations) => {
    audit.control = new audit.module.DomHandleControl(iterations);
    audit.probes = audit.control.probes();
  }, count);
  const held = await measure();
  await page.evaluate(() => audit.control!.release());
  const released = await measure();
  await page.evaluate(() => audit.control!.free());
  console.log(`Chromium ${browser.version()}, ${count} samples`);
  console.table({
    baseline,
    "web-sys handles held": held,
    "web-sys handles released": released,
  });
  assert.equal(
    held.alive,
    count,
    "held Rust handles must root detached JS nodes",
  );
  assert.equal(
    released.alive,
    0,
    "detached nodes must collect after dropping their Rust handles",
  );

  type Metrics = Awaited<ReturnType<typeof measure>>;
  const portResults: Record<
    string,
    Metrics & { before?: number; modeled?: number }
  > = {};
  for (const workload of [
    "text",
    "fragment",
    "equal",
    "missing",
    "detach",
    "detach-unmount",
  ]) {
    await page.evaluate(
      ({ workload, count }) => {
        audit.port = new audit.module.DomPortAudit(workload, count);
        audit.probes = audit.port.probes();
      },
      { workload, count },
    );
    const before = await measure();
    assert.equal(
      before.alive,
      count,
      `${workload}: node records hold native handles before sweep`,
    );
    const modeled = await page.evaluate(() => audit.port!.sweep());
    const after = await measure();
    const expected = workload === "detach" ? count : 0;
    portResults[workload] = { before: before.alive, modeled, ...after };
    assert.equal(modeled, expected, `${workload}: Rust model survivors`);
    assert.equal(
      after.alive,
      expected,
      `${workload}: Chromium survivors after sweep`,
    );
    if (workload === "detach") {
      await page.evaluate(() => {
        audit.port!.unset();
        audit.port!.sweep();
      });
      const afterUnset = await measure();
      portResults["detach after unset"] = afterUnset;
      assert.equal(
        afterUnset.alive,
        0,
        "the live signal was the raw-detach retainer",
      );
    }
    await page.evaluate(() => audit.port!.free());
  }
  console.table(portResults);

  const preservedFocus = await page.evaluate(() =>
    typeof document.body.moveBefore === "function"
      ? audit.module.DomPortAudit.connected_moves_preserve_focus()
      : null,
  );
  if (preservedFocus !== null) {
    assert.equal(
      preservedFocus,
      true,
      "connected diff and keyed moves preserve focus",
    );
    console.log("Connected Rust/Wasm diff and keyed moves preserved focus");
  }

  const nativeRemovalResults: Record<string, Metrics> = {};
  for (const useUnmount of [false, true]) {
    await page.evaluate(
      async ({ count, useUnmount }) => {
        const { html, reactive, render, setGlobalSchedule, unset } =
          await import("../dist/library.js");
        setGlobalSchedule(false);
        const signal = reactive("tracked");
        audit.probes = [];
        audit.unmounts = [];
        for (let index = 0; index < count; index++) {
          const text = html<Text>`${signal}`;
          const unmount = render(text);
          text.remove();
          if (useUnmount) {
            unmount();
            audit.unmounts.push(unmount);
          }
          audit.probes.push(new WeakRef(text));
        }
        audit.clearSignal = () => unset(signal);
      },
      { count, useUnmount },
    );
    const name = useUnmount ? "Hydro detach then unmount" : "Hydro raw detach";
    const result = await measure();
    nativeRemovalResults[name] = result;
    assert.equal(result.alive, useUnmount ? 0 : count, `${name}: JS survivors`);
    await page.evaluate(() => {
      audit.clearSignal!();
      delete audit.clearSignal;
      delete audit.unmounts;
    });
    if (!useUnmount) {
      const afterUnset = await measure();
      nativeRemovalResults["Hydro raw detach after unset"] = afterUnset;
      assert.equal(
        afterUnset.alive,
        0,
        "unsetting the JS binding must release the detached nodes",
      );
    }
  }
  console.table(nativeRemovalResults);

  const listenerResults: Record<string, Metrics> = {};
  for (const useHydro of [false, true]) {
    const name = useHydro ? "Hydro swaps" : "web-sys swaps";
    await page.evaluate(
      async ({ count, useHydro }) => {
        const listeners = (audit.listeners =
          new audit.module.DomListenerControl(count));
        audit.probes = listeners.probes();
        if (useHydro) {
          const { html, reactive, render, unset } =
            await import("../dist/library.js");
          const signal = reactive(() => {});
          const button = html`<button onclick=${signal}>replace</button>`;
          const unmount = render(button);
          for (let index = 0; index < count; index++) {
            signal(() => listeners.callback(index));
          }
          signal(() => () => {});
          audit.cleanup = () => {
            unmount();
            unset(signal);
          };
        } else {
          const button = document.body.appendChild(
            document.createElement("button"),
          );
          listeners.swap_and_remove(button);
          audit.cleanup = () => button.remove();
        }
      },
      { count, useHydro },
    );
    listenerResults[`${name}, closures held`] = await measure();
    await page.evaluate(() => audit.listeners!.release());
    listenerResults[`${name}, closures released`] = await measure();
    assert.equal(
      listenerResults[`${name}, closures held`].alive,
      count * 2,
      `${name}: held closures root the callback and its payload`,
    );
    assert.equal(
      listenerResults[`${name}, closures released`].alive,
      0,
      `${name}: obsolete callbacks and payloads must collect with the button still mounted`,
    );
    await page.evaluate(() => {
      audit.cleanup!();
      delete audit.cleanup;
      audit.listeners!.free();
    });
  }
  console.log(
    "Callback probes count the handler and the captured payload separately.",
  );
  console.table(listenerResults);
}

async function runTablePerformance(browser: Browser, origin: string) {
  const manyRows = Number(process.env.PERF_MANY_ROWS ?? 10 * count);
  const rounds = Number(process.env.PERF_REPEATS ?? 10);
  const warmups = Number(process.env.PERF_WARMUPS ?? 5);
  assert(
    [count, manyRows].every(
      (rows) => Number.isSafeInteger(rows) && rows >= 6 && rows <= 10_000,
    ),
    "Table row counts must be between 6 and 10,000",
  );
  assert(Number.isSafeInteger(rounds) && rounds > 0);
  assert(Number.isSafeInteger(warmups) && warmups >= 0);

  async function setup(mode: "js" | "wasm") {
    const page = await browser.newPage();
    await page.goto(origin);
    const workloads = await page.evaluate(
      async ({ mode, rows, manyRows }) => {
        const { createDirectTablePerfTrials, readTablePerfDom } =
          await import("../dist/benchmark.perf.js");
        const trials = createDirectTablePerfTrials({
          rows,
          manyRows,
          cleanup: () => globalThis.gc!(),
        });
        const wasm: AuditModule | null =
          mode === "wasm"
            ? await import(new URL("/hydro_mock.js", location.href).href)
            : null;
        if (wasm) await wasm.default();
        globalThis.runTableTrial = (index, builder, seed) => {
          const implementation: Parameters<Trial["sample"]>[0] = wasm
            ? () => {
                const table = new wasm.DirectTableAudit(builder);
                const tbody = table.tbody();
                return {
                  tbody,
                  ...readTablePerfDom(tbody),
                  run: (rows) => table.run(rows),
                  add: (rows) => table.add(rows),
                  updateEvery10th: () => table.update_every_10th(),
                  swap: (left, right) => table.swap(left, right),
                  removeAt: (index) => table.remove_at(index),
                  clear: () => table.clear(),
                  sweep: () => table.sweep(),
                  dispose: () => table.free(),
                };
              }
            : builder;
          return trials[index].sample(implementation, seed);
        };
        return trials.map(({ operation, rows }) => ({ operation, rows }));
      },
      { mode, rows: count, manyRows },
    );
    return { page, workloads };
  }

  const pages = { js: await setup("js"), wasm: await setup("wasm") };
  const workloads = pages.js.workloads;
  assert.deepEqual(workloads, pages.wasm.workloads);
  const results = [];
  for (const builder of ["html", "h"] as const) {
    for (const [index, workload] of workloads.entries()) {
      const jsTimes = [];
      const wasmTimes = [];
      const wasmWithSweep = [];
      for (let round = 0; round < warmups + rounds; round++) {
        const sample = (mode: keyof typeof pages) =>
          pages[mode].page.evaluate(
            ({ index, builder, seed }) => runTableTrial(index, builder, seed),
            { index, builder, seed: round + 1 },
          );
        const pair =
          round % 2
            ? { wasm: await sample("wasm"), js: await sample("js") }
            : { js: await sample("js"), wasm: await sample("wasm") };
        const label = `${builder}, ${workload.operation}, round ${round + 1}`;
        assert.deepEqual(pair.js.state, pair.wasm.state, `${label}: row state`);
        assert.deepEqual(pair.js.shape, pair.wasm.shape, `${label}: row shape`);
        if (round >= warmups) {
          jsTimes.push(pair.js.elapsed);
          wasmTimes.push(pair.wasm.elapsed);
          wasmWithSweep.push(pair.wasm.elapsed + pair.wasm.sweep);
        }
      }
      results.push({
        builder,
        ...workload,
        jsMedian: median(jsTimes),
        jsMin: Math.min(...jsTimes),
        wasmMedian: median(wasmTimes),
        wasmMin: Math.min(...wasmTimes),
        wasmWithSweepMedian: median(wasmWithSweep),
        samples: { js: jsTimes, wasm: wasmTimes, wasmWithSweep },
      });
    }
  }

  const config = {
    chromium: browser.version(),
    rows: count,
    manyRows,
    rounds,
    warmups,
  };
  if (args.includes("--json")) {
    console.log(JSON.stringify({ config, results }, null, 2));
    return;
  }
  console.log(
    `Chromium ${config.chromium}, ${count}/${manyRows} rows, ${rounds} paired samples (${warmups} warmups)`,
  );
  console.log(
    "Synchronous table work in ms; setup, forced GC, paint and disposal excluded.",
  );
  for (const builder of ["html", "h"]) {
    console.log(`\n${builder}: shipped JavaScript vs release Rust/Wasm`);
    console.table(
      results
        .filter((result) => result.builder === builder)
        .map((result) => ({
          operation: result.operation,
          rows: result.rows,
          "JS median / min": `${result.jsMedian.toFixed(2)} / ${result.jsMin.toFixed(2)}`,
          "Wasm median / min": `${result.wasmMedian.toFixed(2)} / ${result.wasmMin.toFixed(2)}`,
          "Wasm + sweep median": result.wasmWithSweepMedian.toFixed(2),
          "Wasm/JS":
            result.jsMedian >= 0.2 && result.wasmMedian >= 0.2
              ? `${(result.wasmMedian / result.jsMedian).toFixed(2)}x`
              : "n/a",
        })),
    );
  }
  console.log("RESULT: PASS (row state and shape match in every sample)");
}

async function runPerformance(browser: Browser, origin: string) {
  const warmups = 4;
  const rounds = 12;
  const results: Record<string, Record<string, string>> = {};
  const modes = walkerControl ? ["ts", "wasm", "walker"] : ["ts", "wasm"];
  for (const workload of ["text", "fragment", "equal", "missing"]) {
    const pages = new Map<string, Page>();
    const samples: Record<string, Timing[]> = {};
    for (const mode of modes) {
      samples[mode] = [];
      pages.set(mode, await timingPage(browser, origin, mode));
    }
    for (let round = 0; round < warmups + rounds; round++) {
      const offset = round % modes.length;
      const order = [...modes.slice(offset), ...modes.slice(0, offset)];
      for (const mode of order) {
        const timing = await pages.get(mode)!.evaluate(
          ({ workload, count }) => {
            globalThis.gc!();
            return runTiming(workload, count);
          },
          { workload, count },
        );
        if (round >= warmups) samples[mode].push(timing);
      }
    }
    for (const page of pages.values()) await page.context().close();

    const tsWork = samples.ts.map(({ work }) => work);
    const wasmWork = samples.wasm.map(({ work }) => work);
    const tsMedian = median(tsWork);
    const wasmMedian = median(wasmWork);
    results[workload] = {
      "TS ms": tsMedian.toFixed(2),
      "Wasm ms": wasmMedian.toFixed(2),
      "Wasm + sweep ms": median(
        samples.wasm.map(({ work, sweep }) => work + sweep),
      ).toFixed(2),
      "Wasm / TS": tsMedian ? `${(wasmMedian / tsMedian).toFixed(2)}x` : "n/a",
      "TS min-max ms": range(tsWork),
      "Wasm min-max ms": range(wasmWork),
    };
    if (walkerControl) {
      const walkerWork = samples.walker.map(({ work }) => work);
      results[workload]["TS TreeWalker ms"] = median(walkerWork).toFixed(2);
      results[workload]["TreeWalker min-max ms"] = range(walkerWork);
    }
  }
  console.log(
    `Chromium ${browser.version()}, ${count} iterations per sample, ${rounds} rounds (${warmups} warmups)`,
  );
  console.log(
    "Synchronous DOM work; excludes load, paint, forced GC, and final disposal.",
  );
  console.table(results);
}

async function timingPage(browser: Browser, origin: string, mode: string) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(origin);
  await page.evaluate(async (mode) => {
    if (mode === "wasm") {
      const module: AuditModule = await import(
        new URL("/hydro_mock.js", location.href).href
      );
      await module.default();
      globalThis.runTiming = (workload, count) => {
        const start = performance.now();
        const batch = module.DomPortAudit.for_timing(workload, count);
        const work = performance.now() - start;
        const sweepStart = performance.now();
        batch.sweep();
        const sweep = performance.now() - sweepStart;
        try {
          if (!batch.finished(workload === "equal")) {
            throw new Error(`unexpected Wasm end state for ${workload}`);
          }
          return { work, sweep };
        } finally {
          batch.free();
        }
      };
      return;
    }

    if (mode === "walker") {
      const nativeIterator = document.createNodeIterator.bind(document);
      document.createNodeIterator = (root, whatToShow, filter) => {
        if (whatToShow !== NodeFilter.SHOW_ELEMENT || filter != null) {
          return nativeIterator(root, whatToShow, filter);
        }
        const walker = document.createTreeWalker(root, whatToShow);
        let includeRoot = root.nodeType === Node.ELEMENT_NODE;
        return {
          nextNode() {
            if (includeRoot) {
              includeRoot = false;
              return root;
            }
            return walker.nextNode();
          },
        } as NodeIterator;
      };
    }

    const { html, reactive, render, setGlobalSchedule, unset } =
      await import("../dist/library.js");
    setGlobalSchedule(false);
    const boundText = (signal: reactiveObject<string>) => html<Text>`${signal}`;
    const boundElement = (signal: reactiveObject<string>) => {
      const node = document.createElement("p");
      node.appendChild(boundText(signal));
      return node;
    };
    globalThis.runTiming = (workload, count) => {
      const start = performance.now();
      const signal = reactive("tracked");
      const original = workload === "equal" ? boundElement(signal) : null;
      const unmount = original && render(original);
      for (let index = 0; index < count; index++) {
        if (workload === "text") {
          const text = boundText(signal);
          render(text);
          render(document.createElement("p"), text)();
        } else if (workload === "fragment") {
          const fragment = document.createDocumentFragment();
          fragment.appendChild(document.createElement("aside"));
          fragment.appendChild(boundElement(signal));
          render(fragment);
          render(document.createElement("article"), fragment)();
        } else if (workload === "equal") {
          render(boundElement(signal), original!);
        } else {
          render(boundElement(signal), "#bench-missing-target");
        }
      }
      const work = performance.now() - start;
      const stillMounted = document.body.firstChild === original;
      if (
        !stillMounted ||
        (original &&
          (original.nextSibling || original.textContent !== "tracked"))
      ) {
        throw new Error(`unexpected TypeScript end state for ${workload}`);
      }
      unmount?.();
      unset(signal);
      return { work, sweep: 0 };
    };
  }, mode);
  return page;
}

function median(values: number[]) {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function range(values: number[]) {
  return `${Math.min(...values).toFixed(2)}-${Math.max(...values).toFixed(2)}`;
}
