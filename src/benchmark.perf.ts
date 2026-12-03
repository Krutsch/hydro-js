import {
  h,
  html,
  getValue,
  onCleanup,
  reactive,
  render,
  setGlobalSchedule,
  setReuseElements,
  ternary,
  unset,
  view,
} from "./library.js";

export type ImplName = "html" | "h" | "view" | "view-html";
type OperationName =
  | "create rows"
  | "replace all rows"
  | "update every 10th row"
  | "select row"
  | "swap rows"
  | "remove row"
  | "create many rows"
  | "append rows to large table"
  | "clear rows"
  | "re-render, one row changed";

type Row = { id: number; label: string };

type PerfApp = {
  run: (rows: Row[]) => void;
  add: (rows: Row[]) => void;
  updateEvery10th: () => void;
  select: (index: number) => void;
  swap: (i: number, j: number) => void;
  removeAt: (index: number) => void;
  clear: () => void;
  rowCount: () => number;
  selectedCount: () => number;
  rowClass: (index: number) => string;
  firstId: () => string;
  idAt: (index: number) => string;
  labelAt: (index: number) => string;
  dispose: () => void;
  // Only the direct apps expose this: render() the given rows over the mounted
  // ones, so the library diffs them and reuses the equal rows (treeDiff).
  rerender?: (rows: Row[]) => void;
  // Only the reactive `view` apps expose this: it lets the keyed-ness check drive
  // the framework's own swap/remove and inspect DOM node identity afterwards.
  keyed?: KeyedProbe;
};

type DirectPerfApp = PerfApp & {
  tbody: HTMLTableSectionElement;
  sweep?: () => void;
};

type KeyedProbe = {
  nodeAt: (index: number) => Element | undefined;
  idAt: (index: number) => string;
  swap: (i: number, j: number) => void;
  removeAt: (index: number) => void;
  countMutations: (action: () => void) => number;
};

type Operation = {
  name: OperationName;
  rows: (config: Required<PerfConfig>) => number;
  setup?: (app: PerfApp, data: SampleData) => void;
  run: (app: PerfApp, data: SampleData) => void;
  verify: (app: PerfApp, data: SampleData) => boolean;
};

type SampleData = {
  base: Row[];
  replacement: Row[];
  many: Row[];
  append: Row[];
};

type PerfConfig = {
  rows?: number;
  manyRows?: number;
  repeats?: number;
  warmups?: number;
};

export interface PerfDeps extends PerfConfig {
  now?: () => number;
  cleanup?: () => void;
}

export interface ScaledInteractionDeps extends ScaledInteractionConfig {
  now?: () => number;
  cleanup?: () => void;
}

export interface PerfResult {
  impl: ImplName;
  operation: OperationName;
  rows: number;
  samples: number[];
  medianMs: number;
  minMs: number;
  // Interquartile spread as a % of the median – a noise indicator. High spread
  // means the median for that op is not trustworthy for before/after comparison.
  spreadPct: number;
  ok: boolean;
}

export interface PerfReport {
  config: Required<PerfConfig>;
  results: PerfResult[];
  keyed: KeyedResult[];
  interactions?: ScaledInteractionReport;
  firstPaint?: FirstPaintReport;
  pass: boolean;
}

export type ScaledInteractionName =
  | "update every 10th row (scaled)"
  | "select row (scaled)"
  | "swap rows (scaled)"
  | "remove row (scaled)";

export type ScaledInteractionConfig = {
  rows?: number;
  repeats?: number;
  warmups?: number;
  updateRepeats?: number;
  selectRepeats?: number;
  swapRepeats?: number;
  removeRepeats?: number;
};

export interface ScaledInteractionResult {
  impl: ImplName;
  operation: ScaledInteractionName;
  rows: number;
  repetitions: number;
  samples: number[];
  medianMs: number;
  minMs: number;
  perOperationMedianMs: number;
  perOperationMinMs: number;
  spreadPct: number;
  ok: boolean;
}

export interface ScaledInteractionReport {
  config: Required<ScaledInteractionConfig>;
  results: ScaledInteractionResult[];
  pass: boolean;
}

// A saved perf snapshot for objective before/after comparison. We compare on
// `minMs` (best sample) because it is by far the most reproducible statistic
// under GC/scheduler noise – the median swings run-to-run, the min barely moves.
export interface PerfBaselineEntry {
  impl: ImplName;
  operation: OperationName;
  minMs: number;
  medianMs: number;
}
export interface PerfBaseline {
  generatedAt: string;
  config: Required<PerfConfig>;
  entries: PerfBaselineEntry[];
  firstPaint?: FirstPaintBaseline;
}
export interface PerfDelta {
  impl: ImplName;
  operation: OperationName;
  beforeMinMs: number;
  afterMinMs: number;
  deltaPct: number;
  regressed: boolean;
}

export interface FirstPaintResult {
  impl: ImplName;
  samples: number[];
  importSamples: number[];
  mountSamples: number[];
  paintDelaySamples: number[];
  medianMs: number;
  minMs: number;
  importMedianMs: number;
  mountMedianMs: number;
  paintDelayMedianMs: number;
  spreadPct: number;
  mounted: boolean;
  ok: boolean;
}

export interface FirstPaintSample {
  fcpMs: number;
  importMs: number;
  mountMs: number;
  paintDelayMs: number;
}

export interface FirstPaintReport {
  results: FirstPaintResult[];
  pass: boolean;
}

export interface FirstPaintBaselineEntry {
  impl: ImplName;
  minMs: number;
  medianMs: number;
}

export interface FirstPaintBaseline {
  generatedAt: string;
  entries: FirstPaintBaselineEntry[];
}

