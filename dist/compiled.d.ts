import { type reactiveObject, type ReadableSignal } from "./reactivity.js";
/** Release the bindings of a detached compact template. Lists do this automatically. */
export declare function disposeCompiled(root: Element): void;
/** Compiler target for trusted static HTML with scalar text and native events. */
export declare function createCompiledTemplate<T>(markup: string, setup: (node: Element, values: T) => void): (values: T) => Element;
/** Compiler target. Signal text is observed synchronously, without parsing HTML. */
export declare function bindCompiledValue(node: Element | Text, value: unknown, attribute?: string): void;
/**
 * Own an empty container and its compact compiled rows. Append flat records
 * with unique, stable keys. Change non-key fields via `at(index)`.
 * A single optional selection signal toggles a class on the matching root.
 * Call `dispose()` before abandoning the container. It does not own selection.
 */
export declare function keyedList<Item extends object, Key extends PropertyKey>(root: Element, options: {
    key: (item: Item) => Key;
    render: (row: reactiveObject<Item>, key: Key) => Node;
    selection?: {
        value: ReadableSignal<Key | undefined>;
        className: string;
    };
}): {
    readonly length: number;
    at(index: number): reactiveObject<Item>;
    append(items: readonly Item[]): void;
    swap(a: number, b: number): void;
    remove(key: Key): void;
    clear(): void;
    dispose(): void;
};
