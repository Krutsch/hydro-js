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
export function createWorkerClient(source) {
    const worker = source instanceof URL ? new Worker(source, { type: "module" }) : source;
    // Reads share a slot by name. Each write gets its own slot in dispatch order.
    const pending = new Map();
    let active;
    let nextId = 0;
    let closed = false;
    let workerFailure;
    function reject(key, error) {
        const job = pending.get(key);
        if (!job)
            return;
        pending.delete(key);
        job.cleanup?.();
        job.reject(error);
        if (!closed && active?.id === job.request.id)
            worker.postMessage({ cancel: active.id });
    }
    function close(error) {
        if (closed)
            return;
        closed = true;
        worker.onmessage = worker.onerror = null;
        worker.removeEventListener("messageerror", unreadable);
        worker.terminate();
        for (const key of pending.keys())
            reject(key, error);
    }
    function dispatch() {
        if (active)
            return;
        for (const [key, job] of pending) {
            active = { key, id: job.request.id };
            try {
                worker.postMessage(job.request, { transfer: job.transfer });
                job.request.input = undefined;
                job.transfer = undefined;
                return;
            }
            catch (error) {
                active = undefined;
                if (typeof key === "number")
                    return close(error);
                reject(key, error);
            }
        }
    }
    // Module loading can fail before the first call. Keep the diagnostic.
    worker.onerror = (event) => {
        workerFailure = new Error(event.message || "Worker failed", {
            cause: {
                url: event.filename || (source instanceof URL ? source.href : undefined),
            },
        });
        close(workerFailure);
    };
    function unreadable() {
        close(new Error("Cannot read worker reply"));
    }
    worker.addEventListener("messageerror", unreadable);
    worker.onmessage = ({ data }) => {
        if (!active ||
            data?.id !== active.id ||
            ("error" in data ? typeof data.error !== "string" : !("value" in data)))
            return close(new Error("Invalid worker reply"));
        const { key, id } = active;
        active = undefined;
        const job = pending.get(key);
        // A cancelled job holds the dispatch slot until its reply, not its inputs.
        if (job?.request.id === id) {
            if ("error" in data) {
                const error = new Error(data.error, {
                    cause: { operation: job.request.operation },
                });
                if (data.name)
                    error.name = data.name;
                if (data.stack)
                    error.stack = data.stack;
                if (typeof key === "number")
                    return close(error);
                reject(key, error);
            }
            else {
                pending.delete(key);
                job.cleanup?.();
                job.resolve(data.value);
            }
        }
        dispatch();
    };
    function send(operation, input, update, { signal, transfer, } = {}) {
        if (closed)
            return Promise.reject(workerFailure ?? new Error("Worker client closed"));
        if (signal?.aborted)
            return Promise.reject(signal.reason);
        const id = ++nextId;
        const key = update ? id : operation;
        if (update) {
            for (const name of pending.keys())
                if (typeof name === "string")
                    reject(name, new DOMException("Worker data changed", "AbortError"));
        }
        else if (pending.has(key)) {
            reject(key, new DOMException("Worker read superseded", "AbortError"));
        }
        const { promise, resolve, reject: fail } = Promise.withResolvers();
        const job = {
            request: { id, operation, input },
            transfer,
            resolve,
            reject: fail,
        };
        if (signal) {
            const abort = () => reject(key, signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            job.cleanup = () => signal.removeEventListener("abort", abort);
        }
        pending.set(key, job);
        dispatch();
        return promise;
    }
    return {
        run: (operation, ...[input, options]) => send(operation, input, false, options),
        update: (operation, ...[input, options]) => send(operation, input, true, options),
        dispose: () => close(new DOMException("Worker disposed", "AbortError")),
    };
}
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
export function exposeWorker(operations) {
    if (typeof document !== "undefined" || typeof self === "undefined")
        throw new Error("Expected a dedicated worker");
    self.addEventListener("messageerror", () => {
        throw new Error("Cannot read worker request");
    });
    let running;
    self.onmessage = async ({ data, }) => {
        if ("cancel" in data) {
            if (running?.id === data.cancel)
                running.controller.abort();
            return;
        }
        const { id, operation, input } = data;
        const controller = new AbortController();
        running = { id, controller };
        try {
            if (!Object.hasOwn(operations, operation))
                throw new Error(`Unknown worker operation: ${operation}`);
            const transfer = [];
            const value = await operations[operation](input, {
                transfer,
                signal: controller.signal,
            });
            controller.signal.throwIfAborted();
            postMessage({ id, value }, { transfer });
        }
        catch (error) {
            // A thrown value need not be stringifiable or have cloneable metadata.
            let reply;
            try {
                const { name, message, stack } = error instanceof Error ? error : new Error(String(error));
                reply = {
                    id,
                    error: String(message),
                    name: String(name),
                    stack: typeof stack === "string" ? stack : undefined,
                };
            }
            catch {
                reply = { id, error: "Cannot serialize worker error" };
            }
            postMessage(reply);
        }
        finally {
            running = undefined;
        }
    };
}