export interface FirstPaintDelta {
  impl: ImplName;
  beforeMinMs: number;
  afterMinMs: number;
  deltaPct: number;
  regressed: boolean;
}

export interface KeyedResult {
  impl: ImplName;
  // After swapping rows i and j through the framework, the two original DOM nodes
  // are the ones now sitting at j and i (moved, not recreated + text-patched).
  swapKeepsIdentity: boolean;
  // After removing a row, that exact node is detached and its former neighbour is
  // still the same node, one slot up.
  removeKeepsIdentity: boolean;
  swapDomMutations: number;
  removeDomMutations: number;
  ok: boolean;
}

const ADJECTIVES = [
  "pretty",
  "large",
  "big",
  "small",
  "tall",
  "short",
  "long",
  "handsome",
  "plain",
  "quaint",
  "clean",
  "elegant",
  "easy",
  "angry",
  "crazy",
  "helpful",
  "mushy",
  "odd",
  "unsightly",
  "adorable",
  "important",
  "inexpensive",
  "cheap",
  "expensive",
  "fancy",
];
const COLOURS = [
  "red",
  "yellow",
  "blue",
  "green",
  "pink",
  "brown",
  "purple",
  "brown",
  "white",
  "black",
  "orange",
];
const NOUNS = [
  "table",
  "chair",
  "house",
  "bbq",
  "desk",
  "car",
  "pony",
  "cookie",
  "sandwich",
  "burger",
  "pizza",
  "mouse",
  "keyboard",
];

const configDefaults: Required<PerfConfig> = {
  rows: 1000,
  manyRows: 10000,
  // `minMs` is the reported/compared statistic and is stable at a modest sample
  // count, so keep the run count low: happy-dom retains memory across iterations
  // and a large repeat count OOMs the "create many rows" op.
  repeats: 10,
  warmups: 5,
};

const scaledInteractionDefaults: Required<ScaledInteractionConfig> = {
  rows: 1000,
  repeats: 5,
  warmups: 2,
  updateRepeats: 100,
  selectRepeats: 100,
  swapRepeats: 100,
  removeRepeats: 100,
};

const operations: Operation[] = [
  {
    name: "create rows",
    rows: (config) => config.rows,
    run: (app, data) => app.run(data.base),
    verify: (app, data) =>
      app.rowCount() === data.base.length && app.firstId() === "1",
  },
  {
    name: "replace all rows",
    rows: (config) => config.rows,
    setup: (app, data) => app.run(data.base),
    run: (app, data) => app.run(data.replacement),
    verify: (app, data) =>
      app.rowCount() === data.replacement.length &&
      app.firstId() === String(data.replacement[0].id),
  },
  {
    name: "update every 10th row",
    rows: (config) => Math.ceil(config.rows / 10),
    setup: (app, data) => app.run(data.base),
    run: (app) => app.updateEvery10th(),
    verify: (app, data) =>
      app.rowCount() === data.replacement.length &&
      app.labelAt(0).endsWith(" !!!"),
  },
  {
    name: "select row",
    rows: () => 1,
    setup: (app, data) => {
      app.run(data.base);
      app.select(5);
    },
    run: (app) => app.select(1),
    verify: (app) => app.selectedCount() === 1 && app.rowClass(1) === "danger",
  },
  {
    name: "swap rows",
    rows: () => 2,
    setup: (app, data) => app.run(data.base),
    run: (app, data) => app.swap(1, data.base.length - 2),
    verify: (app, data) =>
      app.rowCount() === data.base.length &&
      app.firstId() === "1" &&
      app.idAt(1) === String(data.replacement.length - 1),
  },
  {
    name: "remove row",
    rows: () => 1,
    setup: (app, data) => app.run(data.base),
    run: (app) => app.removeAt(4),
    verify: (app, data) => app.rowCount() === data.replacement.length - 1,
  },
  {
    name: "create many rows",
    rows: (config) => config.manyRows,
    run: (app, data) => app.run(data.many),
    verify: (app, data) =>
      app.rowCount() === data.many.length &&
      app.firstId() === String(data.many[0].id),
  },
  {
    name: "append rows to large table",
    rows: (config) => config.rows,
    setup: (app, data) => app.run(data.base),
    run: (app, data) => app.add(data.append),
    verify: (app, data) =>
      app.rowCount() === data.base.length + data.append.length &&
      app.firstId() === "1",
  },
  {
    name: "clear rows",
    rows: (config) => config.rows,
    setup: (app, data) => app.run(data.base),
    run: (app) => app.clear(),
    verify: (app) => app.rowCount() === 0,
  },
];

// render(next, mounted) diffs a re-rendered list against the mounted one. Kept
// out of `operations`: view() updates through its data instead, and
// createDirectTablePerfTrials hands `operations` to external apps (rust-mock)
// that implement no re-render.
const diffOperations: Operation[] = [
  {
    name: "re-render, one row changed",
    rows: (config) => config.rows,
    setup: (app, data) => app.run(data.base),
    run: (app, data) => app.rerender!(withOneRowChanged(data.base)),
    verify: (app, data) =>
      app.rowCount() === data.base.length &&
      app.firstId() === "1" &&
      app.labelAt(data.base.length >> 1).endsWith(" !!!"),
  },
];

function withOneRowChanged(rows: Row[]) {
  const middle = rows.length >> 1;
  return rows.map((row, index) =>
    index === middle ? { ...row, label: `${row.label} !!!` } : row,
  );
}

