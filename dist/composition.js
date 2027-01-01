import { attempt, combineErrors, createReadonlyValue, ensureHandlers, hydro, installCompositionRuntime, installReadTracking, isPromise, keysOf, rawTarget, setPublicationBatch, } from "./reactivity.js";
let installed = false;
let tracking = false;
let active;
let inTransaction = false;
let batching = 0;
let flushes = 0;
// Counts derivations marked dirty, so a clean upstream is walked once per change.
let staleness = 0;
const derivations = new Set();
const effects = new Set();
const computedValues = new Map();
const invalidators = new WeakSet();
const observers = new Map();
let publications;
const failure = "Reactive work failed";
// Throws the error together with those of the cleanup.
function failAfter(error, cleanup) {
    const errors = [error];
    attempt(errors, cleanup);
    throw combineErrors(errors, failure);
}
function report(errors) {
    if (errors.length)
        throw combineErrors(errors, failure);
}
// Drops the dependencies that the current version did not read.
function clearDependencies(current) {
    for (const [handlers, { version, registry, key }] of current.dependencies) {
        if (version === current.version)
            continue;
        handlers.delete(current.invalidate);
        if (!handlers.size && registry.get(key) === handlers)
            registry.delete(key);
        current.dependencies.delete(handlers);
    }
}
function transaction(action, a, b, c, d) {
    if (inTransaction)
        return action(a, b, c, d);
    inTransaction = true;
    try {
        let value;
        try {
            value = action(a, b, c, d);
        }
        catch (error) {
            failAfter(error, flush);
        }
        if (derivations.size || observers.size || effects.size || publications)
            flush();
        return value;
    }
    finally {
        inTransaction = false;
    }
}
function initialize() {
    if (installed)
        return;
    installed = true;
    installCompositionRuntime({
        write(action, a, b, c, d) {
            const previous = active;
            active = undefined;
            try {
                return transaction(action, a, b, c, d);
            }
            finally {
                active = previous;
            }
        },
        notify(handlers, value, previous, called, errors) {
            // Observers can read a derivation (or throw) before its turn in the Set.
            for (const handler of handlers)
                if (invalidators.has(handler))
                    handler(handlers);
            for (const handler of handlers) {
                if (invalidators.has(handler))
                    continue;
                if (called?.has(handler))
                    continue;
                called?.add(handler);
                if (!batching && errors) {
                    attempt(errors, handler, value, previous);
                }
                else if (!batching) {
                    handler(value, previous);
                }
                else {
                    let pending = observers.get(handlers);
                    if (!pending)
                        observers.set(handlers, (pending = new Map()));
                    const first = pending.get(handler);
                    pending.set(handler, [value, first ? first[1] : previous]);
                }
            }
        },
        cancel(handlers, handler) {
            if (typeof handler === "function") {
                const pending = observers.get(handlers);
                pending?.delete(handler);
                if (!pending?.size)
                    observers.delete(handlers);
            }
            else
                observers.delete(handlers);
        },
    });
}
function refresh(current, visited) {
    if (current.publishing || current.stopped)
        return;
    if (current.running)
        throw new Error("Reactive computation cycle");
    // A cached result stays clean until a dirty upstream value actually changes.
    if (!current.dirty && derivations.size && current.checked !== staleness) {
        if (visited?.has(current))
            return;
        (visited ??= new Set()).add(current);
        const seen = staleness;
        for (const dependency of current.dependencies.values()) {
            if (dependency.computed)
                refresh(dependency.computed, visited);
            if (current.dirty || !derivations.size)
                break;
        }
        if (staleness === seen)
            current.checked = seen;
    }
    if (current.dirty)
        transaction(current.run);
}
function trackReads() {
    if (tracking)
        return;
    tracking = true;
    const signals = hydro[rawTarget];
    installReadTracking((target, key) => {
        const computed = target === signals && computedValues.size
            ? computedValues.get(key)
            : undefined;
        if (computed)
            refresh(computed);
        const current = active;
        if (!current || current.stopped)
            return;
        const { dependencies, version } = current;
        const registry = ensureHandlers(target);
        let handlers = registry.get(key);
        if (!handlers)
            registry.set(key, (handlers = new Set()));
        const known = dependencies.get(handlers);
        if (known) {
            if (known.version === version)
                return;
            known.version = version;
            // Move to the end, as a new subscription would: this keeps the run order.
            if (handlers.size > 1) {
                handlers.delete(current.invalidate);
                handlers.add(current.invalidate);
            }
            else if (target !== signals) {
                registry.delete(key);
                registry.set(key, handlers);
            }
        }
        else {
            handlers.add(current.invalidate);
            dependencies.set(handlers, { version, registry, key, computed });
        }
    });
}
function flush() {
    const errors = [];
    const id = ++flushes;
    let observerExecutions;
    try {
        while (derivations.size ||
            observers.size ||
            effects.size ||
            publications?.size) {
            if (!derivations.size && !observers.size && !effects.size) {
                const pending = publications;
                publications = undefined;
                setPublicationBatch(undefined);
                for (const updates of pending.values()) {
                    for (const { publish, previous } of updates.values()) {
                        attempt(errors, publish, previous);
                    }
                }
                continue;
            }
            const queue = derivations.size ? derivations : effects;
            if (!derivations.size && observers.size) {
                observerExecutions ??= new Map();
                for (const [owner, handlers] of [...observers]) {
                    for (const handler of [...handlers.keys()]) {
                        if (observers.get(owner) !== handlers)
                            break;
                        const values = handlers.get(handler);
                        if (!values)
                            continue;
                        handlers.delete(handler);
                        let counts = observerExecutions.get(owner);
                        if (!counts)
                            observerExecutions.set(owner, (counts = new Map()));
                        const count = (counts.get(handler) ?? 0) + 1;
                        counts.set(handler, count);
                        if (count > 100) {
                            errors.push(new Error("Reactive observer cycle"));
                        }
                        else {
                            attempt(errors, handler, ...values);
                        }
                    }
                    if (!handlers.size && observers.get(owner) === handlers) {
                        observers.delete(owner);
                    }
                }
                continue;
            }
            for (const current of queue) {
                if (current.flush !== id) {
                    current.flush = id;
                    current.runs = 0;
                }
                if (++current.runs > 100) {
                    attempt(errors, current.stop);
                    errors.push(new Error("Reactive computation cycle"));
                }
                else {
                    attempt(errors, current.run);
                }
                if (queue === effects && (derivations.size || observers.size))
                    break;
            }
        }
    }
    finally {
        publications = undefined;
        setPublicationBatch(undefined);
    }
    report(errors);
}
function computation(callback, queue) {
    function cleanup() {
        if (!current.cleanups.length)
            return;
        const errors = [];
        for (const dispose of current.cleanups.splice(0))
            attempt(errors, dispose);
        report(errors);
    }
    const current = {
        dirty: true,
        running: false,
        stopped: false,
        version: 0,
        flush: 0,
        runs: 0,
        dependencies: new Map(),
        cleanups: [],
        invalidate(handlers) {
            if (current.stopped)
                return;
            // A run ignores writes to what it has not read yet.
            if (current.running &&
                current.dependencies.get(handlers)?.version !== current.version)
                return;
            current.dirty = true;
            if (queue === derivations)
                staleness++;
            queue.add(current);
        },
        run() {
            if (current.stopped || !current.dirty)
                return;
            if (current.running)
                throw new Error("Reactive computation cycle");
            current.dirty = false;
            queue.delete(current);
            const previous = active;
            active = undefined;
            try {
                cleanup();
                if (current.stopped)
                    return;
                current.version++;
                active = current;
                current.running = true;
                const returned = callback((cleanup) => {
                    if (active !== current || !current.running || current.stopped) {
                        throw new Error("Register effect cleanup synchronously");
                    }
                    current.cleanups.push(cleanup);
                });
                if (isPromise(returned)) {
                    throw new TypeError("Effects must be synchronous");
                }
                if (typeof returned === "function") {
                    if (current.stopped) {
                        active = undefined;
                        returned();
                    }
                    else
                        current.cleanups.push(returned);
                }
                clearDependencies(current);
            }
            catch (error) {
                failAfter(error, current.stop);
            }
            finally {
                current.running = false;
                active = previous;
            }
        },
        stop() {
            if (current.stopped)
                return;
            current.stopped = true;
            callback = undefined;
            current.dirty = false;
            queue.delete(current);
            current.version++;
            clearDependencies(current);
            const previous = active;
            active = undefined;
            try {
                cleanup();
            }
            finally {
                active = previous;
            }
        },
    };
    invalidators.add(current.invalidate);
    return current;
}
export function effect(callback) {
    initialize();
    trackReads();
    const current = computation(callback, effects);
    try {
        transaction(current.run);
    }
    catch (error) {
        failAfter(error, current.stop);
    }
    return current.stop;
}
export function computed(getter) {
    initialize();
    trackReads();
    let output;
    let key;
    const current = computation(() => {
        const value = getter();
        if (isPromise(value)) {
            throw new TypeError("Computed values must be synchronous");
        }
        if (output) {
            current.publishing = true;
            try {
                output.publish(value);
            }
            finally {
                current.publishing = false;
            }
        }
        else {
            output = createReadonlyValue(value, () => {
                computedValues.delete(key);
                current.stop();
            });
            key = keysOf(output.signal)[0];
            computedValues.set(key, current);
        }
    }, derivations);
    try {
        transaction(current.run);
    }
    catch (error) {
        output?.signal.dispose();
        throw error;
    }
    return output.signal;
}
export function batch(action) {
    initialize();
    publications ??= new Map();
    setPublicationBatch((owner, key, previous, publish) => {
        let updates = publications.get(owner);
        if (!updates)
            publications.set(owner, (updates = new Map()));
        const first = updates.get(key);
        updates.set(key, {
            previous: first ? first.previous : previous,
            publish,
        });
    });
    return transaction(() => {
        batching++;
        try {
            return action();
        }
        finally {
            batching--;
        }
    });
}
