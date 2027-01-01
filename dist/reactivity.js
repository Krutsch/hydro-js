export const reactiveSymbol = Symbol("reactive");
const readonlySignal = Symbol("readonly");
export let deferPublication;
export function setPublicationBatch(batch) {
    deferPublication = batch;
}
let readonlyKeys;
let runReactiveWrite;
let cancelNotification;
let notifyObservers = (handlers, value, previous, called, errors) => {
    for (const handler of handlers) {
        if (called?.has(handler))
            continue;
        called?.add(handler);
        if (errors)
            attempt(errors, handler, value, previous);
        else
            handler(value, previous);
    }
};
export function installCompositionRuntime(runtime) {
    const set = proxyHandler.set;
    proxyHandler.set = (target, key, value, receiver) => runtime.write(set, target, key, value, receiver);
    runReactiveWrite = runtime.write;
    notifyObservers = runtime.notify;
    cancelNotification = runtime.cancel;
}
let trackRead;
export function installReadTracking(read) {
    trackRead = read;
}
// A list, because several library copies may share this module.
const nodeBindings = [];
export function registerNodeBindings(bindings) {
    nodeBindings.push(bindings);
}
export let globalSchedule = true;
// Targets whose own setting overrides globalSchedule.
let asyncUpdates;
// Top-level signals share the hydro proxy, but not their scheduling policy.
let signalSchedules;
export let reuseElements = true;
let reactiveKeyCounter = 0;
export const hydroToReactive = new WeakMap();
export let reactiveAliases;
const stoppedTernary = () => { };
let rendererSubscribers;
// A new write cancels the continuation and recovers any displaced bindings.
let pendingWrites;
// Declared before its first use so bundlers can fold it away in apps that never track dependencies.
let currentTracker;
export function isObject(value) {
    return value != null && typeof value === "object";
}
export function isFunction(value) {
    return typeof value === "function";
}
export function isPromise(value) {
    return isObject(value) && isFunction(value.then);
}
export function attempt(errors, action, ...args) {
    try {
        return action(...args);
    }
    catch (error) {
        errors.push(error);
    }
}
export function combineErrors(errors, message) {
    return errors.length === 1 ? errors[0] : new AggregateError(errors, message);
}
// Assigning a raw object again stores it without a Proxy.
export function rawOf(value) {
    return value?.[rawTarget] ?? value;
}
export function isProxy(value) {
    return value["isProxy" /* ProxyProperty.isProxy */];
}
/**
 * Chooses whether `render()` and DOM updates run in a scheduled task (`true`,
 * the default) or synchronously. Pass `false` in tests that assert on the DOM
 * right after a write.
 */