// Drain prior render and cleanup tasks between trials. A user-blocking
// barrier can overtake background cleanup and charge that work to the next
// operation when the pending cleanup limit is reached.
function yieldToScheduler(): Promise<void> {
  const scheduler = (
    window as Window & {
      scheduler?: {
        postTask(
          callback: () => void,
          options: { priority: string },
        ): Promise<void>;
      };
    }
  ).scheduler;
  return typeof scheduler?.postTask === "function"
    ? scheduler.postTask(() => undefined, { priority: "background" })
    : new Promise((resolve) => window.setTimeout(resolve, 0));
}

let hostId = 0;

function measurePerfTrial(
  operation: Operation,
  data: SampleData,
  app: PerfApp,
  now: () => number,
  cleanup: () => void,
) {
  operation.setup?.(app, data);
  cleanup();
  const start = now();
  operation.run(app, data);
  const elapsed = now() - start;
  return { elapsed, ok: operation.verify(app, data) };
}

export function createDirectTablePerfTrials(deps: PerfDeps = {}) {
  const config: Required<PerfConfig> = { ...configDefaults, ...deps };
  const now = deps.now ?? (() => performance.now());
  const cleanup = deps.cleanup ?? (() => undefined);
  setGlobalSchedule(false);
  setReuseElements(false);

  return operations.map((operation) => ({
    operation: operation.name,
    rows: operation.rows(config),
    async sample(
      implementation: "html" | "h" | (() => DirectPerfApp),
      seed: number,
    ) {
      const data = createSampleData(config, seed);
      const app =
        typeof implementation === "function"
          ? implementation()
          : implementation === "html"
            ? createHtmlApp()
            : createHApp();
      try {
        const { elapsed, ok } = measurePerfTrial(
          operation,
          data,
          app,
          now,
          cleanup,
        );
        if (!ok) throw new Error(`Unexpected state after ${operation.name}`);
        let sweep = 0;
        if (app.sweep) {
          const start = now();
          app.sweep();
          sweep = now() - start;
        }
        const state = Array.from({ length: app.rowCount() }, (_, index) => [
          app.idAt(index),
          app.labelAt(index),
          app.rowClass(index),
        ]);
        const row = app.tbody.rows[0];
        return { elapsed, sweep, state, shape: row ? elementShape(row) : [] };
      } finally {
        app.dispose();
        cleanup();
        await yieldToScheduler();
      }
    },
  }));
}

function elementShape(element: Element): unknown[] {
  return [
    element.localName,
    Array.from(element.attributes, (attr) => [attr.name, attr.value]).sort(),
    Array.from(element.children, elementShape),
  ];
}

export async function runPerfScenarios(
  deps: PerfDeps = {},
): Promise<PerfReport> {
  const config: Required<PerfConfig> = { ...configDefaults, ...deps };
  const now = deps.now ?? (() => performance.now());
  const cleanup = deps.cleanup ?? (() => undefined);
  const results: PerfResult[] = [];

  setGlobalSchedule(false);
  setReuseElements(false);

  const impls: Array<[ImplName, () => PerfApp]> = [
    ["html", createHtmlApp],
    ["h", createHApp],
    ["view", createViewApp],
    ["view-html", createViewHtmlApp],
  ];

  for (const [impl, createApp] of impls) {
    const implOperations =
      impl === "html" || impl === "h"
        ? [...operations, ...diffOperations]
        : operations;
    for (const operation of implOperations) {
      const samples: number[] = [];
      let ok = true;
      const totalRuns = config.warmups + config.repeats;

      for (let i = 0; i < totalRuns; i++) {
        const data = createSampleData(config, i + 1);
        const app = createApp();
        // Settle GC *before* the timed region so a collection triggered by the
        // previous iteration does not land inside this measurement.
        const trial = measurePerfTrial(operation, data, app, now, cleanup);
        ok = trial.ok && ok;
        app.dispose();
        cleanup();
        // Real usage always has a discrete gap between operations (paint/idle
        // between clicks) in which the library's own deferred/scheduled work
        // (e.g. view()'s resetViewRows cleanup) gets a chance to run. Yield
        // once per trial so this harness reflects that instead of measuring a
        // tight, never-yielding loop that pathologically starves scheduled
        // cleanup and trips its own safety-valve mid-benchmark.
        await yieldToScheduler();

        if (i >= config.warmups) samples.push(trial.elapsed);
      }

      results.push({
        impl,
        operation: operation.name,
        rows: operation.rows(config),
        samples,
        medianMs: median(samples),
        minMs: Math.min(...samples),
        spreadPct: spread(samples),
        ok,
      });
    }
  }

  const keyed = runKeyedChecks(impls, config);

  return {
    config,
    results,
    keyed,
    pass:
      results.every((result) => result.ok) &&
      keyed.every((result) => result.ok),
  };
}

type ScaledInteractionOperation = {
  name: ScaledInteractionName;
  repetitions: (config: Required<ScaledInteractionConfig>) => number;
  run: (app: PerfApp, rows: number, repetition: number) => void;
  verify: (app: PerfApp, rows: number, repetitions: number) => boolean;
};

const scaledInteractionOperations: ScaledInteractionOperation[] = [
  {
    name: "update every 10th row (scaled)",
    repetitions: (config) => config.updateRepeats,
    run: (app) => app.updateEvery10th(),
    verify: (app, rows) => app.rowCount() === rows,
  },
  {
    name: "select row (scaled)",
    repetitions: (config) => config.selectRepeats,
    // Alternate rows: repeatedly selecting same row would exercise only
    // first signal transition, not subscriber fanout.
    run: (app, _rows, repetition) => app.select(repetition % 2 ? 1 : 2),
    verify: (app) => app.selectedCount() === 1,
  },
  {
    name: "swap rows (scaled)",
    repetitions: (config) => config.swapRepeats,
    run: (app, rows) => app.swap(1, rows - 2),
    verify: (app, rows, repetitions) =>
      app.rowCount() === rows &&
      app.firstId() === "1" &&
      app.idAt(1) === String(repetitions % 2 ? rows - 1 : 2),
  },
  {
    name: "remove row (scaled)",
    repetitions: (config) => config.removeRepeats,
    run: (app) => app.removeAt(4),
    verify: (app, rows) => app.rowCount() > 0 && app.rowCount() < rows,
  },
];

