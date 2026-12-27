export const reactiveSymbol = Symbol("reactive");
const readonlySignal = Symbol("readonly");
export let deferPublication;
export function setPublicationBatch(batch) {
    deferPublication = batch;
}
let readonlyKeys;
let runReactiveWrite;
let cancelNotification;
let notifyObservers = (handlers, value, previous, called) => {
    for (const handler of handlers) {
        if (called?.has(handler))
            continue;
        called?.add(handler);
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
export function installReadTracking(read) {
    const get = proxyHandler.get;
    proxyHandler.get = (target, key, receiver) => {
        read(receiver, key);
        return get(target, key, receiver);
    };
}
// A list, because several library copies may share this module.
const nodeBindings = [];
export function registerNodeBindings(bindings) {
    nodeBindings.push(bindings);
}
export let globalSchedule = true;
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
export function isProxy(value) {
    const previousTracker = currentTracker;
    if (previousTracker)
        currentTracker = undefined;
    try {
        return value["isProxy" /* ProxyProperty.isProxy */];
    }
    finally {
        currentTracker = previousTracker;
    }
}
export function setGlobalSchedule(willSchedule) {
    globalSchedule = willSchedule;
    const pending = new Set([hydro]);
    for (const owner of pending) {
        Reflect.set(owner, "asyncUpdate" /* ProxyProperty.asyncUpdate */, willSchedule);
        for (const value of Object.values(owner)) {
            if (isObject(value) && isProxy(value))
                pending.add(value);
        }
    }
}
export function setReuseElements(willReuse) {
    reuseElements = willReuse;
}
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
        Reflect.set(hydro, key, initial);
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
function writeSignal(keys, val) {
    if (readonlyKeys?.has(keys[0])) {
        throw new TypeError("Derived signals are read-only");
    }
    if (keys.length === 1 && !isFunction(val)) {
        Reflect.set(hydro, keys[0], val);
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
    const source = reactive(undefined);
    const key = keysOf(source)[0];
    Reflect.set(hydroTarget, key, initial);
    (readonlyKeys ??= new Set()).add(key);
    const signal = Object.assign(() => {
        throw new TypeError("Derived signals are read-only");
    }, {
        [reactiveSymbol]: true,
        [readonlySignal]: true,
        keys: [key],
        [Symbol.toPrimitive]: () => String(source),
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
                unset(source);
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
                const previous = Reflect.get(hydroTarget, key);
                if (Object.is(previous, value))
                    return;
                Reflect.set(hydroTarget, key, value);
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
    #toPrimitive;
    #keys;
    #setterKeys;
    // Set by ternary(): a list creates one per row, so no WeakMap entry.
    stopTernary;
    constructor(keys, setterKeys) {
        this.#keys = keys;
        this.#setterKeys = setterKeys;
    }
    apply(_target, _receiver, [val]) {
        if (runReactiveWrite)
            runReactiveWrite(writeSignal, this.#setterKeys, val);
        else
            writeSignal(this.#setterKeys, val);
    }
    get(_target, subKey) {
        const keys = this.#keys;
        if (subKey === "reactive")
            return true;
        if (subKey === "keys")
            return keys;
        if (subKey === chainHandler)
            return this;
        if (subKey === Symbol.toPrimitive) {
            return (this.#toPrimitive ??= () => nodeBindings.at(-1)?.formatMarker(keys) ?? `{{${keys.join(".")}}}`);
        }
        if (subKey === this.#cachedKey)
            return this.#cachedProxy;
        const childKeys = [...keys, subKey];
        const chained = chainKeys(childKeys, subKey === "setter" ? keys : childKeys);
        this.#cachedKey = subKey;
        this.#cachedProxy = chained;
        return chained;
    }
}
function chainKeys(keys, setterKeys = keys) {
    return new Proxy(signalTarget, new ChainHandler(keys, setterKeys));
}
export function keysOf(value) {
    return value.keys;
}
export function resolveObject(propertyArray) {
    let value, prev;
    value = prev = hydro;
    for (const prop of propertyArray) {
        prev = value;
        value = Reflect.get(prev, prop);
    }
    return [value, prev];
}
function reactiveParent(signal) {
    const keys = keysOf(signal);
    const lastProp = keys[keys.length - 1];
    const parent = keys.length === 1 ? hydro : resolveObject(keys)[1];
    return [lastProp, parent];
}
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
    if (rendererSubscribers && parent === hydro)
        notifyRendererSubscribers(hydroTarget, lastProp, true);
    Reflect.set(parent, lastProp, null);
}
export function setAsyncUpdate(signal, asyncUpdate) {
    const [, parent] = reactiveParent(signal);
    parent.asyncUpdate = asyncUpdate;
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
        if (newVal === null) {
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
    return keys.length === 1 ? hydro[keys[0]] : resolveObject(keys)[0];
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
function trackDependency(receiver, key) {
    const tracker = currentTracker;
    if (!tracker)
        return;
    const keys = tracker.get(receiver);
    if (keys)
        keys.add(key);
    else
        tracker.set(receiver, new Set([key]));
}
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
    for (const [proxy, trackedKeys] of tracker) {
        for (const key of trackedKeys)
            stops.push(proxy.observe(key, reRun));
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
function ensureHandlers(obj) {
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
const isProxyDescriptor = { value: true };
const asyncUpdateDescriptor = {
    value: true,
    writable: true,
};
function generateProxy(obj) {
    const target = obj ?? {};
    asyncUpdateDescriptor.value = globalSchedule;
    // Two defineProperty calls skip defineProperties' descriptor-map walk, which
    // costs about twice as much for every row object a list creates.
    Object.defineProperty(target, "isProxy" /* ProxyProperty.isProxy */, isProxyDescriptor);
    Object.defineProperty(target, "asyncUpdate" /* ProxyProperty.asyncUpdate */, asyncUpdateDescriptor);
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
const proxyHandler = {
    set(target, key, val, receiver) {
        if (target === hydroTarget && readonlyKeys?.has(key)) {
            throw new TypeError("Derived signals are read-only");
        }
        if (currentTracker)
            trackDependency(receiver, key);
        let oldVal = proxyValue(target, Reflect.get(target, key, receiver));
        if (oldVal === val && (val !== null || target !== hydroTarget))
            return true;
        if (pendingWrites && isObject(oldVal))
            oldVal = pendingWrites.get(target)?.get(key)?.(oldVal) ?? oldVal;
        if (val === null) {
            for (const bindings of nodeBindings)
                bindings.clearTrace(receiver, key);
            const observer = getHandlers(target);
            const handlersForKey = observer?.get(key);
            if (handlersForKey) {
                notifyObservers(handlersForKey, null, oldVal);
                handlersForKey.clear();
                observer.delete(key);
            }
            if (isObject(oldVal) && isProxy(oldVal))
                releaseProxy(oldVal, target, key);
            else
                for (const bindings of nodeBindings)
                    bindings.releaseNodes(receiver);
            if (Array.isArray(receiver)) {
                receiver.splice(Number(key), 1);
                return true;
            }
            const deleted = Reflect.deleteProperty(receiver, key);
            if (deleted && target === hydroTarget) {
                takeReactiveSource(oldVal, key);
                if (rendererSubscribers)
                    notifyRendererSubscribers(target, key);
            }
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
        let freshObject = false;
        if (isObject(val) &&
            nodeBindings.some((bindings) => bindings.isNode(val))) {
            didSet = Reflect.set(target, key, val, writeTo);
        }
        else if (isObject(val) && !isProxy(val)) {
            freshObject = true;
            didSet = Reflect.set(target, key, generateProxy(val), writeTo);
            const subKeys = Object.keys(val);
            for (let index = 0; index < subKeys.length; index++) {
                const subKey = subKeys[index];
                const subVal = val[subKey];
                if (isObject(subVal) && !isProxy(subVal)) {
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
        if (prop === "observe" /* ProxyProperty.observe */ ||
            prop === "getObservers" /* ProxyProperty.getObservers */ ||
            prop === "unobserve" /* ProxyProperty.unobserve */)
            return true;
        return prop in target;
    },
    getOwnPropertyDescriptor(target, prop) {
        const method = prop === "observe" /* ProxyProperty.observe */
            ? observeMethod
            : prop === "getObservers" /* ProxyProperty.getObservers */
                ? getObserversMethod
                : prop === "unobserve" /* ProxyProperty.unobserve */
                    ? unobserveMethod
                    : undefined;
        return method
            ? { value: method, configurable: true }
            : Reflect.getOwnPropertyDescriptor(target, prop);
    },
    // Fix Proxy access to Map and other built-in methods.
    get(target, prop, receiver) {
        if (prop === rawTarget)
            return target;
        if (currentTracker)
            trackDependency(receiver, prop);
        if (prop === "observe" /* ProxyProperty.observe */) {
            return bindToTarget(target, observeMethod);
        }
        if (prop === "getObservers" /* ProxyProperty.getObservers */) {
            return bindToTarget(target, getObserversMethod);
        }
        if (prop === "unobserve" /* ProxyProperty.unobserve */) {
            return bindToTarget(target, unobserveMethod);
        }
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
            const previousSub = previous[subKey];
            if (isObject(nextSub) &&
                isProxy(nextSub) &&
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
