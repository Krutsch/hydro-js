export declare const reactiveSymbol: unique symbol;
declare const signalValue: unique symbol;
declare const readonlySignal: unique symbol;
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
export type ReadableSignal<Value> = ReactiveSignal<Value> | ReadonlySignal<Value>;
export declare let deferPublication: ((owner: object, key: PropertyKey, previous: unknown, publish: (previous: unknown) => void) => void) | undefined;
export declare function setPublicationBatch(batch: typeof deferPublication): void;
type ReactiveWrite = <Value>(write: (...args: any[]) => Value, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => Value;
declare let notifyObservers: (handlers: Set<Function>, value: unknown, previous: unknown, called?: Set<Function>, errors?: unknown[]) => void;
export declare function installCompositionRuntime(runtime: {
    write: ReactiveWrite;
    notify: typeof notifyObservers;
    cancel(handlers: object, handler?: unknown): void;
}): void;
declare let trackRead: ((target: object, key: PropertyKey) => void) | undefined;
export declare function installReadTracking(read: typeof trackRead): void;
export interface hydroObject extends Record<PropertyKey, any> {
    isProxy: boolean;
    asyncUpdate: boolean;
    observe: (key: PropertyKey, fn: Function) => (() => void) | undefined;
    getObservers: () => Map<string, Set<Function>>;
    unobserve: (key?: PropertyKey, handler?: Function) => undefined;
}
/** A writable signal whose property paths can themselves be read and observed. */
export type reactiveObject<Value> = ReactiveSignal<Value> & hydroObject & (Value extends object ? Value & {
    [Key in keyof Value]: reactiveObject<Value[Key]>;
} : Value);
interface NodeBindings {
    formatMarker(keys: PropertyKey[]): string;
    isNode(value: unknown): boolean;
    clearTrace(owner: hydroObject, key?: PropertyKey): void;
    releaseNodes(owner: hydroObject): void;
    swapNodes(owner: hydroObject, key: PropertyKey, value: any, previous: any): boolean;
    updateNodes(target: hydroObject, owner: hydroObject, key: PropertyKey, value: any, previous: any, input: unknown, followers?: Map<PropertyKey, unknown>): void;
    owns(owner: hydroObject): boolean;
    transferNodes(previous: hydroObject, next: hydroObject, key: PropertyKey, parent: hydroObject): void;
    updateChild(owner: hydroObject, key: PropertyKey, value: hydroObject, parent: hydroObject, source?: PropertyKey): void;
}
export declare function registerNodeBindings(bindings: NodeBindings): void;
export declare let globalSchedule: boolean;
export declare let reuseElements: boolean;
export declare const hydroToReactive: WeakMap<hydroObject, any>;
export declare let reactiveAliases: WeakMap<hydroObject, Map<PropertyKey, reactiveObject<any>>> | undefined;
type rendererSubscriber = (released?: true) => void;
export declare function isObject(value: unknown): value is Record<string, any>;
export declare function isFunction(value: unknown): value is Function;
export declare function isPromise(value: unknown): value is Promise<any>;
export declare function attempt(errors: unknown[], action: Function, ...args: unknown[]): unknown;
export declare function combineErrors(errors: unknown[], message: string): unknown;
export declare function rawOf(value: any): any;
export declare function isProxy(value: any): value is hydroObject;
/**
 * Chooses whether `render()` and DOM updates run in a scheduled task (`true`,
 * the default) or synchronously. Pass `false` in tests that assert on the DOM
 * right after a write.
 */
export declare function setGlobalSchedule(willSchedule: boolean): void;
/** Chooses whether `render()` diffing may reuse mounted elements. Default: `true`. */
export declare function setReuseElements(willReuse: boolean): void;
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
export declare function reactive<Value>(initial: Value): reactiveObject<Value>;
export declare function createReadonlyValue<Value>(initial: Value, onDispose: () => void): {
    signal: ReadonlySignal<Value>;
    publish(value: Value): void;
};
export declare function canWriteReactiveValue(owner: hydroObject, key: PropertyKey): boolean;
export declare function keysOf(value: object): PropertyKey[];
export declare function resolveObject(propertyArray: PropertyKey[]): [any, hydroObject];
/**
 * Deletes the signal's value, observers, and bindings. Use it for signals whose
 * lifetime ends before the page's, for example
 * `onCleanup(unset, element, signal)`.
 */
export declare function unset(signal: reactiveObject<any>): void;
/**
 * Overrides DOM scheduling for one top-level signal, or for the parent proxy
 * of a nested property. `setGlobalSchedule()` clears all overrides.
 */
export declare function setAsyncUpdate(signal: reactiveObject<any>, asyncUpdate: boolean): void;
export declare function isAsync(owner: object, key?: PropertyKey): boolean;
/**
 * Calls `fn(value, previous)` after each change, not for the current value.
 * Returns a function that stops observing. Stop before `unset()` if the
 * callback cannot handle the final `null` notification.
 *
 * @example
 * const stop = observe(count, (value) => console.log(value));
 */
export declare function observe<Value>(signal: ReadableSignal<Value>, fn: (value: Value, previous: Value) => unknown): () => void;
export declare function observe(signal: ReadableSignal<unknown> | hydroObject | undefined, fn: Function): (() => void) | undefined;
/** Removes every observer of the signal. To remove one, call its stop function. */
export declare function unobserve(signal: reactiveObject<any>): void;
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
export declare function ternary<Value>(condition: (value: Value) => unknown, trueVal: any, falseVal: any, signal: ReadableSignal<Value>): any;
export declare function ternary(condition: ReadableSignal<unknown> | hydroObject | undefined, trueVal: any, falseVal: any, signal?: ReadableSignal<unknown>): any;
/**
 * Reads the current value of a signal or a nested path: `getValue(count)`,
 * `getValue(user.name)`. Inside a template this reads once; interpolate the
 * signal instead. Objects are returned by reference, not cloned.
 */
export declare function getValue<Value>(signal: ReactiveSignal<Value>): Value;
export declare function getValue<Value>(signal: ReadableSignal<Value>): Value | undefined;
export declare function getValue(signal: hydroObject): unknown;
export declare function rendererSignalKey(signal: ReadableSignal<unknown>): PropertyKey;
export declare function readRendererSignal(key: PropertyKey): unknown;
export declare function subscribeRendererSignal(key: PropertyKey, notify: rendererSubscriber): () => void;
/**
 * Runs `fn` now and again whenever a signal it read through `getValue()` during
 * that first run changes. Returns a stop function. For dependencies that change
 * between runs, use `effect()` from `hydro-js/composition`.
 */
export declare function watchEffect(fn: Function): () => void;
type SetRegistry<Key, Value> = {
    get(key: Key): Set<Value> | undefined;
    set(key: Key, value: Set<Value>): unknown;
    delete(key: Key): unknown;
};
export declare function subscribe<Key, Value>(registry: SetRegistry<Key, Value>, key: Key, handler: Value): () => void;
export declare const rawTarget: unique symbol;
type handlerMap = Map<PropertyKey, Set<Function>>;
export declare function ensureHandlers(obj: object): handlerMap;
export declare function proxyValue(target: object, value: any): any;
export declare const hydro: hydroObject;
export {};