export async function runScaledInteractionScenarios(
  deps: ScaledInteractionDeps = {},
): Promise<ScaledInteractionReport> {
  const config: Required<ScaledInteractionConfig> = {
    ...scaledInteractionDefaults,
    ...deps,
  };
  const now = deps.now ?? (() => performance.now());
  const cleanup = deps.cleanup ?? (() => undefined);
  const results: ScaledInteractionResult[] = [];

  setGlobalSchedule(false);
  setReuseElements(false);

  const impls: Array<[ImplName, () => PerfApp]> = [
    ["html", createHtmlApp],
    ["h", createHApp],
    ["view", createViewApp],
    ["view-html", createViewHtmlApp],
  ];

  for (const [impl, createApp] of impls) {
    for (const operation of scaledInteractionOperations) {
      const repetitions = operation.repetitions(config);
      const samples: number[] = [];
      let ok = true;

      for (
        let iteration = 0;
        iteration < config.warmups + config.repeats;
        iteration++
      ) {
        const app = createApp();
        const rows = createDataBuilder(iteration + 1)(config.rows);
        app.run(rows);
        cleanup();

        const start = now();
        for (let repeat = 0; repeat < repetitions; repeat++) {
          operation.run(app, rows.length, repeat);
        }
        const elapsed = now() - start;

        ok = operation.verify(app, config.rows, repetitions) && ok;
        app.dispose();
        cleanup();
        await yieldToScheduler();

        if (iteration >= config.warmups) samples.push(elapsed);
      }

      const medianMs = median(samples);
      const minMs = Math.min(...samples);
      results.push({
        impl,
        operation: operation.name,
        rows: config.rows,
        repetitions,
        samples,
        medianMs,
        minMs,
        perOperationMedianMs: medianMs / repetitions,
        perOperationMinMs: minMs / repetitions,
        spreadPct: spread(samples),
        ok,
      });
    }
  }

  return { config, results, pass: results.every((result) => result.ok) };
}

export function formatScaledInteractionReport(
  report: ScaledInteractionReport,
): string {
  const lines = [
    "",
    "hydro-js scaled interaction benchmark",
    "=".repeat(112),
    `${"impl".padEnd(9)} ${"operation".padEnd(32)} ${"rows".padStart(
      7,
    )} ${"reps".padStart(6)} ${"total median".padStart(
      13,
    )} ${"total min".padStart(11)} ${"per-op median".padStart(
      14,
    )} ${"per-op min".padStart(12)} ${"spread".padStart(8)}  status`,
    "-".repeat(112),
  ];

  for (const result of report.results) {
    lines.push(
      `${result.impl.padEnd(9)} ${result.operation.padEnd(32)} ${String(
        result.rows,
      ).padStart(7)} ${String(result.repetitions).padStart(6)} ${formatMs(
        result.medianMs,
      ).padStart(13)} ${formatMs(result.minMs).padStart(11)} ${formatMs(
        result.perOperationMedianMs,
      ).padStart(14)} ${formatMs(result.perOperationMinMs).padStart(
        12,
      )} ${`${result.spreadPct.toFixed(0)}%`.padStart(8)}  ${
        result.ok ? "ok" : "FAIL"
      }`,
    );
  }

  lines.push("=".repeat(112));
  lines.push(report.pass ? "RESULT: PASS" : "RESULT: FAIL");
  lines.push("");
  return lines.join("\n");
}

// Proves the framework is keyed: drive a swap and a remove through the reactive
// data and assert DOM node identity is preserved (moved), not recreated.
function runKeyedChecks(
  impls: Array<[ImplName, () => PerfApp]>,
  config: Required<PerfConfig>,
): KeyedResult[] {
  const keyed: KeyedResult[] = [];
  const count = Math.max(config.rows, 4);
  const i = 1;
  const j = count - 2;
  const removeIndex = count >> 1;

  for (const [impl, createApp] of impls) {
    const probe = createApp();
    if (!probe.keyed) {
      probe.dispose();
      continue;
    }
    probe.dispose();

    const build = createDataBuilder(impl.length + 1);

    // Swap: capture the two nodes, swap through the framework, expect them moved.
    const swapApp = createApp();
    swapApp.run(build(count));
    const swap = swapApp.keyed!;
    const nodeI = swap.nodeAt(i);
    const nodeJ = swap.nodeAt(j);
    const idI = swap.idAt(i);
    const idJ = swap.idAt(j);
    const swapDomMutations = swap.countMutations(() => swap.swap(i, j));
    const swapKeepsIdentity =
      !!nodeI &&
      !!nodeJ &&
      swap.nodeAt(i) === nodeJ &&
      swap.nodeAt(j) === nodeI &&
      swap.idAt(i) === idJ &&
      swap.idAt(j) === idI;
    swapApp.dispose();

    // Remove: the removed node detaches, its neighbour keeps identity one slot up.
    const removeApp = createApp();
    removeApp.run(build(count));
    const remove = removeApp.keyed!;
    const target = remove.nodeAt(removeIndex);
    const neighbour = remove.nodeAt(removeIndex + 1);
    const removeDomMutations = remove.countMutations(() =>
      remove.removeAt(removeIndex),
    );
    const removeKeepsIdentity =
      !!target &&
      !!neighbour &&
      !target.isConnected &&
      remove.nodeAt(removeIndex) === neighbour &&
      removeApp.rowCount() === count - 1;
    removeApp.dispose();

    keyed.push({
      impl,
      swapKeepsIdentity,
      removeKeepsIdentity,
      swapDomMutations,
      removeDomMutations,
      ok:
        swapKeepsIdentity &&
        removeKeepsIdentity &&
        swapDomMutations <= 4 &&
        removeDomMutations <= 1,
    });
  }

  return keyed;
}

