import { getValue, canWriteReactiveValue, hydro, observe, reactive, setAsyncUpdate, setGlobalSchedule, setReuseElements, ternary, unobserve, unset, watchEffect, type hydroObject, type ReadableSignal, type reactiveObject } from "./reactivity.js";
export type { hydroObject, reactiveObject, ReactiveSignal, ReadableSignal, ReadonlySignal, } from "./reactivity.js";
declare global {
    interface Window {
        $: Document["querySelector"];
        $$: Document["querySelectorAll"];
    }
    interface Number {
        setter(val: any): void;
    }
    interface String {
        setter(val: any): void;
    }
    interface Symbol {
        setter(val: any): void;
    }
    interface Boolean {
        setter(val: any): void;
    }
    interface BigInt {
        setter(val: any): void;
    }
    interface Object {
        setter(val: any): void;
    }
    interface Navigator {
        scheduling: {
            isInputPending(IsInputPendingOptions?: isInputPendingOptions): boolean;
        };
    }
}
type isInputPendingOptions = {
    includeContinuous: boolean;
};
type nodeChange = {
    owner: hydroObject;
    key: string;
    node: Element | Text;
    start?: number;
    end?: number;
    attr?: string;
    source?: PropertyKey;
    compiled?: true;
};
type nodeChanges = nodeChange | nodeChange[];
interface EventObject {
    event: EventListener;
    options: AddEventListenerOptions;
}
type eventType = EventListener | EventObject;
type eventFunctions = Map<string, eventType>;
type lifecycleFn = Function | Function[];
type treeChangeHandler = (parent: Node) => void;
type attributeChangeHandler = (name: string) => void;
type renderTargets = {
    nodes: ChildNode[];
    connected: boolean[];
    owner?: WeakRef<renderTargets>;
    cleanup?: lifecycleFn;
};
/** `true` when running in Node, Deno, Bun, or a DOM shim such as jsdom or happy-dom. */
declare function isServerSide(): boolean;
/** Connects the incoming tree before `render()` diffs it, so moves can keep focus. Default: `false`. */
declare function setInsertDiffing(willInsert: boolean): void;
/** Turns binding and listener setup in `html` on or off globally. Prefer `createHTMLTag({ reactivity: false })`. */
declare function setShouldSetReactivity(willSet: boolean): void;
/** Applies updates to detached nodes too and skips cleanup of bindings on removal. Default: `false`. */
declare function setIgnoreIsConnected(ignore: boolean): void;
/**
 * Chooses whether `h()` records the `on*` properties it sets. Default: `true`.
 * Pass `false` only with `setReuseElements(false)` and without hydration.
 */
declare function setTrackNativeEvents(track: boolean): void;
declare class KeyedClassBinding {
    readonly key: PropertyKey;
    readonly attach: (key: PropertyKey, node: Element) => string;
    readonly detach: (key: PropertyKey, node: Element) => void;
    constructor(key: PropertyKey, attach: (key: PropertyKey, node: Element) => string, detach: (key: PropertyKey, node: Element) => void);
}
export type { KeyedClassBinding };
/**
 * Selects one item of a list by class. Create it once, outside the row builder,
 * and use the result as a `class` prop in `h()` or JSX.
 *
 * @example
 * const rowClass = keyedClass(selectedId, "active");
 * h("li", { class: rowClass(item.id) }, item.name);
 */
declare function keyedClass(selected: ReadableSignal<PropertyKey | null | undefined>, active: string, inactive?: string): (key: PropertyKey) => KeyedClassBinding;
type HTMLRoot = Element | DocumentFragment | Text;
/**
 * Creates real DOM nodes from trusted markup. Returns the element for one root
 * node, a `DocumentFragment` for several, or an empty `Text`. Specify the root
 * with `html<HTMLButtonElement>` only when you know its type.
 *
 * Slots accept signals (live), nodes, arrays of nodes, event handlers
 * (`onclick=${fn}`), and `two-way=${signal}` on form fields.
 *
 * - Plain strings are parsed as HTML. Use a signal or an `h()` child for text.
 *   `{{key}}` in them is still replaced with `hydro.key` during binding.
 * - `false` prints "false". Use `condition ? node : ""`, or `ternary()` if live.
 * - Functions are not live expressions. Use `computed()` or `ternary()`.
 *
 * @example
 * html`<button onclick=${() => count((n) => n + 1)}>Clicked ${count}</button>`;
 */
