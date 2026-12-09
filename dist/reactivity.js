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
const nodeBindings = [];
export function registerNodeBindings(bindings) {
    nodeBindings.push(bindings);
}
export let globalSchedule = true;
export let reuseElements = true;
let reactiveKeyCounter = 0;
export const hydroToReactive = new WeakMap();
export let reactiveAliases;
const ternaryDisposers = new WeakMap();
const stoppedTernary = () => { };
let rendererSubscribers;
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
    setHydroRecursive(hydro);
}
export function setReuseElements(willReuse) {
    reuseElements = willReuse;
}
function setHydroRecursive(obj) {
    Reflect.set(obj, "asyncUpdate" /* ProxyProperty.asyncUpdate */, globalSchedule);
    for (const value of Object.values(obj)) {
        if (isObject(value) && isProxy(value))
            setHydroRecursive(value);
    }
}
export function reactive(initial) {
    let key;
    do
        key = `hydror${reactiveKeyCounter++}`;
    while (key in hydroTarget);
    // New primitive signal keys have no observers or DOM traces to notify, so
    // bypass the general Proxy set path unless dependency tracking is active.
    if (!currentTracker && initial != null && !isObject(initial)) {
        Reflect.set(hydroTarget, key, initial);
    }
    else {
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
        }
        else {
            hydroToReactive.set(owner, chainKeysProxy);
        }
    }
    return chainKeysProxy;
    function setter(keys, val) {
        if (runReactiveWrite)
            runReactiveWrite(writeSignal, keys, val);
        else
            writeSignal(keys, val);
    }
}
function writeSignal(keys, val) {
    if (readonlyKeys?.has(keys[0])) {
        throw new TypeError("Derived signals are read-only");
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
                    bindings.updateNodes(hydro, hydro, key, value, previous, false, value);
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
// One handler object per signal path instead of a handler plus a closure per trap.
class ChainHandler {
    keys;
    setterKeys;
    // A row builder often reads the same path several times.
    cachedKey;
    cachedProxy;
    toPrimitive;
    constructor(keys, setterKeys) {
        this.keys = keys;
        this.setterKeys = setterKeys;
    }
    apply(target, _receiver, args) {
        target(this.setterKeys, args[0]);
    }
    get(target, subKey) {
        const keys = this.keys;
        if (subKey === "reactive")
            return true;
        if (subKey === "keys")
            return keys;
        if (subKey === Symbol.toPrimitive) {
            return (this.toPrimitive ??= () => nodeBindings.at(-1)?.formatMarker(keys) ?? `{{${keys.join(".")}}}`);
        }
        if (subKey === this.cachedKey)
            return this.cachedProxy;
        const childKeys = [...keys, subKey];
        const chained = chainKeys(target, childKeys, subKey === "setter" ? keys : childKeys);
        this.cachedKey = subKey;
        this.cachedProxy = chained;
        return chained;
    }
}
function chainKeys(initial, keys, setterKeys = keys) {
    return new Proxy(initial, new ChainHandler(keys, setterKeys));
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
    const stopTernary = ternaryDisposers.get(signal);
    if (stopTernary) {
        if (stopTernary === stoppedTernary)
            return;
        stopTernary();
        ternaryDisposers.set(signal, stoppedTernary);
    }
    const [lastProp, parent] = reactiveParent(signal);
    Reflect.set(parent, lastProp, null);
}
export function setAsyncUpdate(signal, asyncUpdate) {
    const [, parent] = reactiveParent(signal);
    parent.asyncUpdate = asyncUpdate;
}
export function observe(signal, fn) {
    if (signal === undefined)
        return signal;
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
    const ternaryValue = reactive(checkCondition(getValue(signal)));
    const outputKey = keysOf(ternaryValue)[0];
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
        ternaryDisposers.set(ternaryValue, stopObserving);
    return ternaryValue;
}
export function getValue(signal) {
    if (signal === undefined)
        return signal;
    return resolveObject(keysOf(signal))[0];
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
    };
}
export function subscribe(registry, key, handler) {
    let handlers = registry.get(key);
    if (!handlers)
        registry.set(key, (handlers = new Set()));
    handlers.add(handler);
    return () => {
        cancelNotification?.(handlers, handler);
        const current = registry.get(key);
        if (!current)
            return;
        current.delete(handler);
        if (current.size === 0)
            registry.delete(key);
    };
}
const sharedHandlers = Symbol("handlers");
// Most Proxies (e.g. every row of a list) are never observed.
function getHandlers(obj) {
    return obj[sharedHandlers];
}
function ensureHandlers(obj) {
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
    if (key) {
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
const proxyDescriptors = {
    ["isProxy" /* ProxyProperty.isProxy */]: { value: true },
    ["asyncUpdate" /* ProxyProperty.asyncUpdate */]: { value: true, writable: true },
};
function generateProxy(obj) {
    const target = obj ?? {};
    proxyDescriptors["asyncUpdate" /* ProxyProperty.asyncUpdate */].value = globalSchedule;
    Object.defineProperties(target, proxyDescriptors);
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
function notifyRendererSubscribers(target, key) {
    if (target !== hydroTarget)
        return;
    const handlers = rendererSubscribers?.get(key);
    if (handlers) {
        for (const notify of handlers)
            notify();
    }
}
const proxyHandler = {
    set(target, key, val, receiver) {
        if (target === hydroTarget && readonlyKeys?.has(key)) {
            throw new TypeError("Derived signals are read-only");
        }
        if (currentTracker)
            trackDependency(receiver, key);
        const oldVal = Reflect.get(receiver, key);
        if (oldVal === val)
            return true;
        if (val === null) {
            for (const bindings of nodeBindings)
                bindings.clearTrace(receiver, key);
            const observer = Reflect.get(target, sharedHandlers, receiver);
            const handlersForKey = observer?.get(key);
            if (handlersForKey) {
                notifyObservers(handlersForKey, null, oldVal);
                handlersForKey.clear();
                observer.delete(key);
            }
            const boundTo = isObject(oldVal) && isProxy(oldVal) ? oldVal : receiver;
            if (boundTo === oldVal) {
                oldVal.unobserve();
                for (const bindings of nodeBindings)
                    bindings.clearTrace(oldVal);
            }
            for (const bindings of nodeBindings)
                bindings.releaseNodes(boundTo);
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
        if (isPromise(val)) {
            const didSet = Reflect.set(target, key, val, receiver);
            const isCurrent = () => didSet && Reflect.get(target, key, receiver) === val;
            if (target === hydroTarget && isObject(oldVal) && isCurrent()) {
                takeReactiveSource(oldVal, key);
            }
            if (didSet && rendererSubscribers)
                notifyRendererSubscribers(target, key);
            Promise.resolve(val)
                .then((value) => {
                if (isCurrent())
                    receiver[key] = value;
            }, (error) => {
                if (!isCurrent())
                    return;
                console.error(error);
                receiver[key] = null;
            })
                .catch((error) => console.error(error));
            return didSet;
        }
        let didSet;
        let freshObject = false;
        if (isObject(val) &&
            nodeBindings.some((bindings) => bindings.isNode(val))) {
            didSet = Reflect.set(target, key, val, receiver);
        }
        else if (isObject(val) && !isProxy(val)) {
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
        }
        else {
            if (!reuseElements &&
                nodeBindings.some((bindings) => bindings.swapNodes(receiver, key, val, oldVal)))
                return true;
            didSet = Reflect.set(target, key, val, receiver);
        }
        const newVal = Reflect.get(target, key, receiver);
        if (didSet && rendererSubscribers)
            notifyRendererSubscribers(target, key);
        const adopting = freshObject &&
            reuseElements &&
            newVal !== oldVal &&
            isAdoptable(oldVal, val);
        for (const bindings of nodeBindings) {
            bindings.updateNodes(target, receiver, key, newVal, oldVal, adopting, val);
        }
        const source = target === hydroTarget && didSet && newVal !== oldVal && isObject(oldVal)
            ? takeReactiveSource(oldVal, key)
            : undefined;
        let changedObservers;
        if (adopting) {
            if (source)
                hydroToReactive.set(newVal, source);
            changedObservers = [];
            adoptBindings(oldVal, newVal, changedObservers, Array.isArray(val) ? undefined : val);
        }
        if (didSet) {
            const handlers = getHandlers(target)?.get(key);
            if (handlers) {
                notifyObservers(handlers, newVal, oldVal);
            }
            if (changedObservers?.length)
                notifyChanged(changedObservers, handlers);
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
function adoptBindings(previous, next, changed, raw) {
    const owners = nodeBindings.filter((bindings) => bindings.owns(previous));
    if (nodeBindings.some((bindings) => bindings.owns(next) &&
        (!owners.includes(bindings) ||
            !bindings.canTransferNodes(previous, next)))) {
        return;
    }
    for (const bindings of owners)
        bindings.transferNodes(previous, next);
    // The Map itself moves because observe()'s unsubscribe functions hold it.
    const handlers = ownValue(previous, sharedHandlers);
    if (handlers?.size && !ownValue(next, sharedHandlers)) {
        Reflect.deleteProperty(previous, sharedHandlers);
        Reflect.defineProperty(next, sharedHandlers, {
            value: handlers,
            configurable: true,
        });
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
                    bindings.updateChild(previousSub, subKey, nextSub);
                }
                adoptBindings(previousSub, nextSub, changed);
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
