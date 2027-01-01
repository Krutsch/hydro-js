// Engine-agnostic memory-leak benchmark for hydro-js.
//
// Scenarios run in a clean Chromium instance with `window.gc` exposed by
// Playwright (see benchmark.browser.node.ts and benchmark.html). GC and heap
// readers are injected so the core stays environment-free.
//
// Metric: number of WeakRef survivors after forced GC. A reactive Node that is
// unmounted / diffed-out / unbound must become collectable. Surviving nodes ==
// leaked nodes that the library still references (reactivityMap / bindMap).
function threshold(n) {
    // Tolerate GC noise + the final loop variable that may still be on stack.
    return Math.max(5, Math.floor(n * 0.02));
}
async function settle(gc) {
    // Drain microtasks + a macrotask, GC a few times so WeakRefs clear.
    await new Promise((r) => setTimeout(r, 0));
    gc();
    await new Promise((r) => setTimeout(r, 25));
    gc();
    await new Promise((r) => setTimeout(r, 0));
    gc();
}
function countAlive(refs) {
    let alive = 0;
    for (const r of refs)
        if (r.deref())
            alive++;
    return alive;
}
export async function runScenarios(deps) {
    const { gc, heap } = deps;
    const N = deps.N ?? 3000;
    const lib = await import("./library.js");
    const { html, render, reactive, unset, hydro, setGlobalSchedule, view, getValue, onCleanup, ternary, setReuseElements, observe, watchEffect, } = lib;
    setGlobalSchedule(false); // synchronous render / update — deterministic
    const results = [];
    async function scenario(name, control, run) {
        const refs = [];
        const before = heap?.() ?? 0;
        await run(refs);
        await settle(gc);
        const alive = countAlive(refs);
        const limit = threshold(N);
        const after = heap?.() ?? 0;
        results.push({
            name,
            n: N,
            samples: refs.length,
            alive,
            limit,
            leaked: alive > limit,
            control,
            heapMB: heap ? (after - before) / 1048576 : undefined,
        });
    }
    // 1. render -> unmount of a reactive node, WITHOUT unset.
    //    One long-lived reactive isolates the *node* leak from hydro key growth.
    await scenario("render/unmount (reactive, no unset)", false, (refs) => {
        const d = reactive({ n: 0 });
        for (let i = 0; i < N; i++) {
            let e = html `<p>${d.n}</p>`;
            render(e)(); // mount then immediately unmount
            refs.push(new WeakRef(e));
            e = null;
        }
        void d; // keep proxy alive on purpose
    });
    const stagingFragments = [];
    await scenario("unmount with retained parser fragments", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const node = html `<span>${index}</span>`;
            const fragment = node.parentNode;
            if (!(fragment instanceof DocumentFragment)) {
                throw new Error("Expected a single root in a parser fragment");
            }
            stagingFragments.push(fragment);
            refs.push(new WeakRef(node));
            render(node)();
        }
    });
    if (stagingFragments.some((fragment) => fragment.firstChild)) {
        throw new Error("Retained parser fragments must be empty after unmount");
    }
    stagingFragments.length = 0;
    // 2. diff/replace churn: each render replaces the previous node (discarded).
    //    Distinct leading int forces a real diff; the reactive token is space-
    //    separated so it resolves in both browser and server-side modes.
    await scenario("diff/replace churn (discarded old nodes)", false, (refs) => {
        const d = reactive({ n: 0 });
        const host = html `<div><span>seed ${d.n}</span></div>`;
        render(host);
        let where = host.querySelector("span");
        for (let i = 0; i < N; i++) {
            const e = html `<span>${i} ${d.n}</span>`;
            refs.push(new WeakRef(where)); // old node, about to be diffed out
            render(e, where);
            where = host.querySelector("span");
        }
        host.remove();
        void d;
    });
    const textRootSignal = reactive("tracked");
    await scenario("diff an element over a reactive text root", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const text = html `${textRootSignal}`;
            render(text);
            refs.push(new WeakRef(text));
            render(html `<p>next</p>`, text)();
        }
    });
    unset(textRootSignal);
    const fragmentSignal = reactive("tracked");
    await scenario("diff an element over a consumed fragment", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const fragment = html `<aside></aside>
        <p>${fragmentSignal}</p>`;
            refs.push(new WeakRef(fragment.lastChild.firstChild));
            render(fragment);
            render(html `<article></article>`, fragment)();
        }
    });
    unset(fragmentSignal);
    const equalSignal = reactive("tracked");
    const equalElement = () => html `<p>${equalSignal}</p>`;
    const original = equalElement();
    const unmountOriginal = render(original);
    await scenario("equal render discards the incoming element", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const incoming = equalElement();
            refs.push(new WeakRef(incoming.firstChild));
            render(incoming, original);
        }
    });
    unmountOriginal();
    unset(equalSignal);
    const missingSignal = reactive("tracked");
    await scenario("render with a missing target selector", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const incoming = html `<p>${missingSignal}</p>`;
            refs.push(new WeakRef(incoming.firstChild));
            render(incoming, "#bench-missing-target");
        }
    });
    unset(missingSignal);
    // 3. bind + unmount WITHOUT unset (bindMap retains nodes).
    await scenario("bind + unmount (no unset)", false, (refs) => {
        hydro.benchBind = { v: 0 };
        for (let i = 0; i < N; i++) {
            let e = html `<p bind="{{benchBind}}">x${i}</p>`;
            render(e)();
            refs.push(new WeakRef(e));
            e = null;
        }
    });
    // 4. event listeners on detached nodes should not retain captured payloads.
    //    Keep the removed Elements alive on purpose: this isolates listener cleanup
    //    from ordinary Element GC and proves unmount releases handler closures.
    let retainedDetachedWithEvents = [];
    await scenario("event listeners + retained detached nodes", false, (refs) => {
        for (let i = 0; i < N; i++) {
            const payload = { i };
            const onClick = ((held) => () => held.i)(payload);
            const listener = i % 2 === 0 ? { event: onClick, options: { capture: true } } : onClick;
            let e = html `<button onclick=${listener}>${i}</button>`;
            render(e)();
            retainedDetachedWithEvents.push(e);
            refs.push(new WeakRef(payload));
            e = null;
        }
    });
    retainedDetachedWithEvents = [];
    const handlerSignal = reactive(() => -1);
    const liveButton = html `<button onclick=${handlerSignal}>replace</button>`;
    const unmountButton = render(liveButton);
    await scenario("replace reactive function listeners on a live node", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const payload = { index };
            refs.push(new WeakRef(payload));
            handlerSignal(() => () => payload.index);
        }
        handlerSignal(() => () => -1);
    });
    unmountButton();
    unset(handlerSignal);
    // A reactive key holding a Node is replaced by a new Node. Each replaced
    // subtree binds a long-lived key that never updates, so its trace must not
    // keep the detached subtree reachable.
    const nodeSlotUser = reactive({ name: "tracked" });
    const nodeSlot = reactive(html `<section></section>`);
    const unmountNodeSlot = render(html `<main>${nodeSlot}</main>`);
    await scenario("replace a reactive Node value", false, (refs) => {
        for (let index = 0; index < N; index++) {
            refs.push(new WeakRef(getValue(nodeSlot)));
            nodeSlot(html `<section><p>${nodeSlotUser.name}</p></section>`);
        }
    });
    unmountNodeSlot();
    unset(nodeSlot);
    unset(nodeSlotUser);
    // Keep both slots mounted: a stale second binding would retain the old node.
    const releaseSlots = [];
    await scenario("replace a shared Node with text", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const slot = reactive(document.createElement("b"));
            refs.push(new WeakRef(getValue(slot)));
            const unmount = render(html `<div><i>${slot}</i><u>${slot}</u></div>`);
            slot("done");
            releaseSlots.push(() => {
                unmount();
                unset(slot);
            });
        }
    });
    for (const release of releaseSlots)
        release();
    releaseSlots.length = 0;
    // Replacing a reactive object moves its bindings to the new object. Unmount
    // must still find and release them there: with no later update to prune
    // detached nodes, they would otherwise stay on the long-lived object.
    const replacedObject = reactive({ count: 0, tone: "low" });
    await scenario("replace a reactive object, then unmount", false, (refs) => {
        const unmounts = [];
        for (let index = 0; index < N; index++) {
            const elem = html `<p class="${replacedObject.tone}">
        ${replacedObject.count}
      </p>`;
            unmounts.push(render(elem));
            refs.push(new WeakRef(elem));
        }
        replacedObject({ count: 1, tone: "high" });
        for (const unmount of unmounts)
            unmount();
    });
    unset(replacedObject);
    // Observers move along with a replaced object. Their stop functions must
    // still reach them there, or each handler (and what it captures) stays.
    const observedObject = reactive({ count: 0 });
    await scenario("observe a replaced object, then stop", false, (refs) => {
        const stops = [];
        for (let index = 0; index < N; index++) {
            const payload = { index };
            refs.push(new WeakRef(payload));
            stops.push(observe(observedObject.count, () => payload.index));
        }
        observedObject({ count: 1 });
        for (const stop of stops)
            stop();
    });
    unset(observedObject);
    const watchedObject = reactive({ count: 0 });
    await scenario("watchEffect on a replaced object, then stop", false, (refs) => {
        const stops = [];
        for (let index = 0; index < N; index++) {
            const payload = { index };
            refs.push(new WeakRef(payload));
            stops.push(watchEffect(() => getValue(watchedObject).count + payload.index));
        }
        watchedObject({ count: 1 });
        for (const stop of stops)
            stop();
    });
    unset(watchedObject);
    const { computed, effect } = await import("./composition.js");
    const { createResource } = await import("./async.js");
    const { hydrate } = await import("./hydrate.js");
    const shared = reactive(0);
    const retained = [];
    await scenario("retained fragments release unmounted children", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const fragment = html `<p>${shared}</p>
          <i></i>`;
            refs.push(new WeakRef(fragment.firstChild));
            render(fragment)();
            retained.push(fragment);
        }
    });
    retained.length = 0;
    await scenario("superseded promises release receivers", false, (refs) => {
        const pending = new Promise(() => { });
        retained.push(pending);
        for (let index = 0; index < N; index++) {
            const state = reactive({
                child: { index },
            });
            const receiver = getValue(state);
            refs.push(new WeakRef(receiver));
            receiver.child = pending;
            receiver.child = { index: -1 };
            unset(state);
        }
    });
    retained.length = 0;
    await scenario("unset releases keyedClass nodes", false, (refs) => {
        const selection = reactive(0);
        const rowClass = lib.keyedClass(selection, "selected");
        retained.push(rowClass);
        for (let index = 0; index < N; index++) {
            const row = lib.h("li", { class: rowClass(index) });
            refs.push(new WeakRef(row));
        }
        unset(selection);
    });
    retained.length = 0;
    await scenario("retained watch stops release callbacks", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const payload = { index };
            const stop = watchEffect(() => getValue(shared) + payload.index);
            refs.push(new WeakRef(payload));
            stop();
            retained.push(stop);
        }
    });
    retained.length = 0;
    await scenario("retained observer stops release callbacks", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const payload = { index };
            const stop = observe(shared, () => payload.index);
            refs.push(new WeakRef(payload));
            stop();
            retained.push(stop);
        }
    });
    retained.length = 0;
    await scenario("retained tree stops release roots", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const node = document.createElement("main");
            const stop = lib.onTreeChange(() => { }, node);
            refs.push(new WeakRef(node));
            stop();
            retained.push(stop);
        }
    });
    retained.length = 0;
    await scenario("retained computed handles release getters", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const payload = { index };
            const derived = computed(() => getValue(shared) + payload.index);
            refs.push(new WeakRef(payload));
            derived.dispose();
            retained.push(derived);
        }
    });
    retained.length = 0;
    await scenario("retained resources release loaders", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const payload = { index };
            const resource = createResource(() => undefined, () => payload);
            refs.push(new WeakRef(payload));
            resource.dispose();
            retained.push(resource);
        }
    });
    retained.length = 0;
    await scenario("aborted pending requests release keys", false, async (refs) => {
        const pending = new Promise(() => { });
        retained.push(pending);
        const resources = Array.from({ length: N }, (_, index) => {
            const key = { index };
            refs.push(new WeakRef(key));
            return createResource(() => key, () => pending);
        });
        await Promise.resolve();
        for (const resource of resources)
            resource.dispose();
    });
    retained.length = 0;
    await scenario("native handlers on retained unmounted nodes", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const payload = { index };
            const button = lib.h("button", { onclick: () => payload.index });
            refs.push(new WeakRef(payload));
            render(button)();
            retained.push(button);
        }
    });
    retained.length = 0;
    await scenario("unmount with a throwing cleanup", false, (refs) => {
        const failure = new Error("cleanup");
        for (let index = 0; index < N; index++) {
            const node = html `<p>${shared}</p>`;
            refs.push(new WeakRef(node));
            onCleanup(() => {
                throw failure;
            }, node);
            try {
                render(node)();
            }
            catch (error) {
                if (error !== failure)
                    throw error;
            }
        }
    });
    await scenario("composition/resources release captured values", false, (refs) => {
        const keys = Object.keys(hydro).length;
        const observers = hydro.getObservers().size;
        for (let index = 0; index < N; index++) {
            const payload = { index };
            const derived = computed(() => getValue(shared) + payload.index);
            const stop = effect(() => {
                getValue(derived);
            });
            const resource = createResource(() => getValue(shared), () => payload);
            refs.push(new WeakRef(payload));
            stop();
            derived.dispose();
            resource.dispose();
        }
        if (Object.keys(hydro).length !== keys ||
            hydro.getObservers().size !== observers)
            throw new Error("Composition/resource disposal retained signal slots or observers");
    });
    unset(shared);
    const label = reactive("server");
    const activeHydration = [];
    await scenario("hydration releases detached candidates", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const host = document.createElement("div");
            host.innerHTML = '<section><input value="server"><p>server</p></section>';
            document.body.append(host);
            // Must match the server markup exactly: added whitespace is a mismatch.
            // prettier-ignore
            const candidate = html `<section><input two-way=${label}><p>${label}</p></section>`;
            const dispose = hydrate(candidate, host);
            refs.push(new WeakRef(candidate));
            activeHydration.push(() => {
                dispose();
                host.remove();
            });
        }
    });
    for (const dispose of activeHydration)
        dispose();
    activeHydration.length = 0;
    const retiredHydration = [];
    await scenario("hydration releases nodes with retained disposers", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const host = document.createElement("div");
            host.innerHTML = "<p>server</p>";
            document.body.append(host);
            const candidate = html `<p>${label}</p>`;
            const node = host.firstChild;
            const dispose = hydrate(candidate, host);
            refs.push(new WeakRef(node));
            retiredHydration.push(dispose);
            dispose();
            host.remove();
        }
    });
    retiredHydration.length = 0;
    await scenario("hydration releases replaced roots", false, (refs) => {
        for (let index = 0; index < N; index++) {
            const host = document.createElement("div");
            host.textContent = "server";
            document.body.append(host);
            const slot = reactive("server");
            const candidate = document.createDocumentFragment();
            candidate.append(html `${slot}`);
            const dispose = hydrate(candidate, host);
            const replacement = html `<p>${label}</p>`;
            slot(replacement);
            refs.push(new WeakRef(replacement));
            dispose();
            if (host.hasChildNodes())
                throw new Error("Hydrated root not removed");
            retiredHydration.push(dispose);
            unset(slot);
            host.remove();
        }
    });
    retiredHydration.length = 0;
    unset(label);
    // 5. view() registers multiple root cleanup callbacks. They must all run on
    //    unmount, otherwise the reactive view data remains reachable from hydro.
    await scenario("view unmount releases reactive data", false, (refs) => {
        for (let i = 0; i < N; i++) {
            const id = `bench-view-${i}`;
            let root = html `<ul id=${id}></ul>`;
            const unmount = render(root);
            let data = reactive([{ id: i, label: `row-${i}` }]);
            view(`#${id}`, data, (_item, index) => html `<li>${data[index].id}</li>`);
            refs.push(new WeakRef(getValue(data)));
            unmount();
            root = null;
            data = null;
        }
    });
    // 5b. Real-world list pattern: view() + ternary(shared condition) + bind,
    // with the exact run()/clear() sequence used by the js-framework-benchmark
    // keyed app (selected(null) around each data swap). This passes even
    // without the view()/ternary() fixes below, because nulling the shared
    // condition happens to force-clear its whole observer Set as a side effect
    // - kept as a faithful reproduction of the actual benchmark app for context/
    // regression coverage of that exact sequence, not as the primary guard
    // (see 5c for that).
    await scenario("view + ternary(shared) + bind: repeated create/clear (real app pattern)", false, (refs) => {
        setReuseElements(false); // matches js-framework-benchmark keyed app
        const rootId = "bench-view-realworld";
        const root = html `<ul id=${rootId}></ul>`;
        render(root);
        const selected = reactive(-1);
        const data = reactive([]);
        view(`#${rootId}`, data, (item, i) => {
            const className = ternary((val) => val === item.id, "danger", "", selected);
            const li = html `<li class=${className} bind=${data[i]}>
          ${data[i].id}
        </li>`;
            onCleanup(unset, li, className);
            refs.push(new WeakRef(li));
            return li;
        });
        const cycles = Math.max(3, Math.floor(N / 100));
        const rowsPerCycle = 25;
        let nextId = 0;
        for (let c = 0; c < cycles; c++) {
            selected(null);
            const rows = new Array(rowsPerCycle);
            for (let i = 0; i < rowsPerCycle; i++)
                rows[i] = { id: nextId++ };
            data(rows);
            data([]);
            selected(null);
        }
        root.remove();
        setReuseElements(true);
    });
    // 5c. Same as 5b but WITHOUT ever nulling the shared condition (`selected`).
    // A "currently selected id" that legitimately persists across data reloads
    // (never nulled) is at least as realistic as 5b's pattern, and is the actual
    // regression guard: reverting either fix below fails it.
    //   - Without view()'s resetViewRows (the textContent="" reset skipping
    //     runLifecyle/purgeSubtree): rows' onCleanup(unset, li, className)
    //     never runs at all, so nothing here is exercised - the <li> Elements
    //     leak (the expensive part: DOM nodes, Text children, listeners).
    //   - With resetViewRows but without ternary()'s disposer wiring: unset()
    //     now runs, and purgeSubtree's explicit bindMap/reactivityMap deletes
    //     free the <li> Elements regardless - but the observe(selected, ...)
    //     subscription itself is still never stopped, so the row Proxy (and the
    //     closure capturing it) leaks forever, smaller but unbounded.
    //   - Both together: neither leaks.
    await scenario("view + ternary(shared, never-nulled) + bind: repeated create/clear", false, (refs) => {
        setReuseElements(false);
        const rootId = "bench-view-realworld-nonull";
        const root = html `<ul id=${rootId}></ul>`;
        render(root);
        const selected = reactive(-1); // never nulled below, unlike scenario 5b
        const data = reactive([]);
        view(`#${rootId}`, data, (item, i) => {
            const className = ternary((val) => val === item.id, "danger", "", selected);
            const li = html `<li class=${className} bind=${data[i]}>
          ${data[i].id}
        </li>`;
            onCleanup(unset, li, className);
            refs.push(new WeakRef(li));
            return li;
        });
        const cycles = Math.max(3, Math.floor(N / 100));
        const rowsPerCycle = 25;
        let nextId = 0;
        for (let c = 0; c < cycles; c++) {
            const rows = new Array(rowsPerCycle);
            for (let i = 0; i < rowsPerCycle; i++)
                rows[i] = { id: nextId++ };
            data(rows);
            data([]);
        }
        root.remove();
        setReuseElements(true);
    });
    // 5d. Retained handles, partial updates and moved Proxies must not pin nodes.
    const handles = [];
    await scenario("unmount after reactive root replacement", false, (refs) => {
        const slot = reactive("start");
        const label = reactive("label");
        for (let i = 0; i < N; i++) {
            const before = html `${slot}`;
            const stop = render(before);
            const after = html `<b>${label}</b>`;
            slot(after);
            stop();
            handles.push(stop);
            refs.push(new WeakRef(before), new WeakRef(after));
            slot("start");
        }
    });
    await scenario("scheduled render handles release trees", false, async (refs) => {
        setGlobalSchedule(true);
        const unmounts = [];
        for (let i = 0; i < N; i++) {
            const previous = html `<p>old</p>`;
            document.body.append(previous);
            refs.push(new WeakRef(previous));
            handles.push(render(html `<p>new</p>`, previous));
            const elem = html `<p>unmounted</p>`;
            refs.push(new WeakRef(elem));
            unmounts.push(render(elem));
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        for (const unmount of unmounts)
            unmount();
        handles.push(unmounts);
        await new Promise((resolve) => setTimeout(resolve, 200));
        document.body.textContent = "";
        setGlobalSchedule(false);
    });
    const first = reactive("a");
    const second = reactive("b");
    await scenario("detached node with one of two keys updated", false, (refs) => {
        for (let i = 0; i < N; i++) {
            const elem = html `<p x="${first}" y="${second}"></p>`;
            const unmount = render(elem);
            refs.push(new WeakRef(elem));
            elem.remove();
            first(`n${i}`);
            unmount();
        }
    });
    const boundArray = reactive([{ x: 1 }, { x: 2 }]);
    await scenario("bind to an array signal, then unmount", false, (refs) => {
        for (let i = 0; i < N; i++) {
            const elem = html `<p bind=${boundArray}>x</p>`;
            render(elem)();
            refs.push(new WeakRef(elem));
        }
    });
    const swapped = reactive(Array.from({ length: N }, (_, x) => ({ x })));
    await scenario("swap reactive rows, then unmount", false, (refs) => {
        const list = html `<ul></ul>`;
        for (let i = 0; i < N; i++) {
            const row = html `<li>${swapped[i].x}</li>`;
            list.append(row);
            refs.push(new WeakRef(row));
        }
        const unmount = render(list);
        const rows = getValue(swapped);
        for (let i = 0; i + 1 < N; i += 2)
            [rows[i], rows[i + 1]] = [rows[i + 1], rows[i]];
        unmount();
    });
    // 6. CONTROL: non-reactive nodes must always be collectable (~0).
    await scenario("control: non-reactive", true, (refs) => {
        for (let i = 0; i < N; i++) {
            let e = html `<p>static-${i}</p>`;
            render(e)();
            refs.push(new WeakRef(e));
            e = null;
        }
    });
    // 7. CONTROL: reactive + unset already cleans today (~0).
    await scenario("control: reactive + unset", true, (refs) => {
        for (let i = 0; i < N; i++) {
            const d = reactive({ n: i });
            let e = html `<p>${d.n}</p>`;
            render(e)();
            unset(d);
            refs.push(new WeakRef(e));
            e = null;
        }
    });
    // Retained until here on purpose: these must not keep nodes alive.
    handles.length = 0;
    for (const signal of [first, second, boundArray, swapped])
        unset(signal);
    // ---- Correctness guards: the fix must not break reactivity ----
    const correctness = [];
    // reactive update still reflects in DOM, and unmount still detaches.
    {
        const d = reactive({ n: 1 });
        const e = html `<p>${d.n}</p>`;
        const u = render(e);
        d((c) => {
            c.n = 2;
        });
        const updated = String(e.textContent).includes("2");
        u();
        const detached = !e.isConnected;
        unset(d);
        correctness.push({ name: "reactive update reflects", ok: updated });
        correctness.push({ name: "unmount detaches", ok: detached });
    }
    // after a diff/replace, the NEW node is still reactive (guards purge gating).
    {
        const d = reactive({ n: 0 });
        const host = html `<div><span>seed ${d.n}</span></div>`;
        render(host);
        const first = host.querySelector("span");
        const e2 = html `<span>next ${d.n}</span>`;
        render(e2, first);
        d((c) => {
            c.n = 9;
        });
        const ok = String(host.textContent).includes("9");
        host.remove();
        unset(d);
        correctness.push({ name: "reactive after diff replace", ok });
    }
    // event listeners still fire before unmount, then unmount detaches.
    {
        let clicked = 0;
        const e = html `<button onclick=${() => clicked++}>hit</button>`;
        const u = render(e);
        e.click();
        u();
        correctness.push({ name: "event fires before unmount", ok: clicked === 1 });
        correctness.push({ name: "event unmount detaches", ok: !e.isConnected });
    }
    const pass = results.every((r) => !r.leaked) && correctness.every((c) => c.ok);
    return { results, correctness, pass };
}
export function formatReport(report) {
    const lines = [];
    lines.push("");
    lines.push("hydro-js memory benchmark");
    lines.push("=".repeat(64));
    lines.push(`${"scenario".padEnd(40)} ${"alive".padStart(7)} ${"limit".padStart(6)}  status`);
    lines.push("-".repeat(64));
    for (const r of report.results) {
        const status = r.leaked ? "LEAK" : "ok";
        const heap = r.heapMB !== undefined ? `  Δheap ${r.heapMB.toFixed(1)}MB` : "";
        lines.push(`${r.name.padEnd(40)} ${String(r.alive).padStart(7)} ${String(r.limit).padStart(6)}  ${status}${heap}`);
    }
    lines.push("-".repeat(64));
    for (const c of report.correctness) {
        lines.push(`${c.name.padEnd(40)} ${c.ok ? "ok" : "FAIL"}`);
    }
    lines.push("=".repeat(64));
    lines.push(report.pass ? "RESULT: PASS" : "RESULT: FAIL (leaks present)");
    lines.push("");
    return lines.join("\n");
}
