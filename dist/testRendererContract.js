import { createRenderer, reactive, unset, } from "./renderer.js";
export function verifyHostOrdering(host, root, children) {
    const existing = [...children()];
    const first = host.createText("first");
    const second = host.createText("second");
    const anchor = host.createAnchor();
    const detached = host.createAnchor();
    function checkOrder(step, ...added) {
        const expected = [...existing, ...added];
        const actual = children();
        if (actual.length !== expected.length ||
            actual.some((node, index) => node !== expected[index])) {
            throw new Error(`Host did not preserve node identity and order: ${step}`);
        }
    }
    try {
        host.insert(root, first, null);
        host.insert(root, anchor, null);
        host.insert(root, second, anchor);
        checkOrder("insert before anchor", first, second, anchor);
        host.insert(root, second, first);
        checkOrder("move an existing node", second, first, anchor);
        let rejected = false;
        try {
            host.insert(root, first, detached);
        }
        catch {
            rejected = true;
        }
        if (!rejected)
            throw new Error("Host accepted a detached anchor");
        checkOrder("reject a detached anchor", second, first, anchor);
        host.remove(root, first);
        checkOrder("remove without disturbing siblings", second, anchor);
    }
    finally {
        for (const node of [first, second, anchor, detached]) {
            if (children().includes(node))
                host.remove(root, node);
            host.disposeNode?.(node);
        }
    }
}
export async function verifyBindingLifetime({ host, root, tag, props, children, text, handler, press, }) {
    const existing = [...children(root)];
    const { h, bind, mount } = createRenderer(host);
    const count = reactive(0);
    const calls = [];
    const original = () => calls.push("original");
    const replacement = () => calls.push("replacement");
    let element;
    let stop;
    try {
        stop = mount(root, () => (element = h(tag, {
            ...props,
            onPress: bind(count, (value) => (value ? replacement : original)),
        }, bind(count))));
        const [label] = children(element);
        if (text(label) !== "0" || handler(element) !== original) {
            throw new Error("Host did not install initial bindings");
        }
        press(element);
        count(1);
        count(2);
        await Promise.resolve();
        if (children(root).at(-1) !== element ||
            children(element)[0] !== label ||
            text(label) !== "2" ||
            handler(element) !== replacement) {
            throw new Error("Host did not update bindings in place");
        }
        press(element);
        count(0);
        stop();
        stop();
        await Promise.resolve();
        press(element);
        if (calls.join(",") !== "original,replacement") {
            throw new Error(`Host dispatched incorrect handlers: ${calls.join(", ")}`);
        }
        if (text(label) !== "2" || handler(element) !== undefined) {
            throw new Error("Host did not release a retired binding");
        }
        const remaining = children(root);
        if (remaining.length !== existing.length ||
            remaining.some((node, index) => node !== existing[index])) {
            throw new Error("Unmount did not preserve the caller's root contents");
        }
    }
    finally {
        try {
            stop?.();
        }
        finally {
            unset(count);
        }
    }
}
