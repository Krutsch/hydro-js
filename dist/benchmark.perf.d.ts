export type ImplName = "html" | "h" | "view" | "view-html";
type OperationName = "create rows" | "replace all rows" | "update every 10th row" | "select row" | "swap rows" | "remove row" | "create many rows" | "append rows to large table" | "clear rows" | "re-render, one row changed";
type Row = {
    id: number;
    label: string;
};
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
    rerender?: (rows: Row[]) => void;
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
export type ScaledInteractionName = "update every 10th row (scaled)" | "select row (scaled)" | "swap rows (scaled)" | "remove row (scaled)";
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
    beforeMedianMs: number;
    afterMedianMs: number;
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
    beforeMedianMs: number;
    afterMedianMs: number;
    deltaPct: number;
    regressed: boolean;
}
export interface KeyedResult {
    impl: ImplName;
    swapKeepsIdentity: boolean;
    removeKeepsIdentity: boolean;
    swapDomMutations: number;
    removeDomMutations: number;
    ok: boolean;
}
export declare const configDefaults: Required<PerfConfig>;
export declare function createDirectTablePerfTrials(deps?: PerfDeps): {
    operation: OperationName;
    rows: number;
    sample(implementation: "html" | "h" | (() => DirectPerfApp), seed: number): Promise<{
        elapsed: number;
        sweep: number;
        state: string[][];
        shape: unknown[];
    }>;
}[];
export declare function runPerfScenarios(deps?: PerfDeps): Promise<PerfReport>;
export declare function runScaledInteractionScenarios(deps?: ScaledInteractionDeps): Promise<ScaledInteractionReport>;
export declare function formatScaledInteractionReport(report: ScaledInteractionReport): string;
export declare function formatPerfReport(report: PerfReport, baseline?: PerfBaseline, failures?: string[], tolerancePct?: number, firstPaintTolerancePct?: number, minAbsoluteRegressionMs?: number): string;
export declare function toPerfBaseline(report: PerfReport): PerfBaseline;
export declare function diffPerf(report: PerfReport, baseline: PerfBaseline, tolerancePct?: number, firstPaintTolerancePct?: number, minAbsoluteRegressionMs?: number): {
    deltas: PerfDelta[];
    firstPaintDeltas: FirstPaintDelta[];
    failures: string[];
};
export declare function summarizeFirstPaint(impl: ImplName, timings: FirstPaintSample[], mounted: boolean): FirstPaintResult;
export declare function toFirstPaintBaseline(report: FirstPaintReport): FirstPaintBaseline;
export declare function diffFirstPaint(report: FirstPaintReport, baseline: FirstPaintBaseline, tolerancePct?: number): {
    deltas: FirstPaintDelta[];
    failures: string[];
};
export declare function createSampleData(config: Required<PerfConfig>, seed: number): SampleData;
export declare function createDataBuilder(seed: number): (count: number) => Row[];
export declare function readTablePerfDom(table: HTMLTableSectionElement | (() => HTMLTableSectionElement)): {
    select(index: number): void;
    rowCount: () => number;
    selectedCount: () => number;
    rowClass: (index: number) => string;
    firstId: () => string;
    idAt: (index: number) => string;
    labelAt: (index: number) => string;
};
export declare function createViewApp(): PerfApp;
export declare function createViewHtmlApp(): PerfApp;
export declare function median(values: number[]): number;
export declare function spread(values: number[]): number;
export {};
