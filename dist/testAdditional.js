import { traceUpdates } from "./debug.js";
import { createHTMLTag, discardRenderCandidate, getAttributeBindings, setReactivity, setShouldSetReactivity, } from "./library.js";
import { diffPerf, summarizeFirstPaint, toPerfBaseline, } from "./benchmark.perf.js";
export function registerAdditionalTests(api, sleep) {
    const { html, describe, it, h, render, reactive, unset, getValue, setReuseElements, setIgnoreIsConnected, setAsyncUpdate, watchEffect, onRender, onCleanup, onAttributeChange, onTreeChange, hydro, view, internals, } = api;
    describe("shared coverage additions", () => {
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
            const firstPaintDelta = diffPerf(operationRegression, baseline).firstPaintDeltas[0];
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
        it("keeps legacy marker substitution consistent across slot counts", () => {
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
                return (first.getAttribute("data-text") === "after|after|$&|four|five" &&
                    first.textContent.trim() === "after|after|$&|four|five" &&
                    second.getAttribute("data-text") === "different|after|$&|four|five" &&
                    second.textContent.trim() === "second|after|$&|four|five" &&
                    sparse.getAttribute("data-text") === "after|after" &&
                    sparse.textContent.trim() === "after|after");
            }
            finally {
                stopFirst();
                stopSecond();
                stopSparse();
                unset(middle);
            }
        });
        it("keeps dense marker replacement sequential for assembled and overlapping tokens", () => {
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
                ["two", "two", ...fields].join("|") &&
                overlapping.textContent === "onetwo__hydro2twohydro3__five");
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
}