export function formatPerfReport(
  report: PerfReport,
  baseline?: PerfBaseline,
  failures: string[] = [],
  tolerancePct = 15,
  firstPaintTolerancePct = 25,
  minAbsoluteRegressionMs = 0.5,
): string {
  const comparison = baseline
    ? diffPerf(
        report,
        baseline,
        tolerancePct,
        firstPaintTolerancePct,
        minAbsoluteRegressionMs,
      )
    : undefined;
  const deltas = comparison?.deltas;
  const deltaByKey = new Map(
    (deltas ?? []).map((d) => [`${d.impl}|${d.operation}`, d]),
  );
  const lines: string[] = [];
  lines.push("");
  lines.push("hydro-js performance benchmark");
  lines.push("=".repeat(100));
  lines.push(
    `${"impl".padEnd(9)} ${"operation".padEnd(28)} ${"rows".padStart(
      7,
    )} ${"median".padStart(9)} ${"min".padStart(9)} ${"spread".padStart(
      7,
    )} ${"Δmin".padStart(9)}  status`,
  );
  lines.push("-".repeat(100));
  for (const result of report.results) {
    const delta = deltaByKey.get(`${result.impl}|${result.operation}`);
    const deltaStr = delta ? formatPct(delta.deltaPct) : "-";
    const status = delta?.regressed ? "REGRESSED" : result.ok ? "ok" : "FAIL";
    lines.push(
      `${result.impl.padEnd(9)} ${result.operation.padEnd(28)} ${String(
        result.rows,
      ).padStart(7)} ${formatMs(result.medianMs).padStart(9)} ${formatMs(
        result.minMs,
      ).padStart(9)} ${`${result.spreadPct.toFixed(0)}%`.padStart(
        7,
      )} ${deltaStr.padStart(9)}  ${status}`,
    );
  }

  if (report.firstPaint) {
    const firstPaintByImpl = new Map(
      (comparison?.firstPaintDeltas ?? []).map((delta) => [delta.impl, delta]),
    );
    lines.push("=".repeat(100));
    lines.push("navigation first contentful paint (fresh browser context)");
    lines.push("-".repeat(100));
    lines.push(
      `${"impl".padEnd(9)} ${"import".padStart(10)} ${"mount".padStart(10)} ${"paint wait".padStart(12)} ${"median FCP".padStart(12)} ${"min FCP".padStart(12)} ${"spread".padStart(9)} ${"Δmin".padStart(11)}  status`,
    );
    for (const result of report.firstPaint.results) {
      const delta = firstPaintByImpl.get(result.impl);
      const deltaStr = delta ? formatPct(delta.deltaPct) : "-";
      const status = delta?.regressed ? "REGRESSED" : result.ok ? "ok" : "FAIL";
      lines.push(
        `${result.impl.padEnd(9)} ${formatMs(result.importMedianMs).padStart(10)} ${formatMs(result.mountMedianMs).padStart(10)} ${formatMs(result.paintDelayMedianMs).padStart(12)} ${formatMs(result.medianMs).padStart(12)} ${formatMs(result.minMs).padStart(12)} ${`${result.spreadPct.toFixed(0)}%`.padStart(9)} ${deltaStr.padStart(11)}  ${status}`,
      );
    }
  }

  if (report.keyed.length) {
    lines.push("=".repeat(100));
    lines.push("keyed-ness (DOM node identity through the framework)");
    lines.push("-".repeat(100));
    lines.push(
      `${"impl".padEnd(9)} ${"swap keeps node".padEnd(20)} ${"remove keeps node".padEnd(
        20,
      )} ${"swap DOM".padStart(9)} ${"remove DOM".padStart(10)}  status`,
    );
    for (const result of report.keyed) {
      lines.push(
        `${result.impl.padEnd(9)} ${(result.swapKeepsIdentity
          ? "yes"
          : "NO"
        ).padEnd(20)} ${(result.removeKeepsIdentity ? "yes" : "NO").padEnd(
          20,
        )} ${String(result.swapDomMutations).padStart(9)} ${String(
          result.removeDomMutations,
        ).padStart(10)}  ${result.ok ? "keyed" : "FAIL"}`,
      );
    }
  }

  lines.push("=".repeat(100));
  if (failures.length) {
    for (const failure of failures) lines.push(`FAIL: ${failure}`);
  }
  lines.push(report.pass && !failures.length ? "RESULT: PASS" : "RESULT: FAIL");
  lines.push("");
  return lines.join("\n");
}

// Snapshot a report for later comparison (only the stable fields).
export function toPerfBaseline(report: PerfReport): PerfBaseline {
  return {
    generatedAt: new Date().toISOString(),
    config: report.config,
    entries: report.results.map((r) => ({
      impl: r.impl,
      operation: r.operation,
      minMs: r.minMs,
      medianMs: r.medianMs,
    })),
    ...(report.firstPaint
      ? { firstPaint: toFirstPaintBaseline(report.firstPaint) }
      : {}),
  };
}

