import { h, html, getValue, onCleanup, reactive, render, setGlobalSchedule, setReuseElements, ternary, unset, view, } from "./library.js";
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
export const configDefaults = {
    rows: 1000,
    manyRows: 10000,
    // `minMs` is the reported/compared statistic and is stable at a modest sample
    // count, so keep the run count low: happy-dom retains memory across iterations
    // and a large repeat count OOMs the "create many rows" op.
    repeats: 10,
    warmups: 5,
};
const scaledInteractionDefaults = {
    rows: 1000,
    repeats: 5,
    warmups: 2,
    updateRepeats: 100,
    selectRepeats: 100,
    swapRepeats: 100,
    removeRepeats: 100,
};
const operations = [
    {
        name: "create rows",
        rows: (config) => config.rows,
        run: (app, data) => app.run(data.base),
        verify: (app, data) => app.rowCount() === data.base.length && app.firstId() === "1",
    },
    {
        name: "replace all rows",
        rows: (config) => config.rows,
        setup: (app, data) => app.run(data.base),
        run: (app, data) => app.run(data.replacement),
        verify: (app, data) => app.rowCount() === data.replacement.length &&
            app.firstId() === String(data.replacement[0].id),
    },
    {
        name: "update every 10th row",
        rows: (config) => Math.ceil(config.rows / 10),
        setup: (app, data) => app.run(data.base),
        run: (app) => app.updateEvery10th(),
        verify: (app, data) => app.rowCount() === data.replacement.length &&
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
        verify: (app, data) => app.rowCount() === data.base.length &&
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
        verify: (app, data) => app.rowCount() === data.many.length &&
            app.firstId() === String(data.many[0].id),
    },
    {
        name: "append rows to large table",
        rows: (config) => config.rows,
        setup: (app, data) => app.run(data.base),
        run: (app, data) => app.add(data.append),
        verify: (app, data) => app.rowCount() === data.base.length + data.append.length &&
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
const diffOperations = [
    {
        name: "re-render, one row changed",
        rows: (config) => config.rows,
        setup: (app, data) => app.run(data.base),
        run: (app, data) => app.rerender(withOneRowChanged(data.base)),
        verify: (app, data) => app.rowCount() === data.base.length &&
            app.firstId() === "1" &&
            app.labelAt(data.base.length >> 1).endsWith(" !!!"),
    },
];
function withOneRowChanged(rows) {
    const middle = rows.length >> 1;
    return rows.map((row, index) => index === middle ? { ...row, label: `${row.label} !!!` } : row);
}
// Drain prior render and cleanup tasks between trials. A user-blocking
// barrier can overtake background cleanup and charge that work to the next
// operation when the pending cleanup limit is reached.
function yieldToScheduler() {
    const scheduler = window.scheduler;
    return typeof scheduler?.postTask === "function"
        ? scheduler.postTask(() => undefined, { priority: "background" })
        : new Promise((resolve) => window.setTimeout(resolve, 0));
}
let hostId = 0;
function measurePerfTrial(operation, data, app, now, cleanup) {
    operation.setup?.(app, data);
    cleanup();
    const start = now();
    operation.run(app, data);
    const elapsed = now() - start;
    return { elapsed, ok: operation.verify(app, data) };
}
export function createDirectTablePerfTrials(deps = {}) {
    const config = { ...configDefaults, ...deps };
    const now = deps.now ?? (() => performance.now());
    const cleanup = deps.cleanup ?? (() => undefined);
    setGlobalSchedule(false);
    setReuseElements(false);
    return operations.map((operation) => ({
        operation: operation.name,
        rows: operation.rows(config),
        async sample(implementation, seed) {
            const data = createSampleData(config, seed);
            const app = typeof implementation === "function"
                ? implementation()
                : implementation === "html"
                    ? createHtmlApp()
                    : createHApp();
            try {
                const { elapsed, ok } = measurePerfTrial(operation, data, app, now, cleanup);
                if (!ok)
                    throw new Error(`Unexpected state after ${operation.name}`);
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
            }
            finally {
                app.dispose();
                cleanup();
                await yieldToScheduler();
            }
        },
    }));
}
function elementShape(element) {
    return [
        element.localName,
        Array.from(element.attributes, (attr) => [attr.name, attr.value]).sort(),
        Array.from(element.children, elementShape),
    ];
}
export async function runPerfScenarios(deps = {}) {
    const config = { ...configDefaults, ...deps };
    const now = deps.now ?? (() => performance.now());
    const cleanup = deps.cleanup ?? (() => undefined);
    const results = [];
    setGlobalSchedule(false);
    setReuseElements(false);
    const impls = [
        ["html", createHtmlApp],
        ["h", createHApp],
        ["view", createViewApp],
        ["view-html", createViewHtmlApp],
    ];
    for (const [impl, createApp] of impls) {
        const implOperations = impl === "html" || impl === "h"
            ? [...operations, ...diffOperations]
            : operations;
        for (const operation of implOperations) {
            const samples = [];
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
                if (i >= config.warmups)
                    samples.push(trial.elapsed);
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
        pass: results.every((result) => result.ok) &&
            keyed.every((result) => result.ok),
    };
}
const scaledInteractionOperations = [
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
        verify: (app, rows, repetitions) => app.rowCount() === rows &&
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
export async function runScaledInteractionScenarios(deps = {}) {
    const config = {
        ...scaledInteractionDefaults,
        ...deps,
    };
    const now = deps.now ?? (() => performance.now());
    const cleanup = deps.cleanup ?? (() => undefined);
    const results = [];
    setGlobalSchedule(false);
    setReuseElements(false);
    const impls = [
        ["html", createHtmlApp],
        ["h", createHApp],
        ["view", createViewApp],
        ["view-html", createViewHtmlApp],
    ];
    for (const [impl, createApp] of impls) {
        for (const operation of scaledInteractionOperations) {
            const repetitions = operation.repetitions(config);
            const samples = [];
            let ok = true;
            for (let iteration = 0; iteration < config.warmups + config.repeats; iteration++) {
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
                if (iteration >= config.warmups)
                    samples.push(elapsed);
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
export function formatScaledInteractionReport(report) {
    const lines = [
        "",
        "hydro-js scaled interaction benchmark",
        "=".repeat(112),
        `${"impl".padEnd(9)} ${"operation".padEnd(32)} ${"rows".padStart(7)} ${"reps".padStart(6)} ${"total median".padStart(13)} ${"total min".padStart(11)} ${"per-op median".padStart(14)} ${"per-op min".padStart(12)} ${"spread".padStart(8)}  status`,
        "-".repeat(112),
    ];
    for (const result of report.results) {
        lines.push(`${result.impl.padEnd(9)} ${result.operation.padEnd(32)} ${String(result.rows).padStart(7)} ${String(result.repetitions).padStart(6)} ${formatMs(result.medianMs).padStart(13)} ${formatMs(result.minMs).padStart(11)} ${formatMs(result.perOperationMedianMs).padStart(14)} ${formatMs(result.perOperationMinMs).padStart(12)} ${`${result.spreadPct.toFixed(0)}%`.padStart(8)}  ${result.ok ? "ok" : "FAIL"}`);
    }
    lines.push("=".repeat(112));
    lines.push(report.pass ? "RESULT: PASS" : "RESULT: FAIL");
    lines.push("");
    return lines.join("\n");
}
// Proves the framework is keyed: drive a swap and a remove through the reactive
// data and assert DOM node identity is preserved (moved), not recreated.
function runKeyedChecks(impls, config) {
    const keyed = [];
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
        const swap = swapApp.keyed;
        const nodeI = swap.nodeAt(i);
        const nodeJ = swap.nodeAt(j);
        const idI = swap.idAt(i);
        const idJ = swap.idAt(j);
        const swapDomMutations = swap.countMutations(() => swap.swap(i, j));
        const swapKeepsIdentity = !!nodeI &&
            !!nodeJ &&
            swap.nodeAt(i) === nodeJ &&
            swap.nodeAt(j) === nodeI &&
            swap.idAt(i) === idJ &&
            swap.idAt(j) === idI;
        swapApp.dispose();
        // Remove: the removed node detaches, its neighbour keeps identity one slot up.
        const removeApp = createApp();
        removeApp.run(build(count));
        const remove = removeApp.keyed;
        const target = remove.nodeAt(removeIndex);
        const neighbour = remove.nodeAt(removeIndex + 1);
        const removeDomMutations = remove.countMutations(() => remove.removeAt(removeIndex));
        const removeKeepsIdentity = !!target &&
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
            ok: swapKeepsIdentity &&
                removeKeepsIdentity &&
                swapDomMutations <= 4 &&
                removeDomMutations <= 1,
        });
    }
    return keyed;
}
export function formatPerfReport(report, baseline, failures = [], tolerancePct = 5, firstPaintTolerancePct = 10, minAbsoluteRegressionMs = 1.5) {
    const comparison = baseline
        ? diffPerf(report, baseline, tolerancePct, firstPaintTolerancePct, minAbsoluteRegressionMs)
        : undefined;
    const deltas = comparison?.deltas;
    const deltaByKey = new Map((deltas ?? []).map((d) => [`${d.impl}|${d.operation}`, d]));
    const lines = [];
    lines.push("");
    lines.push("hydro-js performance benchmark");
    lines.push("=".repeat(100));
    lines.push(`${"impl".padEnd(9)} ${"operation".padEnd(28)} ${"rows".padStart(7)} ${"median".padStart(9)} ${"min".padStart(9)} ${"spread".padStart(7)} ${"Δmedian".padStart(9)}  status`);
    lines.push("-".repeat(100));
    for (const result of report.results) {
        const delta = deltaByKey.get(`${result.impl}|${result.operation}`);
        const deltaStr = delta ? formatPct(delta.deltaPct) : "-";
        const status = delta?.regressed ? "REGRESSED" : result.ok ? "ok" : "FAIL";
        lines.push(`${result.impl.padEnd(9)} ${result.operation.padEnd(28)} ${String(result.rows).padStart(7)} ${formatMs(result.medianMs).padStart(9)} ${formatMs(result.minMs).padStart(9)} ${`${result.spreadPct.toFixed(0)}%`.padStart(7)} ${deltaStr.padStart(9)}  ${status}`);
    }
    if (report.firstPaint) {
        const firstPaintByImpl = new Map((comparison?.firstPaintDeltas ?? []).map((delta) => [delta.impl, delta]));
        lines.push("=".repeat(100));
        lines.push("navigation first contentful paint (fresh browser context)");
        lines.push("-".repeat(100));
        lines.push(`${"impl".padEnd(9)} ${"import".padStart(10)} ${"mount".padStart(10)} ${"paint wait".padStart(12)} ${"median FCP".padStart(12)} ${"min FCP".padStart(12)} ${"spread".padStart(9)} ${"Δmedian".padStart(11)}  status`);
        for (const result of report.firstPaint.results) {
            const delta = firstPaintByImpl.get(result.impl);
            const deltaStr = delta ? formatPct(delta.deltaPct) : "-";
            const status = delta?.regressed ? "REGRESSED" : result.ok ? "ok" : "FAIL";
            lines.push(`${result.impl.padEnd(9)} ${formatMs(result.importMedianMs).padStart(10)} ${formatMs(result.mountMedianMs).padStart(10)} ${formatMs(result.paintDelayMedianMs).padStart(12)} ${formatMs(result.medianMs).padStart(12)} ${formatMs(result.minMs).padStart(12)} ${`${result.spreadPct.toFixed(0)}%`.padStart(9)} ${deltaStr.padStart(11)}  ${status}`);
        }
    }
    if (report.keyed.length) {
        lines.push("=".repeat(100));
        lines.push("keyed-ness (DOM node identity through the framework)");
        lines.push("-".repeat(100));
        lines.push(`${"impl".padEnd(9)} ${"swap keeps node".padEnd(20)} ${"remove keeps node".padEnd(20)} ${"swap DOM".padStart(9)} ${"remove DOM".padStart(10)}  status`);
        for (const result of report.keyed) {
            lines.push(`${result.impl.padEnd(9)} ${(result.swapKeepsIdentity
                ? "yes"
                : "NO").padEnd(20)} ${(result.removeKeepsIdentity ? "yes" : "NO").padEnd(20)} ${String(result.swapDomMutations).padStart(9)} ${String(result.removeDomMutations).padStart(10)}  ${result.ok ? "keyed" : "FAIL"}`);
        }
    }
    lines.push("=".repeat(100));
    if (failures.length) {
        for (const failure of failures)
            lines.push(`FAIL: ${failure}`);
    }
    lines.push(report.pass && !failures.length ? "RESULT: PASS" : "RESULT: FAIL");
    lines.push("");
    return lines.join("\n");
}
// Snapshot a report for later comparison (only the stable fields).
export function toPerfBaseline(report) {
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
function indexBaselineCases(baseline, results, keyOf, label) {
    const before = new Map();
    const seen = new Set();
    const failures = [];
    for (const entry of baseline) {
        const key = keyOf(entry);
        if (before.has(key)) {
            failures.push(`${label} duplicate baseline case: ${key}`);
        }
        before.set(key, entry);
    }
    for (const entry of results) {
        const key = keyOf(entry);
        if (seen.has(key))
            failures.push(`${label} duplicate run case: ${key}`);
        if (!before.has(key)) {
            failures.push(`${label} case missing from baseline: ${key}`);
        }
        seen.add(key);
    }
    for (const key of before.keys()) {
        if (!seen.has(key))
            failures.push(`${label} case missing from run: ${key}`);
    }
    if (!before.size && !seen.size)
        failures.push(`${label} has no cases`);
    return { before, failures };
}
// Require both a relative and absolute median increase to avoid flagging noise.
export function diffPerf(report, baseline, tolerancePct = 5, firstPaintTolerancePct = 10, minAbsoluteRegressionMs = 1.5) {
    if (!baseline.config) {
        return {
            deltas: [],
            firstPaintDeltas: [],
            failures: [
                "performance baseline has no workload config; regenerate the baseline",
            ],
        };
    }
    const configMismatch = ["rows", "manyRows", "repeats", "warmups"].filter((key) => report.config[key] !== baseline.config[key]);
    if (configMismatch.length) {
        const values = configMismatch
            .map((key) => `${key}: baseline=${baseline.config[key]}, run=${report.config[key]}`)
            .join(", ");
        return {
            deltas: [],
            firstPaintDeltas: [],
            failures: [`performance baseline workload mismatch (${values})`],
        };
    }
    const { before, failures } = indexBaselineCases(baseline.entries, report.results, (entry) => `${entry.impl}|${entry.operation}`, "performance");
    const deltas = [];
    let firstPaintDeltas = [];
    for (const r of report.results) {
        const base = before.get(`${r.impl}|${r.operation}`);
        if (!base)
            continue;
        const deltaMs = r.medianMs - base.medianMs;
        const deltaPct = base.medianMs
            ? (deltaMs / base.medianMs) * 100
            : deltaMs > 0
                ? Infinity
                : 0;
        const regressed = deltaMs > minAbsoluteRegressionMs && deltaPct > tolerancePct;
        deltas.push({
            impl: r.impl,
            operation: r.operation,
            beforeMedianMs: base.medianMs,
            afterMedianMs: r.medianMs,
            deltaPct,
            regressed,
        });
        if (regressed) {
            failures.push(`${r.impl} | ${r.operation} median +${deltaPct.toFixed(1)}% (> ${tolerancePct}%)`);
        }
    }
    if (report.firstPaint && baseline.firstPaint) {
        const firstPaintDiff = diffFirstPaint(report.firstPaint, baseline.firstPaint, firstPaintTolerancePct);
        firstPaintDeltas = firstPaintDiff.deltas;
        failures.push(...firstPaintDiff.failures);
    }
    else if (report.firstPaint || baseline.firstPaint) {
        failures.push(`first-paint comparison missing from ${report.firstPaint ? "baseline" : "run"}`);
    }
    return { deltas, firstPaintDeltas, failures };
}
export function summarizeFirstPaint(impl, timings, mounted) {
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
        ok: mounted &&
            timings.length > 0 &&
            timings.every((timing) => Object.values(timing).every(Number.isFinite)),
    };
}
export function toFirstPaintBaseline(report) {
    return {
        generatedAt: new Date().toISOString(),
        entries: report.results.map((result) => ({
            impl: result.impl,
            minMs: result.minMs,
            medianMs: result.medianMs,
        })),
    };
}
export function diffFirstPaint(report, baseline, tolerancePct = 10) {
    const minAbsoluteRegressionMs = 4;
    const { before, failures } = indexBaselineCases(baseline.entries, report.results, (entry) => entry.impl, "first-paint");
    const deltas = [];
    for (const result of report.results) {
        const base = before.get(result.impl);
        if (!base)
            continue;
        const deltaMs = result.medianMs - base.medianMs;
        const deltaPct = base.medianMs
            ? (deltaMs / base.medianMs) * 100
            : deltaMs > 0
                ? Infinity
                : 0;
        const regressed = deltaMs > minAbsoluteRegressionMs && deltaPct > tolerancePct;
        deltas.push({
            impl: result.impl,
            beforeMedianMs: base.medianMs,
            afterMedianMs: result.medianMs,
            deltaPct,
            regressed,
        });
        if (regressed) {
            failures.push(`${result.impl} | navigation FCP median +${deltaPct.toFixed(1)}% (> ${tolerancePct}%)`);
        }
    }
    return { deltas, failures };
}
export function createSampleData(config, seed) {
    const build = createDataBuilder(seed);
    return {
        base: build(config.rows),
        replacement: build(config.rows),
        many: build(config.manyRows),
        append: build(config.rows),
    };
}
export function createDataBuilder(seed) {
    let nextId = 1;
    let state = seed;
    const random = (max) => {
        state = (state * 1103515245 + 12345) >>> 0;
        return state % max;
    };
    return (count) => {
        const data = new Array(count);
        for (let i = 0; i < count; i++) {
            data[i] = {
                id: nextId++,
                label: `${ADJECTIVES[random(ADJECTIVES.length)]} ${COLOURS[random(COLOURS.length)]} ${NOUNS[random(NOUNS.length)]}`,
            };
        }
        return data;
    };
}
function createHtmlApp() {
    const { table, tbody } = createTable();
    let selectedRow = null;
    const selectRow = (event) => {
        const row = event.currentTarget.closest("tr");
        if (selectedRow)
            selectedRow.className = "";
        selectedRow = row;
        selectedRow.className = "danger";
    };
    const createRow = (row) => html `<tr>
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
    </tr>`;
    return createDirectApp(table, tbody, createRow, () => {
        selectedRow = null;
    });
}
function createHApp() {
    const { table, tbody } = createTable();
    let selectedRow = null;
    const selectRow = (event) => {
        const row = event.currentTarget.closest("tr");
        if (selectedRow)
            selectedRow.className = "";
        selectedRow = row;
        selectedRow.className = "danger";
    };
    const createRow = (row) => h("tr", null, h("td", { class: "col-md-1" }, String(row.id)), h("td", { class: "col-md-4" }, h("a", { onclick: selectRow }, row.label)), h("td", { class: "col-md-1" }, h("a", null, h("span", {
        class: "glyphicon glyphicon-remove",
        "aria-hidden": "true",
    }))), h("td", { class: "col-md-6" }));
    return createDirectApp(table, tbody, createRow, () => {
        selectedRow = null;
    });
}
function createDirectApp(table, tbody, createRow, resetSelected) {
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
            }
            finally {
                setReuseElements(false);
            }
            tbody = next;
        },
        updateEvery10th() {
            for (let i = 0; i < tbody.children.length; i += 10) {
                const link = getRow(tbody, i)?.querySelector("a");
                if (link)
                    link.textContent += " !!!";
            }
        },
        swap(i, j) {
            const first = getRow(tbody, i);
            const second = getRow(tbody, j);
            if (!first || !second)
                return;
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
export function readTablePerfDom(table) {
    const body = typeof table === "function" ? table : () => table;
    return {
        select(index) {
            getRow(body(), index)?.querySelector("a")?.dispatchEvent(clickEvent());
        },
        rowCount: () => body().children.length,
        selectedCount: () => body().querySelectorAll("tr.danger").length,
        rowClass: (index) => getRow(body(), index)?.className ?? "",
        firstId: () => firstCellText(body()),
        idAt: (index) => rowId(body(), index),
        labelAt: (index) => rowLabel(body(), index),
    };
}
// Same reactive row, one built with `h`, one with `html`. Both carry reactive
// slots (class, bind, id, label), so `html` cannot hit the compiled cache and
// falls back to per-row parsing – exactly the comparison we want to measure.
const hRowBuilder = ({ row, index, className, data, selected }) => h("tr", { class: className, bind: data[index] }, h("td", { class: "col-md-1" }, data[index].id), h("td", { class: "col-md-4" }, h("a", { onclick: () => selected(row.id) }, data[index].label)), h("td", { class: "col-md-1" }, h("a", null, h("span", {
    class: "glyphicon glyphicon-remove",
    "aria-hidden": "true",
}))), h("td", { class: "col-md-6" }));
const htmlRowBuilder = ({ row, index, className, data, selected, }) => html `<tr class="${className}" bind="${data[index]}">
    <td class="col-md-1">${data[index].id}</td>
    <td class="col-md-4">
      <a onclick=${() => selected(row.id)}>${data[index].label}</a>
    </td>
    <td class="col-md-1">
      <a><span class="glyphicon glyphicon-remove" aria-hidden="true"></span></a>
    </td>
    <td class="col-md-6"></td>
  </tr>`;
export function createViewApp() {
    return createReactiveViewApp(hRowBuilder);
}
export function createViewHtmlApp() {
    return createReactiveViewApp(htmlRowBuilder);
}
function createReactiveViewApp(buildRow) {
    const { table, tbody } = createTable();
    const data = reactive([]);
    const selected = reactive(null);
    view(`#${tbody.id}`, data, (row, index) => {
        const className = ternary((value) => value === row.id, "danger", "", selected);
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
            data((current) => [...current, ...rows]);
        },
        updateEvery10th() {
            for (let i = 0; i < getValue(data).length; i += 10) {
                data[i].setter((row) => {
                    row.label += " !!!";
                });
            }
        },
        select(index) {
            getRow(tbody, index)?.querySelector("a")?.dispatchEvent(clickEvent());
        },
        swap: (i, j) => data((prev) => {
            [prev[i], prev[j]] = [prev[j], prev[i]];
        }),
        removeAt: (index) => data((curr) => {
            curr[index] = null;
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
            idAt: (index) => getRow(tbody, index)?.querySelector("td")?.textContent ?? "",
            countMutations(action) {
                const observer = new MutationObserver(() => undefined);
                observer.observe(tbody, { childList: true });
                action();
                const count = observer
                    .takeRecords()
                    .reduce((total, record) => total + record.addedNodes.length + record.removedNodes.length, 0);
                observer.disconnect();
                return count;
            },
            swap: (i, j) => data((prev) => {
                [prev[i], prev[j]] = [prev[j], prev[i]];
            }),
            removeAt: (index) => data((curr) => {
                curr[index] = null;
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
function getRow(tbody, index) {
    return tbody.children[index];
}
function firstCellText(tbody) {
    return rowId(tbody, 0);
}
function rowId(tbody, index) {
    return getRow(tbody, index)?.querySelector("td")?.textContent ?? "";
}
function rowLabel(tbody, index) {
    return (getRow(tbody, index)?.querySelectorAll("td")[1]?.textContent?.trim() ?? "");
}
function clickEvent() {
    return new MouseEvent("click", { bubbles: true, cancelable: true });
}
export function median(values) {
    const sorted = values.toSorted((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2
        ? sorted[middle]
        : (sorted[middle - 1] + sorted[middle]) / 2;
}
// Interquartile range as a percentage of the median: a compact noise gauge.
export function spread(values) {
    if (values.length < 2)
        return 0;
    const sorted = values.toSorted((left, right) => left - right);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.round(p * (sorted.length - 1)))];
    const med = median(values);
    return med ? ((at(0.75) - at(0.25)) / med) * 100 : 0;
}
function formatPct(pct) {
    if (!Number.isFinite(pct))
        return pct > 0 ? "+∞" : "-∞";
    const sign = pct > 0 ? "+" : "";
    return `${sign}${pct.toFixed(1)}%`;
}
function formatMs(value) {
    return `${value.toFixed(2)}ms`;
}
