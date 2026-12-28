import { batch } from "./composition.js";
import { internals } from "./library.js";
export class HydrationMismatchError extends Error {
    path;
    constructor(path, reason) {
        super(`Hydration mismatch at ${path}: ${reason}`);
        this.path = path;
        this.name = "HydrationMismatchError";
    }
}
const activeIslands = new WeakMap();
const adoptedCandidates = new WeakSet();
const ownership = internals.hydration;
function retainIsland(container, unmount) {
    let owner = container;
    let release = unmount;
    const dispose = () => {
        if (!owner || !release)
            return;
        const root = owner, stop = release;
        owner = undefined;
        release = undefined;
        activeIslands.delete(root);
        stop();
    };
    activeIslands.set(container, dispose);
    return dispose;
}
function controlValue(node) {
    if (node.localName === "input" &&
        node.type === "checkbox") {
        return node.checked;
    }
    if (node.localName === "select" && node.multiple) {
        return Array.from(node.options)
            .filter((option) => option.selected)
            .map((option) => option.value);
    }
    return node.value;
}
function sameValue(first, second) {
    return Array.isArray(first) && Array.isArray(second)
        ? first.length === second.length &&
            first.every((value, index) => value === second[index])
        : first === second;
}
function edited(node) {
    if (node.localName === "select") {
        const select = node;
        const options = Array.from(select.options);
        const defaults = options.filter((option) => option.defaultSelected);
        const values = defaults.map((option) => option.value);
        return !sameValue(controlValue(select), select.multiple ? values : (values.at(-1) ?? options[0]?.value ?? ""));
    }
    if (node.localName === "input") {
        const input = node;
        if (input.type === "checkbox" || input.type === "radio") {
            return input.checked !== input.defaultChecked;
        }
    }
    return (node.value !== node.defaultValue);
}
function liveAttribute(node, name) {
    return ((node.localName === "input" && (name === "value" || name === "checked")) ||
        (node.localName === "option" && name === "selected") ||
        (node.localName === "details" && name === "open"));
}
export function hydrate(candidate, container) {
    const view = container.ownerDocument.defaultView;
    const root = candidate.getRootNode();
    if (candidate.isConnected ||
        (candidate.parentNode && candidate.parentNode.nodeType !== 11) ||
        (root.nodeType === 11 && "host" in root) ||
        !view ||
        !(candidate instanceof view.Node)) {
        throw new TypeError("Hydration requires an owned detached candidate in the same DOM realm, outside shadow roots");
    }
    if (activeIslands.has(container) || adoptedCandidates.has(candidate)) {
        throw new Error("This island or candidate has already been hydrated");
    }
    const pairs = [];
    const edits = [];
    const changedParents = new Set();
    const controls = [];
    const rootPath = container.id
        ? `#${container.id}`
        : `<${container.localName}>`;
    const fail = (path, reason) => {
        throw new HydrationMismatchError(path, reason);
    };
    const document = container.ownerDocument;
    const customElements = view.customElements;
    // A form control named "getAttributeNames" can mask the method on its form.
    const getAttributeNames = view.Element.prototype.getAttributeNames;
    const focused = document.activeElement;
    const selection = focused &&
        (focused.localName === "input" || focused.localName === "textarea")
        ? focused
        : undefined;
    const range = selection?.selectionStart == null
        ? undefined
        : [
            selection.selectionStart,
            selection.selectionEnd,
            selection.selectionDirection ?? undefined,
        ];
    function pair(from, to, path) {
        if (!ownership.canAdopt(from) || !ownership.canAdopt(to)) {
            fail(path, "initialized views and mounted candidates require an adapter");
        }
        if (ownership.hasOwnership(to)) {
            fail(path, "the server node already has Hydro ownership");
        }
        pairs.push([from, to]);
    }
    function match(from, to, path) {
        if (from.nodeType !== to.nodeType)
            fail(path, "node type differs");
        if (from.nodeType === 8) {
            if (from.nodeValue !== to.nodeValue)
                fail(path, "comment differs");
            return;
        }
        if (from.nodeType !== 1)
            fail(path, "unsupported node");
        const next = from, previous = to;
        if (next.localName !== previous.localName ||
            next.namespaceURI !== previous.namespaceURI) {
            fail(path, "element name or namespace differs");
        }
        const is = next.getAttribute("is");
        if (next.localName === "template" ||
            next.shadowRoot ||
            previous.shadowRoot ||
            // Only hyphenated names can be registered.
            (next.localName.includes("-") && customElements?.get(next.localName)) ||
            (is && customElements?.get(is))) {
            fail(path, "templates, shadow roots, and registered custom elements require an adapter");
        }
        pair(next, previous, path);
        for (const name of getAttributeNames.call(next)) {
            if (next.getAttribute(name) !== previous.getAttribute(name) &&
                !liveAttribute(next, name)) {
                fail(`${path}@${name}`, "attribute differs");
            }
        }
        for (const name of getAttributeNames.call(previous)) {
            if (!next.hasAttribute(name) &&
                previous.getAttribute(name) !== null &&
                !liveAttribute(next, name)) {
                fail(`${path}@${name}`, "attribute differs");
            }
        }
        if (next.localName === "input" ||
            next.localName === "textarea" ||
            next.localName === "select") {
            const control = previous;
            const wasEdited = edited(control);
            const value = controlValue(control);
            if (!wasEdited && !sameValue(value, controlValue(next))) {
                fail(path, "initial control value differs");
            }
            const bindings = ownership.bindings(next);
            for (const change of bindings) {
                if (change.attr !== "two-way")
                    continue;
                if (!ownership.canWriteReactiveValue(change.owner, change.key)) {
                    fail(path, "two-way bindings require a writable source");
                }
                const input = previous;
                if (previous.localName === "input" &&
                    input.type === "radio" &&
                    !input.checked)
                    continue;
                if (wasEdited) {
                    const existing = controls.find(({ change: other }) => change.owner === other.owner && change.key === other.key);
                    if (existing && !sameValue(existing.value, value)) {
                        fail(path, "edited controls disagree about their shared source");
                    }
                    if (!existing)
                        controls.push({ change, value });
                }
            }
        }
        if (next.localName === "textarea" && !next.hasChildNodes())
            return;
        matchChildren(next.firstChild, previous, path);
    }
    function matchChildren(child, parent, path, single = false) {
        let previous = parent.firstChild;
        for (let index = 0; child; index++) {
            const location = `${path}[${index}]`;
            if (child.nodeType !== 3) {
                const server = previous ?? fail(location, "server child is missing");
                previous = server.nextSibling;
                match(child, server, location);
                child = single ? null : child.nextSibling;
                continue;
            }
            const nextTexts = [child];
            child = single ? null : child.nextSibling;
            while (child?.nodeType === 3) {
                nextTexts.push(child);
                child = child.nextSibling;
                index++;
            }
            const oldTexts = [];
            while (previous?.nodeType === 3) {
                oldTexts.push(previous);
                previous = previous.nextSibling;
            }
            if (nextTexts.map((node) => node.data).join("") !==
                oldTexts.map((node) => node.data).join("")) {
                fail(location, "text differs");
            }
            if (nextTexts.length === oldTexts.length &&
                nextTexts.every((node, at) => node.data === oldTexts[at].data)) {
                nextTexts.forEach((node, at) => pair(node, oldTexts[at], location));
            }
            else {
                if (oldTexts.length > 1)
                    fail(location, "ambiguous text boundaries");
                const anchor = previous;
                const targets = nextTexts.map((node, at) => at === 0 && oldTexts[0]
                    ? oldTexts[0]
                    : document.createTextNode(node.data));
                nextTexts.forEach((node, at) => pair(node, targets[at], location));
                edits.push(() => {
                    targets[0].data = nextTexts[0].data;
                    for (const node of targets) {
                        if (node !== oldTexts[0])
                            parent.insertBefore(node, anchor);
                    }
                    changedParents.add(parent);
                });
            }
        }
        if (previous)
            fail(path, "unexpected server children");
    }
    const fragment = candidate.nodeType === 11 ? candidate : undefined;
    const first = fragment ? fragment.firstChild : candidate;
    for (let node = first; node; node = fragment ? node.nextSibling : null) {
        if (node.nodeType !== 1 && node.nodeType !== 3) {
            fail(rootPath, "island roots must be elements or text");
        }
    }
    // An element candidate may still have siblings inside a template fragment.
    matchChildren(first, container, rootPath, !fragment);
    let roots = Array.from(container.childNodes);
    adoptedCandidates.add(candidate);
    try {
        for (const edit of edits)
            edit();
        roots = Array.from(container.childNodes);
        for (const [from, to] of pairs)
            ownership.adoptNode(from, to);
        batch(() => {
            for (const { change, value } of controls) {
                Reflect.set(change.owner, change.key, value);
            }
        });
        if (selection && range && document.activeElement === selection) {
            selection.setSelectionRange(...range);
        }
        for (const parent of changedParents)
            ownership.notifyTreeChange(parent);
        const unmount = ownership.activateAdopted(roots, fragment);
        return retainIsland(container, unmount);
    }
    catch (error) {
        try {
            ownership.releaseAdopted(roots, fragment, false);
        }
        catch (cleanupError) {
            throw new AggregateError([error, cleanupError], "Hydration activation and cleanup failed");
        }
        throw error;
    }
}