function indexBaselineCases<Entry>(
  baseline: Entry[],
  results: Entry[],
  keyOf: (entry: Entry) => string,
  label: string,
) {
  const before = new Map<string, Entry>();
  const seen = new Set<string>();
  const failures: string[] = [];

  for (const entry of baseline) {
    const key = keyOf(entry);
    if (before.has(key)) {
      failures.push(`${label} duplicate baseline case: ${key}`);
    }
    before.set(key, entry);
  }
  for (const entry of results) {
    const key = keyOf(entry);
    if (seen.has(key)) failures.push(`${label} duplicate run case: ${key}`);
    if (!before.has(key)) {
      failures.push(`${label} case missing from baseline: ${key}`);
    }
    seen.add(key);
  }
  for (const key of before.keys()) {
    if (!seen.has(key)) failures.push(`${label} case missing from run: ${key}`);
  }
  if (!before.size && !seen.size) failures.push(`${label} has no cases`);

  return { before, failures };
}

// Compare on minMs. A regression only counts when the new best sample is slower
// than the baseline best by more than `tolerancePct` – below that it is noise.
export function diffPerf(
  report: PerfReport,
  baseline: PerfBaseline,
  tolerancePct = 15,
  firstPaintTolerancePct = 25,
  minAbsoluteRegressionMs = 0.5,
): {
  deltas: PerfDelta[];
  firstPaintDeltas: FirstPaintDelta[];
  failures: string[];
} {
  if (!baseline.config) {
    return {
      deltas: [],
      firstPaintDeltas: [],
      failures: [
        "performance baseline has no workload config; regenerate the baseline",
      ],
    };
  }

  const configMismatch = (
    ["rows", "manyRows", "repeats", "warmups"] as const
  ).filter((key) => report.config[key] !== baseline.config[key]);
  if (configMismatch.length) {
    const values = configMismatch
      .map(
        (key) =>
          `${key}: baseline=${baseline.config[key]}, run=${report.config[key]}`,
      )
      .join(", ");
    return {
      deltas: [],
      firstPaintDeltas: [],
      failures: [`performance baseline workload mismatch (${values})`],
    };
  }

  const { before, failures } = indexBaselineCases(
    baseline.entries,
    report.results,
    (entry) => `${entry.impl}|${entry.operation}`,
    "performance",
  );
  const deltas: PerfDelta[] = [];
  let firstPaintDeltas: FirstPaintDelta[] = [];
  for (const r of report.results) {
    const base = before.get(`${r.impl}|${r.operation}`);
    if (!base) continue;
    const deltaMs = r.minMs - base.minMs;
    const deltaPct = base.minMs
      ? (deltaMs / base.minMs) * 100
      : deltaMs > 0
        ? Infinity
        : 0;
    const regressed =
      deltaMs > minAbsoluteRegressionMs && deltaPct > tolerancePct;
    deltas.push({
      impl: r.impl,
      operation: r.operation,
      beforeMinMs: base.minMs,
      afterMinMs: r.minMs,
      deltaPct,
      regressed,
    });
    if (regressed) {
      failures.push(
        `${r.impl} | ${r.operation} min +${deltaPct.toFixed(
          1,
        )}% (> ${tolerancePct}%)`,
      );
    }
  }

  if (report.firstPaint && baseline.firstPaint) {
    const firstPaintDiff = diffFirstPaint(
      report.firstPaint,
      baseline.firstPaint,
      firstPaintTolerancePct,
    );
    firstPaintDeltas = firstPaintDiff.deltas;
    failures.push(...firstPaintDiff.failures);
  } else if (report.firstPaint || baseline.firstPaint) {
    failures.push(
      `first-paint comparison missing from ${report.firstPaint ? "baseline" : "run"}`,
    );
  }

  return { deltas, firstPaintDeltas, failures };
}

export function summarizeFirstPaint(
  impl: ImplName,
  timings: FirstPaintSample[],
  mounted: boolean,
): FirstPaintResult {
  const samples = timings.map((sample) => sample.fcpMs);
  const importSamples = timings.map((sample) => sample.importMs);
  const mountSamples = timings.map((sample) => sample.mountMs);
  const paintDelaySamples = timings.map((sample) => sample.paintDelayMs);
  return {
    impl,
    samples,
    importSamples,
    mountSamples,
    paintDelaySamples,
    medianMs: median(samples),
    minMs: Math.min(...samples),
    importMedianMs: median(importSamples),
    mountMedianMs: median(mountSamples),
    paintDelayMedianMs: median(paintDelaySamples),
    spreadPct: spread(samples),
    mounted,
    ok:
      mounted &&
      timings.length > 0 &&
      timings.every((timing) => Object.values(timing).every(Number.isFinite)),
  };
}

export function toFirstPaintBaseline(
  report: FirstPaintReport,
): FirstPaintBaseline {
  return {
    generatedAt: new Date().toISOString(),
    entries: report.results.map((result) => ({
      impl: result.impl,
      minMs: result.minMs,
      medianMs: result.medianMs,
    })),
  };
}

export function diffFirstPaint(
  report: FirstPaintReport,
  baseline: FirstPaintBaseline,
  tolerancePct = 25,
): { deltas: FirstPaintDelta[]; failures: string[] } {
  const minAbsoluteRegressionMs = 20;
  const { before, failures } = indexBaselineCases(
    baseline.entries,
    report.results,
    (entry) => entry.impl,
    "first-paint",
  );
  const deltas: FirstPaintDelta[] = [];

  for (const result of report.results) {
    const base = before.get(result.impl);
    if (!base) continue;

    const deltaMs = result.minMs - base.minMs;
    const deltaPct = base.minMs
      ? (deltaMs / base.minMs) * 100
      : deltaMs > 0
        ? Infinity
        : 0;
    const regressed =
      deltaMs > minAbsoluteRegressionMs && deltaPct > tolerancePct;
    deltas.push({
      impl: result.impl,
      beforeMinMs: base.minMs,
      afterMinMs: result.minMs,
      deltaPct,
      regressed,
    });
    if (regressed) {
      failures.push(
        `${result.impl} | navigation FCP min +${deltaPct.toFixed(
          1,
        )}% (> ${tolerancePct}%)`,
      );
    }
  }

  return { deltas, failures };
}