declare function html(htmlArray: TemplateStringsArray, ...variables: any[]): HTMLRoot;
declare function html<Root extends HTMLRoot>(htmlArray: TemplateStringsArray, ...variables: any[]): Root;
type htmlPolicy = {
    createHTML(markup: string): object | string;
};
type htmlTagOptions = {
    policy?: htmlPolicy;
    reactivity?: boolean;
};
/** Creates an `html` tag with its own Trusted Types policy or with binding setup turned off. */
declare function createHTMLTag(policyOrOptions: htmlPolicy | htmlTagOptions): typeof html;
/** Experimental: runtime target of the `hydro-js-integrations` compiler. Use `html` or `h()` in app code. */
declare function createCompiledTemplate<T>(markup: string, setup: (root: Element, values: T) => void, policy?: htmlPolicy): (values: T) => Element;
/** Experimental: runtime target of the `hydro-js-integrations` compiler. Use `html` or `h()` in app code. */
declare function bindCompiledValue(node: Element | Text, value: unknown, attribute?: string): void;
type FragmentCase = {
    children: ReturnType<typeof h>[];
};
/**
 * Hyperscript and classic JSX factory: `h("button", { onclick: save }, "Save")`.
 * Children are text or nodes, not HTML. `{{key}}` in text is still a binding.
 *
 * - Event props are the lowercase DOM properties (`onclick`, `oninput`), not
 *   `onClick`. For custom events use `html` or `addEventListener`.
 * - `null` and `false` children print as text. Use `condition ? node : ""`.
 */
declare function h(name: string | ((...args: any[]) => ReturnType<typeof h>) | FragmentCase, props: Record<keyof any, any> | null, ...children: Array<any>): ReturnType<typeof html>;
/**
 * Wires `{{ key }}` markers in existing DOM to `hydro.key`. Listeners are looked
 * up by attribute value: `onclick="save"` uses `{ save: () => {} }`.
 */
declare function setReactivity(DOM: ReturnType<typeof html>, eventFunctions?: eventFunctions | Record<string, eventType>): void;
type attributeBinding = {
    readonly attribute: string | undefined;
    readonly source: hydroObject | undefined;
};
/** Returns a read-only snapshot of the attribute bindings on one element. */
declare function getAttributeBindings(element: Element): readonly attributeBinding[];
declare function compare(elem: Element | DocumentFragment, where: Element | DocumentFragment | Text, onlyTextChildren?: boolean, reuse?: boolean): boolean;
/**
 * Mounts a node and returns its unmount function.
 *
 * - `where` (selector or node) is replaced, not filled. Without `where`, the node
 *   is appended to `<body>`. To fill a container, append a placeholder to it and
 *   render over that.
 * - Rendering is scheduled by default. Pass `false` as the third argument to
 *   mount synchronously, or call `setGlobalSchedule(false)`.
 * - The unmount function follows signal-driven root replacements, including
 *   fragment children. Call it even after native removal to release bindings,
 *   listeners, and cleanup hooks.
 *
 * @example
 * const unmount = render(html`<main id="app">${count}</main>`, "#app");
 */
declare function render(elem: ReturnType<typeof html> | reactiveObject<any>, where?: ReturnType<typeof html> | string, shouldSchedule?: boolean): ChildNode["remove"];
/** Releases a detached tree that will never be mounted. For mounted trees, call the function `render()` returned. */
declare function discardRenderCandidate(elem: ReturnType<typeof html>): void;
declare function trackRoots(nodes: ChildNode[]): renderTargets;
/** Runs the cleanup of every server render of this module instance. Call it after serializing. */
declare function disposeServerRenders(): void;
/**
 * Dispatches a bubbling `CustomEvent` from `who` with `data` as `event.detail`.
 * Listen with `html`: `<div onsave=${(event) => event.detail}>`.
 */
declare function emit(eventName: string, data: any, who: EventTarget, options?: object): void;
/** Calls `fn(...args)` after `render()` inserts `elem`. Register it before rendering. */
declare function onRender(fn: Function, elem: ReturnType<typeof html>, ...args: Array<any>): void;
/**
 * Calls `fn(...args)` when Hydro removes `elem` or discards it unmounted.
 *
 * @example
 * onCleanup(unset, element, signal);
 */
declare function onCleanup(fn: Function, elem: ReturnType<typeof html>, ...args: Array<any>): void;
/**
 * Runs `setup(element)` once the element is in the browser DOM. The returned
 * function runs on unmount. Register it before rendering. It does not run on the
 * server, which includes jsdom and happy-dom, so test it in a real browser.
 *
 * @example
 * onMount((input) => {
 *   input.focus();
 *   return effect(() => console.log(getValue(query)));
 * }, input);
 */
