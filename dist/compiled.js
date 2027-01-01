import { attempt, combineErrors, getValue, observe, reactive, reactiveSymbol, unset, } from "./reactivity.js";
const bindings = new WeakMap();
let current;
function release(cleanup, errors) {
    for (const stop of cleanup)
        attempt(errors, stop);
}
/** Release the bindings of a detached compact template. Lists do this automatically. */
export function disposeCompiled(root) {
    const cleanup = bindings.get(root);
    if (cleanup) {
        bindings.delete(root);
        const errors = [];
        release(cleanup, errors);
        if (errors.length)
            throw combineErrors(errors, "Compiled cleanup failed");
    }
}
/** Compiler target for trusted static HTML with scalar text and native events. */
export function createCompiledTemplate(markup, setup) {
    let template;
    return (values) => {
        if (!template) {
            const parser = document.createElement("template");
            parser.innerHTML = markup;
            const first = parser.content.firstChild;
            if (!(first instanceof Element) || first.nextSibling)
                throw new TypeError("Expected one compiled element");
            template = first;
        }
        const node = template.cloneNode(true);
        const previous = current;
        const cleanup = [];
        current = cleanup;
        try {
            setup(node, values);
            bindings.set(node, cleanup);
            return node;
        }
        catch (error) {
            const errors = [error];
            release(cleanup, errors);
            throw combineErrors(errors, "Compiled setup failed");
        }
        finally {
            current = previous;
        }
    };
}
function writeText(node, value) {
    if (typeof value === "function" ||
        (value !== null && typeof value === "object"))
        throw new TypeError("Expected primitive text");
    node.nodeValue = String(value);
}
/** Compiler target. Signal text is observed synchronously, without parsing HTML. */
export function bindCompiledValue(node, value, attribute) {
    if (!current)
        throw new Error("Expected compiled template setup");
    if (attribute !== undefined) {
        if (!/^on[a-z]+$/.test(attribute) ||
            !(attribute in node) ||
            (value != null &&
                (typeof value !== "function" || reactiveSymbol in value)) ||
            !Reflect.set(node, attribute, value))
            throw new TypeError(`Invalid compiled event: ${attribute}`);
        if (value != null)
            current.push(() => {
                if (!Reflect.set(node, attribute, null))
                    throw new TypeError(`Cannot clear ${attribute}`);
            });
    }
    else if (typeof value === "function" && reactiveSymbol in value) {
        const signal = value;
        writeText(node, getValue(signal));
        current.push(observe(signal, (next) => writeText(node, next)));
    }
    else
        writeText(node, value);
}
/**
 * Own an empty container and its compact compiled rows. Append flat records
 * with unique, stable keys. Change non-key fields via `at(index)`.
 * A single optional selection signal toggles a class on the matching root.
 * Call `dispose()` before abandoning the container. It does not own selection.
 */
export function keyedList(root, options) {
    if (root.hasChildNodes())
        throw new Error("Expected an empty list");
    const order = [];
    const entries = new Map();
    const { selection } = options;
    if (selection && (!selection.className || /\s/.test(selection.className)))
        throw new TypeError("Expected a class token");
    const stop = selection &&
        observe(selection.value, (key, previous) => {
            if (previous != null)
                entries.get(previous)?.node.classList.remove(selection.className);
            if (key != null)
                entries.get(key)?.node.classList.add(selection.className);
        });
    // Stable slots keep field subscriptions attached when display order changes.
    const store = reactive({});
    let slot = 0;
    let closed = false;
    let changing = false;
    function check() {
        if (closed)
            throw new Error("List disposed");
        if (changing)
            throw new Error("Reentrant list mutation");
    }
    function entry(index) {
        check();
        if (!Number.isInteger(index) || !order[index])
            throw new RangeError("Unknown index");
        return order[index];
    }
    function discard({ row, node }, errors) {
        attempt(errors, disposeCompiled, node);
        attempt(errors, unset, row);
    }
    function reset(errors) {
        root.replaceChildren();
        for (const item of order)
            discard(item, errors);
        order.length = 0;
        entries.clear();
    }
    function change(run) {
        check();
        changing = true;
        const errors = [];
        try {
            run(errors);
        }
        finally {
            changing = false;
        }
        if (errors.length)
            throw combineErrors(errors, "List cleanup failed");
    }
    return {
        get length() {
            return order.length;
        },
        at(index) {
            return entry(index).row;
        },
        append(items) {
            change((errors) => {
                const fragment = document.createDocumentFragment();
                const added = [];
                const selected = selection && getValue(selection.value);
                try {
                    for (const item of items) {
                        const key = options.key(item);
                        if (entries.has(key))
                            throw new Error("Expected unique keys");
                        if (Object.getPrototypeOf(item) !== Object.prototype)
                            throw new TypeError("Expected a plain record");
                        const row = store[slot++];
                        row({ ...item });
                        let node;
                        try {
                            node = options.render(row, key);
                            if (!(node instanceof Element) ||
                                !bindings.has(node) ||
                                node.parentNode)
                                throw new TypeError("Expected a fresh compact template");
                        }
                        catch (error) {
                            attempt(errors, unset, row);
                            throw error;
                        }
                        const record = { node, row };
                        entries.set(key, record);
                        added.push(key);
                        order.push(record);
                        if (selection && key === selected)
                            node.classList.add(selection.className);
                        fragment.appendChild(node);
                    }
                    root.appendChild(fragment);
                }
                catch (error) {
                    errors.unshift(error);
                    for (const key of added)
                        entries.delete(key);
                    for (const record of order.splice(order.length - added.length))
                        discard(record, errors);
                }
            });
        },
        swap(a, b) {
            const first = entry(a);
            const last = entry(b);
            if (a === b)
                return;
            change(() => {
                const left = a < b ? first.node : last.node;
                const right = a < b ? last.node : first.node;
                const after = right.nextSibling;
                const move = root.moveBefore ?? root.insertBefore;
                move.call(root, right, left);
                if (Math.abs(a - b) > 1)
                    move.call(root, left, after);
                [order[a], order[b]] = [last, first];
            });
        },
        remove(key) {
            change((errors) => {
                const item = entries.get(key);
                if (!item)
                    throw new RangeError("Unknown key");
                entries.delete(key);
                order.splice(order.indexOf(item), 1);
                item.node.remove();
                discard(item, errors);
            });
        },
        clear() {
            change(reset);
        },
        dispose() {
            if (closed)
                return;
            change((errors) => {
                closed = true;
                stop?.();
                reset(errors);
                unset(store);
            });
        },
    };
}