function createSampleData(
  config: Required<PerfConfig>,
  seed: number,
): SampleData {
  const build = createDataBuilder(seed);
  return {
    base: build(config.rows),
    replacement: build(config.rows),
    many: build(config.manyRows),
    append: build(config.rows),
  };
}

function createDataBuilder(seed: number) {
  let nextId = 1;
  let state = seed;
  const random = (max: number) => {
    state = (state * 1103515245 + 12345) >>> 0;
    return state % max;
  };

  return (count: number) => {
    const data = new Array<Row>(count);
    for (let i = 0; i < count; i++) {
      data[i] = {
        id: nextId++,
        label: `${ADJECTIVES[random(ADJECTIVES.length)]} ${
          COLOURS[random(COLOURS.length)]
        } ${NOUNS[random(NOUNS.length)]}`,
      };
    }
    return data;
  };
}

function createHtmlApp(): DirectPerfApp {
  const { table, tbody } = createTable();
  let selectedRow: HTMLTableRowElement | null = null;

  const selectRow = (event: Event) => {
    const row = (event.currentTarget as Element).closest("tr")!;
    if (selectedRow) selectedRow.className = "";
    selectedRow = row;
    selectedRow.className = "danger";
  };
  const createRow = (row: Row) =>
    html`<tr>
      <td class="col-md-1">${row.id}</td>
      <td class="col-md-4">
        <a onclick=${selectRow}>${row.label}</a>
      </td>
      <td class="col-md-1">
        <a
          ><span class="glyphicon glyphicon-remove" aria-hidden="true"></span
        ></a>
      </td>
      <td class="col-md-6"></td>
    </tr>` as HTMLTableRowElement;

  return createDirectApp(table, tbody, createRow, () => {
    selectedRow = null;
  });
}

function createHApp(): DirectPerfApp {
  const { table, tbody } = createTable();
  let selectedRow: HTMLTableRowElement | null = null;

  const selectRow = (event: Event) => {
    const row = (event.currentTarget as Element).closest("tr")!;
    if (selectedRow) selectedRow.className = "";
    selectedRow = row;
    selectedRow.className = "danger";
  };
  const createRow = (row: Row) =>
    h(
      "tr",
      null,
      h("td", { class: "col-md-1" }, String(row.id)),
      h("td", { class: "col-md-4" }, h("a", { onclick: selectRow }, row.label)),
      h(
        "td",
        { class: "col-md-1" },
        h(
          "a",
          null,
          h("span", {
            class: "glyphicon glyphicon-remove",
            "aria-hidden": "true",
          }),
        ),
      ),
      h("td", { class: "col-md-6" }),
    ) as HTMLTableRowElement;

  return createDirectApp(table, tbody, createRow, () => {
    selectedRow = null;
  });
}

function createDirectApp(
  table: HTMLTableElement,
  tbody: HTMLTableSectionElement,
  createRow: (row: Row) => HTMLTableRowElement,
  resetSelected: () => void,
): DirectPerfApp {
  const clear = () => {
    tbody.textContent = "";
    resetSelected();
  };

  return {
    get tbody() {
      return tbody;
    },
    // rerender() replaces the <tbody>, so the readers follow the current one.
    ...readTablePerfDom(() => tbody),
    run(rows) {
      clear();
      tbody.append(...rows.map(createRow));
    },
    add(rows) {
      tbody.append(...rows.map(createRow));
    },
    rerender(rows) {
      const next = document.createElement("tbody");
      next.id = tbody.id;
      next.append(...rows.map(createRow));
      // The scenarios run with reuse off, which skips diffing entirely.
      setReuseElements(true);
      try {
        render(next, tbody, false);
      } finally {
        setReuseElements(false);
      }
      tbody = next;
    },
    updateEvery10th() {
      for (let i = 0; i < tbody.children.length; i += 10) {
        const link = getRow(tbody, i)?.querySelector("a");
        if (link) link.textContent += " !!!";
      }
    },
    swap(i, j) {
      const first = getRow(tbody, i);
      const second = getRow(tbody, j);
      if (!first || !second) return;
      const marker = document.createTextNode("");
      first.before(marker);
      second.before(first);
      marker.replaceWith(second);
    },
    removeAt(index) {
      getRow(tbody, index)?.remove();
    },
    clear,
    dispose: () => table.remove(),
  };
}

export function readTablePerfDom(
  table: HTMLTableSectionElement | (() => HTMLTableSectionElement),
) {
  const body = typeof table === "function" ? table : () => table;
  return {
    select(index: number) {
      getRow(body(), index)?.querySelector("a")?.dispatchEvent(clickEvent());
    },
    rowCount: () => body().children.length,
    selectedCount: () => body().querySelectorAll("tr.danger").length,
    rowClass: (index: number) => getRow(body(), index)?.className ?? "",
    firstId: () => firstCellText(body()),
    idAt: (index: number) => rowId(body(), index),
    labelAt: (index: number) => rowLabel(body(), index),
  };
}

type RowBuilder = (ctx: {
  row: Row;
  index: number;
  className: any;
  data: any;
  selected: any;
}) => HTMLTableRowElement;