declare function onMount<ElementType extends Element>(setup: (element: ElementType) => void | (() => void), element: ElementType): void;
/** Calls `fn(parent)` after Hydro inserts, replaces, or removes a node below `root`. Returns a stop function. */
declare function onTreeChange(fn: treeChangeHandler, root: Node): () => void;
/** Calls `fn(name)` after Hydro writes an attribute of exactly `element`. Returns a stop function. */
declare function onAttributeChange(fn: attributeChangeHandler, element: Element): () => void;
declare function notifyTreeChange(parent: Node, errors?: unknown[]): void;
/**
 * Renders a live list into `root`. Prefer the keyed form: a row is kept while
 * its key and item reference are unchanged.
 *
 * - Write a new array (`list((items) => [...items, item])`) and a new object for
 *   a changed item. Mutating in place does not update a keyed list.
 * - `data` is a signal, a nested path (`state.items`), or a `computed()` array,
 *   for example a filtered list. Do not pass a plain array or `getValue(data)`.
 * - Return one fresh element per item, built from `item`.
 * - `html` parses item strings as markup. Use `h()` for untrusted text.
 * - Without `{ key }`, rows are positional and unmounting `root` also unsets
 *   `data`.
 *
 * @example
 * const list = html<HTMLUListElement>`<ul></ul>`;
 * view(list, todos, (todo) => h("li", null, todo.text), { key: (todo) => todo.id });
 * render(list, "#todos");
 */
declare function view<Item>(root: string | Element, data: ReadableSignal<Item[]>, renderFunction: (value: Item) => Node, options: {
    key: (value: Item) => PropertyKey;
}): void;
declare function view(root: string | Element, data: reactiveObject<Array<any>>, renderFunction: (value: any, index: number) => Node): void;
declare const $: <T extends string>(query: T) => QueryResult<T>;
declare const $$: <T extends string>(query: T) => Array<NonNullable<QueryResult<T>>> | [];
type Split<S extends string, D extends string> = S extends `${infer T}${D}${infer U}` ? [T, ...Split<U, D>] : [S];
type TakeLast<V> = V extends [] ? never : V extends [string] ? V[0] : V extends [string, ...infer R] ? TakeLast<R> : never;
type TrimLeft<V extends string> = V extends ` ${infer R}` ? TrimLeft<R> : V;
type TrimRight<V extends string> = V extends `${infer R} ` ? TrimRight<R> : V;
type Trim<V extends string> = TrimLeft<TrimRight<V>>;
type StripModifier<V extends string, M extends string> = V extends `${infer L}${M}${infer A}` ? L : V;
type StripModifiers<V extends string> = StripModifier<StripModifier<StripModifier<StripModifier<V, ".">, "#">, "[">, ":">;
type TakeLastAfterToken<V extends string, T extends string> = StripModifiers<TakeLast<Split<Trim<V>, T>>>;
type GetLastElementName<V extends string> = TakeLastAfterToken<TakeLastAfterToken<V, " ">, ">">;
type GetEachElementName<V, L extends string[] = []> = V extends [] ? L : V extends [string] ? [...L, GetLastElementName<V[0]>] : V extends [string, ...infer R] ? GetEachElementName<R, [...L, GetLastElementName<V[0]>]> : [];
type GetElementNames<V extends string> = GetEachElementName<Split<V, ",">>;
type ElementByName<V extends string> = V extends keyof HTMLElementTagNameMap ? HTMLElementTagNameMap[V] : V extends keyof SVGElementTagNameMap ? SVGElementTagNameMap[V] : Element;
type MatchEachElement<V, L extends Element | null = null> = V extends [] ? L : V extends [string] ? L | ElementByName<V[0]> : V extends [string, ...infer R] ? MatchEachElement<R, L | ElementByName<V[0]>> : L;
type QueryResult<T extends string> = MatchEachElement<GetElementNames<T>>;
declare function adoptNode(from: Element | Text, to: Element | Text): void;
declare function releaseAdopted(roots: renderTargets, fragment: DocumentFragment | undefined, remove: boolean): void;
declare function activateAdopted(roots: renderTargets, fragment?: DocumentFragment, releaseIsland?: () => void): () => void;
declare const internals: {
    compare: typeof compare;
    allNodeChanges: WeakMap<Element | Text, nodeChanges>;
    hydroToReactive: WeakMap<hydroObject, any>;
    hydration: {
        canWriteReactiveValue: typeof canWriteReactiveValue;
        bindings(node: Element | Text): nodeChange[];
        canAdopt(node: Element | Text): boolean;
        hasOwnership(node: Element | Text): boolean;
        adoptNode: typeof adoptNode;
        trackRoots: typeof trackRoots;
        activateAdopted: typeof activateAdopted;
        releaseAdopted: typeof releaseAdopted;
        notifyTreeChange: typeof notifyTreeChange;
    };
    readonly boolAttrList: string[];
};
export { render, discardRenderCandidate, html, createHTMLTag, createCompiledTemplate, bindCompiledValue, h, hydro, setGlobalSchedule, setReuseElements, setInsertDiffing, setShouldSetReactivity, setIgnoreIsConnected, setTrackNativeEvents, reactive, unset, setAsyncUpdate, unobserve, observe, ternary, keyedClass, emit, watchEffect, internals, getValue, getAttributeBindings, onRender, onCleanup, onMount, onAttributeChange, onTreeChange, disposeServerRenders, setReactivity, $, $$, view, isServerSide, };
