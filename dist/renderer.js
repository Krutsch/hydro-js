import { attempt, combineErrors, getValue as readValue, isPromise, readRendererSignal, rendererSignalKey, subscribeRendererSignal, } from "./reactivity.js";
export { reactive, unset } from "./reactivity.js";
export const getValue = readValue;
const bindingKind = Symbol("renderer binding");
const blockKind = Symbol("renderer block");
function reportErrors(errors, message) {
    if (errors.length)
        throw combineErrors(errors, message);
}
function textValue(value) {
    if (value == null)
        return "";
    if (typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean") {
        return String(value);
    }
    throw new TypeError("A renderer text binding must produce text, a number, a boolean, or an empty value");
}
export function createRenderer(host) {
    const owner = {};
    const ownership = new WeakMap();
    let currentScope;
    function bind(source, project) {
        const key = rendererSignalKey(source);
        return {
            [bindingKind]: {
                owner,
                key,
                read() {
                    const value = readRendererSignal(key);
                    const next = project ? project(value) : value;
                    if (isPromise(next)) {
                        throw new TypeError("Renderer bindings require synchronous values");
                    }
                    return next;
                },
            },
        };
    }
    function bindingSource(value) {
        if (value === null || typeof value !== "object" || !(bindingKind in value))
            return;
        const source = value[bindingKind];
        if (source.owner !== owner) {
            throw new TypeError("Renderer binding belongs to another renderer");
        }
        return source;
    }
    function block(source, build) {
        return {
            [blockKind]: {
                owner,
                key: rendererSignalKey(source),
                build: (value) => build(value),
            },
        };
    }
    function flush(queue) {
        const pending = queue.pending;
        queue.pending = new Set();
        queue.scheduled = false;
        const errors = [];
        for (const update of pending) {
            queue.updating = true;
            attempt(errors, update);
            queue.updating = false;
            if (queue.unmount) {
                release(queue.unmount, errors);
                queue.unmount = undefined;
                break;
            }
        }
        reportErrors(errors, "Renderer updates failed");
    }
    function watch(scope, key, update) {
        const { queue } = scope;
        const run = () => {
            if (scope.active)
                update();
        };
        const unsubscribe = subscribeRendererSignal(key, () => {
            if (!scope.active)
                return;
            queue.pending.add(run);
            if (queue.scheduled)
                return;
            queue.scheduled = true;
            queueMicrotask(() => flush(queue));
        });
        scope.stops.push(() => {
            unsubscribe();
            queue.pending.delete(run);
        });
    }
    function ownNode(scope, node) {
        if (ownership.has(node)) {
            throw new TypeError("Host must create a fresh node");
        }
        const entry = { scope, node, parent: null, claimed: false };
        ownership.set(node, entry);
        scope.nodes.push(entry);
        return entry;
    }
    function insert(parent, children, before) {
        for (const child of children) {
            host.insert(parent, child.node, before);
            child.parent = parent;
        }
    }
    function collect(scope, child, children) {
        if (child == null || typeof child === "boolean")
            return;
        if (typeof child === "string" || typeof child === "number") {
            children.push(ownNode(scope, host.createText(String(child))));
            return;
        }
        const entry = ownership.get(child);
        if (entry) {
            if (entry.scope !== scope || entry.claimed) {
                throw new TypeError("A renderer node can only appear once in the build that created it");
            }
            entry.claimed = true;
            children.push(entry);
            return;
        }
        if (Array.isArray(child)) {
            for (const nested of child)
                collect(scope, nested, children);
            return;
        }
        if (blockKind in child) {
            const source = child[blockKind];
            if (source.owner !== owner) {
                throw new TypeError("Renderer block belongs to another renderer");
            }
            collectBlock(scope, source, children);
            return;
        }
        const source = bindingSource(child);
        if (!source)
            throw new TypeError("Invalid child for this renderer");
        let previous = textValue(source.read());
        const text = host.createText(previous);
        children.push(ownNode(scope, text));
        watch(scope, source.key, () => {
            const next = textValue(source.read());
            if (next === previous)
                return;
            host.setText(text, next);
            previous = next;
        });
    }
    function collectBlock(scope, source, children) {
        let value = readRendererSignal(source.key);
        const anchor = ownNode(scope, host.createAnchor());
        let branch = createScope(scope.queue, scope);
        watch(scope, source.key, () => {
            const next = readRendererSignal(source.key);
            const parent = anchor.parent;
            if (parent === null || Object.is(value, next))
                return;
            const candidate = createScope(scope.queue, scope);
            try {
                insert(parent, prepare(candidate, () => source.build(next)), anchor.node);
            }
            catch (error) {
                abort(candidate, error);
            }
            const previous = branch;
            branch = candidate;
            value = next;
            const errors = [];
            release(previous, errors);
            reportErrors(errors, "Renderer branch cleanup failed");
        });
        for (const child of prepare(branch, () => source.build(value))) {
            children.push(child);
        }
        children.push(anchor);
    }
    function h(tag, props, ...children) {
        const scope = currentScope;
        if (!scope)
            throw new Error("Renderer h() must be called inside a build");
        const node = host.createElement(tag);
        ownNode(scope, node);
        for (const [name, value] of Object.entries(props ?? {})) {
            const source = bindingSource(value);
            let previous;
            const patch = (next) => {
                if (Object.is(previous, next))
                    return;
                host.patchProp(node, name, previous, next);
                previous = next;
            };
            scope.props.push(() => patch(undefined));
            patch(source ? source.read() : value);
            if (source)
                watch(scope, source.key, () => patch(source.read()));
        }
        const childNodes = [];
        for (const child of children)
            collect(scope, child, childNodes);
        insert(node, childNodes, null);
        return node;
    }
    function createScope(queue, parent) {
        const scope = {
            queue,
            parent,
            active: true,
            nodes: [],
            stops: [],
            props: [],
        };
        if (parent)
            (parent.branches ??= new Set()).add(scope);
        return scope;
    }
    function prepare(scope, build) {
        const previous = currentScope;
        currentScope = scope;
        try {
            const children = [];
            collect(scope, build(), children);
            return children;
        }
        finally {
            currentScope = previous;
        }
    }
    function release(scope, errors) {
        const { queue } = scope;
        // A host callback can request unmount during branch or mount cleanup.
        if (queue.releasing) {
            queue.releasing.add(scope);
            return;
        }
        queue.releasing = new Set([scope]);
        try {
            for (const current of queue.releasing)
                releaseScope(current, errors);
        }
        finally {
            queue.releasing = undefined;
        }
    }
    function releaseScope(scope, errors) {
        const retired = [scope];
        for (let index = 0; index < retired.length; index++) {
            const current = retired[index];
            current.active = false;
            for (const branch of current.branches ?? [])
                retired.push(branch);
        }
        for (const current of retired) {
            for (const stop of current.stops)
                attempt(errors, stop);
            current.stops.length = 0;
        }
        for (let index = retired.length - 1; index >= 0; index--) {
            const current = retired[index];
            for (const prop of current.props)
                attempt(errors, prop);
            current.props.length = 0;
        }
        const entries = new Map();
        const childCounts = new Map();
        for (let index = retired.length - 1; index >= 0; index--) {
            const { nodes } = retired[index];
            for (let nodeIndex = nodes.length - 1; nodeIndex >= 0; nodeIndex--) {
                const entry = nodes[nodeIndex];
                entries.set(entry.node, entry);
                if (entry.parent !== null)
                    childCounts.set(entry.parent, (childCounts.get(entry.parent) ?? 0) + 1);
            }
        }
        const ready = [...entries.values()].filter((entry) => !childCounts.has(entry.node));
        for (let index = 0; index < ready.length; index++) {
            const entry = ready[index];
            const { node, parent } = entry;
            if (parent !== null) {
                try {
                    host.remove(parent, node);
                }
                catch (error) {
                    errors.push(error);
                    continue;
                }
                entry.parent = null;
            }
            ownership.delete(node);
            if (host.disposeNode)
                attempt(errors, () => host.disposeNode(node));
            if (parent !== null) {
                const remaining = childCounts.get(parent) - 1;
                childCounts.set(parent, remaining);
                const parentEntry = entries.get(parent);
                if (remaining === 0 && parentEntry)
                    ready.push(parentEntry);
            }
        }
        for (let index = retired.length - 1; index >= 0; index--) {
            const current = retired[index];
            // Keep failed removals and their still-attached ancestors for a retry.
            current.nodes = current.nodes.filter((entry) => ownership.get(entry.node) === entry);
            if (current.nodes.length === 0 && (current.branches?.size ?? 0) === 0) {
                current.parent?.branches?.delete(current);
            }
        }
    }
    function abort(scope, cause) {
        const errors = [cause];
        release(scope, errors);
        throw combineErrors(errors, "Renderer build and cleanup failed");
    }
    function mount(root, build) {
        if (ownership.has(root)) {
            throw new TypeError("Renderer mount() requires a caller-owned root");
        }
        const scope = createScope({ pending: new Set(), scheduled: false });
        try {
            insert(root, prepare(scope, build), null);
        }
        catch (error) {
            abort(scope, error);
        }
        return () => {
            // A build or host patch may request unmount before its nodes are recorded.
            if (scope.queue.updating) {
                scope.queue.unmount = scope;
                return;
            }
            const errors = [];
            release(scope, errors);
            reportErrors(errors, "Renderer cleanup failed");
        };
    }
    return { h, bind, block, mount };
}