// Same reactive row, one built with `h`, one with `html`. Both carry reactive
// slots (class, bind, id, label), so `html` cannot hit the compiled cache and
// falls back to per-row parsing – exactly the comparison we want to measure.
const hRowBuilder: RowBuilder = ({ row, index, className, data, selected }) =>
  h(
    "tr",
    { class: className, bind: data[index] },
    h("td", { class: "col-md-1" }, data[index].id),
    h(
      "td",
      { class: "col-md-4" },
      h("a", { onclick: () => selected(row.id) }, data[index].label),
    ),
    h(
      "td",
      { class: "col-md-1" },
      h(
        "a",
        null,
        h("span", {
          class: "glyphicon glyphicon-remove",
          "aria-hidden": "true",
        }),
      ),
    ),
    h("td", { class: "col-md-6" }),
  ) as HTMLTableRowElement;

const htmlRowBuilder: RowBuilder = ({
  row,
  index,
  className,
  data,
  selected,
}) =>
  html`<tr class="${className}" bind="${data[index]}">
    <td class="col-md-1">${data[index].id}</td>
    <td class="col-md-4">
      <a onclick=${() => selected(row.id)}>${data[index].label}</a>
    </td>
    <td class="col-md-1">
      <a><span class="glyphicon glyphicon-remove" aria-hidden="true"></span></a>
    </td>
    <td class="col-md-6"></td>
  </tr>` as HTMLTableRowElement;

function createViewApp(): PerfApp {
  return createReactiveViewApp(hRowBuilder);
}

function createViewHtmlApp(): PerfApp {
  return createReactiveViewApp(htmlRowBuilder);
}

function createReactiveViewApp(buildRow: RowBuilder): PerfApp {
  const { table, tbody } = createTable();
  const data = reactive<Row[]>([]) as any;
  const selected = reactive<number | null>(null) as any;

  view(`#${tbody.id}`, data, (row: Row, index: number) => {
    const className = ternary(
      (value: number | null) => value === row.id,
      "danger",
      "",
      selected,
    );
    const tr = buildRow({ row, index, className, data, selected });
    onCleanup(unset, tr, className);
    return tr;
  });

  return {
    run(rows) {
      selected(null);
      data(rows);
    },
    add(rows) {
      data((current: Row[]) => [...current, ...rows]);
    },
    updateEvery10th() {
      for (let i = 0; i < getValue(data).length; i += 10) {
        data[i].setter((row: Row) => {
          row.label += " !!!";
        });
      }
    },
    select(index) {
      getRow(tbody, index)?.querySelector("a")?.dispatchEvent(clickEvent());
    },
    swap: (i, j) =>
      data((prev: Row[]) => {
        [prev[i], prev[j]] = [prev[j], prev[i]];
      }),
    removeAt: (index) =>
      data((curr: Row[]) => {
        curr[index] = null as any;
      }),
    clear: () => data([]),
    rowCount: () => tbody.children.length,
    selectedCount: () => tbody.querySelectorAll("tr.danger").length,
    rowClass: (index) => getRow(tbody, index)?.className ?? "",
    firstId: () => firstCellText(tbody),
    idAt: (index) => rowId(tbody, index),
    labelAt: (index) => rowLabel(tbody, index),
    dispose() {
      data([]);
      // unset(data);
      unset(selected);
      table.remove();
    },
    keyed: {
      nodeAt: (index) => getRow(tbody, index),
      idAt: (index) =>
        getRow(tbody, index)?.querySelector("td")?.textContent ?? "",
      countMutations(action) {
        const observer = new MutationObserver(() => undefined);
        observer.observe(tbody, { childList: true });
        action();
        const count = observer
          .takeRecords()
          .reduce(
            (total, record) =>
              total + record.addedNodes.length + record.removedNodes.length,
            0,
          );
        observer.disconnect();
        return count;
      },
      swap: (i, j) =>
        data((prev: Row[]) => {
          [prev[i], prev[j]] = [prev[j], prev[i]];
        }),
      removeAt: (index) =>
        data((curr: Row[]) => {
          curr[index] = null as any;
        }),
    },
  };
}

function createTable() {
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  tbody.id = `hydro-perf-${++hostId}`;
  table.append(tbody);
  document.body.append(table);
  return { table, tbody };
}

function getRow(tbody: HTMLTableSectionElement, index: number) {
  return tbody.children[index] as HTMLTableRowElement | undefined;
}

function firstCellText(tbody: HTMLTableSectionElement) {
  return rowId(tbody, 0);
}

function rowId(tbody: HTMLTableSectionElement, index: number) {
  return getRow(tbody, index)?.querySelector("td")?.textContent ?? "";
}

function rowLabel(tbody: HTMLTableSectionElement, index: number) {
  return (
    getRow(tbody, index)?.querySelectorAll("td")[1]?.textContent?.trim() ?? ""
  );
}

function clickEvent() {
  return new MouseEvent("click", { bubbles: true, cancelable: true });
}

function median(values: number[]) {
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Interquartile range as a percentage of the median: a compact noise gauge.
function spread(values: number[]) {
  if (values.length < 2) return 0;
  const sorted = values.toSorted((left, right) => left - right);
  const at = (p: number) =>
    sorted[Math.min(sorted.length - 1, Math.round(p * (sorted.length - 1)))];
  const med = median(values);
  return med ? ((at(0.75) - at(0.25)) / med) * 100 : 0;
}

function formatPct(pct: number) {
  if (!Number.isFinite(pct)) return pct > 0 ? "+∞" : "-∞";
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%`;
}

function formatMs(value: number) {
  return `${value.toFixed(2)}ms`;
}
