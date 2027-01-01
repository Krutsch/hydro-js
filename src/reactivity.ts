export const reactiveSymbol = Symbol("reactive");
declare const signalValue: unique symbol;
const readonlySignal = Symbol("readonly");

/**
 * A writable signal. Call it to write, never to read:
 * `count(1)` sets a value and `count((previous) => previous + 1)` derives one.
 * Read with `getValue(count)`. An updater that returns `undefined` or `null`
 * keeps the current value.
 */
export type ReactiveSignal<Value> = {
  (update: (previous: Value) => unknown): void;
  (value: any): void;
  readonly [reactiveSymbol]: true;
  readonly [signalValue]?: Value;
};

/** A derived signal from `computed()` or a resource. Read it with `getValue()`. */
export type ReadonlySignal<Value> = {
  readonly [reactiveSymbol]: true;
  readonly [readonlySignal]: true;
  readonly [signalValue]?: Value;
  dispose(): void;
};

export type ReadableSignal<Value> =
  | ReactiveSignal<Value>
  | ReadonlySignal<Value>;

export let deferPublication:
  | ((
      owner: object,
      key: PropertyKey,
      previous: unknown,
      publish: (previous: unknown) => void,
    ) => void)
  | undefined;

export function setPublicationBatch(batch: typeof deferPublication) {
  deferPublication = batch;
}

let readonlyKeys: Set<PropertyKey> | undefined;
type ReactiveWrite = <Value>(
  write: (...args: any[]) => Value,
  a?: unknown,
  b?: unknown,
  c?: unknown,
  d?: unknown,
) => Value;

let runReactiveWrite: ReactiveWrite | undefined;
let cancelNotification:
  | ((handlers: object, handler?: unknown) => void)
  | undefined;
let notifyObservers = (
  handlers: Set<Function>,
  value: unknown,
  previous: unknown,
  called?: Set<Function>,
  errors?: unknown[],
) => {
  for (const handler of handlers) {
    if (called?.has(handler)) continue;
    called?.add(handler);
    if (errors) attempt(errors, handler, value, previous);
    else handler(value, previous);
  }
};

export function installCompositionRuntime(runtime: {
  write: ReactiveWrite;
  notify: typeof notifyObservers;
  cancel(handlers: object, handler?: unknown): void;
}) {
  const set = proxyHandler.set!;
  proxyHandler.set = (target, key, value, receiver) =>
    runtime.write(set, target, key, value, receiver);
  runReactiveWrite = runtime.write;
  notifyObservers = runtime.notify;
  cancelNotification = runtime.cancel;
}

let trackRead: ((target: object, key: PropertyKey) => void) | undefined;

export function installReadTracking(read: typeof trackRead) {
  trackRead = read;
}

export interface hydroObject extends Record<PropertyKey, any> {
  isProxy: boolean;
  asyncUpdate: boolean;
  observe: (key: PropertyKey, fn: Function) => (() => void) | undefined;
  getObservers: () => Map<string, Set<Function>>;
  unobserve: (key?: PropertyKey, handler?: Function) => undefined;
}

/** A writable signal whose property paths can themselves be read and observed. */
export type reactiveObject<Value> = ReactiveSignal<Value> &
  hydroObject &
  (Value extends object
    ? Value & { [Key in keyof Value]: reactiveObject<Value[Key]> }
    : Value);

interface NodeBindings {
  formatMarker(keys: PropertyKey[]): string;
  isNode(value: unknown): boolean;
  clearTrace(owner: hydroObject, key?: PropertyKey): void;
  releaseNodes(owner: hydroObject): void;
  swapNodes(
    owner: hydroObject,
    key: PropertyKey,
    value: any,
    previous: any,
  ): boolean;
  updateNodes(
    target: hydroObject,
    owner: hydroObject,
    key: PropertyKey,
    value: any,
    previous: any,
    input: unknown,
    followers?: Map<PropertyKey, unknown>,
  ): void;
  owns(owner: hydroObject): boolean;
  transferNodes(
    previous: hydroObject,
    next: hydroObject,
    key: PropertyKey,
    parent: hydroObject,
  ): void;
  updateChild(
    owner: hydroObject,
    key: PropertyKey,
    value: hydroObject,
    parent: hydroObject,
    source?: PropertyKey,
  ): void;
}

// A list, because several library copies may share this module.
const nodeBindings: NodeBindings[] = [];

export function registerNodeBindings(bindings: NodeBindings) {
  nodeBindings.push(bindings);
}

