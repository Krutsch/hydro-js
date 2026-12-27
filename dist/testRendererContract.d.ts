import { type RendererHost } from "./renderer.js";
export declare function verifyHostOrdering<Root extends object, Element extends object, Text extends object, Anchor extends object>(host: RendererHost<Root, Element, Text, Anchor>, root: Root, children: () => readonly (Element | Text | Anchor)[]): void;
export declare function verifyBindingLifetime<Root extends object, Element extends object, Text extends object, Anchor extends object>({ host, root, tag, props, children, text, handler, press, }: {
    host: RendererHost<Root, Element, Text, Anchor>;
    root: Root;
    tag: string;
    props?: Record<string, unknown>;
    children: (parent: Root | Element) => readonly (Element | Text | Anchor)[];
    text: (node: Element | Text | Anchor) => string | undefined;
    handler: (element: Element) => unknown;
    press: (element: Element) => void;
}): Promise<void>;
