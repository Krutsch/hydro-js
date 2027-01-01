import { traceUpdates } from "./debug.js";
import { createHTMLTag, discardRenderCandidate, disposeServerRenders, getAttributeBindings, isServerSide, keyedClass, observe, onMount, setGlobalSchedule, setInsertDiffing, setReactivity, setShouldSetReactivity, } from "./library.js";
import { batch, computed, effect } from "./composition.js";
import { diffPerf, summarizeFirstPaint, toPerfBaseline, } from "./benchmark.perf.js";
export function registerAdditionalTests(api, sleep) {
    const { html, describe, it, h, render, reactive, unset, getValue, setReuseElements, setIgnoreIsConnected, setAsyncUpdate, watchEffect, onRender, onCleanup, onAttributeChange, onTreeChange, hydro, view, internals, } = api;
    describe("shared coverage additions", () => {
        it("releases a disposed null computed slot and its observers", () => {
            const derived = computed(() => null);
            const key = derived.keys[0];
            const stop = hydro.observe(key, () => { });
            derived.dispose();
            const released = !(key in hydro) && !hydro.getObservers().has(key);
            stop();
            return released && getValue(derived) === undefined;
        });
        it("releases an effect if its first write fails during flushing", () => {
            const source = reactive(0);
            const other = reactive(0);
            const expected = new Error("flush");
            const fail = effect(() => {
                if (getValue(other))
                    throw expected;
            });
            let runs = 0;
            let disposed = 0;
            try {
                effect(() => {
                    getValue(source);
                    runs++;
                    other(1);
                    return () => {
                        disposed++;
                    };
                });
                return false;
            }
            catch (error) {
                source(1);
                return error === expected && runs === 1 && disposed === 1;
            }
            finally {
                fail();
                unset(source);
                unset(other);
            }
        });
        it("does not let stale unsubscribe handles cancel later registrations", () => {
            const root = document.createElement("main");
            let calls = 0;
            const listen = () => calls++;
            const first = onTreeChange(listen, root);
            first();
            const second = onTreeChange(listen, root);
            first();
            const unmount = render(root, "", false);
            const rows = reactive([1]);
            view(root, rows, () => html `<p>value</p>`);
            second();
            unmount();
            return calls === 1;
        });
        it("schedules cyclic proxy graphs without recursion", () => {
            const state = reactive({ child: {} });
            const root = getValue(state);
            root.child.parent = root;
            try {
                setGlobalSchedule(true);
                return root.asyncUpdate && root.child.asyncUpdate;
            }
            finally {
                delete root.child.parent;
                setGlobalSchedule(false);
                unset(state);
            }
        });
        it("keeps nullish slots empty and does not rewrite child arrays", () => {
            const child = html `<i>item</i>`;
            const nodes = Object.freeze([child]);
            const element = html `<p>${null}${nodes}${undefined}</p>`;
            return element.textContent === "item" && nodes[0] === element.firstChild;
        });
        it("binds cached HTML listeners without converting callbacks to text", () => {
            let calls = 0;
            const handler = () => calls++;
            handler.toString = () => {
                throw new Error("unexpected conversion");
            };
            const button = html `<button onclick=${handler}>click</button>`;
            const unmount = render(button, "", false);
            button.click();
            unmount();
            button.click();
            return calls === 1;
        });
        it("consumes an empty attribute spread without looping", () => {
            const props = reactive({});
            const element = html `<p ${props}>text</p>`;
            unset(props);
            return !element.hasAttributes() && element.textContent === "text";
        });
        it("releases all roots and bindings even when a cleanup throws", () => {
            const value = reactive("text");
            const fragment = html `<i>${value}</i><b>${value}</b>`;
            const first = fragment.firstChild;
            const last = fragment.lastChild;
            const expected = new Error("cleanup");
            let cleaned = false;
            onCleanup(() => {
                throw expected;
            }, first);
            onCleanup(() => {
                cleaned = true;
            }, first);
            const unmount = render(fragment, "", false);
            try {
                unmount();
                return false;
            }
            catch (error) {
                return (error === expected &&
                    cleaned &&
                    !first.isConnected &&
                    !last.isConnected &&
                    !internals.allNodeChanges.has(first.firstChild) &&
                    !internals.allNodeChanges.has(last.firstChild));
            }
            finally {
                unmount();
                unset(value);
            }
        });
        it("keeps ordinary trace keys separate from metadata and prototype names", () => {
            const state = reactive({
                size: 1,
                ["__proto__"]: "before",
                constructor: "own",
            });
            const node = html `<p>
        ${state.size}/${state.__proto__}/${state.constructor}
      </p>`;
            const unmount = render(node, "", false);
            try {
                state({ size: 2, ["__proto__"]: "after", constructor: "next" });
                return node.textContent.trim() === "2/after/next";
            }
            finally {
                unmount();
                unset(state);
            }
        });
        it("shrinks positional views with multiple roots per row", async () => {
            const root = document.createElement("main");
            const unmount = render(root, "", false);
            const rows = reactive([{ id: 1 }, { id: 2 }]);
            let cleaned = 0;
            try {
                view(root, rows, (_item, index) => {
                    const row = html `<b>${rows[index].id}</b><i>!</i>`;
                    onCleanup(() => cleaned++, row.lastChild);
                    return row;
                });
                rows([{ id: 3 }]);
                await sleep(20);
                getValue(rows)[0].id = 4;
                return (root.textContent === "4!" &&
                    getValue(rows).length === 1 &&
                    cleaned === 2);
            }
            finally {
                unmount();
            }
        });
        it("tracks shared row positions through batched moves and two-way edits", () => {
            const data = reactive([{ label: "A" }, { label: "B" }, { label: "C" }]);
            const rows = getValue(data);
            const original = rows[0];
            rows[0] = rows[1];
            const root = html `<main></main>`;
            for (let index = 0; index < 3; index++) {
                root.append(html `<p title=${data[index].label}>
            ${data[index].label}<input two-way=${data[index].label} />
          </p>`);
            }
            const labels = () => [...root.children].map((row) => row.textContent.trim()).join(",");
            const unmount = render(root, "", false);
            try {
                rows[1].label = "X";
                if (labels() !== "X,X,C")
                    return false;
                batch(() => {
                    rows[0] = original;
                    [rows[1], rows[2]] = [rows[2], rows[1]];
                    rows[1].label = "Y";
                });
                const field = root.children[2].querySelector("input");
                field.value = "Z";
                field.dispatchEvent(new window.Event("input"));
                return (labels() === "A,Y,Z" &&
                    root.children[1].title === "Y" &&
                    rows[2].label === "Z" &&
                    rows[1].label === "Y");
            }
            finally {
                unmount();
                unset(data);
            }
        });
        it("wires reactive nodes inserted while traversing", () => {
            const child = document.createElement("span");
            child.textContent = "{{nestedDuringTraversal}}";
            hydro.nestedDuringTraversal = "before";
            hydro.nestedDuringTraversalChild = child;
            const root = html `<div>{{nestedDuringTraversalChild}}</div>`;
            const stop = render(root, "", false);
            try {
                const initial = root.textContent === "before";
                hydro.nestedDuringTraversal = "after";
                return initial && root.textContent === "after";
            }
            finally {
                stop();
                hydro.nestedDuringTraversalChild = null;
                hydro.nestedDuringTraversal = null;
            }
        });
        it("continues wiring after a reactive attribute removes its element", () => {
            class RemoveDuringWiring extends window.HTMLElement {
                static observedAttributes = ["data-remove"];
                attributeChangedCallback(_name, _previous, value) {
                    if (value === "remove")
                        this.remove();
                }
            }
            const name = "hydro-remove-during-wiring";
            window.customElements.define(name, RemoveDuringWiring);
            const root = document.createElement("section");
            const branch = document.createElement("div");
            const removing = [
                document.createElement(name),
                document.createElement(name),
            ];
            const following = document.createElement("p");
            for (const element of removing)
                element.setAttribute("data-remove", "{{removeDuringWiring}}");
            following.setAttribute("title", "{{followingDuringWiring}}");
            following.textContent = "{{followingDuringWiring}}";
            branch.append(removing[1]);
            root.append(removing[0], branch, following);
            hydro.removeDuringWiring = "remove";
            hydro.followingDuringWiring = "before";
            const stop = render(root, "", false);
            const matches = (value) => following.title === value && following.textContent === value;
            try {
                setReactivity(root);
                const initialized = matches("before");
                hydro.followingDuringWiring = "after";
                return (removing.every((element) => element.parentNode === null) &&
                    initialized &&
                    matches("after"));
            }
            finally {
                stop();
                hydro.removeDuringWiring = null;
                hydro.followingDuringWiring = null;
            }
        });
        it("keeps attribute binding sources distinct across aliasing and replacement", () => {
            const state = reactive({ label: "before" });
            const scalar = reactive("scalar");
            const host = html `<p
        data-label=${state.label}
        data-scalar=${scalar}
      ></p>`;
            const unmount = render(host, "", false);
            const before = getAttributeBindings(host);
            const alias = reactive(getValue(state));
            const parsed = createHTMLTag({ reactivity: true });
            const aliased = parsed `<p data-label=${alias.label}></p>`;
            const unmountAlias = render(aliased, "", false);
            let replacementAlias;
            try {
                const distinct = getAttributeBindings(host)[0].source === state &&
                    getAttributeBindings(aliased)[0].source === alias;
                state({ label: "after" });
                const after = getAttributeBindings(host);
                replacementAlias = reactive(getValue(state));
                return (getAttributeBindings(document.createElement("p")).length === 0 &&
                    before.length === 2 &&
                    before[0].attribute === "data-label" &&
                    before[0].source === state &&
                    before[1].attribute === "data-scalar" &&
                    before[1].source === undefined &&
                    distinct &&
                    after[0].source === state &&
                    getAttributeBindings(host)[0].source === state &&
                    getAttributeBindings(aliased)[0].source === state &&
                    host.getAttribute("data-label") === "after" &&
                    aliased.getAttribute("data-label") === "after");
            }
            finally {
                unmountAlias();
                unmount();
                if (replacementAlias)
                    unset(replacementAlias);
                unset(alias);
                unset(state);
                unset(scalar);
            }
        });
        for (const [kind, replacement] of [
            ["scalar", () => 42],
            ["node", () => document.createElement("span")],
            ["promise", () => Promise.resolve(42)],
        ]) {
            it(`releases attribute sources after array and ${kind} replacements`, () => {
                const state = reactive({ label: "before" });
                const host = html `<p data-label=${state.label}></p>`;
                const unmount = render(host, "", false);
                const alias = reactive(getValue(state));
                try {
                    const before = getAttributeBindings(host)[0]?.source;
                    state([]);
                    const afterArray = getAttributeBindings(host)[0]?.source;
                    alias(replacement());
                    const afterReplacement = getAttributeBindings(host)[0];
                    return (before === state &&
                        afterArray === alias &&
                        afterReplacement?.attribute === "data-label" &&
                        afterReplacement.source === undefined);
                }
                finally {
                    unmount();
                    unset(alias);
                    unset(state);
                }
            });
        }
        for (const reuse of [true, false]) {
            for (const [kind, change] of [
                ["no change", () => { }],
                ["a primitive", (state) => state(5)],
                ["an array", (state) => state([1])],
                ["another Proxy", (state, other) => state(getValue(other))],
                ["unset", (state) => unset(state)],
            ]) {
                it(`updates an alias view after ${kind} on the original signal (reuse: ${reuse})`, () => {
                    setReuseElements(reuse);
                    const state = reactive({ label: "before" });
                    const early = html `<p title=${state.label}>${state.label}</p>`;
                    const alias = reactive(getValue(state));
                    const other = reactive({ label: "other" });
                    const late = html `<p title=${state.label}>${state.label}</p>`;
                    const view = html `<p title=${alias.label}>${alias.label}</p>`;
                    const views = [early, late, view];
                    const stops = views.map((elem) => render(elem, "", false));
                    const shows = (elem, value) => elem.title === value && elem.textContent === value;
                    try {
                        change(state, other);
                        const kept = shows(views[2], "before");
                        alias({ label: "replaced" });
                        const replaced = shows(views[2], "replaced");
                        // Without reuse a view follows only the first replacement.
                        if (!reuse)
                            return kept && replaced;
                        getValue(alias).label = "written";
                        const written = shows(views[2], "written");
                        if (kind !== "no change")
                            return kept && replaced && written;
                        const separate = views.slice(0, 2).every((v) => shows(v, "before"));
                        state({ label: "own" });
                        return (kept &&
                            replaced &&
                            written &&
                            separate &&
                            views.slice(0, 2).every((v) => shows(v, "own")) &&
                            shows(views[2], "written"));
                    }
                    finally {
                        setReuseElements(true);
                        for (const stop of stops)
                            stop();
                        unset(alias);
                        unset(state);
                        unset(other);
                    }
                });
            }
        }
        for (const [kind, change] of [
            [
                "swapped",
                (a, b) => {
                    const row = a[0];
                    a[0] = b[0];
                    b[0] = row;
                    a[0].t = "written";
                },
            ],
            [
                "shared and replaced in the source",
                (a, b) => {
                    a[0] = b[0];
                    b[0] = { t: "new" };
                    a[0].t = "written";
                },
            ],
            [
                "shared and replaced in the target",
                (a, b) => {
                    a[0] = b[0];
                    a[0] = { t: "new" };
                    b[0].t = "written";
                },
            ],
        ]) {
            it(`keeps two lists apart when a row at the same index is ${kind}`, () => {
                const lists = [reactive([{ t: "a" }]), reactive([{ t: "b" }])];
                const views = lists.map((list) => html `<p title=${list[0].t}>${list[0].t}</p>`);
                const stops = views.map((elem) => render(elem, "", false));
                try {
                    change(getValue(lists[0]), getValue(lists[1]));
                    return views.every((elem, index) => {
                        const { t } = getValue(lists[index])[0];
                        return elem.title === t && elem.textContent === t;
                    });
                }
                finally {
                    for (const stop of stops)
                        stop();
                    for (const list of lists)
                        unset(list);
                }
            });
        }
        for (const early of [true, false]) {
            for (const batched of [true, false]) {
                it(`keeps nested views of two signals apart (view before alias: ${early}, batch: ${batched})`, () => {
                    const run = batched ? batch : (fn) => fn();
                    const state = reactive({ x: { a: "1" } });
                    const field = (signal) => html `<p title=${signal.x.a}>${signal.x.a}</p>`;
                    let own = early && field(state);
                    const alias = reactive(getValue(state));
                    own ||= field(state);
                    const view = field(alias);
                    const both = html `<p title=${alias.x.a}>
            ${state.x.a}${alias.x.a}
          </p>`;
                    const input = html `<input two-way=${alias.x.a} />`;
                    const elems = [own, view, both, input];
                    const stops = elems.map((elem) => render(elem, "", false));
                    const shows = (first, second) => [own, view].every((elem, index) => {
                        const value = index ? second : first;
                        return elem.title === value && elem.textContent === value;
                    }) &&
                        both.title === second &&
                        both.textContent.trim() === first + second &&
                        input.value === second;
                    try {
                        const results = [shows("1", "1")];
                        run(() => alias({ x: { a: "2" } }));
                        results.push(shows("1", "2"));
                        run(() => (getValue(state).x.a = "3"));
                        results.push(shows("3", "2"));
                        input.value = "4";
                        input.dispatchEvent(new window.Event("input"));
                        results.push(shows("3", "4") && getValue(state).x.a === "3");
                        run(() => state({ x: { a: "5" } }));
                        results.push(shows("5", "4"));
                        return results.every(Boolean);
                    }
                    finally {
                        for (const stop of stops)
                            stop();
                        unset(alias);
                        unset(state);
                    }
                });
            }
        }
        for (const reuse of [true, false]) {
            it(`keeps observers of an object until its last signal is unset (reuse: ${reuse})`, () => {
                setReuseElements(reuse);
                try {
                    const state = reactive({ a: "1" });
                    const alias = reactive(getValue(state));
                    const object = getValue(state);
                    const seen = [];
                    observe(alias.a, (value) => seen.push(value));
                    unset(state);
                    object.a = "2";
                    const kept = seen.join() === "2";
                    unset(alias);
                    seen.length = 0;
                    object.a = "3";
                    return kept && !seen.length;
                }
                finally {
                    setReuseElements(true);
                }
            });
        }
        for (const [kind, before, after] of [
            ["strings", ["a", "b"], ["x", "b"]],
            ["strings and appends", ["a", "b"], ["x", "b", "c"]],
            ["numbers", [1, 2], [3, 2]],
            ["numbers and appends", [1, 2], [3, 2, 4]],
            ["null by an object", [null, { t: 1 }], [{ t: 2 }, { t: 1 }]],
            ["an object by null", [{ t: 1 }, { t: 2 }], [null, { t: 2 }]],
            ["an object by a string", [{ t: 1 }, { t: 2 }], [{ t: 3 }, "s"]],
            [
                "a row with its own constructor",
                [{ t: 1, constructor: "old" }],
                [{ t: 2 }],
            ],
            ["an array by a shorter one", [[1, 2]], [[5]]],
            ["an array by an object", [[1, 2]], [{ t: 1 }]],
        ]) {
            it(`renders list rows again when an update replaces ${kind}`, () => {
                const root = document.createElement("ul");
                const stop = render(root, "", false);
                const expected = after.map((row) => JSON.stringify(row)).join("|");
                const data = reactive(before);
                try {
                    view(root, data, (row) => {
                        const elem = document.createElement("li");
                        elem.textContent = JSON.stringify(row);
                        return elem;
                    });
                    data(after);
                    const model = getValue(data)
                        .map((row) => JSON.stringify(row))
                        .join("|");
                    return (model === expected &&
                        Array.from(root.children, (row) => row.textContent).join("|") ===
                            expected);
                }
                finally {
                    stop();
                }
            });
        }
        it("moves every alias view with the original signal", () => {
            const state = reactive({ label: "before" });
            const aliases = [reactive(getValue(state)), reactive(getValue(state))];
            const elem = html `<p title=${aliases[0].label}>
        ${state.label}${aliases[0].label}${aliases[1].label}
      </p>`;
            const only = html `<p>${aliases[1].label}</p>`;
            const stops = [elem, only].map((node) => render(node, "", false));
            const shows = (value) => elem.title === value &&
                elem.textContent.trim() === value.repeat(3) &&
                only.textContent === value;
            try {
                state({ label: "after" });
                const moved = shows("after");
                getValue(state).label = "written";
                const written = shows("written");
                state({ label: "again" });
                return moved && written && shows("again");
            }
            finally {
                for (const stop of stops)
                    stop();
                for (const signal of [...aliases, state])
                    unset(signal);
            }
        });
        for (const bound of [true, false]) {
            for (const [kind, next] of [
                ["replaces", [{ a: "3" }, { a: "4", b: "5" }]],
                ["replaces a later row", [{ a: "3", b: "6" }, { a: "4" }]],
                ["appends", [{ a: "3" }, { a: "4", b: "5" }, { a: "7" }]],
            ]) {
                it(`drops fields that a new row lacks when an update ${kind} (bind: ${bound})`, () => {
                    const root = document.createElement("ul");
                    const stop = render(root, "", false);
                    const data = reactive([
                        { a: "1", b: "2" },
                        { a: "1", b: "2" },
                    ]);
                    const full = next.map((row) => ({ ...row, b: "9" }));
                    const shows = (rows) => JSON.stringify(getValue(data)) === JSON.stringify(rows) &&
                        Array.from(root.children, (row) => row.textContent).join() ===
                            rows.map((row) => `${row.a}-${row.b ?? ""}`).join();
                    try {
                        view(root, data, (item, index) => bound
                            ? html `<li>${data[index].a}-${data[index].b}</li>`
                            : html `<li>${item.a}-${item.b ?? ""}</li>`);
                        const expected = structuredClone(next);
                        data(next);
                        const dropped = shows(expected);
                        data(structuredClone(full));
                        return dropped && (!bound || shows(full));
                    }
                    finally {
                        stop();
                        unset(data);
                    }
                });
            }
        }
        for (const batched of [false, true]) {
            it(`keeps observers of a row that loses a field and renders it again (batched: ${batched})`, async () => {
                const root = document.createElement("ul");
                const data = reactive([{ a: "1", b: "2" }]);
                const outside = html `<p>${data[0].a}-${data[0].b}</p>`;
                const stops = [root, outside].map((node) => render(node, "", false));
                const seen = [];
                const write = async (rows) => {
                    if (batched)
                        batch(() => data(rows));
                    else
                        data(rows);
                    await sleep(50);
                };
                try {
                    view(root, data, (item) => item.b ? html `<li>${item.b}</li>` : html `<li>none</li>`);
                    observe(data[0].a, (value) => seen.push(value));
                    observe(data[0].b, (value) => seen.push(value));
                    await write([{ a: "3" }]);
                    const dropped = root.textContent === "none" &&
                        outside.textContent === "3-" &&
                        JSON.stringify(getValue(data)) === '[{"a":"3"}]' &&
                        seen.join() === ",3";
                    await write([{ a: "4", b: "5" }]);
                    return (dropped && outside.textContent === "4-5" && seen.join() === ",3,4,5");
                }
                finally {
                    for (const stop of stops)
                        stop();
                    unset(data);
                }
            });
        }
        it("keeps the elements of rows that lose no field", () => {
            const root = document.createElement("ul");
            const stop = render(root, "", false);
            const data = reactive([{ a: "1" }, { a: "2" }]);
            try {
                view(root, data, (_, index) => html `<li>${data[index].a}${data[index].b}</li>`);
                const rows = Array.from(root.children);
                data([{ a: "3" }, { a: "4", b: "5" }]);
                return (root.textContent === "345" &&
                    rows.every((row, index) => row === root.children[index]));
            }
            finally {
                stop();
                unset(data);
            }
        });
        for (const reuse of [true, false]) {
            for (const bound of [true, false]) {
                for (const [kind, change] of [
                    [
                        "replaces and appends",
                        ([a, , c]) => [a, { t: "B" }, c, { t: "d" }],
                    ],
                    ["reorders and appends", ([a, b, c]) => [a, c, b, { t: "d" }]],
                    ["inserts", ([a, b, c]) => [a, { t: "X" }, b, c]],
                    ["appends", ([a, b, c]) => [a, b, c, { t: "d" }]],
                ]) {
                    it(`renders every row when an update ${kind} (reuse: ${reuse}, bind: ${bound})`, () => {
                        setReuseElements(reuse);
                        const root = document.createElement("ul");
                        const stop = render(root, "", false);
                        const data = reactive([{ t: "a" }, { t: "b" }, { t: "c" }]);
                        const matches = () => Array.from(root.children, (row) => row.textContent).join() ===
                            getValue(data)
                                .map((row) => row.t)
                                .join();
                        try {
                            view(root, data, (_, index) => bound
                                ? html `<li bind=${data[index]}>${data[index].t}</li>`
                                : html `<li>${data[index].t}</li>`);
                            data(change([...getValue(data)]));
                            const rendered = matches();
                            getValue(data)[1].t = "written";
                            return rendered && matches();
                        }
                        finally {
                            setReuseElements(true);
                            stop();
                        }
                    });
                }
            }
        }
        it("discards only a detached render candidate the caller owns", async () => {
            const state = reactive("before");
            let cleanups = 0;
            let clicks = 0;
            const candidate = document.createElement("main");
            const button = html `<button onclick=${() => clicks++}>
        ${state}
      </button>`;
            const text = button.firstChild;
            candidate.append(button);
            onCleanup(() => cleanups++, button);
            discardRenderCandidate(button);
            const stillOwned = internals.allNodeChanges.has(text);
            discardRenderCandidate(candidate);
            discardRenderCandidate(candidate);
            button.click();
            const mounted = html `<span>${state}</span>`;
            const stop = render(mounted, "", false);
            try {
                discardRenderCandidate(mounted);
                await sleep(20);
                return (stillOwned &&
                    !internals.allNodeChanges.has(text) &&
                    cleanups === 1 &&
                    clicks === 0 &&
                    mounted.isConnected &&
                    internals.allNodeChanges.has(mounted.firstChild));
            }
            finally {
                stop();
                unset(state);
            }
        });
        it("applies a caller policy to each assembled fragment", () => {
            const inputs = [];
            const checked = createHTMLTag({
                createHTML(markup) {
                    inputs.push(markup);
                    return markup.replace("unreviewed", "reviewed");
                },
            });
            const paragraph = (label) => checked `<p>${label}</p>`;
            const first = paragraph("unreviewed one");
            const second = paragraph("unreviewed two");
            const row = checked `<tr><td>unreviewed three</td></tr>`;
            return (first.textContent === "reviewed one" &&
                second.textContent === "reviewed two" &&
                row.textContent === "reviewed three" &&
                inputs.join("|") ===
                    "<p>unreviewed one</p>|<p>unreviewed two</p>|<tr><td>unreviewed three</td></tr>");
        });
        it("scopes reactivity to one tag without skipping its policy", () => {
            const state = reactive("bound");
            const raw = createHTMLTag({
                reactivity: false,
                policy: {
                    createHTML: (markup) => markup.replace("unreviewed", "reviewed"),
                },
            });
            const wired = createHTMLTag({ reactivity: true });
            try {
                const row = raw `<tr data-policy="unreviewed"><td>${state}</td></tr>`;
                const defaultWired = html `<p>${state}</p>`.textContent === "bound";
                setShouldSetReactivity(false);
                const bound = wired `<p>${state}</p>`.textContent;
                const defaultRaw = html `<p>${state}</p>`.textContent;
                return (row.localName === "tr" &&
                    row.getAttribute("data-policy") === "reviewed" &&
                    row.textContent === String(state) &&
                    defaultWired &&
                    bound === "bound" &&
                    defaultRaw === String(state));
            }
            finally {
                setShouldSetReactivity(true);
                unset(state);
            }
        });
        it("wires an explicit reactive tag before a positional row factory returns", () => {
            const state = reactive("ready");
            const rows = reactive(["wired", "deferred", "fragment"]);
            const root = document.createElement("ul");
            const unmount = render(root, "", false);
            const wired = createHTMLTag({ reactivity: true });
            let immediate = false;
            let fragmentReady = false;
            let calls = 0;
            try {
                setShouldSetReactivity(false);
                view(root, rows, (item) => {
                    if (item === "deferred")
                        return html `<li>${state}</li>`;
                    if (item === "fragment") {
                        const row = wired `${state}<li>tail</li>`;
                        fragmentReady =
                            row.firstChild?.textContent === "ready" &&
                                row.lastChild?.textContent === "tail";
                        return row;
                    }
                    const row = wired `<li onclick=${() => calls++}>${state}</li>`;
                    immediate = row.textContent === "ready";
                    row.click();
                    return row;
                });
                root.firstElementChild.click();
                state("updated");
                return (immediate &&
                    fragmentReady &&
                    calls === 2 &&
                    root.textContent === "updatedupdatedupdatedtail");
            }
            finally {
                setShouldSetReactivity(true);
                unmount();
                unset(rows);
                unset(state);
            }
        });
        it("keeps comments beside explicitly wired elements", () => {
            const state = reactive("ready");
            const wired = createHTMLTag({ reactivity: true });
            try {
                const fragment = wired `<!--kept--><p>${state}</p>`;
                return (fragment.firstChild?.nodeType === window.Node.COMMENT_NODE &&
                    fragment.lastChild?.textContent === "ready");
            }
            finally {
                unset(state);
            }
        });
        it("initializes a multiple select after wiring interpolated options", () => {
            const selectedValues = reactive(["two", "three"]);
            const optionValue = reactive("two");
            const make = (tag) => tag `<select multiple two-way=${selectedValues}>
          <option value="one">One</option>
          <option value=${optionValue}>Two</option>
          <option>${"three"}</option>
        </select>`;
            const parsed = createHTMLTag({ createHTML: (markup) => markup });
            try {
                return [html, parsed].every((tag) => {
                    const select = make(tag);
                    const stop = render(select, "", false);
                    try {
                        return (Array.from(select.options, ({ selected }) => selected).join(",") === "false,true,true");
                    }
                    finally {
                        stop();
                    }
                });
            }
            finally {
                unset(optionValue);
                unset(selectedValues);
            }
        });
        it("rejects incomplete or duplicate performance baseline entries", () => {
            const report = {
                config: { rows: 1, manyRows: 2, repeats: 1, warmups: 0 },
                results: [
                    {
                        impl: "h",
                        operation: "create rows",
                        rows: 1,
                        samples: [1],
                        medianMs: 1,
                        minMs: 1,
                        spreadPct: 0,
                        ok: true,
                    },
                ],
                keyed: [],
                firstPaint: {
                    results: [
                        summarizeFirstPaint("h", [
                            {
                                fcpMs: 20,
                                importMs: 5,
                                mountMs: 5,
                                paintDelayMs: 10,
                            },
                        ], true),
                    ],
                    pass: true,
                },
                pass: true,
            };
            const baseline = toPerfBaseline(report);
            const paint = baseline.firstPaint;
            const operationRegression = {
                ...report,
                results: [{ ...report.results[0], medianMs: 2.6 }],
                firstPaint: {
                    ...report.firstPaint,
                    results: [
                        summarizeFirstPaint("h", [
                            {
                                fcpMs: 26,
                                importMs: 11,
                                mountMs: 5,
                                paintDelayMs: 10,
                            },
                        ], true),
                    ],
                },
            };
            const operationNoise = {
                ...report,
                results: [{ ...report.results[0], medianMs: 2.4 }],
            };
            const firstPaintNoise = {
                ...report,
                firstPaint: {
                    ...report.firstPaint,
                    results: [
                        summarizeFirstPaint("h", [
                            {
                                fcpMs: 24,
                                importMs: 9,
                                mountMs: 5,
                                paintDelayMs: 10,
                            },
                        ], true),
                    ],
                },
            };
            const operationDelta = diffPerf(operationRegression, baseline).deltas[0];
            const firstPaintDelta = diffPerf(operationRegression, baseline)
                .firstPaintDeltas[0];
            return (diffPerf(report, baseline).failures.length === 0 &&
                operationDelta.regressed &&
                firstPaintDelta.regressed &&
                diffPerf(operationNoise, baseline).failures.length === 0 &&
                diffPerf(firstPaintNoise, baseline).failures.length === 0 &&
                diffPerf(report, { ...baseline, entries: [] }).failures.length === 1 &&
                diffPerf({ ...report, results: [] }, baseline).failures.length === 1 &&
                diffPerf(report, {
                    ...baseline,
                    entries: [...baseline.entries, baseline.entries[0]],
                }).failures.length === 1 &&
                diffPerf({ ...report, results: [...report.results, report.results[0]] }, baseline).failures.length === 1 &&
                diffPerf(report, { ...baseline, firstPaint: undefined }).failures
                    .length === 1 &&
                diffPerf(report, { ...baseline, firstPaint: { ...paint, entries: [] } })
                    .failures.length === 1);
        });
        it("reports slow failed operations without swallowing the error", () => {
            const root = document.createElement("main");
            const trace = traceUpdates(root, { slowMs: 0 });
            const warn = console.warn;
            const failure = new Error("update failed");
            let warning = "";
            console.warn = (message) => (warning = message);
            try {
                trace.measure("failed update", () => {
                    throw failure;
                });
                return false;
            }
            catch (error) {
                return (error === failure &&
                    warning.startsWith("[HYDRO_SLOW_UPDATE] failed update:") &&
                    warning.endsWith("(0 tree writes, 0 attribute writes)"));
            }
            finally {
                console.warn = warn;
                trace.stop();
                performance.clearMeasures("hydro:failed update");
            }
        });
        it("only measures scoped Hydro writes while a trace is active", () => {
            const state = reactive("before");
            const root = html `<main>
        <p data-status="${state}"></p>
        <span></span>
      </main>`;
            const child = root.firstElementChild;
            const unmount = render(root, "", false);
            const samples = [];
            const trace = traceUpdates(root, {
                attributes: [child, child],
                slowMs: 0,
                report: (sample) => samples.push(sample),
            });
            try {
                const result = trace.measure("test update", () => {
                    state("after");
                    child.setAttribute("data-native", "ignored");
                    render(html `<aside></aside>`, root.lastElementChild, false);
                    return 42;
                });
                trace.stop();
                trace.stop();
                trace.measure("test stopped update", () => state("untracked"));
                return (result === 42 &&
                    samples.length === 1 &&
                    samples[0].treeWrites === 1 &&
                    samples[0].attributeWrites === 1 &&
                    performance.getEntriesByName("hydro:test update").length === 1 &&
                    performance.getEntriesByName("hydro:test stopped update").length === 0);
            }
            finally {
                trace.stop();
                performance.clearMeasures("hydro:test update");
                unmount();
                unset(state);
            }
        });
        it("keeps compiled template instances independent", () => {
            let firstCalls = 0;
            let secondCalls = 0;
            const makeButton = (label, handler) => html `<button data-label=${label} onclick=${handler}>${label}</button>`;
            const first = makeButton("one", () => firstCalls++);
            const second = makeButton("two", () => secondCalls++);
            first.click();
            second.click();
            return (first !== second &&
                first.dataset.label === "one" &&
                second.dataset.label === "two" &&
                firstCalls === 1 &&
                secondCalls === 1);
        });
        it("decodes character references split by an interpolation", () => {
            const named = (name) => html `<p class="&${name}; ${"tail"}"></p>`;
            const numeric = html `<p class="&#x${"41"}; ${"tail"}"></p>`;
            return (named("amp").getAttribute("class") === "& tail" &&
                named("lt").getAttribute("class") === "< tail" &&
                numeric.getAttribute("class") === "A tail");
        });
        it("caches quoted attribute slots without changing parser-sensitive values", () => {
            html `<p>init</p>`;
            const prototype = Object.getPrototypeOf(document.createRange());
            const parse = prototype.createContextualFragment;
            let parseCount = 0;
            prototype.createContextualFragment = function (source) {
                parseCount++;
                return parse.call(this, source);
            };
            const make = (left, right) => html `<p class="${left} ${right}"></p>`;
            const left = reactive("cold");
            const right = reactive("start");
            try {
                const first = make("one", "two");
                const second = make("three", "four");
                const cached = parseCount === 1;
                const entity = make("&amp;", "literal");
                const fallback = parseCount === 2;
                const bound = make(left, right);
                const unmount = render(bound, "", false);
                try {
                    left("warm");
                    right("ready");
                    return (cached &&
                        fallback &&
                        parseCount === 2 &&
                        first.className === "one two" &&
                        second.className === "three four" &&
                        entity.className === "& literal" &&
                        bound.className === "warm ready");
                }
                finally {
                    unmount();
                }
            }
            finally {
                prototype.createContextualFragment = parse;
                unset(left);
                unset(right);
            }
        });
        it("keeps values that look like markers as text", () => {
            const middle = reactive("before");
            const show = (attr, text) => html `<p data-text="${attr}|${middle}|${"$&"}|${"four"}|${"five"}">
          ${text}|${middle}|${"$&"}|${"four"}|${"five"}
        </p>`;
            const first = show("__hydro1__", "__hydro6__");
            const second = show("different", "second");
            const sparse = html `<p data-text="${"__hydro1__"}|${middle}">
        ${"__hydro3__"}|${middle}
      </p>`;
            const stopFirst = render(first, "", false);
            const stopSecond = render(second, "", false);
            const stopSparse = render(sparse, "", false);
            try {
                middle("after");
                return (first.getAttribute("data-text") === "__hydro1__|after|$&|four|five" &&
                    first.textContent.trim() === "__hydro6__|after|$&|four|five" &&
                    second.getAttribute("data-text") === "different|after|$&|four|five" &&
                    second.textContent.trim() === "second|after|$&|four|five" &&
                    sparse.getAttribute("data-text") === "__hydro1__|after" &&
                    sparse.textContent.trim() === "__hydro3__|after");
            }
            finally {
                stopFirst();
                stopSecond();
                stopSparse();
                unset(middle);
            }
        });
        it("keeps slots apart when values and static text form a marker", () => {
            const fields = Array(10).fill("safe_value");
            const attr = [
                '<p data-text="',
                "1__|",
                ...Array(10).fill("|"),
                '"></p>',
            ];
            const text = [
                "<p>",
                "",
                "",
                "hydro1",
                ...Array(8).fill(""),
                "</p>",
            ];
            const attrSite = Object.assign(attr, { raw: [...attr] });
            const textSite = Object.assign(text, { raw: [...text] });
            const buildText = () => html(textSite, "one", "two", "three", "four", "five", ...Array(7).fill(""));
            html(attrSite, "warm", "two", ...fields);
            buildText();
            const assembled = html(attrSite, "__hydro", "two", ...fields);
            const overlapping = buildText();
            return (assembled.getAttribute("data-text") ===
                ["__hydro1__", "two", ...fields].join("|") &&
                overlapping.textContent === "onetwothreehydro1fourfive");
        });
        it("refreshes a same-source listener without losing the focused element", () => {
            const calls = [];
            const button = (label) => html `<button onclick=${() => calls.push(label)}>
          press
        </button>`;
            const first = button("old");
            const next = button("new");
            const stop = render(first, "", false);
            try {
                first.focus();
                const equal = internals.compare(first, next);
                first.click();
                render(next, first, false);
                first.click();
                return (equal &&
                    first.isConnected &&
                    document.activeElement === first &&
                    calls.join(",") === "old,new");
            }
            finally {
                stop();
                next.remove();
            }
        });
        it("keeps tracked listener order and receiver when refreshing a callback", () => {
            const calls = [];
            let receiver;
            const button = (label) => html `<button
          onclick=${function (event) {
                receiver = this;
                calls.push(label);
                event.stopImmediatePropagation();
            }}
        >
          press
        </button>`;
            const first = button("old");
            const stop = render(first, "", false);
            const native = () => calls.push("native");
            first.addEventListener("click", native);
            try {
                render(button("new"), first, false);
                first.click();
                const preserved = first.isConnected && receiver === first && calls.join(",") === "new";
                stop();
                first.click();
                return preserved && calls.join(",") === "new,native";
            }
            finally {
                stop();
                first.removeEventListener("click", native);
            }
        });
        it("uses the new listener when equal markup captures different values", () => {
            const calls = [];
            const button = (label) => html `<button onclick=${() => calls.push(label)}>press</button>`;
            const first = button("old");
            const host = html `<section>${first}</section>`;
            const stop = render(host, "", false);
            try {
                render(button("new"), first, false);
                host.firstElementChild.click();
                return calls.join(",") === "new";
            }
            finally {
                stop();
            }
        });
        it("keeps the active diff mode when a cleanup changes the global default", () => {
            const child = () => {
                const node = html `<i>same</i>`;
                onCleanup(() => setInsertDiffing(true), node);
                return node;
            };
            const original = h("main", null, child());
            const old = render(original, "", false);
            const next = h("section", null, child());
            try {
                const stop = render(next, original, false);
                const mounted = next.isConnected && next.textContent === "same";
                stop();
                return mounted && !next.isConnected;
            }
            finally {
                old();
                next.remove();
                setInsertDiffing(false);
            }
        });
        it("uses the new listener inside structurally equal descendants", () => {
            const calls = [];
            const panel = (label) => html `<article data-panel=${label}>
          <section>
            <button onclick=${() => calls.push(label)}>press</button>
          </section>
        </article>`;
            const first = panel("old");
            const host = html `<div>${first}</div>`;
            const stop = render(host, "", false);
            try {
                render(panel("new"), first, false);
                host.querySelector("button").click();
                return calls.join(",") === "new";
            }
            finally {
                stop();
            }
        });
        it("reuses equal event registrations and replaces changed names and options", () => {
            const calls = [];
            const handler = (event) => calls.push(event.type);
            const button = (options) => html `<button onclick=${{ event: handler, options }}>press</button>`;
            const first = button({});
            const host = html `<section>${first}</section>`;
            const stop = render(host, "", false);
            try {
                render(button({ capture: false }), first, false);
                const reused = host.firstElementChild === first;
                render(button({ once: true }), first, false);
                const once = host.firstElementChild;
                once.click();
                once.click();
                render(button({ once: true }), once, false);
                const renewed = host.firstElementChild;
                renewed.click();
                renewed.click();
                render(html `<button onchange=${handler}>press</button>`, renewed, false);
                const changed = host.firstElementChild;
                changed.click();
                changed.dispatchEvent(new window.Event("change"));
                return reused && calls.join(",") === "click,click,change";
            }
            finally {
                stop();
            }
        });
        it("dispatches tracked capture listeners before target listeners", () => {
            const calls = [];
            const handler = (event) => calls.push(event.type);
            const previous = html `<button onchange=${handler}>press</button>`;
            const host = html `<section>${previous}</section>`;
            const stop = render(host, "", false);
            try {
                const capture = { event: handler, options: { capture: true } };
                render(html `<button onclick=${capture}>press</button>`, previous, false);
                const target = document.createElement("span");
                target.addEventListener("click", () => calls.push("target"));
                host.firstElementChild.append(target);
                target.dispatchEvent(new window.Event("click", { bubbles: true }));
                return calls.join(",") === "click,target";
            }
            finally {
                stop();
            }
        });
        it("distinguishes identical hooks registered for different lifecycle phases", () => {
            const hook = () => undefined;
            const first = html `<p>same</p>`;
            const second = html `<p>same</p>`;
            onRender(hook, first);
            onCleanup(hook, second);
            return internals.compare(first, second) === false;
        });
        it("uses the new JSX event property when markup stays equal", () => {
            const calls = [];
            const button = (label) => h("button", { onclick: () => calls.push(label) }, "press");
            const first = button("old");
            const host = h("section", null, first);
            const stop = render(host, "", false);
            try {
                render(button("new"), first, false);
                host.firstElementChild.click();
                return calls.join(",") === "new";
            }
            finally {
                stop();
            }
        });
        it("does not read event properties on nodes JSX did not wire", () => {
            class ReviewElement extends window.HTMLElement {
                get onreview() {
                    throw new Error("Unassigned event property was read");
                }
                set onreview(_handler) { }
            }
            const name = "hydro-review-event-element";
            window.customElements.define(name, ReviewElement);
            const configured = h(name, { onreview: () => undefined });
            const first = document.createElement(name);
            const second = document.createElement(name);
            return (internals.compare(first, second) &&
                !internals.compare(configured, first));
        });
        it("refreshes a JSX listener on the same focused element", () => {
            const calls = [];
            const button = (label) => h("button", { onclick: () => calls.push(label) }, "press");
            const first = button("old");
            const next = button("new");
            const stop = render(first, "", false);
            try {
                first.focus();
                render(next, first, false);
                first.click();
                return document.activeElement === first && calls.join(",") === "new";
            }
            finally {
                stop();
                next.remove();
            }
        });
        it("updates one reactive value in multiple nodes", () => {
            const value = reactive("one");
            const first = html `<p>${value}</p>`;
            const second = html `<span>${value}</span>`;
            const unmountFirst = render(first, "", false);
            const unmountSecond = render(second, "", false);
            value("two");
            const condition = first.textContent === "two" && second.textContent === "two";
            unmountFirst();
            unmountSecond();
            unset(value);
            return condition;
        });
        it("keeps the most recent signal assignment when promises resolve out of order", async () => {
            const value = reactive("initial");
            const older = Promise.withResolvers();
            const newer = Promise.withResolvers();
            const publications = [];
            const stopWatch = watchEffect(() => publications.push(getValue(value)));
            const elem = html `<p>${value}</p>`;
            const stop = render(elem, "", false);
            try {
                value(older.promise);
                value(newer.promise);
                newer.resolve("latest");
                await newer.promise;
                const latest = elem.textContent === "latest";
                older.resolve("obsolete");
                await older.promise;
                return (latest &&
                    getValue(value) === "latest" &&
                    elem.textContent === "latest" &&
                    publications.join(",") === "initial,latest");
            }
            finally {
                stopWatch();
                stop();
                unset(value);
            }
        });
        it("ignores superseded promise rejection and does not resurrect unset signals", async () => {
            const value = reactive("initial");
            const rejected = Promise.withResolvers();
            const removed = Promise.withResolvers();
            try {
                value(rejected.promise);
                value("current");
                rejected.reject(new Error("superseded test promise"));
                await rejected.promise.catch(() => undefined);
                const kept = getValue(value) === "current";
                value(removed.promise);
                unset(value);
                removed.resolve("obsolete");
                await removed.promise;
                return kept && getValue(value) === undefined;
            }
            finally {
                unset(value);
            }
        });
        it("supports DisposableStack.defer with ordinary cleanup functions", () => {
            if (typeof DisposableStack !== "function")
                return true;
            const stack = new DisposableStack();
            const value = reactive("first");
            const elem = html `<p data-value=${value}></p>`;
            let cleanups = 0;
            let effects = 0;
            let attributes = 0;
            onCleanup(() => cleanups++, elem);
            const unmount = render(elem, "", false);
            const stop = watchEffect(() => {
                getValue(value);
                effects++;
            });
            const unsubscribe = onAttributeChange(() => attributes++, elem);
            stack.defer(unmount);
            stack.defer(stop);
            stack.defer(unsubscribe);
            try {
                value("second");
                stack.dispose();
                value("third");
                unmount();
                return (!elem.isConnected &&
                    cleanups === 1 &&
                    effects === 2 &&
                    attributes === 1);
            }
            finally {
                stop();
                unsubscribe();
                unmount();
                unset(value);
            }
        });
        it("renders externally provided text without parsing it as markup", () => {
            const elem = html `<p></p>`;
            const text = "<em>plain text</em> {{literal}}";
            elem.textContent = text;
            const stop = render(elem, "", false);
            try {
                return elem.textContent === text && elem.childElementCount === 0;
            }
            finally {
                stop();
            }
        });
        it("keeps neighboring text bindings aligned after an empty slot grows", () => {
            const first = reactive(undefined);
            const second = reactive("tail");
            const separator = html `<hr />`;
            const cached = html `<p>(${first}/${second}/${first})</p>`;
            const fallback = html `<div>
        ${separator}
        <p>(${first}/${second}/${first})</p>
      </div>`;
            const stopCached = render(cached, "", false);
            const stopFallback = render(fallback, "", false);
            try {
                const paragraph = fallback.querySelector("p");
                const matches = (text) => cached.textContent === text && paragraph?.textContent === text;
                const initial = matches("(/tail/)");
                first("\u{1F642}long");
                const grew = matches("(\u{1F642}long/tail/\u{1F642}long)");
                second("x");
                const neighbor = matches("(\u{1F642}long/x/\u{1F642}long)");
                first(undefined);
                return initial && grew && neighbor && matches("(/x/)");
            }
            finally {
                stopCached();
                stopFallback();
                unset(first);
                unset(second);
            }
        });
        it("keeps a serialized object and its suffix aligned after replacement", () => {
            const object = reactive({ name: "short" });
            const suffix = reactive("tail");
            const elem = html `<p>(${object}/${suffix})</p>`;
            const stop = render(elem, "", false);
            try {
                const initial = elem.textContent === '({"name":"short"}/tail)';
                object({ name: "a longer value" });
                const replaced = elem.textContent === '({"name":"a longer value"}/tail)';
                suffix("x");
                return (initial &&
                    replaced &&
                    elem.textContent === '({"name":"a longer value"}/x)');
            }
            finally {
                stop();
                unset(object);
                unset(suffix);
            }
        });
        it("keeps queued text and attribute slots aligned when a falsy child is replaced", async () => {
            const data = reactive({ first: false, last: "tail" });
            const elem = html `<p
        data-text="(${data.first}/${data.last}/${data.first})"
      >
        (${data.first}/${data.last}/${data.first})
      </p>`;
            const stop = render(elem, "", false);
            try {
                setAsyncUpdate(data.first, true);
                data({ first: "longer", last: "x" });
                await sleep(20);
                return (elem.textContent.trim() === "(longer/x/longer)" &&
                    elem.getAttribute("data-text") === "(longer/x/longer)");
            }
            finally {
                stop();
                unset(data);
            }
        });
        it("keeps neighboring attribute bindings aligned when an empty attribute is removed", () => {
            const first = reactive("");
            const second = reactive("");
            const elem = html `<p data-text="${first}${second}"></p>`;
            const stop = render(elem, "", false);
            try {
                first(undefined);
                const absent = !elem.hasAttribute("data-text");
                second("second");
                first("first");
                return absent && elem.getAttribute("data-text") === "firstsecond";
            }
            finally {
                stop();
                unset(first);
                unset(second);
            }
        });
        it("preserves table row attributes", () => {
            const row = html `<tr id="shared-row" data-row="1">
        <td>row</td>
      </tr>`;
            const cell = html `<td data-cell="1">cell</td>`;
            const section = html `<thead>
        <tr>
          <th>head</th>
        </tr>
      </thead>`;
            return (row.localName === "tr" &&
                row.id === "shared-row" &&
                row.dataset.row === "1" &&
                cell.localName === "td" &&
                cell.dataset.cell === "1" &&
                section.localName === "thead");
        });
        it("replaces reactive content with nodes and fragments", () => {
            const value = reactive("text");
            const elem = html `<div>${value}</div>`;
            const unmount = render(elem, "", false);
            const node = html `<span>node</span>`;
            value(node);
            const nodeCondition = elem.querySelector("span") === node;
            const fragment = html `<i>one</i><b>two</b>`;
            value(fragment);
            const fragmentCondition = elem.querySelector("i")?.textContent === "one" &&
                elem.querySelector("b")?.textContent === "two";
            unmount();
            unset(value);
            return nodeCondition && fragmentCondition;
        });
        it("keeps proxy observer methods virtual and non-enumerable", () => {
            const value = reactive({ count: 1 });
            const proxy = getValue(value);
            const internalKeys = [
                "isProxy",
                "asyncUpdate",
                "observe",
                "getObservers",
                "unobserve",
            ];
            let calls = 0;
            const handler = () => calls++;
            const stop = proxy.observe("count", handler);
            const observed = proxy.getObservers().get("count")?.has(handler);
            proxy.count = 2;
            stop();
            const condition = proxy.isProxy === true &&
                internalKeys.every((key) => key in proxy) &&
                Object.keys(proxy).join(",") === "count" &&
                JSON.stringify(proxy) === '{"count":2}' &&
                observed &&
                calls === 1 &&
                !proxy.getObservers().has("count");
            unset(value);
            return condition;
        });
        it("retains all handlers for one event until unmount", () => {
            let firstCalls = 0;
            let secondCalls = 0;
            let thirdCalls = 0;
            const first = reactive({ onclick: () => firstCalls++ });
            const second = reactive({ onclick: () => secondCalls++ });
            const third = reactive({ onclick: () => thirdCalls++ });
            const button = html `<button ${first} ${second} ${third}>click</button>`;
            const unmount = render(button, "", false);
            button.click();
            const fired = firstCalls === 1 && secondCalls === 1 && thirdCalls === 1;
            unmount();
            button.click();
            unset(first);
            unset(second);
            unset(third);
            return fired && firstCalls === 1 && secondCalls === 1 && thirdCalls === 1;
        });
        it("purges detached reactive nodes", () => {
            const value = reactive("before");
            const elem = html `<p>${value}</p>`;
            const text = elem.firstChild;
            const unmount = render(elem, "", false);
            elem.remove();
            setIgnoreIsConnected(false);
            value("after");
            const purged = !internals.allNodeChanges.has(text);
            unmount();
            unset(value);
            return purged;
        });
        it("rejects a missing view root before rendering rows", () => {
            const data = reactive([{}]);
            let threw = false;
            try {
                view("#view-root-missing", data, () => html `<li>ignored</li>`);
            }
            catch {
                threw = true;
            }
            let clicked = 0;
            const button = html `<button onclick=${() => clicked++}>click</button>`;
            const unmount = render(button, "", false);
            button.click();
            unmount();
            unset(data);
            return threw && clicked === 1;
        });
        it("keeps nested view event wiring isolated", () => {
            let outerClicks = 0;
            let innerClicks = 0;
            const outerData = reactive([{}]);
            const innerData = reactive([{}]);
            const outerList = html `<ul id="nested-view-outer"></ul>`;
            const innerList = html `<ul id="nested-view-inner"></ul>`;
            const unmountOuterList = render(outerList, "", false);
            const unmountInnerList = render(innerList, "", false);
            view("#nested-view-outer", outerData, () => {
                const outerButton = html `
          <button onclick=${() => outerClicks++}>outer</button>
        `;
                view("#nested-view-inner", innerData, () => html `<button onclick=${() => innerClicks++}>inner</button>`);
                return outerButton;
            });
            outerList.querySelector("button")?.click();
            innerList.querySelector("button")?.click();
            unmountOuterList();
            unmountInnerList();
            unset(outerData);
            unset(innerData);
            return outerClicks === 1 && innerClicks === 1;
        });
        it("covers view reset, append, and replacement", async () => {
            const data = reactive([]);
            const list = html `<ul id="shared-view"></ul>`;
            const unmount = render(list, "", false);
            view("#shared-view", data, (item) => html `<li>${item.id}</li>`);
            data([{ id: 1 }]);
            await sleep(2);
            setReuseElements(true);
            data([{ id: 2 }]);
            await sleep(2);
            setReuseElements(false);
            data([{ id: 3 }, { id: 4 }]);
            await sleep(2);
            data([]);
            await sleep(2);
            const condition = list.childElementCount === 0;
            unmount();
            unset(data);
            setReuseElements(true);
            return condition;
        });
        it("wires appended html rows without rescanning the full view root", async () => {
            setReuseElements(false);
            const data = reactive([]);
            const list = html `<ul
        id="viewAppendScopedScan"
      ></ul>`;
            const unmount = render(list, "", false);
            const getAttributeNames = list.getAttributeNames;
            let fullRootScans = 0;
            list.getAttributeNames = function () {
                fullRootScans++;
                return getAttributeNames.call(this);
            };
            let clicks = 0;
            try {
                view("#viewAppendScopedScan", data, (_item, index) => html `<li onclick=${() => clicks++}>
              ${data[index].id}${document.createTextNode("tail")}
            </li>`);
                data([{ id: 1 }]);
                await sleep(5);
                fullRootScans = 0;
                data((current) => [...current, { id: 2 }]);
                await sleep(5);
                list.lastElementChild.click();
                return fullRootScans === 0 && clicks === 1;
            }
            finally {
                list.getAttributeNames = getAttributeNames;
                unmount();
                unset(data);
                setReuseElements(true);
            }
        });
        it("reuses view rows with arbitrary enumerable fields", async () => {
            setReuseElements(true);
            const data = reactive([{ id: 1, label: "old", extra: "first" }]);
            const list = html `<ul id="viewReuseGeneric"></ul>`;
            const unmount = render(list, "", false);
            view("#viewReuseGeneric", data, (_item, index) => html `<li>
            ${data[index].id}/${data[index].label}/${data[index].extra}
          </li>`);
            data([{ id: 2, label: "new", extra: "second" }]);
            await sleep(2);
            const updated = list.textContent.trim() === "2/new/second";
            unmount();
            unset(data);
            setReuseElements(true);
            return updated;
        });
        it("runs every lifecycle callback", () => {
            const elem = html `<p>lifecycle</p>`;
            let rendered = 0;
            let cleaned = 0;
            onRender(() => rendered++, elem);
            onRender(() => rendered++, elem);
            onCleanup(() => cleaned++, elem);
            onCleanup(() => cleaned++, elem);
            render(elem, "", false)();
            return rendered === 2 && cleaned === 2;
        });
        it("reports hydro attribute changes until unsubscribed", () => {
            const value = reactive("one");
            const disabled = reactive(true);
            const root = html `<section>
        <button data-value=${value} disabled=${disabled}>tracked</button>
        <button data-value=${value}>other</button>
      </section>`;
            const unmount = render(root, "", false);
            const [elem, other] = root.querySelectorAll("button");
            const names = [];
            const stop = onAttributeChange((name) => names.push(name), elem);
            value("two");
            disabled(false);
            const hydroChanges = elem.getAttribute("data-value") === "two" &&
                other.getAttribute("data-value") === "two" &&
                !elem.hasAttribute("disabled") &&
                names.join(",") === "data-value,disabled";
            elem.setAttribute("data-native", "ignored");
            const nativeIgnored = names.length === 2;
            stop();
            stop();
            value("three");
            unmount();
            unset(value);
            unset(disabled);
            return hydroChanges && nativeIgnored && names.length === 2;
        });
        it("reports rendered tree changes until unsubscribed", () => {
            const parents = [];
            const stop = onTreeChange((parent) => parents.push(parent), document.body);
            const elem = html `<p>tree change</p>`;
            const constructedWithoutSignal = parents.length === 0;
            const unmount = render(elem, "", false);
            stop();
            unmount();
            return (constructedWithoutSignal &&
                parents.length === 1 &&
                parents[0] === document.body);
        });
        it("reports replacement and removal to ancestor subscriptions", () => {
            const root = html `<section><span>before</span></section>`;
            const unmountRoot = render(root, "", false);
            const parents = [];
            const stop = onTreeChange((parent) => parents.push(parent), root);
            const replacement = html `<strong>after</strong>`;
            const unmountReplacement = render(replacement, root.firstChild, false);
            const replaced = parents.includes(root);
            unmountReplacement();
            const removed = parents.filter((parent) => parent === root).length >= 2;
            stop();
            unmountRoot();
            return replaced && removed;
        });
        it("reports view additions and resets", async () => {
            const data = reactive([]);
            const list = html `<ul id="tree-change-view"></ul>`;
            const unmount = render(list, "", false);
            const parents = [];
            const stop = onTreeChange((parent) => parents.push(parent), list);
            view("#tree-change-view", data, (item) => html `<li>${item.id}</li>`);
            data([{ id: 1 }, { id: 2 }]);
            await sleep(2);
            const appended = parents.includes(list);
            data([]);
            await sleep(2);
            const reset = parents.filter((parent) => parent === list).length >= 2;
            stop();
            unmount();
            unset(data);
            return appended && reset;
        });
        it("re-runs async watch effects", async () => {
            const value = reactive(1);
            let runs = 0;
            const stop = watchEffect(async () => {
                getValue(value);
                await Promise.resolve();
                runs++;
            });
            await sleep(2);
            value(2);
            await sleep(2);
            stop();
            unset(value);
            return runs >= 2;
        });
        it("updates scheduled nested values", async () => {
            const data = reactive({ label: "one" });
            const elem = html `<p>${data.label}</p>`;
            const unmount = render(elem, "", false);
            setAsyncUpdate(data, true);
            data({ label: "two" });
            await sleep(5);
            const condition = elem.textContent === "two";
            setAsyncUpdate(data, false);
            unmount();
            unset(data);
            return condition;
        });
        it("updates the right rows after swapping and sorting proxies", () => {
            const data = reactive([3, 1, 2, 5, 4].map((x) => ({ x })));
            const list = html `<ul></ul>`;
            for (let i = 0; i < 5; i++)
                list.append(html `<li>${data[i].x}</li>`);
            const unmount = render(list, "", false);
            const rows = getValue(data);
            [rows[0], rows[1]] = [rows[1], rows[0]];
            const swapped = list.textContent === "13254";
            rows
                .toSorted((first, second) => Number(first.x) - Number(second.x))
                .forEach((row, index) => (rows[index] = row));
            const sorted = list.textContent === "12345";
            rows.forEach((row, index) => (row.x = `n${index}`));
            const updated = list.textContent === "n0n1n2n3n4";
            unmount();
            unset(data);
            return swapped && sorted && updated;
        });
        it("still swaps rows after a tree change handler threw", () => {
            setReuseElements(false);
            const data = reactive([{ id: 1 }, { id: 2 }]);
            const rows = getValue(data);
            const list = html `<ul>
        <li bind=${data[0]}>1</li>
        <li bind=${data[1]}>2</li>
      </ul>`;
            const unmount = render(list, "", false);
            const text = () => list.textContent.replace(/\s/g, "");
            const stop = onTreeChange(() => {
                throw new Error("handler failed");
            }, list);
            let threw = false;
            try {
                rows[0] = rows[1];
            }
            catch {
                threw = true;
            }
            stop();
            const swapped = text() === "21";
            rows[0] = rows[1];
            const swappedBack = text() === "12" && rows[0].id === 1;
            unmount();
            unset(data);
            setReuseElements(true);
            return threw && swapped && swappedBack;
        });
        it("follows a proxy that is assigned over another one", () => {
            hydro.assignedA = { name: "A" };
            hydro.assignedB = { name: "B" };
            const previous = hydro.assignedA;
            const next = hydro.assignedB;
            const elem = html `<p>{{assignedA.name}}</p>`;
            const unmount = render(elem, "", false);
            hydro.assignedA = next;
            const assigned = elem.textContent === "B";
            previous.name = "stale";
            const detached = elem.textContent === "B";
            next.name = "B2";
            const followed = elem.textContent === "B2";
            unmount();
            hydro.assignedA = null;
            hydro.assignedB = null;
            return assigned && detached && followed;
        });
        it("does not add bound proxies to a bound array", () => {
            const list = reactive([1]);
            const other = reactive({ y: 1 });
            const elem = html `<p bind="${list} ${other}">x</p>`;
            const unmount = render(elem, "", false);
            const condition = getValue(list).length === 1;
            unmount();
            unset(list);
            unset(other);
            return condition;
        });
        it("releases bindings on deep plain objects and arrays", () => {
            const data = reactive({ nested: { item: { name: "x" }, list: [1] } });
            const item = html `<p bind=${data.nested.item.name}>x</p>`;
            const list = html `<p bind="${data.nested.list[0]} ${data.nested.item.name}">y</p>`;
            render(item, "", false)();
            render(list, "", false)();
            const released = ![item, list].some(internals.hydration.hasOwnership) &&
                getValue(data).nested.list.length === 1;
            unset(data);
            return released;
        });
        it("removes every bound node even when the first cleanup fails", () => {
            const item = reactive({ name: "item" });
            const first = html `<p bind=${item.name}>first</p>`;
            const last = html `<p bind=${item.name}>last</p>`;
            const failure = new Error("cleanup");
            onCleanup(() => {
                throw failure;
            }, first);
            const stopFirst = render(first, "", false);
            const stopLast = render(last, "", false);
            try {
                unset(item);
                return false;
            }
            catch (error) {
                if (error !== failure)
                    throw error;
                return (!first.isConnected &&
                    !last.isConnected &&
                    getValue(item) === undefined);
            }
            finally {
                stopFirst();
                stopLast();
                unset(item);
            }
        });
        it("reuses equal multi-owner bindings but not a replacement owner", () => {
            const first = reactive({ id: 1 });
            const second = reactive({ id: 2 });
            const third = reactive({ id: 2 });
            const make = (other) => html `<p bind="${first.id} ${other.id}">same</p>`;
            const original = make(second);
            const stop = render(original, "", false);
            try {
                const discard = render(make(second), original, false);
                discard();
                if (!original.isConnected)
                    return false;
                const next = make(third);
                const release = render(next, original, false);
                try {
                    unset(second);
                    const changed = !original.isConnected && next.isConnected;
                    unset(third);
                    return changed && !next.isConnected;
                }
                finally {
                    release();
                }
            }
            finally {
                stop();
                [first, second, third].forEach(unset);
            }
        });
        it("renders a node even if it has an isProxy property", () => {
            const child = Object.assign(document.createElement("b"), {
                isProxy: true,
            });
            const value = reactive(child);
            const elem = html `<p>${value}</p>`;
            const unmount = render(elem, "", false);
            const mounted = child.parentNode === elem;
            unmount();
            unset(value);
            return mounted;
        });
        it("releases every owner of an element on unmount", () => {
            const list = reactive([1]);
            const user = reactive({ y: 1 });
            const elem = html `<p bind="${list} ${user}">x</p>`;
            const unmount = render(elem, "", false);
            list([2]);
            user({ y: 2 });
            unmount();
            const remove = render(elem, "", false);
            unset(list);
            unset(user);
            const kept = elem.isConnected;
            remove();
            return kept;
        });
        it("tracks bound and keyed elements as owned until they unmount", () => {
            const { hasOwnership } = internals.hydration;
            const user = reactive({ y: 1 });
            const selected = reactive(0);
            const rowClass = keyedClass(selected, "on");
            const bound = html `<p bind=${user}>x</p>`;
            const keyed = h("p", { class: rowClass(1) }, "x");
            const other = h("p", { class: rowClass(2) }, "x");
            const owned = [bound, keyed].every(hasOwnership);
            const clean = !bound.hasAttribute("bind");
            const distinct = !internals.compare(keyed, other);
            for (const node of [bound, keyed, other])
                render(node, "", false)();
            const released = ![bound, keyed, other].some(hasOwnership);
            unset(user);
            unset(selected);
            return owned && clean && distinct && released;
        });
        it("renders html rows with nodes, node arrays and fragments in views", () => {
            const root = html `<div></div>`;
            const unmount = render(root, "", false);
            const label = reactive("T");
            const data = reactive([{ n: 1 }]);
            let rendered = 0;
            setReuseElements(false);
            try {
                view(root, data, (item) => {
                    const row = html `<i>${label}</i>${html `<b>${item.n}</b>`}${[
                        html `<u>${item.n}</u>`,
                    ]}`;
                    onRender(() => rendered++, row.firstChild);
                    return row;
                });
                const mounted = root.textContent === "T11" && rendered === 1;
                data([{ n: 2 }, { n: 3 }]);
                const replaced = root.textContent === "T22T33" && rendered === 3;
                label("L");
                return (mounted &&
                    replaced &&
                    root.textContent === "L22L33" &&
                    root.querySelectorAll("b").length === 2 &&
                    !root.querySelector("template"));
            }
            finally {
                setReuseElements(true);
                unmount();
                unset(label);
            }
        });
        it("reuses an element whose events are declared in another order", () => {
            const calls = [];
            const log = (entry) => () => calls.push(entry);
            const target = html `<button
        onclick=${log("old click")}
        onfoo=${log("old foo")}
      ></button>`;
            const unmount = render(target, "", false);
            const fire = (name) => target.dispatchEvent(new window.Event(name));
            try {
                render(html `<button
            onfoo=${log("new foo")}
            onclick=${log("new click")}
          ></button>`, target, false);
                const reused = target.isConnected;
                fire("click");
                fire("foo");
                const fewer = html `<button onclick=${log("last")}></button>`;
                const remove = render(fewer, target, false);
                const replaced = fewer.isConnected && !target.isConnected;
                remove();
                return reused && replaced && calls.join() === "new click,new foo";
            }
            finally {
                unmount();
            }
        });
        it("replaces one reactive handler and keeps the other events", async () => {
            const calls = [];
            const handler = reactive(() => calls.push("first"));
            const button = html `<button
        onclick=${handler}
        onfoo=${() => calls.push("foo")}
      ></button>`;
            const unmount = render(button, "", false);
            const fire = () => {
                button.dispatchEvent(new window.Event("click"));
                button.dispatchEvent(new window.Event("foo"));
            };
            try {
                fire();
                handler(() => () => calls.push("second"));
                await sleep(5);
                fire();
                unmount();
                await sleep(5);
                fire();
                return calls.join() === "first,foo,second,foo";
            }
            finally {
                unmount();
                unset(handler);
            }
        });
        it("keeps bound keyed rows in order after a swap", async () => {
            setReuseElements(false);
            const data = reactive([{ id: 1 }, { id: 2 }, { id: 3 }]);
            const list = html `<ul id="shared-keyed"></ul>`;
            const unmount = render(list, "", false);
            try {
                view("#shared-keyed", data, (_item, index) => h("li", { bind: data[index] }, data[index].id));
                const nodes = Array.from(list.children);
                const order = [1, 2, 3];
                if (nodes.length !== order.length || list.textContent !== "123")
                    return false;
                for (const [left, right] of [
                    [1, 2],
                    [0, 1],
                    [1, 0],
                    [0, 2],
                ]) {
                    [nodes[left], nodes[right]] = [nodes[right], nodes[left]];
                    [order[left], order[right]] = [order[right], order[left]];
                    data((current) => {
                        [current[left], current[right]] = [current[right], current[left]];
                    });
                    await sleep(5);
                    if (list.textContent !== order.join("") ||
                        list.children.length !== nodes.length ||
                        nodes.some((node, index) => list.children[index] !== node))
                        return false;
                }
                return true;
            }
            finally {
                unmount();
                unset(data);
                setReuseElements(true);
            }
        });
    });
    describe("bindings and cleanup regressions", () => {
        const isBound = (node) => internals.allNodeChanges.has(node);
        const fail = () => {
            throw new Error("boom");
        };
        const throws = (action) => {
            try {
                action();
            }
            catch (error) {
                return error.message === "boom";
            }
            return false;
        };
        for (const [kind, move, order] of [
            ["a null item", (data) => data[0](null), "bc"],
            ["shift()", (data) => getValue(data).shift(), "bc"],
            ["splice()", (data) => getValue(data).splice(1, 1), "ac"],
            ["unshift()", (data) => getValue(data).unshift({ id: "n" }), "nabc"],
            ["reverse()", (data) => getValue(data).reverse(), "cba"],
            [
                "a filtered copy",
                (data) => data(getValue(data).filter((row) => row.id !== "a")),
                "bc",
            ],
        ]) {
            it(`keeps rows bound when they are replaced after ${kind}`, () => {
                const data = reactive(["a", "b", "c"].map((id) => ({ id })));
                const nodes = new Map();
                for (const index of [0, 1, 2])
                    nodes.set("abc"[index], html `<p>${data[index].id}</p>`);
                const stops = [...nodes.values()].map((node) => render(node, "", false));
                try {
                    move(data);
                    let correct = true;
                    for (const round of [1, 2]) {
                        [...order].forEach((id, index) => {
                            data[index]({ id: id + round });
                            const node = nodes.get(id);
                            if (node && node.textContent !== id + round)
                                correct = false;
                        });
                    }
                    return correct;
                }
                finally {
                    stops.forEach((stop) => stop());
                    unset(data);
                }
            });
        }
        it("follows a row that moved to another list", () => {
            const from = reactive([{ id: "a" }, { id: "b" }]);
            const to = reactive([{ id: "c" }]);
            const row = html `<p>${from[0].id}</p>`;
            const stop = render(row, "", false);
            getValue(to).push(getValue(from).shift());
            from[0]({ id: "other" });
            const kept = row.textContent === "a";
            to[1]({ id: "moved" });
            const moved = row.textContent === "moved";
            getValue(to).shift();
            to[0]({ id: "again" });
            const condition = kept && moved && row.textContent === "again";
            stop();
            unset(from);
            unset(to);
            return condition;
        });
        it("isolates top-level scheduling and cancels stale writes across batches", async () => {
            const first = reactive(0);
            const second = reactive(0);
            const row = html `<p>${first}/${second}</p>`;
            const unmount = render(row, "", false);
            try {
                setAsyncUpdate(first, true);
                first(1);
                second(1);
                const isolated = row.textContent === "0/1";
                setAsyncUpdate(first, false);
                batch(() => first(2));
                await sleep(10);
                return isolated && row.textContent === "2/1";
            }
            finally {
                unmount();
                unset(first);
                unset(second);
                setGlobalSchedule(false);
            }
        });
        it("supersedes queued event handlers using the mounted listener", async () => {
            const calls = [];
            const handler = reactive(() => calls.push(0));
            const button = html `<button onclick=${handler}>first</button>`;
            const row = html `<div>${button}</div>`;
            const unmount = render(row, "", false);
            try {
                setAsyncUpdate(handler, true);
                handler(() => () => calls.push(1));
                const second = html `<button onclick=${handler}>second</button>`;
                row.append(second);
                handler(() => () => calls.push(2));
                setGlobalSchedule(false);
                handler(() => () => calls.push(3));
                button.click();
                second.click();
                await sleep(10);
                button.click();
                second.click();
                return calls.join() === "3,3,3,3";
            }
            finally {
                unmount();
                unset(handler);
                setGlobalSchedule(false);
            }
        });
        it("does not move a text write ahead of a scheduled attribute callback", async () => {
            const count = reactive(0);
            const title = reactive("before");
            const row = html `<p title=${title}>${count}</p>`;
            const unmount = render(row, "", false);
            let seen = "";
            const stop = onAttributeChange(() => (seen = row.textContent), row);
            try {
                setGlobalSchedule(true);
                count(1);
                title("after");
                count(2);
                await sleep(10);
                return seen === "1" && row.textContent === "2";
            }
            finally {
                setGlobalSchedule(false);
                stop();
                unmount();
                unset(count);
                unset(title);
            }
        });
        it("applies a scheduled write after its signal is unset or its element gets another binding", async () => {
            const status = reactive("");
            const title = reactive("before");
            const row = html `<p title=${title}>${status}</p>`;
            const unmount = render(row, "", false);
            try {
                setGlobalSchedule(true);
                status("Saved");
                unset(status);
                title("after");
                row.setAttribute("data-title", `${title}`);
                setReactivity(row);
                await sleep(10);
                return (row.textContent === "Saved" &&
                    row.title === "after" &&
                    row.getAttribute("data-title") === "after");
            }
            finally {
                setGlobalSchedule(false);
                unmount();
                unset(title);
            }
        });
        it("does not restore disposed bindings when a node is reused before flush", async () => {
            const calls = [];
            const handler = reactive(() => calls.push("initial"));
            const label = reactive("before");
            const button = html `<button onclick=${handler}>${label}</button>`;
            const sibling = html `<span>${label}</span>`;
            const stop = render(button, "", false);
            const stopSibling = render(sibling, "", false);
            try {
                setGlobalSchedule(true);
                handler(() => () => calls.push("queued"));
                label("after");
                unset(label);
                stop();
                document.body.append(button);
                await sleep(10);
                button.click();
                return (!calls.length &&
                    button.textContent === "before" &&
                    sibling.textContent === "after");
            }
            finally {
                setGlobalSchedule(false);
                button.remove();
                stopSibling();
                unset(handler);
            }
        });
        it("keeps synchronous bindings live while their mount is scheduled", async () => {
            const count = reactive(0);
            const row = html `<p title=${count}>${count}</p>`;
            const other = html `<b>${count}</b>`;
            const cancelled = html `<i>${count}</i>`;
            const stop = render(row, "", true);
            render(cancelled, "", true)();
            try {
                setAsyncUpdate(count, true);
                count(1);
                setAsyncUpdate(count, false);
                count(2);
                const pending = !row.isConnected && row.textContent === "2";
                await sleep(10);
                const mounted = row.isConnected && row.title === "2" && row.textContent === "2";
                count(3);
                return (pending &&
                    mounted &&
                    row.title === "3" &&
                    row.textContent === "3" &&
                    !isBound(other.firstChild) &&
                    !isBound(cancelled.firstChild) &&
                    !cancelled.isConnected);
            }
            finally {
                stop();
                unset(count);
            }
        });
        it("updates a single text binding inside a pending reactive fragment", async () => {
            const label = reactive("before");
            const fragment = html `<p>${label}</p><aside></aside>`;
            const row = fragment.firstChild;
            const root = reactive(fragment);
            const stop = render(root, "", true);
            try {
                label("pending");
                await sleep(10);
                const mounted = row.isConnected && row.textContent === "pending";
                label("after");
                return mounted && row.textContent === "after";
            }
            finally {
                stop();
                unset(root);
                unset(label);
            }
        });
        it("mounts a fragment replacing a pending standalone text slot", async () => {
            const slot = reactive("before");
            const stop = render(html `${slot}`, "", true);
            const next = html `<b>first</b><i>last</i>`;
            const [first, last] = next.childNodes;
            try {
                slot(next);
                await sleep(10);
                const mounted = first.isConnected && last.isConnected;
                stop();
                return mounted && !first.isConnected && !last.isConnected;
            }
            finally {
                stop();
                unset(slot);
            }
        });
        it("unmounts the latest standalone slot after node and text replacements", () => {
            const slot = reactive("start");
            const root = html `${slot}`;
            const stop = render(root, "", false);
            const next = html `<strong>next</strong>`;
            try {
                slot(next);
                const parent = next.parentNode;
                slot("updated");
                const text = parent.lastChild;
                const updated = text.textContent === "updated" && isBound(text);
                stop();
                return updated && !text.isConnected && !isBound(text);
            }
            finally {
                stop();
                unset(slot);
            }
        });
        it("does not rebind a replacement unmounted by the old root's cleanup", () => {
            const slot = reactive("start");
            const root = html `${slot}`;
            const stop = render(root, "", false);
            const next = html `<strong>new</strong>`;
            onCleanup(stop, root);
            try {
                slot(next);
                const removed = !next.isConnected && !isBound(next);
                document.body.append(next);
                slot("late");
                return removed && next.isConnected && next.textContent === "new";
            }
            finally {
                next.remove();
                stop();
                unset(slot);
            }
        });
        it("unmounts later roots replaced by an earlier root's cleanup", () => {
            const slot = reactive("start");
            const root = html `<i>first</i>${slot}`;
            const first = root.firstChild;
            const replacement = html `<b>one</b><b>two</b>`;
            const [one, two] = replacement.childNodes;
            onCleanup(() => slot(replacement), first);
            const stop = render(root, "", false);
            try {
                stop();
                return (!replacement.childNodes.length && !one.isConnected && !two.isConnected);
            }
            finally {
                one.remove();
                two.remove();
                unset(slot);
            }
        });
        it("unmounts fragment replacements, including natively detached children", () => {
            const slot = reactive("start");
            const label = reactive("label");
            const root = html `<b>first</b>${slot}<i>last</i>`;
            const first = root.firstChild;
            const last = root.lastChild;
            const stop = render(root, "", false);
            const replacement = html `<button>${label}</button><em>new</em>`;
            const [button, sibling] = replacement.childNodes;
            let cleaned = 0;
            onCleanup(() => cleaned++, button);
            try {
                slot(replacement);
                const mounted = button.isConnected && sibling.isConnected;
                button.remove();
                stop();
                stop();
                return (mounted &&
                    !first.isConnected &&
                    !last.isConnected &&
                    !sibling.isConnected &&
                    !isBound(button.firstChild) &&
                    cleaned === 1);
            }
            finally {
                stop();
                unset(slot);
                unset(label);
            }
        });
        it("keeps bindings mounted between scheduled writes", async () => {
            const count = reactive(0);
            const row = html `<p>${count}</p>`;
            const unmount = render(row, "", false);
            setAsyncUpdate(count, true);
            count(1);
            count(2);
            const second = html `<b>${count}</b>`;
            const stop = render(second, "", true);
            count(3);
            const third = html `<i>${count}</i>`;
            const stopThird = render(third, "", true);
            try {
                count(4);
                await sleep(10);
                return [row, second, third].every((node) => node.textContent === "4");
            }
            finally {
                stopThird();
                stop();
                unmount();
                unset(count);
                setGlobalSchedule(false);
            }
        });
        it("keeps a binding made before a scheduled update of a removed node", async () => {
            const count = reactive(1);
            const other = reactive("other");
            const stopOther = render(html `<i>${other}</i>`, "", false);
            const stopFirst = render(html `<p>${count}</p>`, "", false);
            setAsyncUpdate(count, true);
            count(2);
            stopFirst();
            const second = html `<p>${count}</p>`;
            const stopSecond = render(second, "", false);
            await sleep(5);
            count(3);
            await sleep(5);
            const condition = second.textContent === "3";
            setAsyncUpdate(count, false);
            stopSecond();
            stopOther();
            unset(count);
            unset(other);
            return condition;
        });
        it("updates every node when another one is bound during a batch", () => {
            const count = reactive(1);
            const first = html `<p>${count}</p>`;
            const second = html `<b></b>`;
            const stops = [render(first, "", false), render(second, "", false)];
            batch(() => {
                count(2);
                second.append(html `<i>${count}</i>`);
            });
            const condition = first.textContent + second.textContent === "22";
            stops.forEach((stop) => stop());
            unset(count);
            return condition;
        });
        for (const [kind, change, expected] of [
            ["reversing", (rows) => rows.toReversed(), "cba"],
            ["inserting", (rows) => [{ id: "n" }, ...rows], "nabc"],
        ]) {
            it(`keeps the data when ${kind} rows of a positional view`, () => {
                const root = html `<div></div>`;
                const stop = render(root, "", false);
                const data = reactive(["a", "b", "c"].map((id) => ({ id })));
                view(root, data, (_, index) => h("p", null, data[index].id));
                const kept = getValue(data)[0];
                data(change([...getValue(data)]));
                const condition = root.textContent === expected &&
                    kept.id === "a" &&
                    getValue(data)
                        .map((row) => row.id)
                        .join("") === expected;
                stop();
                return condition;
            });
        }
        for (const [kind, rows, show] of [
            ["Date", [1, 2, 3].map((time) => new Date(time)), (row) => row.getTime()],
            [
                "Map",
                [1, 2, 3].map((value) => new Map([["v", value]])),
                (row) => row.get("v"),
            ],
            [
                "mixed",
                [{ v: 1 }, new Date(2), { v: 3 }],
                (row) => row.v ?? row.getTime(),
            ],
        ]) {
            it(`shows replaced ${kind} rows in a positional view`, () => {
                const root = html `<div></div>`;
                const stop = render(root, "", false);
                const data = reactive([rows[0]]);
                view(root, data, (row) => h("p", null, show(row)));
                let correct = root.textContent === "1";
                for (const [next, expected] of [
                    [[rows[1]], "2"],
                    [[rows[2], rows[1]], "32"],
                ]) {
                    data(next);
                    correct &&=
                        root.textContent === expected &&
                            getValue(data).map(show).join("") === expected;
                }
                stop();
                return correct;
            });
        }
        it("renders replaced class rows again and keeps plain rows in place", () => {
            class Secret {
                #value;
                constructor(value) {
                    this.#value = value;
                }
                read() {
                    return this.#value;
                }
            }
            class Doubled extends Secret {
                read() {
                    return super.read() * 2;
                }
            }
            const bare = (n) => Object.assign(Object.create(null), { n });
            const root = html `<div></div>`;
            const stop = render(root, "", false);
            const data = reactive([new Secret(1)]);
            view(root, data, (row, index) => h("p", null, row.read ? row.read() : data[index].n));
            let shown = root.textContent;
            for (const row of [new Secret(2), new Doubled(3), { n: 4 }]) {
                data([row]);
                shown += root.textContent;
            }
            const node = root.firstChild;
            for (const row of [{ n: 5 }, bare(6), bare(7)]) {
                data([row]);
                shown += root.textContent;
            }
            const kept = root.firstChild === node;
            stop();
            return shown === "1264567" && kept;
        });
        it("keeps the right row bound after a pending promise moved", () => {
            const data = reactive(["a", "b", "c"].map((id) => ({ id })));
            const nodes = [0, 1, 2].map((index) => html `<p>${data[index].id}</p>`);
            const stops = nodes.map((node) => render(node, "", false));
            data[1](new Promise(() => { }));
            data[0](null);
            data[1]({ id: "new" });
            const condition = nodes.map((node) => node.textContent).join() === "a,b,new";
            stops.forEach((stop) => stop());
            unset(data);
            return condition;
        });
        it("moves bindings to an object that arrives through a promise", async () => {
            const state = reactive({ n: 1 });
            const alias = reactive(getValue(state));
            const text = html `<p>${state.n}</p>`;
            const aliased = html `<p>${alias.n}</p>`;
            const stops = [render(text, "", false), render(aliased, "", false)];
            state(new Promise(() => { }));
            state(Promise.resolve({ n: 2 }));
            await sleep(5);
            const settled = text.textContent === "2";
            state.n(3);
            const updated = text.textContent === "3";
            state(new Promise(() => { }));
            state({ n: 4 });
            const superseded = text.textContent === "4";
            stops.forEach((stop) => stop());
            unset(alias);
            unset(state);
            return settled && updated && superseded;
        });
        it("cancels only the superseded assignment of a shared promise", async () => {
            const state = reactive({ left: { n: 0 }, right: { n: 1 } });
            const node = html `<p>${state.left.n}:${state.right.n}</p>`;
            const stop = render(node, "", false);
            try {
                const pending = Promise.resolve({ n: 2 });
                state.left(pending);
                state.right(pending);
                state.left({ n: 3 });
                await pending;
                return node.textContent === "3:2";
            }
            finally {
                stop();
                unset(state);
            }
        });
        it("keeps an object bound when only a nested reference is unset", () => {
            const user = reactive({ name: "a" });
            const app = reactive({ current: getValue(user) });
            const text = html `<p>${user.name}</p>`;
            const stop = render(text, "", false);
            let seen = 0;
            observe(user.name, () => seen++);
            unset(app.current);
            user.name("b");
            const condition = text.textContent === "b" && seen === 1;
            stop();
            unset(app);
            unset(user);
            return condition;
        });
        it("removes a reactive listener when the handler becomes undefined", () => {
            let calls = 0;
            const handler = reactive(() => calls++);
            const node = html `<button onclick=${handler}></button>`;
            const stop = render(node, "", false);
            try {
                node.click();
                handler(undefined);
                node.click();
                handler(() => () => (calls += 10));
                node.click();
                return calls === 11;
            }
            finally {
                stop();
                unset(handler);
            }
        });
        it("clears omitted object fields without losing their bindings", () => {
            const state = reactive({ name: "old", title: "old" });
            const node = html `<p title=${state.title}>${state.name}</p>`;
            const stop = render(node, "", false);
            try {
                state({});
                if (node.textContent || node.hasAttribute("title"))
                    return false;
                state.name("new");
                state.title("back");
                return node.textContent === "new" && node.title === "back";
            }
            finally {
                stop();
                unset(state);
            }
        });
        it("replaces a handler inside a spread object", () => {
            const calls = [];
            const props = reactive({ onclick: () => calls.push("old") });
            const button = html `<button ${props}>x</button>`;
            const stop = render(button, "", false);
            const click = () => button.dispatchEvent(new window.Event("click"));
            getValue(props).onclick = () => calls.push("new");
            click();
            props({ onclick: () => calls.push("object"), title: "added" });
            click();
            const condition = calls.join() === "new,object" &&
                button.getAttribute("title") === "added";
            stop();
            unset(props);
            return condition;
        });
        it("does not write a field to a binding of the parent with the same name", () => {
            const state = reactive({ name: "top", user: { name: "a" } });
            const text = html `<p>${state.name}</p>`;
            const whole = html `<p>${state.user}</p>`;
            const nested = html `<p>${state.user.name}</p>`;
            const nodes = [text, whole, nested];
            const stops = nodes.map((node) => render(node, "", false));
            state.user({ name: "b" });
            const condition = nodes.map((node) => node.textContent).join() === 'top,{"name":"b"},b';
            stops.forEach((stop) => stop());
            unset(state);
            return condition;
        });
        it("releases cleared and replaced nodes when a cleanup throws", () => {
            const label = reactive("x");
            const root = html `<div></div>`;
            const stop = render(root, "", false);
            const data = reactive(Array.from({ length: 2000 }, (_, id) => ({ id })));
            const rows = [];
            view(root, data, (row) => {
                const node = h("p", null, label);
                if (row.id === 0)
                    onCleanup(fail, node);
                rows.push(node);
                return node;
            });
            const threw = throws(() => data([1, 2]));
            const refilled = root.childNodes.length === 2;
            const cleared = !rows
                .slice(0, 2000)
                .some((row) => isBound(row.firstChild));
            const previous = html `<p>${label}</p>`;
            render(previous, "", false);
            onCleanup(fail, previous);
            const next = document.createTextNode("next");
            const replaced = throws(() => render(next, previous, false));
            const condition = next.isConnected &&
                !isBound(previous.firstChild) &&
                !previous.isConnected;
            next.remove();
            stop();
            unset(label);
            return threw && refilled && cleared && replaced && condition;
        });
        it("releases the rows built before a row builder throws", () => {
            const label = reactive("x");
            const root = html `<div></div>`;
            const stop = render(root, "", false);
            const data = reactive([1]);
            const rows = [];
            view(root, data, (item) => {
                if (item === 0)
                    fail();
                const node = h("p", null, label);
                rows.push(node);
                return node;
            });
            const threw = throws(() => data([1, 2, 3, 0]));
            const condition = isBound(rows[0].firstChild) &&
                rows.length === 3 &&
                !rows.slice(1).some((row) => isBound(row.firstChild));
            stop();
            unset(label);
            return threw && condition;
        });
        it("runs every cleanup of a node after an onMount disposer throws", () => {
            let cleaned = 0;
            const node = html `<p>x</p>`;
            onMount(() => fail, node);
            onCleanup(() => cleaned++, node);
            const stop = render(node, "", false);
            const threw = throws(stop);
            // onMount does not run on the server.
            return threw !== isServerSide() && cleaned === 1;
        });
        it("keeps later mount setups and their disposers after one throws", () => {
            if (isServerSide())
                return true;
            const node = html `<p></p>`;
            let cleaned = 0;
            onMount(fail, node);
            onMount(() => () => cleaned++, node);
            const failed = throws(() => render(node, "", false));
            render(document.createTextNode("next"), node, false)();
            return failed && cleaned === 1;
        });
        it("disposes the other server renders after one cleanup throws", () => {
            if (!isServerSide())
                return true;
            const nodes = [html `<p>a</p>`, html `<p>b</p>`];
            onCleanup(fail, nodes[0]);
            for (const node of nodes)
                render(node, "", false);
            const threw = throws(disposeServerRenders);
            return threw && !nodes.some((node) => node.isConnected);
        });
        it("releases keyedClass nodes when the selection is unset", () => {
            const selected = reactive(1);
            const rowClass = keyedClass(selected, "on");
            const first = h("p", { class: rowClass(1) });
            const second = h("p", { class: rowClass(1) });
            unset(selected);
            const cleared = !first.hasAttribute("class");
            Reflect.set(hydro, selected.keys[0], 2);
            const next = h("p", { class: rowClass(1) });
            selected(1);
            const released = ![first, second].some((node) => node.className);
            discardRenderCandidate(first);
            discardRenderCandidate(second);
            selected(2);
            selected(1);
            const condition = cleared && released && next.className === "on";
            discardRenderCandidate(next);
            unset(selected);
            return condition;
        });
        it("keeps authored marker text in a cached template", () => {
            const row = (value) => html `<p>__hydro0__ ${value} __hydro6__</p>`;
            return (row("x").textContent === "__hydro0__ x __hydro6__" &&
                row("y").textContent === "__hydro0__ y __hydro6__");
        });
        it("binds methods of a replaced row to the row that stays", () => {
            const row = (count) => ({
                count,
                read() {
                    return this.count;
                },
            });
            const rows = reactive([row(1)]);
            const root = html `<div></div>`;
            const unmount = render(root, "", false);
            view(root, rows, (_, index) => h("p", null, rows[index].count));
            const kept = root.firstChild;
            rows([row(2)]);
            const [item] = getValue(rows);
            item.count = 3;
            const condition = root.firstChild === kept &&
                root.textContent === "3" &&
                item.read() === 3;
            unmount();
            return condition;
        });
        it("keeps a raw object that is assigned again free of settings", () => {
            const raw = { count: 1 };
            const state = reactive(raw);
            const node = html `<p>${state.count}</p>`;
            const unmount = render(node, "", false);
            try {
                raw.count = 2;
                state(raw);
                setAsyncUpdate(state.count, false);
                const reassigned = node.textContent === "2";
                state({ count: 3 });
                return (reassigned &&
                    node.textContent === "3" &&
                    Object.keys(raw).join() === "count");
            }
            finally {
                unmount();
                unset(state);
            }
        });
        it("lets setGlobalSchedule override earlier settings", () => {
            const state = reactive({ count: 1 });
            try {
                setAsyncUpdate(state.count, true);
                const own = getValue(state).asyncUpdate === true;
                setGlobalSchedule(false);
                return own && getValue(state).asyncUpdate === false;
            }
            finally {
                unset(state);
            }
        });
        it("discards the rows built before a duplicate key", () => {
            const rows = reactive([{ id: 1 }]);
            const root = html `<div></div>`;
            const unmount = render(root, "", false);
            let released = 0;
            view(root, rows, (item) => {
                const row = h("p", null, item.id);
                onCleanup(() => released++, row);
                return row;
            }, { key: (item) => item.id });
            const kept = root.firstChild;
            let message = "";
            try {
                rows([{ id: 2 }, { id: 3 }, { id: 2 }]);
            }
            catch (error) {
                message = error.message;
            }
            const condition = message.includes("unique key") &&
                released === 2 &&
                root.childNodes.length === 1 &&
                root.firstChild === kept;
            unmount();
            unset(rows);
            return condition;
        });
        for (const insertBefore of [false, true]) {
            it(`keeps equal children when an element replaces its own parent (insert: ${insertBefore})`, () => {
                const child = h("section", null, h("b", null, "x"), h("b", null, "x"), h("i", null, h("b", null, "x")));
                const parent = h("div", null, child);
                render(parent, "", false);
                setInsertDiffing(insertBefore);
                try {
                    const unmount = render(child, parent, false);
                    const condition = child.isConnected &&
                        child.innerHTML === "<b>x</b><b>x</b><i><b>x</b></i>";
                    unmount();
                    return condition;
                }
                finally {
                    setInsertDiffing(false);
                }
            });
        }
        it("moves observers to a nested object that inherits from a signal", () => {
            const base = reactive({ count: 1 });
            const state = reactive({ child: { count: 0 } });
            let baseCalls = 0;
            let childCalls = 0;
            observe(base.count, () => baseCalls++);
            observe(state.child.count, () => childCalls++);
            try {
                state({ child: Object.create(getValue(base)) });
                base.count(2);
                return baseCalls === 1 && childCalls === 1;
            }
            finally {
                unset(state);
                unset(base);
            }
        });
        it("runs effects in the order of their latest subscriptions", () => {
            const first = reactive(0);
            const second = reactive(0);
            const order = [];
            const stops = ["a", "b"].map((name) => effect(() => {
                order.push(name);
                getValue(second);
                if (name === "a")
                    getValue(first);
            }));
            try {
                first(1);
                second(1);
                return order.join("") === "ababa";
            }
            finally {
                for (const stop of stops)
                    stop();
                unset(first);
                unset(second);
            }
        });
        it("keeps effect subscriptions in step with the latest run", () => {
            const state = reactive({ on: true, left: 1, right: 1 });
            const other = reactive(0);
            let runs = 0;
            const stop = effect(() => {
                runs++;
                // Written before it is read, so this must not start another run.
                other(runs);
                getValue(state.on) ? getValue(state.left) : getValue(state.right);
                getValue(other);
            });
            const observed = (key) => getValue(state).getObservers().has(key);
            try {
                state.right(2);
                const skipped = runs === 1 && observed("left") && !observed("right");
                state.on(false);
                state.left(2);
                const switched = runs === 2 && !observed("left") && observed("right");
                state({ on: false, left: 3, right: 3 });
                const replaced = runs === 3;
                state.right(4);
                stop();
                state.right(5);
                return skipped && switched && replaced && runs === 4 && !observed("on");
            }
            finally {
                stop();
                unset(state);
                unset(other);
            }
        });
    });
}