export let globalSchedule = true;
// Targets whose own setting overrides globalSchedule.
let asyncUpdates: WeakMap<object, boolean> | undefined;
// Top-level signals share the hydro proxy, but not their scheduling policy.
let signalSchedules: Map<PropertyKey, boolean> | undefined;
export let reuseElements = true;
let reactiveKeyCounter = 0;
export const hydroToReactive = new WeakMap<hydroObject, reactiveObject<any>>();
export let reactiveAliases:
  | WeakMap<hydroObject, Map<PropertyKey, reactiveObject<any>>>
  | undefined;
const stoppedTernary = () => {};
type rendererSubscriber = (released?: true) => void;
let rendererSubscribers: Map<PropertyKey, Set<rendererSubscriber>> | undefined;
// A new write cancels the continuation and recovers any displaced bindings.
let pendingWrites:
  | WeakMap<object, Map<PropertyKey, (stored: unknown) => unknown>>
  | undefined;
// Declared before its first use so bundlers can fold it away in apps that never track dependencies.
let currentTracker: dependencyTracker | undefined;
const enum ProxyProperty {
  isProxy = "isProxy",
  asyncUpdate = "asyncUpdate",
  observe = "observe",
  getObservers = "getObservers",
  unobserve = "unobserve",
}

export function isObject(value: unknown): value is Record<string, any> {
  return value != null && typeof value === "object";
}

export function isFunction(value: unknown): value is Function {
  return typeof value === "function";
}

export function isPromise(value: unknown): value is Promise<any> {
  return isObject(value) && isFunction(value.then);
}

export function attempt(
  errors: unknown[],
  action: Function,
  ...args: unknown[]
): unknown {
  try {
    return action(...args);
  } catch (error) {
    errors.push(error);
  }
}

export function combineErrors(errors: unknown[], message: string) {
  return errors.length === 1 ? errors[0] : new AggregateError(errors, message);
}

// Assigning a raw object again stores it without a Proxy.
export function rawOf(value: any): any {
  return value?.[rawTarget] ?? value;
}

export function isProxy(value: any): value is hydroObject {
  return value[ProxyProperty.isProxy];
}

/**
 * Chooses whether `render()` and DOM updates run in a scheduled task (`true`,
 * the default) or synchronously. Pass `false` in tests that assert on the DOM
 * right after a write.
 */
export function setGlobalSchedule(willSchedule: boolean): void {
  globalSchedule = willSchedule;
  asyncUpdates = undefined;
  signalSchedules = undefined;
}

/** Chooses whether `render()` diffing may reuse mounted elements. Default: `true`. */
export function setReuseElements(willReuse: boolean): void {
  reuseElements = willReuse;
}

/**
 * Creates a signal. Put the signal itself (not `getValue(signal)`) into `html`,
 * `h()`, or JSX to keep that spot live.
 *
 * - Read: `getValue(count)`. Write: `count(1)` or `count((n) => n + 1)`.
 *   `count()` is not a read; it writes `undefined`.
 * - A signal is a Proxy: always truthy, never equal to its value.
 * - Nested paths are signals too: `getValue(user.name)`, and
 *   `user.name.setter("Ada")` to write.
 * - Write a new array or object for lists: `list((items) => [...items, item])`.
 * - Writing `null` deletes the value and its bindings. Use `undefined` or `""`
 *   for "empty".
 *
 * @example
 * const count = reactive(0);
 * render(html`<button onclick=${() => count((n) => n + 1)}>${count}</button>`);
 */
export function reactive<Value>(initial: Value): reactiveObject<Value> {
  return signalAt(storeSignal(initial), initial);
}

function storeSignal(initial: unknown) {
  let key: string;

  do key = `hydror${reactiveKeyCounter++}`;
  while (key in hydroTarget);

  // New primitive signal keys have no observers or DOM traces to notify, so
  // bypass the general Proxy set path unless dependency tracking is active.
  if (!currentTracker && initial != null && !isObject(initial)) {
    hydroTarget[key] = initial;
  } else {
    writeTop(key, initial);
  }
  return key;
}

function signalAt<Value>(key: string, initial: Value): reactiveObject<Value> {
  const chainKeysProxy = chainKeys([key]);
  if (isObject(initial)) linkSource(hydro[key], key, chainKeysProxy);
  return chainKeysProxy;
}

function linkSource(
  owner: hydroObject,
  key: PropertyKey,
  source: reactiveObject<any>,
  primary?: boolean,
) {
  const previous = hydroToReactive.get(owner);
  if (previous) {
    const byOwner = (reactiveAliases ??= new WeakMap());
    let aliases = byOwner.get(owner);
    if (!aliases) {
      aliases = new Map([[keysOf(previous)[0], previous]]);
      byOwner.set(owner, aliases);
    }
    aliases.set(key, source);
  }
  if (!previous || primary) hydroToReactive.set(owner, source);
}

// Top-level signals call the traps directly, which skips the engine's Proxy path.
function readTop(key: PropertyKey) {
  return proxyHandler.get!(hydroTarget as hydroObject, key as string, hydro);
}

