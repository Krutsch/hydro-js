/** Passed to every handler as its second argument. */
export interface WorkerContext {
    /** Push fresh result buffers here to move them to the page without a copy. */
    transfer: Transferable[];
    /** Aborted when the page no longer needs this read. */
    signal: AbortSignal;
}
type Operations = Record<string, (input: never, context: WorkerContext) => unknown>;
type Name<Ops> = keyof Ops & string;
type ReadName<Ops, Writes> = Exclude<Name<Ops>, Writes>;
type WriteName<Ops, Writes> = Writes extends undefined ? Name<Ops> : Writes;
type Input<Args extends unknown[], Options> = Args extends [] ? [input?: undefined, options?: Options] : [input: Args[0], options?: Options];
/**
 * One dedicated worker. Optionally list the mutation names in `Writes` to
 * prevent using `run` for mutations or `update` for reads.
 */
export interface WorkerClient<Ops extends Operations, Writes extends Name<Ops> | undefined = undefined> {
    /**
     * Run a calculation. Superseded reads reject with AbortError. Aborting a
     * running read signals its handler the next time the worker yields to a task.
     * For a zero-argument handler, omit the input or pass `undefined` with options.
     */
    run<K extends ReadName<Ops, Writes>>(operation: K, ...args: Input<Parameters<Ops[K]>, {
        signal?: AbortSignal;
    }>): Promise<Awaited<ReturnType<Ops[K]>>>;
    /**
     * Send a snapshot or patch. Updates run in order, invalidate older reads,
     * and are never coalesced. Transferred buffers detach when dispatched.
     * A failed update closes the client. Zero-argument handlers need no input.
     */
    update<K extends WriteName<Ops, Writes>>(operation: K, ...args: Input<Parameters<Ops[K]>, {
        transfer?: Transferable[];
    }>): Promise<Awaited<ReturnType<Ops[K]>>>;
    /** Terminate the worker and reject unfinished calls. Safe to call twice. */
    dispose(): void;
}
/**
 * Own a dedicated worker running `exposeWorker`, or start a module worker
 * from a URL. For bundlers prefer a direct `new Worker(new URL(...))`.
 * Inputs must be cloneable and must not be mutated while queued. No calculation
 * falls back to the page. Handler errors include `cause.operation`.
 *
 * @example
 * const client = createWorkerClient<Search, "replace" | "patch">(worker);
 * await client.update("replace", labels);
 * const indexes = await client.run("search", "tea", { signal });
 */
export declare function createWorkerClient<Ops extends Operations, Writes extends Name<Ops> | undefined = undefined>(source: Worker | URL): WorkerClient<Ops, Writes>;
/**
 * Install once inside a dedicated worker. Keep data in the module or closure.
 * Handlers may return promises. Between chunks of long work, yield to the event
 * loop and call `signal.throwIfAborted()` so that obsolete reads stop early.
 *
 * @example
 * exposeWorker({
 *   square(values: Float64Array, { transfer }: WorkerContext) {
 *     const result = values.map((value) => value ** 2);
 *     transfer.push(result.buffer);
 *     return result;
 *   },
 * });
 */
export declare function exposeWorker<Inputs extends Record<string, unknown>>(operations: {
    [K in keyof Inputs]: (input: Inputs[K], context: WorkerContext) => unknown;
}): void;
export {};
