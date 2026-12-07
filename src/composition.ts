import {
  createReadonlyValue,
  hydro,
  type hydroObject,
  installCompositionRuntime,
  installReadTracking,
  isPromise,
  keysOf,
  type ReadonlySignal,
  setPublicationBatch,
} from "./reactivity.js";

export type { ReadonlySignal } from "./reactivity.js";
export type CleanupRegistrar = (cleanup: () => void) => void;
export type EffectCallback = (
  onCleanup: CleanupRegistrar,
) => void | (() => void);

type Dependency = { stop: () => void };
type Computation = {
  derived: boolean;
  dirty: boolean;
  running: boolean;
  stopped: boolean;
  dependencies: Map<hydroObject, Map<PropertyKey, Dependency>>;
  cleanups: (() => void)[];
  invalidate(): void;
  run(): void;
  stop(): void;
};
type Publication = {
  previous: unknown;
  publish: (previous: unknown) => void;
};

let installed = false;
let tracking = false;
let active: Computation | undefined;
let depth = 0;
let batching = 0;
let flushing = false;
const derivations = new Set<Computation>();
const effects = new Set<Computation>();
const computedValues = new Map<PropertyKey, Computation>();
const invalidators = new WeakSet<Function>();
const observers = new Map<object, Map<Function, [unknown, unknown]>>();
let publications: Map<object, Map<PropertyKey, Publication>> | undefined;

function attempt(errors: unknown[], action: () => void) {
  try {
    action();
  } catch (error) {
    errors.push(error);
  }
}

function report(errors: unknown[]) {
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, "Reactive work failed");
}

function transaction<Value>(
  action: (...args: any[]) => Value,
  a?: unknown,
  b?: unknown,
  c?: unknown,
  d?: unknown,
): Value {
  if (depth) {
    depth++;
    try {
      return action(a, b, c, d);
    } finally {
      depth--;
    }
  }
  depth = 1;
  let value!: Value;
  let errors: unknown[] | undefined;
  try {
    value = action(a, b, c, d);
  } catch (error) {
    errors = [error];
  }
  depth = 0;
  if (derivations.size || observers.size || effects.size || publications) {
    if (errors) attempt(errors, flush);
    else flush();
  }
  if (errors) report(errors);
  return value;
}

function initialize() {
  if (installed) return;
  installed = true;
  installCompositionRuntime({
    write(action, a, b, c, d) {
      const previous = active;
      active = undefined;
      try {
        return transaction(action, a, b, c, d);
      } finally {
        active = previous;
      }
    },
    notify(handlers, value, previous, called) {
      for (const handler of handlers) {
        if (called?.has(handler)) continue;
        called?.add(handler);
        if (!batching || invalidators.has(handler)) {
          handler(value, previous);
        } else {
          let pending = observers.get(handlers);
          if (!pending) observers.set(handlers, pending = new Map());
          const first = pending.get(handler);
          pending.set(handler, [value, first ? first[1] : previous]);
        }
      }
    },
    cancel(handlers, handler) {
      if (typeof handler === "function") {
        const pending = observers.get(handlers);
        pending?.delete(handler);
        if (!pending?.size) observers.delete(handlers);
      } else observers.delete(handlers);
    },
  });
}

function trackReads() {
  if (tracking) return;
  tracking = true;
  installReadTracking((owner, key) => {
    if (computedValues.size && owner === hydro) {
      const computed = computedValues.get(key);
      if (computed?.running) throw new Error("Reactive computation cycle");
      if (computed?.dirty) transaction(computed.run);
    }
    const current = active;
    if (!current || current.stopped) return;
    let keys = current.dependencies.get(owner);
    if (!keys) current.dependencies.set(owner, keys = new Map());
    if (!keys.has(key)) {
      active = undefined;
      try {
        keys.set(key, {
          stop: owner.observe(key, current.invalidate)!,
        });
      } finally {
        active = current;
      }
    }
  });
}