function writeTop(key: PropertyKey, value: unknown) {
  proxyHandler.set!(hydroTarget as hydroObject, key as string, value, hydro);
}

function writeSignal(keys: PropertyKey[], val: unknown) {
  if (readonlyKeys?.has(keys[0])) {
    throw new TypeError("Derived signals are read-only");
  }
  if (keys.length === 1 && !isFunction(val)) {
    writeTop(keys[0], val);
    return;
  }
  const [resolvedValue, resolvedObj] = resolveObject(keys);
  const lastProp = keys[keys.length - 1];

  if (isFunction(val)) {
    const returnVal = val(resolvedValue);
    if (resolvedValue === returnVal) return;
    Reflect.set(resolvedObj, lastProp, returnVal ?? resolvedValue);
  } else {
    Reflect.set(resolvedObj, lastProp, val);
  }
}

export function createReadonlyValue<Value>(
  initial: Value,
  onDispose: () => void,
) {
  const key = storeSignal(undefined);
  hydroTarget[key] = initial;
  (readonlyKeys ??= new Set()).add(key);
  const signal: ReadonlySignal<Value> = Object.assign(
    () => {
      throw new TypeError("Derived signals are read-only");
    },
    {
      [reactiveSymbol]: true as const,
      [readonlySignal]: true as const,
      keys: [key],
      [Symbol.toPrimitive]: formatSignal,
      dispose() {
        if (!readonlyKeys?.delete(key)) return;
        if (!readonlyKeys.size) readonlyKeys = undefined;
        try {
          onDispose();
        } finally {
          onDispose = undefined!;
          unsetKey(hydro, key);
        }
      },
    },
  );
  return {
    signal,
    publish(value: Value) {
      if (!readonlyKeys?.has(key)) {
        throw new Error("Cannot publish a disposed derived signal");
      }
      const publish = () => {
        const previous = hydroTarget[key];
        if (Object.is(previous, value)) return;
        hydroTarget[key] = value;
        if (rendererSubscribers) notifyRendererSubscribers(hydroTarget, key);
        for (const bindings of nodeBindings) {
          bindings.updateNodes(hydro, hydro, key, value, previous, value);
        }
        const handlers = getHandlers(hydroTarget)?.get(key);
        if (handlers) notifyObservers(handlers, value, previous);
      };
      if (runReactiveWrite) runReactiveWrite(publish);
      else publish();
    },
  };
}

export function canWriteReactiveValue(owner: hydroObject, key: PropertyKey) {
  return owner !== hydro || !readonlyKeys?.has(key);
}

// Proxy target of every signal: callable, and marks the Proxy as reactive.
const signalTarget = Object.assign(() => {}, { [reactiveSymbol]: true });
const chainHandler = Symbol();

// One handler object per signal path instead of a handler plus a closure per trap.
class ChainHandler implements ProxyHandler<typeof signalTarget> {
  // A row builder often reads the same path several times.
  #cachedKey: PropertyKey | undefined;
  #cachedProxy: any;
  readonly #keys: PropertyKey[];
  // Set by ternary(): a list creates one per row, so no WeakMap entry.
  stopTernary: (() => void) | undefined;

  constructor(keys: PropertyKey[]) {
    this.#keys = keys;
  }

  apply(_target: unknown, _receiver: unknown, [val]: unknown[]) {
    let keys = this.#keys;
    if (keys[keys.length - 1] === "setter") keys = keys.slice(0, -1);
    if (runReactiveWrite) runReactiveWrite(writeSignal, keys, val);
    else writeSignal(keys, val);
  }

