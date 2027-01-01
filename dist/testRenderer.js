import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { createRenderer, getValue, reactive, unset, } from "./renderer.js";
import { verifyHostOrdering } from "./testRendererContract.js";
import { batch, computed, effect } from "./composition.js";
function fixture() {
    const root = { type: "root", children: [] };
    const disposed = new Set();
    const textWrites = [];
    const propWrites = [];
    const host = {
        createElement: (tag) => ({
            type: "element",
            tag,
            children: [],
            props: new Map(),
        }),
        createText: (value) => ({ type: "text", value }),
        createAnchor: () => ({ type: "anchor" }),
        insert(parent, node, before) {
            if (before !== null)
                assert.equal(before.parent, parent);
            if (node === before)
                return;
            if (node.parent)
                host.remove(node.parent, node);
            const index = before === null
                ? parent.children.length
                : parent.children.indexOf(before);
            assert.notEqual(index, -1);
            parent.children.splice(index, 0, node);
            node.parent = parent;
        },
        remove(parent, node) {
            assert.equal(node.parent, parent);
            parent.children.splice(parent.children.indexOf(node), 1);
            delete node.parent;
        },
        setText(node, value) {
            assert(!disposed.has(node));
            textWrites.push(value);
            node.value = value;
        },
        patchProp(node, name, previous, next) {
            assert(!disposed.has(node));
            assert.equal(node.props.get(name), previous);
            propWrites.push([name, previous, next]);
            if (next === undefined)
                node.props.delete(name);
            else
                node.props.set(name, next);
        },
        disposeNode(node) {
            assert(!node.parent && !disposed.has(node));
            if (node.type === "element") {
                assert.equal(node.children.length, 0);
                assert.equal(node.props.size, 0);
            }
            disposed.add(node);
        },
    };
    return {
        root,
        host,
        ui: createRenderer(host),
        disposed,
        textWrites,
        propWrites,
    };
}
test("shares read-only composition with a DOM-free renderer", async () => {
    const { root, ui } = fixture();
    const count = reactive(0);
    const doubled = computed(() => getValue(count) * 2);
    const values = [];
    const stop = effect(() => {
        values.push(getValue(doubled));
    });
    const unmount = ui.mount(root, () => ui.bind(doubled));
    try {
        batch(() => {
            count(1);
            count(2);
        });
        assert.deepEqual(values, [0, 4]);
        await Promise.resolve();
        const text = root.children[0];
        assert(text.type === "text");
        assert.equal(text.value, "4");
        doubled.dispose();
        await Promise.resolve();
        assert.equal(text.value, "");
    }
    finally {
        unmount();
        stop();
        doubled.dispose();
        unset(count);
    }
});
test("tracks reads in a fresh runtime first used through batch", () => {
    const module = (path) => JSON.stringify(new URL(path, import.meta.url).href);
    execFileSync(process.execPath, [
        "--input-type=module",
        "--eval",
        `
      import assert from "node:assert/strict";
      import { getValue, reactive } from ${module("./renderer.js")};
      import { batch, computed, effect } from ${module("./composition.js")};
      const count = reactive(0);
      batch(() => count(1));
      const doubled = computed(() => getValue(count) * 2);
      const values = [];
      effect(() => { values.push(getValue(doubled)); });
      count(2);
      assert.deepEqual(values, [2, 4]);
    `,
    ], { stdio: "pipe" });
});
test("object host preserves identity and order when moving nodes", () => {
    const { root, host } = fixture();
    const existing = host.createText("existing");
    host.insert(root, existing, null);
    verifyHostOrdering(host, root, () => root.children);
    assert.deepEqual(root.children, [existing]);
});
test("mounts without a DOM and keeps node identity across coalesced updates", async () => {
    assert.equal("window" in globalThis, false);
    assert.equal("document" in globalThis, false);
    const primary = fixture();
    const secondary = fixture();
    const existing = primary.host.createText("existing");
    primary.host.insert(primary.root, existing, null);
    const count = reactive(0);
    const initialHandler = () => count(2);
    const laterHandler = () => count(4);
    const payload = { raw: true };
    const stopPrimary = primary.ui.mount(primary.root, () => primary.ui.h("item", {
        onActivate: primary.ui.bind(count, (value) => value === undefined
            ? undefined
            : value
                ? laterHandler
                : initialHandler),
        payload,
    }, [
        "value:",
        null,
        false,
        primary.ui.bind(count, (value) => value?.toFixed(0)),
    ]));
    const stopSecondary = secondary.ui.mount(secondary.root, () => secondary.ui.bind(count));
    const node = primary.root.children[1];
    assert(node.type === "element");
    const text = node.children[1];
    assert(text.type === "text");
    assert.deepEqual(primary.root.children, [existing, node]);
    assert.equal(text.value, "0");
    assert.equal(node.props.get("payload"), payload);
    assert.equal(node.props.get("onActivate"), initialHandler);
    count(1);
    initialHandler();
    assert.equal(text.value, "0");
    await Promise.resolve();
    assert.equal(primary.root.children[1], node);
    assert.equal(node.children[1], text);
    assert.equal(text.value, "2");
    assert.deepEqual(primary.textWrites, ["2"]);
    assert.deepEqual(primary.propWrites.at(-1), [
        "onActivate",
        initialHandler,
        laterHandler,
    ]);
    unset(count);
    await Promise.resolve();
    assert.equal(text.value, "");
    assert(!node.props.has("onActivate"));
    count(3);
    await Promise.resolve();
    assert.equal(text.value, "3");
    laterHandler();
    stopPrimary();
    stopPrimary();
    await Promise.resolve();
    assert.deepEqual(primary.root.children, [existing]);
    assert.deepEqual(primary.textWrites, ["2", "", "3"]);
    assert.equal(primary.disposed.size, 3);
    assert.deepEqual([...node.props], []);
    assert.equal(getValue(count), 4);
    assert.deepEqual(secondary.textWrites, ["2", "", "3", "4"]);
    stopSecondary();
    unset(count);
});
test("rejects wrong ownership and releases failed builds", async () => {
    const primary = fixture();
    const secondary = fixture();
    const label = reactive("text");
    assert.throws(() => primary.ui.bind(Reflect.get(label, "nested")), /top-level Hydro signal/);
    assert.throws(() => primary.ui.h("detached"), /inside a build/);
    assert.throws(() => primary.ui.mount(primary.root, () => {
        const node = primary.ui.h("item", { name: primary.ui.bind(label) }, primary.ui.bind(label));
        label("queued");
        return [node, node];
    }), /only appear once/);
    assert.equal(primary.disposed.size, 2);
    assert.deepEqual(primary.root.children, []);
    await Promise.resolve();
    assert.deepEqual(primary.textWrites, []);
    assert.throws(() => primary.ui.mount(primary.root, () => secondary.ui.bind(label)), /another renderer/);
    assert.throws(() => primary.ui.mount(primary.root, () => secondary.ui.block(label, () => "x")), /another renderer/);
    assert.throws(() => primary.ui.mount(primary.root, () => primary.ui.h("item", {
        name: primary.ui.bind(label, (value) => Promise.resolve(value)),
    })), /synchronous/);
    const pending = reactive(new Promise(() => { }));
    assert.throws(
    // @ts-expect-error JavaScript callers can bind a Promise-valued signal.
    () => primary.ui.mount(primary.root, () => primary.ui.bind(pending)), /synchronous values/);
    assert.deepEqual(primary.root.children, []);
    unset(pending);
    const invalid = primary.ui.bind(label, () => ({}));
    assert.throws(
    // @ts-expect-error A JavaScript projection can return an invalid text child.
    () => primary.ui.mount(primary.root, () => invalid), /text binding/);
    const stop = secondary.ui.mount(secondary.root, () => secondary.ui.h("item"));
    const foreign = secondary.root.children[0];
    assert(foreign.type === "element");
    assert.throws(() => primary.ui.mount(primary.root, () => foreign), /Invalid child/);
    assert.deepEqual(secondary.root.children, [foreign]);
    stop();
    unset(label);
});
test("a host cannot reuse a live node as a new child or mount root", () => {
    const { root, host, disposed } = fixture();
    const ui = createRenderer(host);
    const stop = ui.mount(root, () => ui.h("existing"));
    const existing = root.children[0];
    assert(existing.type === "element");
    host.createElement = () => existing;
    try {
        assert.throws(() => ui.mount(root, () => ui.h("new")), /fresh node/);
        assert.throws(() => ui.mount(existing, () => "more"), /caller-owned/);
        assert.deepEqual(root.children, [existing]);
        assert(!disposed.has(existing));
    }
    finally {
        stop();
    }
});
test("unmount during a block build releases both branches before the next update", async () => {
    const { root, ui, disposed, textWrites } = fixture();
    const mode = reactive(false);
    const label = reactive("before");
    const stop = ui.mount(root, () => [
        ui.block(mode, (next) => {
            if (next)
                stop();
            return ui.h("item", null, ui.bind(label));
        }),
        ui.bind(label),
    ]);
    mode(true);
    label("after");
    await Promise.resolve();
    assert.deepEqual(root.children, []);
    assert.deepEqual(textWrites, []);
    assert.equal(disposed.size, 6);
    stop();
    unset(mode);
    unset(label);
});
test("updates nested blocks at stable anchors without disturbing other mounts", async () => {
    const { root, ui, disposed, textWrites } = fixture();
    const rows = reactive([]);
    const detail = reactive("detail");
    const stop = ui.mount(root, () => [
        ui.h("start"),
        ui.block(rows, (items) => items?.map((item) => ui.h("row", { item }, ui.block(detail, (value) => value)))),
        ui.h("end"),
    ]);
    const stopOther = ui.mount(root, () => ui.bind(detail));
    const [start, anchor, end, other] = root.children;
    assert(anchor.type === "anchor");
    rows(["first", "second"]);
    await Promise.resolve();
    const [, first, second] = root.children;
    assert(first.type === "element" && second.type === "element");
    assert.deepEqual(root.children, [start, first, second, anchor, end, other]);
    assert.equal(first.props.get("item"), "first");
    assert.equal(second.props.get("item"), "second");
    const [oldDetail, nestedAnchor] = first.children;
    detail("changed");
    await Promise.resolve();
    assert.deepEqual(first.children.map((node) => node.type === "text" ? node.value : node.type), ["changed", "anchor"]);
    assert.equal(first.children[1], nestedAnchor);
    assert(disposed.has(oldDetail));
    rows([]);
    detail("not for retired rows");
    await Promise.resolve();
    assert.deepEqual(root.children, [start, anchor, end, other]);
    assert(disposed.has(first) && disposed.has(second) && disposed.has(nestedAnchor));
    stop();
    detail("still live");
    await Promise.resolve();
    assert.deepEqual(root.children, [other]);
    assert.deepEqual(textWrites, [
        "changed",
        "not for retired rows",
        "still live",
    ]);
    stopOther();
    unset(rows);
    unset(detail);
});
test("rolls back a failed block and still drains unrelated bindings", ({ mock, }) => {
    const scheduled = [];
    mock.method(globalThis, "queueMicrotask", (callback) => scheduled.push(callback));
    const { root, host, ui, disposed } = fixture();
    const mode = reactive("initial");
    const status = reactive(0);
    const insert = host.insert;
    host.insert = (parent, node, before) => {
        if (node.type === "element" && node.tag === "reject") {
            throw new Error("insert failed");
        }
        insert(parent, node, before);
    };
    const stop = ui.mount(root, () => [
        ui.block(mode, (value) => {
            const item = ui.h(value ?? "empty", { status: ui.bind(status) }, ui.bind(status));
            if (value === "build")
                throw new Error("build failed");
            return value === "insert" ? [item, ui.h("reject")] : item;
        }),
        ui.bind(status),
    ]);
    const [original, anchor, independentText] = root.children;
    assert(independentText.type === "text");
    mode("build");
    status(1);
    assert.equal(scheduled.length, 1);
    assert.throws(scheduled.shift(), /build failed/);
    assert.deepEqual(root.children, [original, anchor, independentText]);
    assert.equal(independentText.value, "1");
    assert.equal(disposed.size, 2);
    mode("insert");
    assert.throws(scheduled.shift(), /insert failed/);
    assert.deepEqual(root.children, [original, anchor, independentText]);
    assert.equal(disposed.size, 5);
    mode("recovered");
    scheduled.shift()();
    const replacement = root.children[0];
    assert(replacement.type === "element" && replacement.tag === "recovered");
    assert.deepEqual(root.children, [replacement, anchor, independentText]);
    assert(disposed.has(original));
    stop();
    unset(mode);
    unset(status);
});
test("cleanup continues after a host disposer throws", () => {
    const { root, host, ui, disposed } = fixture();
    const disposeNode = host.disposeNode;
    host.disposeNode = (node) => {
        disposeNode(node);
        if (node.type === "element")
            throw new Error("dispose failed");
    };
    const visible = reactive(true);
    const stop = ui.mount(root, () => [
        ui.block(visible, () => ui.h("item", null, "text")),
        "outside",
    ]);
    assert.throws(stop, /dispose failed/);
    assert.doesNotThrow(stop);
    assert.deepEqual(root.children, []);
    assert.equal(disposed.size, 4);
    unset(visible);
});
test("retries removal without disposing an attached node", () => {
    const { root, host, ui, disposed } = fixture();
    const remove = host.remove;
    const stop = ui.mount(root, () => ui.h("item", null, "text"));
    const element = root.children[0];
    assert(element.type === "element");
    let rejectRemoval = true;
    host.remove = (parent, node) => {
        if (node === element && rejectRemoval) {
            rejectRemoval = false;
            throw new Error("remove failed");
        }
        remove(parent, node);
    };
    assert.throws(stop, /remove failed/);
    assert.deepEqual(root.children, [element]);
    assert(!disposed.has(element));
    assert.equal(element.children.length, 0);
    assert.doesNotThrow(stop);
    assert.deepEqual(root.children, []);
    assert(disposed.has(element));
});
test("releases eagerly constructed children before their parents", () => {
    const { root, ui, disposed } = fixture();
    const stop = ui.mount(root, () => ui.h("outer", null, ui.h("inner", null, ui.h("leaf"))));
    const outer = root.children[0];
    assert(outer.type === "element");
    const inner = outer.children[0];
    assert(inner.type === "element");
    const leaf = inner.children[0];
    stop();
    assert.deepEqual(root.children, []);
    assert(disposed.has(outer) && disposed.has(inner) && disposed.has(leaf));
});
test("unmount is idempotent when a host disposer calls it again", () => {
    const { root, host, ui, disposed } = fixture();
    const stop = ui.mount(root, () => ui.h("parent", null, ui.h("child")));
    const disposeNode = host.disposeNode;
    host.disposeNode = (node) => {
        disposeNode(node);
        stop();
    };
    stop();
    assert.deepEqual(root.children, []);
    assert.equal(disposed.size, 2);
});
test("honors unmount requested while retiring a block", ({ mock }) => {
    const scheduled = [];
    mock.method(globalThis, "queueMicrotask", (callback) => scheduled.push(callback));
    const { root, host, ui, disposed } = fixture();
    const mode = reactive("first");
    const stop = ui.mount(root, () => ui.h("parent", null, ui.block(mode, (value) => ui.h(value ?? "empty"))));
    const disposeNode = host.disposeNode;
    host.disposeNode = (node) => {
        disposeNode(node);
        if (node.type === "element" && node.tag === "first")
            stop();
    };
    try {
        mode("second");
        scheduled.shift()();
        assert.deepEqual(root.children, []);
        assert.equal(disposed.size, 4);
    }
    finally {
        stop();
        unset(mode);
    }
});
test("rolls back eagerly constructed trees after insertion fails", () => {
    const { root, host, ui, disposed } = fixture();
    const insert = host.insert;
    host.insert = (parent, node, before) => {
        if (node.type === "element" && node.tag === "reject")
            throw new Error("insert failed");
        insert(parent, node, before);
    };
    assert.throws(() => ui.mount(root, () => [
        ui.h("outer", null, ui.h("inner")),
        ui.h("reject"),
    ]), /insert failed/);
    assert.deepEqual(root.children, []);
    assert.equal(disposed.size, 3);
});
test("retries a failed child removal before disposing its parent", () => {
    const { root, host, ui, disposed } = fixture();
    const stop = ui.mount(root, () => ui.h("parent", null, ui.h("child")));
    const parent = root.children[0];
    assert(parent.type === "element");
    const child = parent.children[0];
    const remove = host.remove;
    let reject = true;
    host.remove = (owner, node) => {
        if (node === child && reject) {
            reject = false;
            throw new Error("child removal failed");
        }
        remove(owner, node);
    };
    assert.throws(stop, /child removal failed/);
    assert.deepEqual(root.children, [parent]);
    assert(!disposed.has(parent) && !disposed.has(child));
    stop();
    assert.deepEqual(root.children, []);
    assert(disposed.has(parent) && disposed.has(child));
});
