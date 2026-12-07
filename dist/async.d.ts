import { type ReadonlySignal } from "./reactivity.js";
type Previous<Value> = {
    readonly value: Value;
};
export type ResourceState<Value> = {
    readonly status: "idle";
} | {
    readonly status: "pending";
    readonly previous?: Previous<Value>;
} | {
    readonly status: "ready";
    readonly value: Value;
} | {
    readonly status: "error";
    readonly error: unknown;
    readonly previous?: Previous<Value>;
};
export type Resource<Value> = {
    readonly state: ReadonlySignal<ResourceState<Value>>;
    reload(): boolean;
    dispose(): void;
};
export declare function createResource<Key, Value>(source: () => Key | undefined, loader: (key: Key, context: {
    signal: AbortSignal;
}) => Value | PromiseLike<Value>): Resource<Value>;
export {};