  get(_target: unknown, subKey: PropertyKey) {
    const keys = this.#keys;
    if (subKey === "reactive") return true;
    if (subKey === "keys") return keys;
    if (subKey === chainHandler) return this;
    if (subKey === Symbol.toPrimitive) return formatSignal;
    if (subKey === this.#cachedKey) return this.#cachedProxy;

    this.#cachedKey = subKey;
    return (this.#cachedProxy = chainKeys([...keys, subKey]));
  }
}

function chainKeys(keys: PropertyKey[]): any {
  return new Proxy(signalTarget, new ChainHandler(keys));
}

function formatSignal(this: object) {
  const keys = keysOf(this);
  return nodeBindings.at(-1)?.formatMarker(keys) ?? `{{${keys.join(".")}}}`;
}

export function keysOf(value: object): PropertyKey[] {
  return (value as { keys: PropertyKey[] }).keys;
}

export function resolveObject(
  propertyArray: PropertyKey[],
): [any, hydroObject] {
  let value: any, prev: hydroObject;
  value = prev = hydro;

  for (let index = 0; index < propertyArray.length; index++) {
    prev = value;
    value = index
      ? Reflect.get(prev, propertyArray[index])
      : readTop(propertyArray[0]);
  }

  return [value, prev];
}

function reactiveParent(signal: reactiveObject<any>) {
  const keys = keysOf(signal);
  const lastProp = keys[keys.length - 1];
  const parent = keys.length === 1 ? hydro : resolveObject(keys)[1];
  return [lastProp, parent] as const;
}

/**
 * Deletes the signal's value, observers, and bindings. Use it for signals whose
 * lifetime ends before the page's, for example
 * `onCleanup(unset, element, signal)`.
 */
export function unset(signal: reactiveObject<any>): void {
  if (readonlySignal in signal) {
    signal.dispose();
    return;
  }
  const handler: unknown = (signal as any)[chainHandler];
  // A signal of another module copy answers unknown keys with a child signal.
  if (handler instanceof ChainHandler && handler.stopTernary) {
    if (handler.stopTernary === stoppedTernary) return;
    handler.stopTernary();
    handler.stopTernary = stoppedTernary;
  }

  const [lastProp, parent] = reactiveParent(signal);
  unsetKey(parent, lastProp);
}

function unsetKey(parent: hydroObject, key: PropertyKey) {
  if (rendererSubscribers && parent === hydro)
    notifyRendererSubscribers(hydroTarget, key, true);
  Reflect.set(parent, key, null);
}

/**
 * Overrides DOM scheduling for one top-level signal, or for the parent proxy
 * of a nested property. `setGlobalSchedule()` clears all overrides.
 */
export function setAsyncUpdate(
  signal: reactiveObject<any>,
  asyncUpdate: boolean,
) {
  const [key, parent] = reactiveParent(signal);
  if (parent === hydro) (signalSchedules ??= new Map()).set(key, asyncUpdate);
  else overrideAsync(rawOf(parent), asyncUpdate);
}

// Virtual: an own property would cost time and memory on every object.
function overrideAsync(target: object, asyncUpdate: boolean) {
  (asyncUpdates ??= new WeakMap()).set(target, asyncUpdate);
}

export function isAsync(owner: object, key?: PropertyKey): boolean {
  if (signalSchedules && owner === hydro && key !== undefined) {
    const override = signalSchedules.get(key);
    if (override !== undefined) return override;
  }
  return asyncUpdates?.get(rawOf(owner)) ?? globalSchedule;
}

/**
 * Calls `fn(value, previous)` after each change, not for the current value.
 * Returns a function that stops observing. Stop before `unset()` if the
 * callback cannot handle the final `null` notification.
 *
 * @example
 * const stop = observe(count, (value) => console.log(value));
 */
export function observe<Value>(
  signal: ReadableSignal<Value>,
  fn: (value: Value, previous: Value) => unknown,
): () => void;
export function observe(
  signal: ReadableSignal<unknown> | hydroObject | undefined,
  fn: Function,
): (() => void) | undefined;
export function observe(signal: reactiveObject<any>, fn: Function) {
  if (signal === undefined) return signal;
  const keys = keysOf(signal);
  // A top-level signal lives on hydro, so skip the bound observe() lookup.
  if (keys.length === 1)
    return subscribe(ensureHandlers(hydroTarget), keys[0], fn);
  const [lastProp, parent] = reactiveParent(signal);
  return parent.observe(lastProp, fn);
}

/** Removes every observer of the signal. To remove one, call its stop function. */
export function unobserve(signal: reactiveObject<any>) {
  const [lastProp, parent] = reactiveParent(signal);
  parent.unobserve(lastProp);
}

/**
 * A live conditional for templates. `signal ? a : b` is evaluated once and is
 * always truthy; `ternary(signal, a, b)` follows the signal.
 *
 * Pass a predicate as the condition with its signal as the fourth argument.
 * Pass branches with markup as functions, so each switch creates fresh, live
 * nodes. Give each branch one root element and its own slot in the template.
 * Use `""` to show nothing.
 *
 * @example
 * html`<p>${ternary(online, "Online", "Offline")}</p>`;
 * html`<div>${ternary((n) => n > 9, () => html`<b>Full</b>`, "", count)}</div>`;
 */
export function ternary<Value>(
  condition: (value: Value) => unknown,
  trueVal: any,
  falseVal: any,
  signal: ReadableSignal<Value>,
): any;
export function ternary(
  condition: ReadableSignal<unknown> | hydroObject | undefined,
  trueVal: any,
  falseVal: any,
  signal?: ReadableSignal<unknown>,
): any;
export function ternary(
  condition: Function | reactiveObject<any>,
  trueVal: any,
  falseVal: any,
  signal: reactiveObject<any> = condition,
) {
  // Resolve the shape once: a list can observe the same condition per row.
  const conditionIsFunction =
    !(reactiveSymbol in condition) && isFunction(condition);
  const trueValIsFunction = isFunction(trueVal);
  const falseValIsFunction = isFunction(falseVal);

  const checkCondition = (cond: any) =>
    (
      conditionIsFunction
        ? (condition as Function)(cond)
        : isPromise(cond)
          ? false
          : cond
    )
      ? trueValIsFunction
        ? trueVal()
        : trueVal
      : falseValIsFunction
        ? falseVal()
        : falseVal;

  const initial = checkCondition(getValue(signal));
  const outputKey = storeSignal(initial);
  const ternaryValue = signalAt(outputKey, initial);

  const stopObserving = observe(signal, (newVal: any) => {
    if (newVal === null && !readonlyKeys?.has(keysOf(signal)[0])) {
      unset(ternaryValue);
      return;
    }

    const nextValue = checkCondition(newVal);
    if (nextValue === Reflect.get(hydro, outputKey)) return;
    ternaryValue(nextValue);
  });

  if (stopObserving)
    (ternaryValue as any)[chainHandler].stopTernary = stopObserving;
  return ternaryValue;
}

/**
 * Reads the current value of a signal or a nested path: `getValue(count)`,
 * `getValue(user.name)`. Inside a template this reads once; interpolate the
 * signal instead. Objects are returned by reference, not cloned.
 */
export function getValue<Value>(signal: ReactiveSignal<Value>): Value;
export function getValue<Value>(signal: ReadableSignal<Value>): Value | undefined;
export function getValue(signal: hydroObject): unknown;
export function getValue(signal: object): any {
  if (signal === undefined) return signal;
  const keys = keysOf(signal);
  return keys.length === 1 ? readTop(keys[0]) : resolveObject(keys)[0];
}

export function rendererSignalKey(
  signal: ReadableSignal<unknown>,
): PropertyKey {
  if (typeof signal === "function" && reactiveSymbol in signal) {
    const keys = keysOf(signal);
    if (keys.length === 1) return keys[0];
  }
  throw new TypeError("Expected a top-level Hydro signal from reactive()");
}

export function readRendererSignal(key: PropertyKey): unknown {
  const value = Reflect.get(hydro, key);
  if (isPromise(value)) {
    throw new TypeError("Renderer bindings require synchronous values");
  }
  return value;
}

export function subscribeRendererSignal(
  key: PropertyKey,
  notify: rendererSubscriber,
) {
  return subscribe((rendererSubscribers ??= new Map()), key, notify);
}

type dependencyTracker = Map<object, Set<PropertyKey>>;

function trackDependency(
  tracker: dependencyTracker,
  target: object,
  key: PropertyKey,
) {
  const keys = tracker.get(target);
  if (keys) keys.add(key);
  else tracker.set(target, new Set([key]));
}

/**
 * Runs `fn` now and again whenever a signal it read through `getValue()` during
 * that first run changes. Returns a stop function. For dependencies that change
 * between runs, use `effect()` from `hydro-js/composition`.
 */
export function watchEffect(fn: Function) {
  const tracker: dependencyTracker = new Map();
  const previousTracker = currentTracker;
  currentTracker = tracker;
  try {
    // Async effects track their synchronous reads only.
    fn();
  } finally {
    currentTracker = previousTracker;
  }

  const reRun = (newVal: PropertyKey) => {
    if (newVal !== null) fn();
  };

  // Unsubscribe functions hold the handler Map even after object replacement.
  const stops: Array<() => void> = [];
  for (const [target, trackedKeys] of tracker) {
    const handlers = ensureHandlers(target);
    for (const key of trackedKeys) {
      const run =
        target === hydroTarget && readonlyKeys?.has(key)
          ? (value: unknown) => {
              if (value !== null || readonlyKeys?.has(key)) fn();
            }
          : reRun;
      stops.push(subscribe(handlers, key, run));
    }
  }

  return () => {
    for (const stop of stops) stop();
    stops.length = 0;
    fn = undefined!;
  };
}

type SetRegistry<Key, Value> = {
  get(key: Key): Set<Value> | undefined;
  set(key: Key, value: Set<Value>): unknown;
  delete(key: Key): unknown;
};

export function subscribe<Key, Value>(
  registry: SetRegistry<Key, Value>,
  key: Key,
  handler: Value,
) {
  let handlers = registry.get(key);
  if (!handlers) registry.set(key, (handlers = new Set()));
  handlers.add(handler);

  return () => {
    if (!handlers) return;
    cancelNotification?.(handlers, handler);
    handlers.delete(handler);
    if (!handlers.size && registry.get(key) === handlers) registry.delete(key);
    handlers = undefined;
    registry = key = handler = undefined!;
  };
}

const sharedHandlers = Symbol("handlers");
// Reading this key from a Proxy returns its target, whose keys are faster to list.
export const rawTarget = Symbol();
type handlerMap = Map<PropertyKey, Set<Function>>;
type observerChange = [
  handlers: Set<Function>,
  value: unknown,
  previous: unknown,
];

// Most Proxies (e.g. every row of a list) are never observed.
function getHandlers(obj: object): handlerMap | undefined {
  return (obj as any)[sharedHandlers] as handlerMap | undefined;
}

export function ensureHandlers(obj: object): handlerMap {
  return getHandlers(obj) ?? setHandlers(obj, new Map());
}

function setHandlers(obj: object, value: handlerMap) {
  Reflect.defineProperty(obj, sharedHandlers, { value, configurable: true });
  return value;
}

function observeMethod(this: hydroObject, key: PropertyKey, handler: Function) {
  return subscribe(ensureHandlers(this), key, handler);
}

function getObserversMethod(this: hydroObject) {
  return ensureHandlers(this);
}

function unobserveMethod(
  this: hydroObject,
  key?: PropertyKey,
  handler?: Function,
) {
  const map = getHandlers(this);
  if (!map) return;

  if (key !== undefined) {
    const handlersForKey = map.get(key);
    if (!handlersForKey) return;

    if (handler == null) {
      cancelNotification?.(handlersForKey);
      map.delete(key);
    } else if (handlersForKey.has(handler)) {
      cancelNotification?.(handlersForKey, handler);
      handlersForKey.delete(handler);
      if (handlersForKey.size === 0) map.delete(key);
    }
  } else {
    if (cancelNotification)
      for (const handlers of map.values()) cancelNotification(handlers);
    map.clear();
  }
}

function observerMethod(key: PropertyKey) {
  return key === ProxyProperty.observe
    ? observeMethod
    : key === ProxyProperty.getObservers
      ? getObserversMethod
      : key === ProxyProperty.unobserve
        ? unobserveMethod
        : undefined;
}

const isProxyDescriptor: PropertyDescriptor = { value: true };

// The marker is an own property, so that a raw object is recognized when it is
// assigned again.
function generateProxy(target: Record<PropertyKey, unknown>) {
  Object.defineProperty(target, ProxyProperty.isProxy, isProxyDescriptor);
  return new Proxy(target, proxyHandler) as hydroObject;
}

const proxyBoundFunctions = new WeakMap<object, WeakMap<Function, Function>>();
function bindToTarget(target: object, value: Function) {
  let boundFunctions = proxyBoundFunctions.get(target);
  const cachedFunction = boundFunctions?.get(value);
  if (cachedFunction) return cachedFunction;

  const boundFunction = value.bind(target);
  if (!boundFunctions) {
    boundFunctions = new WeakMap();
    proxyBoundFunctions.set(target, boundFunctions);
  }
  boundFunctions.set(value, boundFunction);
  return boundFunction;
}

export function proxyValue(target: object, value: any) {
  return isFunction(value) && !(reactiveSymbol in value)
    ? bindToTarget(target, value)
    : value;
}

function takeReactiveSource(owner: hydroObject, key: PropertyKey) {
  const primary = hydroToReactive.get(owner);
  if (!primary) return;
  const aliases = reactiveAliases?.get(owner);
  const source = aliases
    ? aliases.get(key)
    : keysOf(primary)[0] === key
      ? primary
      : undefined;
  if (!source) return;

  if (aliases) {
    aliases.delete(key);
    if (aliases.size === 1) reactiveAliases?.delete(owner);
    if (source === primary) {
      hydroToReactive.set(owner, aliases.values().next().value!);
    }
  } else {
    hydroToReactive.delete(owner);
  }
  return source;
}

function notifyRendererSubscribers(
  target: object,
  key: PropertyKey,
  released?: true,
) {
  if (target !== hydroTarget) return;
  const handlers = rendererSubscribers?.get(key);
  if (handlers) {
    for (const notify of handlers) notify(released);
  }
}

function followPromise(
  receiver: hydroObject,
  key: PropertyKey,
  promise: Promise<unknown>,
) {
  const current = () => receiver && receiver[key] === promise;
  Promise.resolve(promise)
    .then(
      (value) => {
        if (current()) receiver[key] = value;
      },
      (error) => {
        if (!current()) return;
        console.error(error);
        receiver[key] = null;
      },
    )
    .catch((error) => console.error(error));
  // An externally held Promise keeps its callbacks even after cancellation.
  return () => {
    receiver = undefined!;
  };
}

function releaseProxy(proxy: hydroObject, target: object, key: PropertyKey) {
  const primary = hydroToReactive.get(proxy);
  // Another signal still holds the object, so keep its observers and views.
  const held =
    primary &&
    (target !== hydroTarget ||
      reactiveAliases?.has(proxy) ||
      keysOf(primary)[0] !== key);
  if (!held) unobserveMethod.call(proxy);
  for (const bindings of nodeBindings) {
    if (!held) bindings.clearTrace(proxy);
    bindings.releaseNodes(proxy);
  }
}

function needsProxy(value: unknown) {
  return (
    isObject(value) &&
    !isProxy(value) &&
    !nodeBindings.some((bindings) => bindings.isNode(value))
  );
}

const proxyHandler: ProxyHandler<hydroObject> = {
  set(target, key, val, receiver) {
    if (target === hydroTarget && readonlyKeys?.has(key)) {
      throw new TypeError("Derived signals are read-only");
    }
    if (key === ProxyProperty.asyncUpdate) {
      overrideAsync(target, val);
      return true;
    }
    if (currentTracker) trackDependency(currentTracker, target, key);

    let oldVal = proxyValue(target, Reflect.get(target, key, receiver));
    if (oldVal === val && (val !== null || target !== hydroTarget)) return true;
    if (pendingWrites && isObject(oldVal))
      oldVal = pendingWrites.get(target)?.get(key)?.(oldVal) ?? oldVal;

    if (val === null) {
      for (const bindings of nodeBindings) bindings.clearTrace(receiver, key);

      const errors: unknown[] = [];
      const observer = getHandlers(target);
      const handlersForKey = observer?.get(key);
      // Final observers can read a computed value or unset this same key again.
      let deleted = true;
      if (Array.isArray(receiver)) {
        receiver.splice(Number(key), 1);
      } else {
        deleted = Reflect.deleteProperty(receiver, key);
        if (deleted && target === hydroTarget) signalSchedules?.delete(key);
      }
      if (handlersForKey) {
        observer!.delete(key);
        notifyObservers(handlersForKey, null, oldVal, undefined, errors);
        handlersForKey.clear();
      }

      if (isObject(oldVal) && isProxy(oldVal))
        attempt(errors, releaseProxy, oldVal, target, key);
      else
        for (const bindings of nodeBindings)
          attempt(errors, bindings.releaseNodes, receiver);

      if (deleted && target === hydroTarget) {
        takeReactiveSource(oldVal, key);
        if (rendererSubscribers) notifyRendererSubscribers(target, key);
      }
      if (errors.length) throw combineErrors(errors, "Signal cleanup failed");
      return deleted;
    }

    // A write with the Proxy as receiver takes an extra trip through its
    // descriptor trap. Only setters need it, so that `this` is the Proxy.
    const writeTo =
      target === hydroTarget ||
      Reflect.getOwnPropertyDescriptor(target, key)?.writable
        ? target
        : receiver;

    if (isPromise(val)) {
      const didSet = Reflect.set(target, key, val, writeTo);
      if (didSet && Reflect.get(target, key, receiver) === val) {
        const stop = followPromise(receiver, key, val);
        const object = isObject(oldVal) && isProxy(oldVal) ? oldVal : undefined;
        const primary = object && hydroToReactive.get(object);
        const source =
          target === hydroTarget && isObject(oldVal)
            ? takeReactiveSource(oldVal as hydroObject, key)
            : undefined;
        const registry = (pendingWrites ??= new WeakMap());
        let writes = registry.get(target);
        if (!writes) registry.set(target, (writes = new Map()));
        writes.set(key, (stored) => {
          writes.delete(key);
          stop();
          // Array methods can move the Promise to another index.
          if (stored !== val) return;
          if (object && source)
            linkSource(object, key, source, source === primary);
          return object;
        });
      } else Promise.resolve(val).catch(() => {});
      if (didSet && rendererSubscribers) notifyRendererSubscribers(target, key);
      return didSet;
    }

    let didSet: boolean;
    const freshObject = needsProxy(val);
    if (freshObject) {
      didSet = Reflect.set(target, key, generateProxy(val), writeTo);

      const subKeys = Object.keys(val);
      for (let index = 0; index < subKeys.length; index++) {
        const subKey = subKeys[index];
        const subVal = val[subKey];
        if (needsProxy(subVal)) {
          Reflect.set(val, subKey, generateProxy(subVal));
        }
      }
    } else {
      if (
        !reuseElements &&
        nodeBindings.some((bindings) =>
          bindings.swapNodes(target, key, val, oldVal),
        )
      )
        return true;
      didSet = Reflect.set(target, key, val, writeTo);
    }

    const newVal = Reflect.get(target, key, receiver);
    if (didSet && rendererSubscribers) notifyRendererSubscribers(target, key);
    const adopting =
      freshObject &&
      reuseElements &&
      newVal !== oldVal &&
      isAdoptable(oldVal, val);
    const aliases =
      adopting && target === hydroTarget
        ? reactiveAliases?.get(oldVal)
        : undefined;
    const isPrimary =
      aliases && keysOf(hydroToReactive.get(oldVal)!)[0] === key;
    const alias = !isPrimary && aliases?.has(key) ? key : undefined;
    for (const bindings of nodeBindings) {
      bindings.updateNodes(
        target,
        receiver,
        key,
        newVal,
        oldVal,
        val,
        isPrimary ? aliases : undefined,
      );
    }

    const source =
      target === hydroTarget && didSet && newVal !== oldVal && isObject(oldVal)
        ? takeReactiveSource(oldVal as hydroObject, key)
        : undefined;

    let changedObservers: observerChange[] | undefined;
    if (adopting) {
      if (source) hydroToReactive.set(newVal, source);
      changedObservers = [];
      adoptBindings(
        oldVal,
        newVal,
        key,
        receiver,
        changedObservers,
        Array.isArray(val) ? undefined : val,
        alias,
      );
    }

    if (didSet) {
      const handlers = getHandlers(target)?.get(key);
      if (handlers) {
        notifyObservers(handlers, newVal, oldVal);
      }
      if (changedObservers?.length) notifyChanged(changedObservers, handlers);
    }

    if (
      !reuseElements &&
      newVal !== oldVal &&
      isObject(oldVal) &&
      isProxy(oldVal)
    )
      releaseProxy(oldVal, target, key);

    return didSet;
  },

  has(target, prop) {
    return (
      prop in target ||
      prop === ProxyProperty.asyncUpdate ||
      !!observerMethod(prop)
    );
  },

  getOwnPropertyDescriptor(target, prop) {
    const value = observerMethod(prop);
    return value
      ? { value, configurable: true }
      : Reflect.getOwnPropertyDescriptor(target, prop);
  },

  // Fix Proxy access to Map and other built-in methods.
  get(target, prop, receiver) {
    if (prop === rawTarget) return target;
    if (prop === ProxyProperty.isProxy) return true;
    if (prop === ProxyProperty.asyncUpdate) return isAsync(target);
    const method = observerMethod(prop);
    if (method) return bindToTarget(target, method);
    if (currentTracker) trackDependency(currentTracker, target, prop);
    if (trackRead) trackRead(target, prop);
    return proxyValue(target, Reflect.get(target, prop, receiver));
  },
};

function isAdoptable(previous: unknown, next: object) {
  return (
    isObject(previous) &&
    isProxy(previous) &&
    Array.isArray(previous) === Array.isArray(next)
  );
}

function adoptBindings(
  previous: hydroObject,
  next: hydroObject,
  key: PropertyKey,
  parent: hydroObject,
  changed: observerChange[],
  raw?: Record<string, any>,
  source?: PropertyKey,
) {
  if (nodeBindings.some((bindings) => bindings.owns(next))) return;
  for (const bindings of nodeBindings)
    bindings.transferNodes(previous, next, key, parent);

  // The Map itself moves because observe()'s unsubscribe functions hold it.
  // Not rawOf(): an object that inherits from a Proxy would yield its target.
  const handlers = ownValue(previous, sharedHandlers) as handlerMap | undefined;
  if (handlers?.size && !ownValue(next, sharedHandlers)) {
    Reflect.deleteProperty(previous, sharedHandlers);
    setHandlers(next, handlers);
    handlers.forEach((keyHandlers, key) => {
      const before = ownValue(previous, key);
      const after = ownValue(next, key);
      if (before !== after) changed.push([keyHandlers, after, before]);
    });
  }

  // A set creates Proxies for the object and its direct children only.
  if (raw) {
    for (const subKey of Object.keys(raw)) {
      const nextSub = raw[subKey];
      if (!isObject(nextSub)) continue;
      const previousSub = previous[subKey];
      if (
        isProxy(nextSub) &&
        previousSub !== nextSub &&
        isAdoptable(previousSub, nextSub)
      ) {
        for (const bindings of nodeBindings) {
          bindings.updateChild(previousSub, subKey, nextSub, previous, source);
        }
        adoptBindings(previousSub, nextSub, subKey, previous, changed);
      }
    }
  }
}

function ownValue(obj: object, key: PropertyKey) {
  return Reflect.getOwnPropertyDescriptor(obj, key)?.value;
}

function notifyChanged(changes: observerChange[], notified?: Set<Function>) {
  const called = new Set(notified);
  for (const [handlers, value, previous] of changes) {
    notifyObservers(handlers, value, previous, called);
  }
}

const hydroTarget: Record<PropertyKey, unknown> = {};
export const hydro = generateProxy(hydroTarget);
