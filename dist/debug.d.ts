type updateSample = {
    label: string;
    duration: number;
    treeWrites: number;
    attributeWrites: number;
};
type traceOptions = {
    attributes?: readonly Element[];
    slowMs?: number;
    report?: (sample: updateSample) => void;
};
export declare function traceUpdates(root: Node, { attributes, slowMs, report }?: traceOptions): {
    measure<Result>(label: string, operation: () => Result): Result;
    stop(): void;
};
export {};
