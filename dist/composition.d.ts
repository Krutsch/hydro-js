import { type ReadonlySignal } from "./reactivity.js";
export type { ReadonlySignal } from "./reactivity.js";
export type CleanupRegistrar = (cleanup: () => void) => void;
export type EffectCallback = (onCleanup: CleanupRegistrar) => void | (() => void);
export declare function effect(callback: EffectCallback): () => void;
export declare function computed<Value>(getter: () => Value): ReadonlySignal<Value>;
export declare function batch<Value>(action: () => Value): Value;
