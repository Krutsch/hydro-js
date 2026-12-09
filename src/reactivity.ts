export const reactiveSymbol = Symbol("reactive");
declare const signalValue: unique symbol;
const readonlySignal = Symbol("readonly");

export type ReactiveSignal<Value> = {
  (setter: any): void;
  readonly [reactiveSymbol]: true;
  readonly [signalValue]?: Value;
};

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
let cancelNotification: ((handlers: object, handler?: unknown) => void) | undefined;
let notifyObservers = (
  handlers: Set<Function>,
  value: unknown,
  previous: unknown,
  called?: Set<Function>,
) => {
  for (const handler of handlers) {
    if (called?.has(handler)) continue;
    called?.add(handler);
    handler(value, previous);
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

export function installReadTracking(
  read: (owner: hydroObject, key: PropertyKey) => void,
) {
  const get = proxyHandler.get!;
  proxyHandler.get = (target, key, receiver) => {
    read(receiver, key);
    return get(target, key, receiver);
  };
}

export interface hydroObject extends Record<PropertyKey, any> {
  isProxy: boolean;
  asyncUpdate: boolean;
  observe: (key: PropertyKey, fn: Function) => (() => void) | undefined;
  getObservers: () => Map<string, Set<Function>>;
  unobserve: (key?: PropertyKey, handler?: Function) => undefined;
}

export type reactiveObject<Value> = Value & hydroObject & ReactiveSignal<Value>;

interface NodeBindings {
  formatMarker(keys: PropertyKey[]): string;
  owns(owner: hydroObject): boolean;
  canTransferNodes(previous: hydroObject, next: hydroObject): boolean;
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
    adopting: boolean,
    input: unknown,
  ): void;
  transferNodes(previous: hydroObject, next: hydroObject): boolean;
  updateChild(owner: hydroObject, key: PropertyKey, value: hydroObject): void;
}

const nodeBindings: NodeBindings[] = [];

export function registerNodeBindings(bindings: NodeBindings) {
  nodeBindings.push(bindings);
}

export let globalSchedule = true;
export let reuseElements = true;
let reactiveKeyCounter = 0;
export const hydroToReactive = new WeakMap<hydroObject, reactiveObject<any>>();
export let reactiveAliases:
  | WeakMap<hydroObject, Map<PropertyKey, reactiveObject<any>>>
  | undefined;
const ternaryDisposers = new WeakMap<reactiveObject<any>, () => void>();
const stoppedTernary = () => {};
let rendererSubscribers: Map<PropertyKey, Set<() => void>> | undefined;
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

export function isProxy(value: any): value is hydroObject {
  const previousTracker = currentTracker;
  if (previousTracker) currentTracker = undefined;
  try {
    return value[ProxyProperty.isProxy];
  } finally {
    currentTracker = previousTracker;
  }
}

export function setGlobalSchedule(willSchedule: boolean): void {
  globalSchedule = willSchedule;
  setHydroRecursive(hydro);
}

export function setReuseElements(willReuse: boolean): void {
  reuseElements = willReuse;
}

function setHydroRecursive(obj: hydroObject) {
  Reflect.set(obj, ProxyProperty.asyncUpdate, globalSchedule);

  for (const value of Object.values(obj)) {
    if (isObject(value) && isProxy(value)) setHydroRecursive(value);
  }
}

export function reactive<Value>(initial: Value): reactiveObject<Value> {
  let key: string;

  do key = `hydror${reactiveKeyCounter++}`;
  while (key in hydroTarget);

  // New primitive signal keys have no observers or DOM traces to notify, so
  // bypass the general Proxy set path unless dependency tracking is active.
  if (!currentTracker && initial != null && !isObject(initial)) {
    Reflect.set(hydroTarget, key, initial);
  } else {
    Reflect.set(hydro, key, initial);
  }
  Reflect.set(setter, reactiveSymbol, true);

  const chainKeysProxy = chainKeys(setter, [key]);
  if (isObject(initial)) {
    const owner = hydro[key];
    const previous = hydroToReactive.get(owner);
    if (previous) {
      const byOwner = (reactiveAliases ??= new WeakMap());
      let aliases = byOwner.get(owner);
      if (!aliases) {
        aliases = new Map([[keysOf(previous)[0], previous]]);
        byOwner.set(owner, aliases);
      }
      aliases.set(key, chainKeysProxy);
    } else {
      hydroToReactive.set(owner, chainKeysProxy);
    }
  }
  return chainKeysProxy;

  function setter(keys: PropertyKey[], val: unknown) {
    if (runReactiveWrite) runReactiveWrite(writeSignal, keys, val);
    else writeSignal(keys, val);
  }
}

function writeSignal(keys: PropertyKey[], val: unknown) {
  if (readonlyKeys?.has(keys[0])) {
    throw new TypeError("Derived signals are read-only");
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
  const source = reactive(undefined);
  const key = keysOf(source)[0];
  Reflect.set(hydroTarget, key, initial);
  (readonlyKeys ??= new Set()).add(key);
  const signal: ReadonlySignal<Value> = Object.assign(
    () => {
      throw new TypeError("Derived signals are read-only");
    },
    {
      [reactiveSymbol]: true as const,
      [readonlySignal]: true as const,
      keys: [key],
      [Symbol.toPrimitive]: () => String(source),
      dispose() {
        if (!readonlyKeys?.delete(key)) return;
        if (!readonlyKeys.size) readonlyKeys = undefined;
        try {
          onDispose();
        } finally {
          unset(source);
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
        const previous = Reflect.get(hydroTarget, key);
        if (Object.is(previous, value)) return;
        Reflect.set(hydroTarget, key, value);
        if (rendererSubscribers) notifyRendererSubscribers(hydroTarget, key);
        for (const bindings of nodeBindings) {
          bindings.updateNodes(hydro, hydro, key, value, previous, false, value);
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

type ChainSetter = (keys: PropertyKey[], value: unknown) => void;

// One handler object per signal path instead of a handler plus a closure per trap.
class ChainHandler implements ProxyHandler<ChainSetter> {
  // A row builder often reads the same path several times.
  private cachedKey: PropertyKey | undefined;
  private cachedProxy: any;
  private toPrimitive: (() => string) | undefined;

  constructor(
    private readonly keys: PropertyKey[],
    private readonly setterKeys: PropertyKey[],
  ) {}

  apply(target: ChainSetter, _receiver: unknown, args: unknown[]) {
    target(this.setterKeys, args[0]);
  }

  get(target: ChainSetter, subKey: PropertyKey) {
    const keys = this.keys;
    if (subKey === "reactive") return true;
    if (subKey === "keys") return keys;
    if (subKey === Symbol.toPrimitive) {
      return (this.toPrimitive ??= () =>
        nodeBindings.at(-1)?.formatMarker(keys) ?? `{{${keys.join(".")}}}`);
    }
    if (subKey === this.cachedKey) return this.cachedProxy;

    const childKeys = [...keys, subKey];
    const chained = chainKeys(
      target,
      childKeys,
      subKey === "setter" ? keys : childKeys,
    );
    this.cachedKey = subKey;
    this.cachedProxy = chained;
    return chained;
  }
}

function chainKeys(
  initial: ChainSetter,
  keys: PropertyKey[],
  setterKeys = keys,
): any {
  return new Proxy(initial, new ChainHandler(keys, setterKeys));
}

export function keysOf(value: object): PropertyKey[] {
  return (value as { keys: PropertyKey[] }).keys;
}

export function resolveObject(
  propertyArray: PropertyKey[],
): [any, hydroObject] {
  let value: any, prev: hydroObject;
  value = prev = hydro;

  for (const prop of propertyArray) {
    prev = value;
    value = Reflect.get(prev, prop);
  }

  return [value, prev];
}

function reactiveParent(signal: reactiveObject<any>) {
  const keys = keysOf(signal);
  const lastProp = keys[keys.length - 1];
  const parent = keys.length === 1 ? hydro : resolveObject(keys)[1];
  return [lastProp, parent] as const;
}

export function unset(signal: reactiveObject<any>): void {
  if (readonlySignal in signal) {
    signal.dispose();
    return;
  }
  const stopTernary = ternaryDisposers.get(signal);
  if (stopTernary) {
    if (stopTernary === stoppedTernary) return;
    stopTernary();
    ternaryDisposers.set(signal, stoppedTernary);
  }

  const [lastProp, parent] = reactiveParent(signal);
  Reflect.set(parent, lastProp, null);
}

export function setAsyncUpdate(
  signal: reactiveObject<any>,
  asyncUpdate: boolean,
) {
  const [, parent] = reactiveParent(signal);
  parent.asyncUpdate = asyncUpdate;
}

export function observe(signal: reactiveObject<any>, fn: Function) {
  if (signal === undefined) return signal;
  const [lastProp, parent] = reactiveParent(signal);
  return parent.observe(lastProp, fn);
}

export function unobserve(signal: reactiveObject<any>) {
  const [lastProp, parent] = reactiveParent(signal);
  parent.unobserve(lastProp);
}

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

  const ternaryValue = reactive(checkCondition(getValue(signal)));
  const outputKey = keysOf(ternaryValue)[0];

  const stopObserving = observe(signal, (newVal: any) => {
    if (newVal === null) {
      unset(ternaryValue);
      return;
    }

    const nextValue = checkCondition(newVal);
    if (nextValue === Reflect.get(hydro, outputKey)) return;
    ternaryValue(nextValue);
  });

  if (stopObserving) ternaryDisposers.set(ternaryValue, stopObserving);
  return ternaryValue;
}

export function getValue<Value>(
  signal: ReadonlySignal<Value>,
): Value | undefined;
export function getValue<Value extends object>(signal: Value): Value;
export function getValue(signal: object): any {
  if (signal === undefined) return signal;
  return resolveObject(keysOf(signal))[0];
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

export function subscribeRendererSignal(key: PropertyKey, notify: () => void) {
  return subscribe((rendererSubscribers ??= new Map()), key, notify);
}

type dependencyTracker = Map<hydroObject, Set<PropertyKey>>;

function trackDependency(receiver: hydroObject, key: PropertyKey) {
  const tracker = currentTracker;
  if (!tracker) return;

  const keys = tracker.get(receiver);
  if (keys) keys.add(key);
  else tracker.set(receiver, new Set([key]));
}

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
  for (const [proxy, trackedKeys] of tracker) {
    for (const key of trackedKeys) stops.push(proxy.observe(key, reRun)!);
  }

  return () => {
    for (const stop of stops) stop();
    stops.length = 0;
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
    cancelNotification?.(handlers, handler);
    const current = registry.get(key);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) registry.delete(key);
  };
}

const sharedHandlers = Symbol("handlers");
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

function ensureHandlers(obj: object): handlerMap {
  let map = getHandlers(obj);
  if (!map) {
    map = new Map();
    Reflect.defineProperty(obj, sharedHandlers, {
      value: map,
      configurable: true,
    });
  }
  return map;
}

function observeMethod(this: hydroObject, key: PropertyKey, handler: Function) {
  return subscribe(ensureHandlers(this), key, handler);
}

function getObserversMethod(this: hydroObject) {
  return ensureHandlers(this);
}

function unobserveMethod(
  this: hydroObject,
  key: PropertyKey,
  handler: Function,
) {
  const map = getHandlers(this);
  if (!map) return;

  if (key) {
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

const proxyDescriptors: PropertyDescriptorMap = {
  [ProxyProperty.isProxy]: { value: true },
  [ProxyProperty.asyncUpdate]: { value: true, writable: true },
};

function generateProxy(obj?: Record<PropertyKey, unknown>): hydroObject {
  const target = obj ?? {};
  proxyDescriptors[ProxyProperty.asyncUpdate].value = globalSchedule;
  Object.defineProperties(target, proxyDescriptors);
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

function notifyRendererSubscribers(target: object, key: PropertyKey) {
  if (target !== hydroTarget) return;
  const handlers = rendererSubscribers?.get(key);
  if (handlers) {
    for (const notify of handlers) notify();
  }
}

const proxyHandler: ProxyHandler<hydroObject> = {
  set(target, key, val, receiver) {
    if (target === hydroTarget && readonlyKeys?.has(key)) {
      throw new TypeError("Derived signals are read-only");
    }
    if (currentTracker) trackDependency(receiver, key);

    const oldVal = Reflect.get(receiver, key);
    if (oldVal === val) return true;

    if (val === null) {
      for (const bindings of nodeBindings) bindings.clearTrace(receiver, key);

      const observer = Reflect.get(target, sharedHandlers, receiver) as
        | handlerMap
        | undefined;
      const handlersForKey = observer?.get(key);
      if (handlersForKey) {
        notifyObservers(handlersForKey, null, oldVal);
        handlersForKey.clear();
        observer!.delete(key);
      }

      const boundTo = isObject(oldVal) && isProxy(oldVal) ? oldVal : receiver;
      if (boundTo === oldVal) {
        oldVal.unobserve();
        for (const bindings of nodeBindings) bindings.clearTrace(oldVal);
      }
      for (const bindings of nodeBindings) bindings.releaseNodes(boundTo);

      if (Array.isArray(receiver)) {
        receiver.splice(Number(key), 1);
        return true;
      }

      const deleted = Reflect.deleteProperty(receiver, key);
      if (deleted && target === hydroTarget) {
        takeReactiveSource(oldVal, key);
        if (rendererSubscribers) notifyRendererSubscribers(target, key);
      }
      return deleted;
    }

    if (isPromise(val)) {
      const didSet = Reflect.set(target, key, val, receiver);
      const isCurrent = () =>
        didSet && Reflect.get(target, key, receiver) === val;
      if (target === hydroTarget && isObject(oldVal) && isCurrent()) {
        takeReactiveSource(oldVal as hydroObject, key);
      }
      if (didSet && rendererSubscribers) notifyRendererSubscribers(target, key);
      Promise.resolve(val)
        .then(
          (value) => {
            if (isCurrent()) receiver[key] = value;
          },
          (error) => {
            if (!isCurrent()) return;
            console.error(error);
            receiver[key] = null;
          },
        )
        .catch((error) => console.error(error));
      return didSet;
    }

    let didSet: boolean;
    let freshObject = false;
    if (
      isObject(val) &&
      nodeBindings.some((bindings) => bindings.isNode(val))
    ) {
      didSet = Reflect.set(target, key, val, receiver);
    } else if (isObject(val) && !isProxy(val)) {
      freshObject = true;
      didSet = Reflect.set(target, key, generateProxy(val), receiver);

      const subKeys = Object.keys(val);
      for (let index = 0; index < subKeys.length; index++) {
        const subKey = subKeys[index];
        const subVal = val[subKey];
        if (isObject(subVal) && !isProxy(subVal)) {
          Reflect.set(val, subKey, generateProxy(subVal));
        }
      }
    } else {
      if (
        !reuseElements &&
        nodeBindings.some((bindings) =>
          bindings.swapNodes(receiver, key, val, oldVal),
        )
      )
        return true;
      didSet = Reflect.set(target, key, val, receiver);
    }

    const newVal = Reflect.get(target, key, receiver);
    if (didSet && rendererSubscribers) notifyRendererSubscribers(target, key);
    const adopting =
      freshObject &&
      reuseElements &&
      newVal !== oldVal &&
      isAdoptable(oldVal, val);
    for (const bindings of nodeBindings) {
      bindings.updateNodes(
        target,
        receiver,
        key,
        newVal,
        oldVal,
        adopting,
        val,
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
        changedObservers,
        Array.isArray(val) ? undefined : val,
      );
    }

    if (didSet) {
      const handlers = getHandlers(target)?.get(key);
      if (handlers) {
        notifyObservers(handlers, newVal, oldVal);
      }
      if (changedObservers?.length) notifyChanged(changedObservers, handlers);
    }

    if (!reuseElements && isObject(oldVal) && isProxy(oldVal)) {
      oldVal.unobserve();
      for (const bindings of nodeBindings) {
        bindings.clearTrace(oldVal);
        bindings.releaseNodes(oldVal);
      }
    }

    return didSet;
  },

  has(target, prop) {
    if (
      prop === ProxyProperty.observe ||
      prop === ProxyProperty.getObservers ||
      prop === ProxyProperty.unobserve
    )
      return true;
    return prop in target;
  },

  getOwnPropertyDescriptor(target, prop) {
    const method =
      prop === ProxyProperty.observe
        ? observeMethod
        : prop === ProxyProperty.getObservers
          ? getObserversMethod
          : prop === ProxyProperty.unobserve
            ? unobserveMethod
            : undefined;
    return method
      ? { value: method, configurable: true }
      : Reflect.getOwnPropertyDescriptor(target, prop);
  },

  // Fix Proxy access to Map and other built-in methods.
  get(target, prop, receiver) {
    if (currentTracker) trackDependency(receiver, prop);
    if (prop === ProxyProperty.observe) {
      return bindToTarget(target, observeMethod);
    }
    if (prop === ProxyProperty.getObservers) {
      return bindToTarget(target, getObserversMethod);
    }
    if (prop === ProxyProperty.unobserve) {
      return bindToTarget(target, unobserveMethod);
    }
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
  changed: observerChange[],
  raw?: Record<string, any>,
) {
  const owners = nodeBindings.filter((bindings) => bindings.owns(previous));
  if (
    nodeBindings.some(
      (bindings) =>
        bindings.owns(next) &&
        (!owners.includes(bindings) ||
          !bindings.canTransferNodes(previous, next)),
    )
  ) {
    return;
  }
  for (const bindings of owners) bindings.transferNodes(previous, next);

  // The Map itself moves because observe()'s unsubscribe functions hold it.
  const handlers = ownValue(previous, sharedHandlers) as handlerMap | undefined;
  if (handlers?.size && !ownValue(next, sharedHandlers)) {
    Reflect.deleteProperty(previous, sharedHandlers);
    Reflect.defineProperty(next, sharedHandlers, {
      value: handlers,
      configurable: true,
    });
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
      const previousSub = previous[subKey];
      if (
        isObject(nextSub) &&
        isProxy(nextSub) &&
        previousSub !== nextSub &&
        isAdoptable(previousSub, nextSub)
      ) {
        for (const bindings of nodeBindings) {
          bindings.updateChild(previousSub, subKey, nextSub);
        }
        adoptBindings(previousSub, nextSub, changed);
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
