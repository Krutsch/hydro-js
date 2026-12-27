import { type ReadableSignal } from "./reactivity.js";
export { reactive, unset } from "./reactivity.js";
export type { ReactiveSignal, ReadableSignal, ReadonlySignal, } from "./reactivity.js";
export declare const getValue: <Value>(source: ReadableSignal<Value>) => Value | undefined;
export interface RendererHost<Root extends object, Element extends object, Text extends object, Anchor extends object> {
    createElement(tag: string): Element;
    createText(value: string): Text;
    createAnchor(): Anchor;
    insert(parent: Root | Element, node: Element | Text | Anchor, before: Element | Text | Anchor | null): void;
    remove(parent: Root | Element, node: Element | Text | Anchor): void;
    setText(node: Text, value: string): void;
    patchProp(node: Element, name: string, previous: unknown, next: unknown): void;
    disposeNode?(node: Element | Text | Anchor): void;
}
declare const bindingKind: unique symbol;
declare const blockKind: unique symbol;
type Dispose = () => void;
type TextValue = string | number | boolean | null | undefined;
type BindingSource<Value> = {
    owner: object;
    key: PropertyKey;
    read: () => Value;
};
export type RendererBinding<Value> = {
    readonly [bindingKind]: BindingSource<Value>;
};
type BlockSource<Element extends object> = {
    owner: object;
    key: PropertyKey;
    build: (value: unknown) => RendererChild<Element>;
};
export type RendererBlock<Element extends object> = {
    readonly [blockKind]: BlockSource<Element>;
};
export type RendererChild<Element extends object> = Element | TextValue | RendererBinding<TextValue> | RendererBlock<Element> | readonly RendererChild<Element>[];
export declare function createRenderer<Root extends object, Element extends object, Text extends object, Anchor extends object>(host: RendererHost<Root, Element, Text, Anchor>): {
    h: (tag: string, props?: Readonly<Record<string, unknown>> | null, ...children: RendererChild<Element>[]) => Element;
    bind: {
        <Source>(source: ReadableSignal<Source>, project?: undefined): RendererBinding<Source | undefined>;
        <Source, Value>(source: ReadableSignal<Source>, project: (value: Source | undefined) => Value): RendererBinding<Value>;
    };
    block: <Value>(source: ReadableSignal<Value>, build: (value: Value | undefined) => RendererChild<Element>) => RendererBlock<Element>;
    mount: (root: Root, build: () => RendererChild<Element>) => Dispose;
};