function flush() {
  if (depth || batching || flushing) return;
  flushing = true;
  const errors: unknown[] = [];
  const executions = new Map<Computation, number>();
  const observerExecutions = new Map<object, Map<Function, number>>();
  try {
    while (
      derivations.size || observers.size || effects.size || publications?.size
    ) {
      if (!derivations.size && !observers.size && !effects.size) {
        const pending = publications!;
        publications = undefined;
        setPublicationBatch(undefined);
        for (const updates of pending.values()) {
          for (const { publish, previous } of updates.values()) {
            attempt(errors, () => publish(previous));
          }
        }
        continue;
      }
      const queue = derivations.size ? derivations : effects;
      if (!derivations.size && observers.size) {
        for (const [owner, handlers] of [...observers]) {
          for (const handler of [...handlers.keys()]) {
            if (observers.get(owner) !== handlers) break;
            const values = handlers.get(handler);
            if (!values) continue;
            handlers.delete(handler);
            let counts = observerExecutions.get(owner);
            if (!counts) observerExecutions.set(owner, counts = new Map());
            const count = (counts.get(handler) ?? 0) + 1;
            counts.set(handler, count);
            if (count > 100) {
              errors.push(new Error("Reactive observer cycle"));
            } else {
              attempt(errors, () => handler(...values));
            }
          }
          if (!handlers.size && observers.get(owner) === handlers) {
            observers.delete(owner);
          }
        }
        continue;
      }
      const current = queue.values().next().value!;
      queue.delete(current);
      const count = (executions.get(current) ?? 0) + 1;
      executions.set(current, count);
      if (count > 100) {
        attempt(errors, current.stop);
        errors.push(new Error("Reactive computation cycle"));
      } else {
        attempt(errors, current.run);
      }
    }
  } finally {
    flushing = false;
    publications = undefined;
    setPublicationBatch(undefined);
  }
  report(errors);
}

function computation(
  callback: EffectCallback | undefined,
  derived: boolean,
): Computation {
  const current: Computation = {
    derived,
    dirty: true,
    running: false,
    stopped: false,
    dependencies: new Map(),
    cleanups: [],
    invalidate() {
      if (current.stopped) return;
      current.dirty = true;
      (derived ? derivations : effects).add(current);
    },
    run() {
      if (current.stopped || !current.dirty) return;
      if (current.running) throw new Error("Reactive computation cycle");
      current.dirty = false;
      (derived ? derivations : effects).delete(current);
      const previous = active;
      active = undefined;
      const errors: unknown[] = [];
      try {
        for (const cleanup of current.cleanups.splice(0)) {
          attempt(errors, cleanup);
        }
        report(errors);
        if (current.stopped || !callback) return;
        for (const keys of current.dependencies.values()) {
          for (const dependency of keys.values()) dependency.stop();
        }
        current.dependencies.clear();
        active = current;
        current.running = true;
        const cleanup = callback((cleanup) => {
          if (active !== current || !current.running || current.stopped) {
            throw new Error("Register effect cleanup synchronously");
          }
          current.cleanups.push(cleanup);
        });
        if (isPromise(cleanup)) {
          throw new TypeError("Effects must be synchronous");
        }
        if (typeof cleanup === "function") {
          if (current.stopped) {
            active = undefined;
            cleanup();
          } else current.cleanups.push(cleanup);
        }
      } catch (error) {
        errors.length = 0;
        errors.push(error);
        attempt(errors, current.stop);
        report(errors);
      } finally {
        current.running = false;
        active = previous;
      }
    },
    stop() {
      if (current.stopped) return;
      current.stopped = true;
      callback = undefined;
      current.dirty = false;
      derivations.delete(current);
      effects.delete(current);
      for (const keys of current.dependencies.values()) {
        for (const dependency of keys.values()) dependency.stop();
      }
      current.dependencies.clear();
      const previous = active;
      active = undefined;
      const errors: unknown[] = [];
      try {
        for (const cleanup of current.cleanups.splice(0)) {
          attempt(errors, cleanup);
        }
      } finally {
        active = previous;
      }
      report(errors);
    },
  };
  invalidators.add(current.invalidate);
  return current;
}

export function effect(callback: EffectCallback): () => void {
  initialize();
  trackReads();
  const current = computation(callback, false);
  transaction(current.run);
  return current.stop;
}

export function computed<Value>(getter: () => Value): ReadonlySignal<Value> {
  initialize();
  trackReads();
  let output: ReturnType<typeof createReadonlyValue<Value>> | undefined;
  let key: PropertyKey;
  const current = computation(() => {
    const value = getter();
    if (isPromise(value)) {
      throw new TypeError("Computed values must be synchronous");
    }
    if (output) {
      output.publish(value);
    } else {
      output = createReadonlyValue(value, () => {
        computedValues.delete(key);
        current.stop();
      });
      key = keysOf(output.signal)[0];
      computedValues.set(key, current);
    }
  }, true);
  try {
    transaction(current.run);
  } catch (error) {
    output?.signal.dispose();
    throw error;
  }
  return output!.signal;
}

export function batch<Value>(action: () => Value): Value {
  initialize();
  publications ??= new Map();
  setPublicationBatch((owner, key, previous, publish) => {
    let updates = publications!.get(owner);
    if (!updates) publications!.set(owner, updates = new Map());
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
    } finally {
      batching--;
    }
  });
}
