import { type reactiveObject, type ReadableSignal } from "./reactivity.js";
declare const fieldValue: unique symbol;
/** An immutable record's text slot. Pass it straight to a compiled text child. */
export type RecordField<Value> = {
    readonly key: PropertyKey;
    readonly [fieldValue]: Value;
};
/** Release the bindings of a detached compact template. Lists do this automatically. */
export declare function disposeCompiled(root: Element): void;
/**
 * Compiler target for trusted static HTML. Event names are shared by all clones;
 * each clone retains the original event targets, even if a child is moved.
 */
export declare function createCompiledTemplate<T>(markup: string, setup: (node: Element, values: T) => void, events?: readonly string[]): (values: T) => Element;
/** Compiler target. Pass an event slot index or name, or omit it for scalar text. */
export declare function bindCompiledValue(node: Element | Text, value: unknown, event?: string | number): void;
type ListOptions<Item, Key, Row> = {
    key: (item: Item) => Key;
    render: (row: Row, key: Key) => Node;
    selection?: {
        value: ReadableSignal<Key | undefined>;
        className: string;
    };
};
/**
 * Own an empty container and its compact compiled rows. Append flat records
 * with unique, stable keys. Change non-key fields via `at(index)`.
 * A single optional selection signal toggles a class on the matching root.
 * Call `dispose()` before abandoning the container. It does not own selection.
 */
export declare function keyedList<Item extends object, Key extends PropertyKey>(root: Element, options: ListOptions<Item, Key, reactiveObject<Item>>): {
    readonly length: number;
    at(index: number): reactiveObject<Item>;
    append(items: readonly Item[]): void;
    swap(a: number, b: number): void;
    remove(key: Key): void;
    clear(): void;
    dispose(): void;
};
/** Typed field accessor for a compiled component passed directly as `render`. */
export type RecordFields<Item> = <K extends keyof Item>(key: K) => RecordField<Item[K]>;
/**
 * Own an empty container of immutable flat records. Render once per key with
 * `field("name")` text slots. `replace(index, next)` updates just that record's
 * slots without rerendering. Keep the key stable and never mutate a record.
 * Call `dispose()` on teardown. The selection signal remains caller-owned.
 */
export declare function keyedRecords<Item extends object, Key extends PropertyKey>(root: Element, options: ListOptions<Item, Key, RecordFields<Item>>): {
    readonly length: number;
    at(index: number): Readonly<Item>;
    append(items: readonly Item[]): void;
    swap(a: number, b: number): void;
    remove(key: Key): void;
    clear(): void;
    dispose(): void;
} & {
    replace(index: number, next: Item): void;
};
export {};