export function setGlobalSchedule(willSchedule) {
    globalSchedule = willSchedule;
    asyncUpdates = undefined;
    signalSchedules = undefined;
}
/** Chooses whether `render()` diffing may reuse mounted elements. Default: `true`. */
export function setReuseElements(willReuse) {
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
export function reactive(initial) {
    return signalAt(storeSignal(initial), initial);
}
function storeSignal(initial) {
    let key;
    do
        key = `hydror${reactiveKeyCounter++}`;
    while (key in hydroTarget);
    // New primitive signal keys have no observers or DOM traces to notify, so
    // bypass the general Proxy set path unless dependency tracking is active.
    if (!currentTracker && initial != null && !isObject(initial)) {
        hydroTarget[key] = initial;
    }
    else {
        writeTop(key, initial);
    }
    return key;
}
function signalAt(key, initial) {
    const chainKeysProxy = chainKeys([key]);
    if (isObject(initial))
        linkSource(hydro[key], key, chainKeysProxy);
    return chainKeysProxy;
}
function linkSource(owner, key, source, primary) {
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
    if (!previous || primary)
        hydroToReactive.set(owner, source);
}
// Top-level signals call the traps directly, which skips the engine's Proxy path.
function readTop(key) {
    return proxyHandler.get(hydroTarget, key, hydro);
}
function writeTop(key, value) {
    proxyHandler.set(hydroTarget, key, value, hydro);
}
function writeSignal(keys, val) {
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
        if (resolvedValue === returnVal)
            return;
        Reflect.set(resolvedObj, lastProp, returnVal ?? resolvedValue);
    }
    else {
        Reflect.set(resolvedObj, lastProp, val);
    }
}
export function createReadonlyValue(initial, onDispose) {
    const key = storeSignal(undefined);
    hydroTarget[key] = initial;
    (readonlyKeys ??= new Set()).add(key);
    const signal = Object.assign(() => {
        throw new TypeError("Derived signals are read-only");
    }, {
        [reactiveSymbol]: true,
        [readonlySignal]: true,
        keys: [key],
        [Symbol.toPrimitive]: formatSignal,
        dispose() {
            if (!readonlyKeys?.delete(key))
                return;
            if (!readonlyKeys.size)
                readonlyKeys = undefined;
            try {
                onDispose();
            }
            finally {
                onDispose = undefined;
                unsetKey(hydro, key);
            }
        },
    });
    return {
        signal,
        publish(value) {
            if (!readonlyKeys?.has(key)) {
                throw new Error("Cannot publish a disposed derived signal");
            }
            const publish = () => {
                const previous = hydroTarget[key];
                if (Object.is(previous, value))
                    return;
                hydroTarget[key] = value;
                if (rendererSubscribers)
                    notifyRendererSubscribers(hydroTarget, key);
                for (const bindings of nodeBindings) {
                    bindings.updateNodes(hydro, hydro, key, value, previous, value);
                }
                const handlers = getHandlers(hydroTarget)?.get(key);
                if (handlers)
                    notifyObservers(handlers, value, previous);
            };
            if (runReactiveWrite)
                runReactiveWrite(publish);
            else
                publish();
        },
    };
}
export function canWriteReactiveValue(owner, key) {
    return owner !== hydro || !readonlyKeys?.has(key);
}
// Proxy target of every signal: callable, and marks the Proxy as reactive.
const signalTarget = Object.assign(() => { }, { [reactiveSymbol]: true });
const chainHandler = Symbol();
// One handler object per signal path instead of a handler plus a closure per trap.
class ChainHandler {
    // A row builder often reads the same path several times.
    #cachedKey;
    #cachedProxy;
    #keys;
    // Set by ternary(): a list creates one per row, so no WeakMap entry.
    stopTernary;
    constructor(keys) {
        this.#keys = keys;
    }
    apply(_target, _receiver, [val]) {
        let keys = this.#keys;
        if (keys[keys.length - 1] === "setter")
            keys = keys.slice(0, -1);
        if (runReactiveWrite)
            runReactiveWrite(writeSignal, keys, val);
        else
            writeSignal(keys, val);
    }
    get(_target, subKey) {
        const keys = this.#keys;
        if (subKey === "reactive")
            return true;
        if (subKey === "keys")
            return keys;
        if (subKey === chainHandler)
            return this;
        if (subKey === Symbol.toPrimitive)
            return formatSignal;
        if (subKey === this.#cachedKey)
            return this.#cachedProxy;
        this.#cachedKey = subKey;
        return (this.#cachedProxy = chainKeys([...keys, subKey]));
    }
}
function chainKeys(keys) {
    return new Proxy(signalTarget, new ChainHandler(keys));
}
function formatSignal() {
    const keys = keysOf(this);
    return nodeBindings.at(-1)?.formatMarker(keys) ?? `{{${keys.join(".")}}}`;
}
export function keysOf(value) {
    return value.keys;
}
export function resolveObject(propertyArray) {
    let value, prev;
    value = prev = hydro;
    for (let index = 0; index < propertyArray.length; index++) {
        prev = value;
        value = index
            ? Reflect.get(prev, propertyArray[index])
            : readTop(propertyArray[0]);
    }
    return [value, prev];
}
function reactiveParent(signal) {
    const keys = keysOf(signal);
    const lastProp = keys[keys.length - 1];
    const parent = keys.length === 1 ? hydro : resolveObject(keys)[1];
    return [lastProp, parent];
}
/**
 * Deletes the signal's value, observers, and bindings. Use it for signals whose
 * lifetime ends before the page's, for example
 * `onCleanup(unset, element, signal)`.
 */
export function unset(signal) {
    if (readonlySignal in signal) {
        signal.dispose();
        return;
    }
    const handler = signal[chainHandler];
    // A signal of another module copy answers unknown keys with a child signal.
    if (handler instanceof ChainHandler && handler.stopTernary) {
        if (handler.stopTernary === stoppedTernary)
            return;
        handler.stopTernary();
        handler.stopTernary = stoppedTernary;
    }
    const [lastProp, parent] = reactiveParent(signal);
    unsetKey(parent, lastProp);
}
function unsetKey(parent, key) {
    if (rendererSubscribers && parent === hydro)
        notifyRendererSubscribers(hydroTarget, key, true);
    Reflect.set(parent, key, null);
}
/**
 * Overrides DOM scheduling for one top-level signal, or for the parent proxy
 * of a nested property. `setGlobalSchedule()` clears all overrides.
 */
export function setAsyncUpdate(signal, asyncUpdate) {
    const [key, parent] = reactiveParent(signal);
    if (parent === hydro)
        (signalSchedules ??= new Map()).set(key, asyncUpdate);
    else
        overrideAsync(rawOf(parent), asyncUpdate);
}
// Virtual: an own property would cost time and memory on every object.
function overrideAsync(target, asyncUpdate) {
    (asyncUpdates ??= new WeakMap()).set(target, asyncUpdate);
}
export function isAsync(owner, key) {
    if (signalSchedules && owner === hydro && key !== undefined) {
        const override = signalSchedules.get(key);
        if (override !== undefined)
            return override;
    }
    return asyncUpdates?.get(rawOf(owner)) ?? globalSchedule;
}
export function observe(signal, fn) {
    if (signal === undefined)
        return signal;
    const keys = keysOf(signal);
    // A top-level signal lives on hydro, so skip the bound observe() lookup.
    if (keys.length === 1)
        return subscribe(ensureHandlers(hydroTarget), keys[0], fn);
    const [lastProp, parent] = reactiveParent(signal);
    return parent.observe(lastProp, fn);
}
/** Removes every observer of the signal. To remove one, call its stop function. */
export function unobserve(signal) {
    const [lastProp, parent] = reactiveParent(signal);
    parent.unobserve(lastProp);
}
export function ternary(condition, trueVal, falseVal, signal = condition) {
    // Resolve the shape once: a list can observe the same condition per row.
    const conditionIsFunction = !(reactiveSymbol in condition) && isFunction(condition);
    const trueValIsFunction = isFunction(trueVal);
    const falseValIsFunction = isFunction(falseVal);
    const checkCondition = (cond) => (conditionIsFunction
        ? condition(cond)
        : isPromise(cond)
            ? false
            : cond)
        ? trueValIsFunction
            ? trueVal()
            : trueVal
        : falseValIsFunction
            ? falseVal()
            : falseVal;
    const initial = checkCondition(getValue(signal));
    const outputKey = storeSignal(initial);
    const ternaryValue = signalAt(outputKey, initial);
    const stopObserving = observe(signal, (newVal) => {
        if (newVal === null && !readonlyKeys?.has(keysOf(signal)[0])) {
            unset(ternaryValue);
            return;
        }
        const nextValue = checkCondition(newVal);
        if (nextValue === Reflect.get(hydro, outputKey))
            return;
        ternaryValue(nextValue);
    });
    if (stopObserving)
        ternaryValue[chainHandler].stopTernary = stopObserving;
    return ternaryValue;
}
export function getValue(signal) {
    if (signal === undefined)
        return signal;
    const keys = keysOf(signal);
    return keys.length === 1 ? readTop(keys[0]) : resolveObject(keys)[0];
}
export function rendererSignalKey(signal) {
    if (typeof signal === "function" && reactiveSymbol in signal) {
        const keys = keysOf(signal);
        if (keys.length === 1)
            return keys[0];
    }
    throw new TypeError("Expected a top-level Hydro signal from reactive()");
}
export function readRendererSignal(key) {
    const value = Reflect.get(hydro, key);
    if (isPromise(value)) {
        throw new TypeError("Renderer bindings require synchronous values");
    }
    return value;
}
export function subscribeRendererSignal(key, notify) {
    return subscribe((rendererSubscribers ??= new Map()), key, notify);
}
function trackDependency(tracker, target, key) {
    const keys = tracker.get(target);
    if (keys)
        keys.add(key);
    else
        tracker.set(target, new Set([key]));
}
/**
 * Runs `fn` now and again whenever a signal it read through `getValue()` during
 * that first run changes. Returns a stop function. For dependencies that change
 * between runs, use `effect()` from `hydro-js/composition`.
 */
export function watchEffect(fn) {
    const tracker = new Map();
    const previousTracker = currentTracker;
    currentTracker = tracker;
    try {
        // Async effects track their synchronous reads only.
        fn();
    }
    finally {
        currentTracker = previousTracker;
    }
    const reRun = (newVal) => {
        if (newVal !== null)
            fn();
    };
    // Unsubscribe functions hold the handler Map even after object replacement.
    const stops = [];
    for (const [target, trackedKeys] of tracker) {
        const handlers = ensureHandlers(target);
        for (const key of trackedKeys) {
            const run = target === hydroTarget && readonlyKeys?.has(key)
                ? (value) => {
                    if (value !== null || readonlyKeys?.has(key))
                        fn();
                }
                : reRun;
            stops.push(subscribe(handlers, key, run));
        }
    }
    return () => {
        for (const stop of stops)
            stop();
        stops.length = 0;
        fn = undefined;
    };
}
export function subscribe(registry, key, handler) {
    let handlers = registry.get(key);
    if (!handlers)
        registry.set(key, (handlers = new Set()));
    handlers.add(handler);
    return () => {
        if (!handlers)
            return;
        cancelNotification?.(handlers, handler);
        handlers.delete(handler);
        if (!handlers.size && registry.get(key) === handlers)
            registry.delete(key);
        handlers = undefined;
        registry = key = handler = undefined;
    };
}
const sharedHandlers = Symbol("handlers");
// Reading this key from a Proxy returns its target, whose keys are faster to list.
export const rawTarget = Symbol();
// Most Proxies (e.g. every row of a list) are never observed.
function getHandlers(obj) {
    return obj[sharedHandlers];
}
export function ensureHandlers(obj) {
    return getHandlers(obj) ?? setHandlers(obj, new Map());
}
function setHandlers(obj, value) {
    Reflect.defineProperty(obj, sharedHandlers, { value, configurable: true });
    return value;
}
function observeMethod(key, handler) {
    return subscribe(ensureHandlers(this), key, handler);
}
function getObserversMethod() {
    return ensureHandlers(this);
}
function unobserveMethod(key, handler) {
    const map = getHandlers(this);
    if (!map)
        return;
    if (key !== undefined) {
        const handlersForKey = map.get(key);
        if (!handlersForKey)
            return;
        if (handler == null) {
            cancelNotification?.(handlersForKey);
            map.delete(key);
        }
        else if (handlersForKey.has(handler)) {
            cancelNotification?.(handlersForKey, handler);
            handlersForKey.delete(handler);
            if (handlersForKey.size === 0)
                map.delete(key);
        }
    }
    else {
        if (cancelNotification)
            for (const handlers of map.values())
                cancelNotification(handlers);
        map.clear();
    }
}
function observerMethod(key) {
    return key === "observe" /* ProxyProperty.observe */
        ? observeMethod
        : key === "getObservers" /* ProxyProperty.getObservers */
            ? getObserversMethod
            : key === "unobserve" /* ProxyProperty.unobserve */
                ? unobserveMethod
                : undefined;
}
const isProxyDescriptor = { value: true };
// The marker is an own property, so that a raw object is recognized when it is
// assigned again.
function generateProxy(target) {
    Object.defineProperty(target, "isProxy" /* ProxyProperty.isProxy */, isProxyDescriptor);
    return new Proxy(target, proxyHandler);
}
const proxyBoundFunctions = new WeakMap();
function bindToTarget(target, value) {
    let boundFunctions = proxyBoundFunctions.get(target);
    const cachedFunction = boundFunctions?.get(value);
    if (cachedFunction)
        return cachedFunction;
    const boundFunction = value.bind(target);
    if (!boundFunctions) {
        boundFunctions = new WeakMap();
        proxyBoundFunctions.set(target, boundFunctions);
    }
    boundFunctions.set(value, boundFunction);
    return boundFunction;
}
export function proxyValue(target, value) {
    return isFunction(value) && !(reactiveSymbol in value)
        ? bindToTarget(target, value)
        : value;
}
function takeReactiveSource(owner, key) {
    const primary = hydroToReactive.get(owner);
    if (!primary)
        return;
    const aliases = reactiveAliases?.get(owner);
    const source = aliases
        ? aliases.get(key)
        : keysOf(primary)[0] === key
            ? primary
            : undefined;
    if (!source)
        return;
    if (aliases) {
        aliases.delete(key);
        if (aliases.size === 1)
            reactiveAliases?.delete(owner);
        if (source === primary) {
            hydroToReactive.set(owner, aliases.values().next().value);
        }
    }
    else {
        hydroToReactive.delete(owner);
    }
    return source;
}
function notifyRendererSubscribers(target, key, released) {
    if (target !== hydroTarget)
        return;
    const handlers = rendererSubscribers?.get(key);
    if (handlers) {
        for (const notify of handlers)
            notify(released);
    }
}
function followPromise(receiver, key, promise) {
    const current = () => receiver && receiver[key] === promise;
    Promise.resolve(promise)
        .then((value) => {
        if (current())
            receiver[key] = value;
    }, (error) => {
        if (!current())
            return;
        console.error(error);
        receiver[key] = null;
    })
        .catch((error) => console.error(error));
    // An externally held Promise keeps its callbacks even after cancellation.
    return () => {
        receiver = undefined;
    };
}
function releaseProxy(proxy, target, key) {
    const primary = hydroToReactive.get(proxy);
    // Another signal still holds the object, so keep its observers and views.
    const held = primary &&
        (target !== hydroTarget ||
            reactiveAliases?.has(proxy) ||
            keysOf(primary)[0] !== key);
    if (!held)
        unobserveMethod.call(proxy);
    for (const bindings of nodeBindings) {
        if (!held)
            bindings.clearTrace(proxy);
        bindings.releaseNodes(proxy);
    }
}
function needsProxy(value) {
    return (isObject(value) &&
        !isProxy(value) &&
        !nodeBindings.some((bindings) => bindings.isNode(value)));
}
const proxyHandler = {
    set(target, key, val, receiver) {
        if (target === hydroTarget && readonlyKeys?.has(key)) {
            throw new TypeError("Derived signals are read-only");
        }
        if (key === "asyncUpdate" /* ProxyProperty.asyncUpdate */) {
            overrideAsync(target, val);
            return true;
        }
        if (currentTracker)
            trackDependency(currentTracker, target, key);
        let oldVal = proxyValue(target, Reflect.get(target, key, receiver));
        if (oldVal === val && (val !== null || target !== hydroTarget))
            return true;
        if (pendingWrites && isObject(oldVal))
            oldVal = pendingWrites.get(target)?.get(key)?.(oldVal) ?? oldVal;
        if (val === null) {
            for (const bindings of nodeBindings)
                bindings.clearTrace(receiver, key);
            const errors = [];
            const observer = getHandlers(target);
            const handlersForKey = observer?.get(key);
            // Final observers can read a computed value or unset this same key again.
            let deleted = true;
            if (Array.isArray(receiver)) {
                receiver.splice(Number(key), 1);
            }
            else {
                deleted = Reflect.deleteProperty(receiver, key);
                if (deleted && target === hydroTarget)
                    signalSchedules?.delete(key);
            }
            if (handlersForKey) {
                observer.delete(key);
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
                if (rendererSubscribers)
                    notifyRendererSubscribers(target, key);
            }
            if (errors.length)
                throw combineErrors(errors, "Signal cleanup failed");
            return deleted;
        }
        // A write with the Proxy as receiver takes an extra trip through its
        // descriptor trap. Only setters need it, so that `this` is the Proxy.
        const writeTo = target === hydroTarget ||
            Reflect.getOwnPropertyDescriptor(target, key)?.writable
            ? target
            : receiver;
        if (isPromise(val)) {
            const didSet = Reflect.set(target, key, val, writeTo);
            if (didSet && Reflect.get(target, key, receiver) === val) {
                const stop = followPromise(receiver, key, val);
                const object = isObject(oldVal) && isProxy(oldVal) ? oldVal : undefined;
                const primary = object && hydroToReactive.get(object);
                const source = target === hydroTarget && isObject(oldVal)
                    ? takeReactiveSource(oldVal, key)
                    : undefined;
                const registry = (pendingWrites ??= new WeakMap());
                let writes = registry.get(target);
                if (!writes)
                    registry.set(target, (writes = new Map()));
                writes.set(key, (stored) => {
                    writes.delete(key);
                    stop();
                    // Array methods can move the Promise to another index.
                    if (stored !== val)
                        return;
                    if (object && source)
                        linkSource(object, key, source, source === primary);
                    return object;
                });
            }
            else
                Promise.resolve(val).catch(() => { });
            if (didSet && rendererSubscribers)
                notifyRendererSubscribers(target, key);
            return didSet;
        }
        let didSet;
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
        }
        else {
            if (!reuseElements &&
                nodeBindings.some((bindings) => bindings.swapNodes(target, key, val, oldVal)))
                return true;
            didSet = Reflect.set(target, key, val, writeTo);
        }
        const newVal = Reflect.get(target, key, receiver);
        if (didSet && rendererSubscribers)
            notifyRendererSubscribers(target, key);
        const adopting = freshObject &&
            reuseElements &&
            newVal !== oldVal &&
            isAdoptable(oldVal, val);
        const aliases = adopting && target === hydroTarget
            ? reactiveAliases?.get(oldVal)
            : undefined;
        const isPrimary = aliases && keysOf(hydroToReactive.get(oldVal))[0] === key;
        const alias = !isPrimary && aliases?.has(key) ? key : undefined;
        for (const bindings of nodeBindings) {
            bindings.updateNodes(target, receiver, key, newVal, oldVal, val, isPrimary ? aliases : undefined);
        }
        const source = target === hydroTarget && didSet && newVal !== oldVal && isObject(oldVal)
            ? takeReactiveSource(oldVal, key)
            : undefined;
        let changedObservers;
        if (adopting) {
            if (source)
                hydroToReactive.set(newVal, source);
            changedObservers = [];
            adoptBindings(oldVal, newVal, key, receiver, changedObservers, Array.isArray(val) ? undefined : val, alias);
        }
        if (didSet) {
            const handlers = getHandlers(target)?.get(key);
            if (handlers) {
                notifyObservers(handlers, newVal, oldVal);
            }
            if (changedObservers?.length)
                notifyChanged(changedObservers, handlers);
        }
        if (!reuseElements &&
            newVal !== oldVal &&
            isObject(oldVal) &&
            isProxy(oldVal))
            releaseProxy(oldVal, target, key);
        return didSet;
    },
    has(target, prop) {
        return (prop in target ||
            prop === "asyncUpdate" /* ProxyProperty.asyncUpdate */ ||
            !!observerMethod(prop));
    },
    getOwnPropertyDescriptor(target, prop) {
        const value = observerMethod(prop);
        return value
            ? { value, configurable: true }
            : Reflect.getOwnPropertyDescriptor(target, prop);
    },
    // Fix Proxy access to Map and other built-in methods.
    get(target, prop, receiver) {
        if (prop === rawTarget)
            return target;
        if (prop === "isProxy" /* ProxyProperty.isProxy */)
            return true;
        if (prop === "asyncUpdate" /* ProxyProperty.asyncUpdate */)
            return isAsync(target);
        const method = observerMethod(prop);
        if (method)
            return bindToTarget(target, method);
        if (currentTracker)
            trackDependency(currentTracker, target, prop);
        if (trackRead)
            trackRead(target, prop);
        return proxyValue(target, Reflect.get(target, prop, receiver));
    },
};
function isAdoptable(previous, next) {
    return (isObject(previous) &&
        isProxy(previous) &&
        Array.isArray(previous) === Array.isArray(next));
}
function adoptBindings(previous, next, key, parent, changed, raw, source) {
    if (nodeBindings.some((bindings) => bindings.owns(next)))
        return;
    for (const bindings of nodeBindings)
        bindings.transferNodes(previous, next, key, parent);
    // The Map itself moves because observe()'s unsubscribe functions hold it.
    // Not rawOf(): an object that inherits from a Proxy would yield its target.
    const handlers = ownValue(previous, sharedHandlers);
    if (handlers?.size && !ownValue(next, sharedHandlers)) {
        Reflect.deleteProperty(previous, sharedHandlers);
        setHandlers(next, handlers);
        handlers.forEach((keyHandlers, key) => {
            const before = ownValue(previous, key);
            const after = ownValue(next, key);
            if (before !== after)
                changed.push([keyHandlers, after, before]);
        });
    }
    // A set creates Proxies for the object and its direct children only.
    if (raw) {
        for (const subKey of Object.keys(raw)) {
            const nextSub = raw[subKey];
            if (!isObject(nextSub))
                continue;
            const previousSub = previous[subKey];
            if (isProxy(nextSub) &&
                previousSub !== nextSub &&
                isAdoptable(previousSub, nextSub)) {
                for (const bindings of nodeBindings) {
                    bindings.updateChild(previousSub, subKey, nextSub, previous, source);
                }
                adoptBindings(previousSub, nextSub, subKey, previous, changed);
            }
        }
    }
}
function ownValue(obj, key) {
    return Reflect.getOwnPropertyDescriptor(obj, key)?.value;
}
function notifyChanged(changes, notified) {
    const called = new Set(notified);
    for (const [handlers, value, previous] of changes) {
        notifyObservers(handlers, value, previous, called);
    }
}
const hydroTarget = {};
export const hydro = generateProxy(hydroTarget);
