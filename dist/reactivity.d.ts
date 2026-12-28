export declare const reactiveSymbol: unique symbol;
declare const signalValue: unique symbol;
declare const readonlySignal: unique symbol;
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
export type ReadableSignal<Value> = ReactiveSignal<Value> | ReadonlySignal<Value>;
export declare let deferPublication: ((owner: object, key: PropertyKey, previous: unknown, publish: (previous: unknown) => void) => void) | undefined;
export declare function setPublicationBatch(batch: typeof deferPublication): void;
type ReactiveWrite = <Value>(write: (...args: any[]) => Value, a?: unknown, b?: unknown, c?: unknown, d?: unknown) => Value;
declare let notifyObservers: (handlers: Set<Function>, value: unknown, previous: unknown, called?: Set<Function>) => void;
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
export type reactiveObject<Value> = Value & hydroObject & ReactiveSignal<Value>;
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
export declare function setGlobalSchedule(willSchedule: boolean): void;
export declare function setReuseElements(willReuse: boolean): void;
export declare function reactive<Value>(initial: Value): reactiveObject<Value>;
export declare function createReadonlyValue<Value>(initial: Value, onDispose: () => void): {
    signal: ReadonlySignal<Value>;
    publish(value: Value): void;
};
export declare function canWriteReactiveValue(owner: hydroObject, key: PropertyKey): boolean;
export declare function keysOf(value: object): PropertyKey[];
export declare function resolveObject(propertyArray: PropertyKey[]): [any, hydroObject];
export declare function unset(signal: reactiveObject<any>): void;
export declare function setAsyncUpdate(signal: reactiveObject<any>, asyncUpdate: boolean): void;
export declare function isAsync(owner: object): boolean;
export declare function observe(signal: reactiveObject<any>, fn: Function): any;
export declare function unobserve(signal: reactiveObject<any>): void;
export declare function ternary(condition: Function | reactiveObject<any>, trueVal: any, falseVal: any, signal?: reactiveObject<any>): any;
export declare function getValue<Value>(signal: ReadonlySignal<Value>): Value | undefined;
export declare function getValue<Value extends object>(signal: Value): Value;
export declare function rendererSignalKey(signal: ReadableSignal<unknown>): PropertyKey;
export declare function readRendererSignal(key: PropertyKey): unknown;
export declare function subscribeRendererSignal(key: PropertyKey, notify: rendererSubscriber): () => void;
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
