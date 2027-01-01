# hydro-js

> A lightweight reactive UI library via template literal tags.<br> Support in all modern Browsers and with Server-Side Rendering!

**Building an app with a coding agent?** Start with the [hydro-js guide](skills/hydro-js/SKILL.md).
It ships with the package. Add this line to your app's `AGENTS.md`:

> Before writing or changing Hydro UI code, read `node_modules/hydro-js/skills/hydro-js/SKILL.md` and follow the examples for the installed version.

## Installation

To bootstrap a new app:

```properties
$ npm init hydro-app@latest <project> // or npx create-hydro-app@latest <project>
```

or integrate in an existing app:

```properties
$ npm install hydro-js
import { render, html } from 'hydro-js';
```

Alternatively you can use a CDN:

```html
<link
  rel="modulepreload"
  href="https://unpkg.com/hydro-js@2.4.1/dist/reactivity.js"
/>
<script type="module">
  import { render, html } from "https://unpkg.com/hydro-js@2.4.1";
</script>
```

For direct native-ESM loading (without an app bundler), preload the shared
runtime module from the same package version and origin as the Hydro entry. This
lets the browser fetch it alongside `library.js` instead of waiting to discover
it in the entry module. For a locally served package, use its `dist/reactivity.js`
URL:

```html
<link rel="modulepreload" href="/vendor/hydro-js/dist/reactivity.js" />
```

Bundlers generally resolve and bundle this module graph for you.

For a no-bundler page that uses only the core `hydro-js` API, the self-contained
standalone build loads in a single request:

```html
<script type="module">
  import {
    render,
    html,
  } from "https://unpkg.com/hydro-js@2.4.1/dist/library.standalone.min.js";
</script>
```

It bundles its own reactive runtime, so its signals are not shared with
`hydro-js/reactivity`, `hydro-js/renderer`, `composition`, `async`, `hydrate`, `debug`, or
`jsx-runtime`. Use `library.js` or `library.min.js` with those entries.

### TypeScript and JSX

Types ship with the package. Pass a signal to a template to keep it live;
`getValue(signal)` reads its current value once. This works under `strict`:

```ts
import { getValue, html, reactive, render } from "hydro-js";

const count = reactive(0);
const button = html<HTMLButtonElement>`<button
  onclick=${() => count((n) => n + 1)}
>
  Clicked ${count} times
</button>`;
const unmount = render(button, "#app", false); // replaces #app immediately
console.log(getValue(count));
```

`html` returns `Element | DocumentFragment | Text` by default. The optional type
argument describes a known root, not a runtime check. For typed component props,
import `ReactiveSignal<T>` (writable) or `ReadableSignal<T>` (also accepts
computed values) from `hydro-js`.

For JSX, set the automatic runtime in `tsconfig.json`:

```json
{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "hydro-js" } }
```

Event props use the lowercase DOM names, such as `onclick` and `oninput`.

## What's New in 2.3.0

- [Custom renderers](#custom-renderers-experimental) share signals with the DOM
  runtime and support DOM-free hosts.
- [Reactive composition](#reactive-composition-experimental) adds dynamic
  effects, read-only computed values, and explicit batching in an optional entry.
- [Async resources](#async-resources-experimental) add cancellation, state,
  reload, and disposal without changing direct promise assignment.
- [Hydration](#hydration-experimental) adopts matching server nodes through an
  optional entry. Existing marker activation and `render()` are unchanged.
- `dist/library.standalone.min.js` loads the core API without a second module
  request.

## What's New in 2.0.0

### Upgrading from 1.x

**Template event handlers.** Hydro can now refresh a handler without replacing its DOM node. It registers a stable listener object, so `removeEventListener("click", handleClick)` no longer removes a callback interpolated as `onclick="${handleClick}"` in `html()`. Keep template handlers when Hydro should manage their lifetime. For a listener you need to remove yourself, omit the template handler and register the callback directly:

```js
import { html, render } from "hydro-js";

const button = html`<button type="button">Save</button>`;
const handleClick = () => console.log("Saved");

render(button, undefined, false);
button.addEventListener("click", handleClick);
```

Later, to stop handling clicks without unmounting the button:

```js
button.removeEventListener("click", handleClick);
```

When a render might reuse an existing element, use [`onMount()`](#onmount) to register on the committed element rather than on a template candidate. Return a disposer to remove the listener on unmount.

**Multiple selects.** Two-way bindings on `<select multiple>` now report an array of selected option values, including `[]` when nothing is selected. Update consumers that expect a single string.

### New APIs and Tools

- [`onMount()`](#onmount) pairs setup on a committed browser element with teardown for listeners, observers, and widgets.
- [`view()`](#view) accepts an `Element` or a selector. Pass `{ key }` as the fourth argument to retain rows whose key and item reference are unchanged and minimize DOM moves. Existing three-argument calls still use positional rendering.
- [`discardRenderCandidate()`](#discardrendercandidate) releases bindings and listeners when a router or other integration abandons a prepared tree before mounting it.
- [`createHTMLTag()`](#scoped-parsing) can disable wiring for one tag without changing the app's settings. It also accepts a [Trusted Types policy](#trusted-types).
- [`getAttributeBindings()`](#getattributebindings) gives component libraries a read-only binding snapshot without using internal maps.
- [`hydro-js/debug`](#development-diagnostics) is an optional entry point for scoped update timings and DOM-write counts. The package also ships a separate minified ESM build at `dist/library.min.js`.
- The [cancellable reads recipe](docs/cancellable-reads.md) shows how to abort superseded or unmounted requests without a new runtime API. Ignoring obsolete promise results does not cancel the underlying work.

### Other Changes

- Replacing a reactive object or array preserves its bindings and observers. Nested reactive calls write to their own path; `.setter()` still works. Reassigned or unset promises no longer publish obsolete results or errors.
- The [`render()`](#render) unmount handle cancels pending renders and runs cleanup even after native DOM removal. Native removal alone still does not trigger Hydro cleanup.
- Template caching and large-tree diffing do less work. With [`setInsertDiffing(true)`](#setinsertdiffing), connected renders use state-preserving moves where the browser supports `moveBefore()`.

See the [changelog](CHANGELOG.md#200-2026-12-02) for the full release notes.

## Custom Renderers (Experimental)

`hydro-js/renderer` lets Hydro signals drive a live node tree without a browser
or DOM shim. Provide a host adapter and a root from that host. The default DOM
API and HTML SSR are unchanged. Signals from the two entry points can be shared
when both are imported from the same Hydro installation.

Run the [terminal counter](examples/terminal-counter.ts) from a checkout:

```sh
npm run build && npm exec -- tsc -p examples && node examples/terminal-counter.js
```

Use `+`/`-` or the up/down arrow keys to change the count, `r` to reset, and `q`
to quit. The example uses Node's built-in terminal APIs and needs no DOM shim.

The [Canvas layer stack](examples/canvas-layers.html) uses a Canvas 2D host.
Switch the front layer with the radios or by clicking a plate, toggle the hatch
bitmap, and unmount and remount the scene to exercise cleanup.

The [scene](examples/canvas-scene.tsx) declares its own `<plate>` and `<hatch>`
tags. Its [TypeScript config](examples/tsconfig.json) compiles JSX to calls to the
renderer instance's `h` factory, with no import of Hydro's DOM JSX runtime.

```sh
npm run build
npm exec -- tsc -p examples
npm exec -- serve --listen tcp://127.0.0.1:4173 .
```

Open the [Canvas-only demo](http://127.0.0.1:4173/examples/canvas-layers) or
[Canvas and DOM together](http://127.0.0.1:4173/examples/canvas-layers?view=shared).
In shared mode, both views read and update the same front-layer signal. Unmount
either view, change the layer from the other, and remount to see the current
selection. Canvas-only mode does not load Hydro's DOM renderer.

`npm test` checks node ordering and binding cleanup against the terminal and
Canvas adapters, and verifies Canvas resource disposal and independent DOM and
Canvas mounts in Chromium, Firefox, and WebKit.

```ts
import { createRenderer, reactive } from "hydro-js/renderer";
import { host, root } from "./my-host.js";

const ui = createRenderer(host);
const count = reactive<number>(0);

const unmount = ui.mount(root, () =>
  ui.h(
    "row",
    null,
    ui.h(
      "button",
      {
        onPress: () => count((value: number | undefined) => (value ?? 0) + 1),
      },
      "Increment",
    ),
    ui.bind(count, (value) => `Count: ${value ?? 0}`),
    ui.block(count, (value) => (value ? ui.h("label", null, "Active") : null)),
  ),
);
```

`h()` creates a real host element and must run within a synchronous `mount()`
or `block()` builder. Strings and numbers become text; arrays are flattened;
`null`, `undefined`, and booleans are ignored as static children. A node may
appear only once in the build that created it. `mount()` appends its output
without clearing the caller-owned root. Its disposer is idempotent and does not
unset inputs or remove other mounts.

`bind(signal, project?)` updates a single prop or text node in place. Text
bindings accept strings, numbers, booleans, and nullish values (empty text).
`block(signal, build)` replaces only its own children at a stable anchor. A
failed build leaves the previous branch in place. Updates are batched into a
microtask per mount. An unset source reads as `undefined`; the binding remains
subscribed and sees later writes. Use top-level signals and replace the top-level
value to publish object or list changes. Nested paths and Promise-valued bindings
are not supported.

Read-only computed and resource handles from the optional entries below are
also accepted by `bind()` and `block()`. Their disposal does not dispose a
mount; an unset/disposed binding reads as `undefined`.

A `RendererHost<Root, Element, Text, Anchor>` supplies:

- `createElement(tag)`, `createText(value)`, and `createAnchor()`, each returning
  a fresh object. Anchors are ordered but not visible.
- `insert(parent, node, before)` and `remove(parent, node)`. A `null` anchor means
  append. `insert` can move a node without destroying it. Do not reparent
  Hydro-owned nodes externally.
- `setText(node, value)` and `patchProp(node, name, previous, next)`. The host owns
  event dispatch and receives raw prop values, including functions. `undefined`
  means removal, including when Hydro releases applied props on unmount.
- Optional `disposeNode(node)` to release resources once the node is detached.

Host operations are synchronous and should throw before mutation if they cannot
complete. Hydro rolls back successful insertions when a build fails and cancels
pending bindings before releasing a branch. Queued errors are thrown after
other pending bindings have been processed. Do not write signals from builders
or projections. Custom renderers do not use `html()`, the default JSX runtime,
hydration, or keyed `view()`.

## Examples

- [Simple Counter](https://stackblitz.com/edit/hydro-simple-counter)
- [Reactive CSS](https://stackblitz.com/edit/hydro-reactive-styles)
- [Two Way Data Binding](https://stackblitz.com/edit/hydro-two-way-data)
- [Show](https://stackblitz.com/edit/hydro-show-ternary)
- [Destructure Attributes](https://stackblitz.com/edit/hydro-destructure-attributes)
- [Ternary](https://stackblitz.com/edit/hydro-ternary)
- [Promise Handling](https://stackblitz.com/edit/hydro-promise)
- [Nested Reactivity](https://stackblitz.com/edit/hydro-nested-reactivity)
- [Nested Reactivity 2](https://stackblitz.com/edit/hydro-nested-reactivity-2)

## Concept

There are multiple things this library can do. The first thing is generating HTML from strings. This is mostly done by the `Range Web API`. There are already ways to do that, like `Element.insertAdjacentHTML()`, but this has some drawbacks, as it does not create Table Elements, like `<colgroup>`, `<tbody>`, `<tfoot>`, `<thead>` and `<tr>`. Furthermore, the html function deals with inline events, objects, Handlebars / {{ Mustache }} etc. Using this function will feel like writing JSX without a build step.

The render function is used for mounting and unmounting Elements to/from the DOM and for executing lifecycle hooks. Optionally, it can diff both HTML Trees and reuse Elements (optionally too). This is not using a virtual DOM.

Scheduled renders and reactive DOM updates use `scheduler.postTask()` at user-blocking priority. Small batches of detached view rows are cleaned up at background priority. Browsers without `postTask()` use timers for both.

In order to make the DOM reactive, `ES6 Proxy` objects are being used to map data against an array of DOM Elements. Whenever the <em>setter</em> is being called, the Proxy will check the mapping and update the DOM granularly. No re-renders are needed!

Almost all intern maps are using `WeakMap` with DOM Elements or Proxy objects as keys and thus memory is cleared efficiently.

## Documentation

### Reactive composition (Experimental)

Import these APIs from `hydro-js/composition`, not the root entry. They use the
same signals as both renderers and do not require a DOM:

```js
import { reactive, getValue, unset } from "hydro-js/renderer";
import { effect, computed, batch } from "hydro-js/composition";

const first = reactive(1);
const second = reactive(2);
const total = computed(() => getValue(first) + getValue(second));
const stop = effect(() => {
  console.log(getValue(total));
});

batch(() => {
  first(3);
  second(4);
}); // one effect update, with total 7

stop();
total.dispose();
unset(first);
unset(second);
```

`effect(callback)` runs synchronously, recollecting synchronous reads on every
run. Use its `onCleanup` argument, or return a disposer, to release each run's
resources before rerunning and when stopped. Registration must be synchronous.
The returned stop function is idempotent. Cleanup reads and writes made through
signal setters do not become dependencies. Nested effects require explicit
ownership, for example `onCleanup(effect(...))`; there is no implicit scope.
Async effect callbacks and async computed getters are unsupported.

`computed(getter)` eagerly calculates a cached, read-only handle. Consumers
share the calculation, and `Object.is`-equal outputs do not notify them.
`null` and `undefined` are data, not destructive unset operations. Use
`getValue`, `observe`, HTML/JSX bindings, or custom-renderer bindings to consume
the handle; do not use it as a two-way input. Writes throw. `dispose()` releases
its subscriptions and value; subsequent reads return `undefined`. Dispose
owned consumers before their computed source. This does not dispose its inputs.

`batch(fn)` keeps writes immediately readable, settles computed values before
effects, and coalesces observer notifications and DOM publications at the
outermost boundary. Reads of computed values inside a batch see current inputs.
It is not a rollback transaction and does not span `await`. If the callback
throws, pending work is still drained and the error propagates. Failed
computations release their subscriptions and cleanup; cycles throw rather than
running indefinitely. Multiple failures can produce an `AggregateError`.

The first `effect()`, `computed()`, or `batch()` call (including calls made by
`hydrate()` and `createResource()`) adds a small cost to every later reactive
write. The first `effect()` or `computed()` also instruments reactive reads.
Both hooks stay installed for the page's lifetime.

The existing first-run-only `watchEffect` contract is unchanged. Own an effect
with `onMount(() => effect(...), element)`, and explicitly dispose owned computed
values in the same mount's cleanup.

### Async resources (Experimental)

`hydro-js/async` exports `createResource(source, loader)`. The source is
synchronously tracked; `undefined` means idle. The loader starts in a microtask
outside source tracking and receives `(key, { signal })`. It may return a value
or a promise. Source/loader failures become observable error state.

```js
import { reactive, getValue } from "hydro-js/renderer";
import { createResource } from "hydro-js/async";

const query = reactive("");
const results = createResource(
  () => getValue(query).trim() || undefined,
  async (query, { signal }) => {
    const response = await fetch(`/api/search?q=${encodeURIComponent(query)}`, {
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  },
);
```

The result has a read-only `state` signal, `reload(): boolean`, and an idempotent
`dispose()`. State is one discriminated union:

- `{ status: "idle" }`
- `{ status: "pending", previous?: { value } }`
- `{ status: "ready", value }`
- `{ status: "error", error, previous?: { value } }`

Successful empty strings, `null`, and `undefined` remain successes. Refreshes
and failures preserve the last successful value in `previous`. Reload requests
source reevaluation and reports whether the currently evaluated source has a
key. Reevaluation is deferred inside a batch; reloading after disposal throws.
Source changes and disposal abort the previous request. Hydro checks the
request's abort signal before publishing, even when a loader ignores cancellation.
A current error named `AbortError` is not silently suppressed.

There is no cache, automatic retry, mutation framework, or Suspense. Return the
resource's disposer from `onMount` or dispose it explicitly. The
[cancellable reads recipe](docs/cancellable-reads.md) shows accessible status and
retry UI, as well as the dependency-free manual alternative.

### Dedicated workers (Experimental)

`hydro-js/worker` moves expensive calculations off the page so that typing and
scrolling stay responsive. It has no DOM or signal imports and works without
Rust or Wasm.

**Use it** to search, sort, parse or aggregate data when a single calculation
blocks the page for longer than a frame (about 16 ms on your target devices),
especially if the same data is queried repeatedly. **Do not use it** for
ordinary DOM updates or small lists: messages add latency, and a worker cannot
access the DOM. See the [measurements](docs/worker-comparison.md).

Keep the data in the worker and send back indexes instead of whole rows:

```ts
// search.worker.ts
import { exposeWorker, type WorkerContext } from "hydro-js/worker";

let labels: string[] = [];
const operations = {
  replace(snapshot: string[]) {
    labels = snapshot;
  },
  patch({ index, label }: { index: number; label: string }) {
    labels[index] = label;
  },
  async search(query: string, { transfer, signal }: WorkerContext) {
    const matches: number[] = [];
    for (let i = 0; i < labels.length; i++) {
      if (i && i % 16384 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        signal.throwIfAborted();
      }
      if (labels[i].includes(query)) matches.push(i);
    }
    const indexes = Uint32Array.from(matches);
    transfer.push(indexes.buffer);
    return indexes;
  },
};
export type Search = typeof operations;
exposeWorker(operations);
```

```ts
// Page, with both files compiled to JavaScript
import { createWorkerClient } from "hydro-js/worker";
import type { Search } from "./search.worker.js";

const client = createWorkerClient<Search, "replace" | "patch">(
  new Worker(new URL("./search.worker.js", import.meta.url), {
    type: "module",
  }),
);
try {
  const labels = ["pear", "apple"];
  await client.update("replace", labels);
  labels[0] = "pineapple";
  await client.update("patch", { index: 0, label: labels[0] });
  const indexes = await client.run("search", "apple");
  document.body.append(Array.from(indexes, (i) => labels[i]).join(", "));
} finally {
  client.dispose();
}
```

- **Starting:** pass a `Worker`, or a `URL` to start a module worker. Bundlers
  usually need the explicit `new Worker(new URL(...))` above to find the file.
- **Reads:** `run(name, input, { signal }?)`. One call runs at a time, and only
  the newest waiting read **per name** is sent. Superseded reads reject with
  `AbortError`.
- **Writes:** `update(name, input, { transfer }?)`. Every update runs in order
  and invalidates older reads. A failed update or a crash closes the client,
  because the worker's data can no longer be trusted. A failed read rejects only
  that call. Nothing falls back to the page.
- **Types:** the optional second type argument lists **all** writes. TypeScript
  then rejects `run("replace", ...)` and `update("search", ...)`. Handlers
  without parameters need no input: `client.run("count")`.
- **Cancelling:** the caller's promise rejects immediately. The handler only
  notices if it yields to a new task between chunks, as above; awaiting a
  resolved promise is not enough. A synchronous sort or Wasm call always
  finishes, and the next request waits for it.
- **Data:** send plain data, not signals, proxies or DOM nodes, and do not change
  queued inputs. `client.update("load", ids, { transfer: [ids.buffer] })` moves
  the buffer instead of copying it, which detaches it on the page. Transfer
  fresh result buffers, not data the worker still needs.
- **Errors:** handler errors keep their name, message and stack (when available)
  and add `cause.operation`. They are not instances of the original class.

As a `createResource` loader, use
`(query, { signal }) => client.run("search", query, { signal })`. Keep one client
alive across searches, and dispose the resource before the client. The
[on-demand search](examples/hybrid-search.ts) and its
[worker](examples/rows.worker.ts) also start the worker lazily and send a new
snapshot only after the rows changed.

### Hydration (Experimental)

`hydro-js/hydrate` exports
`hydrate(candidate: Element | DocumentFragment, container: Element): () => void`
and `HydrationMismatchError`. It is not a root export. Given server markup such
as `<div id="counter"><button>0</button></div>`:

```js
import { html, reactive, getValue } from "hydro-js";
import { hydrate } from "hydro-js/hydrate";

const count = reactive(0);
const increment = () => count(getValue(count) + 1);
const candidate = html`<button onclick=${increment}>${count}</button>`;
const container = document.getElementById("counter");
if (!container) throw new Error("Missing counter island");
const unmount = hydrate(candidate, container);
```

The detached candidate supplies bindings, handlers, and lifecycle ownership.
It must be a root or a child of a detached document fragment in the same DOM
realm. The container's children must match its structure and initial content.
Hydration validates the whole island before committing. A mismatch reports a
path and leaves both trees untouched; the caller must render or discard the
unused candidate. No implicit remount occurs in core.

Matching elements and existing text nodes are reused. Serialized adjacent text
is split when necessary, retaining the original first text node; empty dynamic
text slots can be inserted. Already split, ambiguous text boundaries are
rejected. Edited inputs, selections, focus, selects, textareas, and open
disclosures are preserved. Edited two-way controls initialize writable client
state before DOM publication; conflicting edits to the same source are rejected.

Use the committed element supplied to `onMount`, not a captured candidate node.
After success the candidate's ownership is consumed. The disposer follows
signal-driven replacements of the adopted roots and releases their bindings
and lifecycle resources, even after native DOM removal. Repeated activation is
rejected during setup and until disposal. On the server, `disposeServerRenders()`
also releases the island for a fresh candidate. Activation/setup failures
propagate and release partial ownership; unlike validation failures, they may
have already split text or reconciled client state.

Registered custom elements, shadow roots, templates, and pre-initialized
`view()` trees are adapter boundaries. Only Hydro-managed handlers are
transferred. There is no serialized manifest, event replay, streaming, or
automatic initial-data transfer/cache. Pass the server's public initial data to
the client factory explicitly. Astro activation and mismatch policy belong to
`hydro-js-integrations`; its updated adapter requires this optional entry.

### Experimental compiled client templates

`createCompiledTemplate(markup, setup, policy?)` lazily parses one trusted,
static element tree and returns a factory that clones it for each render.
Synchronous `setup(root, values)` receives the fresh tree, never an existing row.
Generated code uses `bindCompiledValue(node, value, attribute?)` at known DOM
paths. The factory initializes two-way selects after their options are wired and
marks successfully initialized trees as wired so `view()` does not scan them
again. Failed setup clears installed native handlers and disposes partial bindings.

The optional [Trusted Types policy](#trusted-types) approves the full static
markup on the first parse. Hydro never installs a default policy. When Trusted
Types are enforced, generated calls must pass the caller's policy explicitly;
keep using `h()` where the generator cannot supply one.

These experimental APIs are intended for the `compileClient()` backend in
`hydro-js-integrations` and require Hydro 2.2.0 or newer. Dynamic primitive text
is assigned as text, not parsed as HTML. Non-scalar reactive values remove a
named attribute instead of expanding into other attributes. Native event
properties only accept non-reactive functions or nullish values and retain `h()`
semantics, including `return false`. Static markup is trusted compiler output,
not a sanitizer or a hydration API. Keep using `h()` or `html()` for dynamic tree
structure and unsupported compiler features.

#### Compact keyed lists (experimental)

`hydro-js/compiled` is a small runtime for **compiler output**. It supports
two kinds of keyed list: `keyedList` for writable field signals and
`keyedRecords` for immutable records. Both keep the same elements through
moves and edits. See the [size, CPU and memory comparison](docs/worker-comparison.md#compiled-entry).
Prefer `view()` if you do not control compilation.

This runtime requires Hydro 2.5.0 or newer and a `hydro-js-integrations` build
that emits compact event slots. Integrations 2.2.4 does not. Call
`compileClient(source, { entries: ["Item"], runtime: "auto" })`. Compile classic
`h` calls or lower JSX to `h` first. Import only `h` from the root entry in the
template module. The compiler can remove that import for static markup with
primitive, signal or record-field text and native event functions. Dynamic attributes,
`bind`, other root imports or uncompiled `h` references keep the full runtime.
Only compact templates work with these lists. In `"auto"` mode, a named
`keyedList` or `keyedRecords` import in the same module turns a full-runtime
fallback into a build error. Put incompatible templates in another module.

```ts
import { h } from "hydro-js";
import { keyedList } from "hydro-js/compiled";
import { reactive, unset, type ReactiveSignal } from "hydro-js/reactivity";

function Item(title: ReactiveSignal<string>, pick: () => void) {
  return h("li", null, h("button", { onclick: pick }, title));
}

export function mount(root: HTMLUListElement) {
  const selected = reactive(-1);
  const list = keyedList<{ id: number; title: string }, number>(root, {
    key: (item) => item.id,
    selection: { value: selected, className: "active" },
    render: (row, id) => Item(row.title, () => selected(id)),
  });
  list.append([
    { id: 1, title: "Tea" },
    { id: 2, title: "Coffee" },
  ]);
  list.swap(0, 1);
  list.at(0).title.setter("Espresso");
  return () => {
    list.dispose();
    unset(selected);
  };
}
```

`keyedList` copies flat records into stable signal slots. `at(index)` follows
display order; keep a field signal to follow the same item through moves.

If you already replace whole records, `keyedRecords` avoids a signal and
subscription for each displayed field. Type the component's first argument
as `RecordFields<Product>` and use the component itself as `render`.

```ts
import { h } from "hydro-js";
import { keyedRecords, type RecordFields } from "hydro-js/compiled";

type Product = { id: number; title: string };

function Item(field: RecordFields<Product>) {
  const title = field("title");
  return h("li", null, title);
}

export function mount(root: HTMLUListElement) {
  const list = keyedRecords<Product, number>(root, {
    key: (item) => item.id,
    render: Item,
  });
  list.append([
    { id: 1, title: "Tea" },
    { id: 2, title: "Coffee" },
  ]);
  list.replace(1, { ...list.at(1), title: "Espresso" });
  return () => list.dispose();
}
```

`field("title")` returns a `RecordField<string>` text binding, not a string or
signal. Assign it to a local before the compiled `h` or JSX return.
`keyedRecords` keeps the supplied objects by reference. Do not mutate them.
`at(index)` returns a read-only record, not signals. Use `replace(index, next)`,
not `.setter()`, even if your editor offers it. The replacement must have the
same key. Only changed text in that row is updated. `render` does **not** run
again; use its second argument (the stable key) in event callbacks.

Both lists own an initially empty container. Keys must be unique and stable.
`remove(key)` and `clear()` dispose removed bindings. `dispose()` also stops
selection tracking. Do not mutate the container or unset its rows yourself.
Text updates are synchronous; use ordinary Hydro for general DOM bindings,
hydration, lifecycle hooks or Trusted Types policies. For standalone compact
templates call `disposeCompiled(element)` when finished.

### html

args: `string`<br>
returns: `DocumentFragment | Element | Text`

Takes a string and transforms it to HTML. Used for internal bookkeeping too.

Use `html` with trusted markup. Interpolated strings can be parsed as markup; template caching is not sanitization. To display untrusted text, create the element first, then assign its `textContent` directly.

Hydro manages interpolated event handlers. For listeners you need to remove by callback, [register them directly with the DOM](#upgrading-from-1x).

#### Example

```js
html`<p>Text</p>`;

const message = html`<p></p>`;
message.textContent = textFromResponse;
render(message);
```

#### Trusted Types

Under `require-trusted-types-for 'script'`, use `createHTMLTag(policy)` with an application-owned policy. Hydro does not register a default policy. The returned tag checks the assembled markup on every call, including table fragments, without using the compiled template cache.

```js
import { createHTMLTag, render } from "hydro-js";

const allowedMarkup = new Set(["<p>Static help text</p>"]);
const rules = {
  createHTML(markup) {
    if (!allowedMarkup.has(markup)) throw new TypeError("Unapproved markup");
    return markup;
  },
};
const policy =
  globalThis.trustedTypes?.createPolicy("app-markup", rules) ?? rules;
const checkedHTML = createHTMLTag(policy);
render(checkedHTML`<p>Static help text</p>`);
```

Allow the named policy in your site's CSP. The policy covers the string sent to the HTML parser, not inserted `Node` objects or later reactive attribute writes. For untrusted text, use `textContent` or an `h()` text child; sanitize untrusted rich HTML separately.

#### Scoped Parsing

Use a tag with `reactivity: false` to parse trusted markup without installing bindings or template listeners during parsing. `reactivity: true` enables wiring during parsing, even if the global setting is off. Omitting it uses the global setting. This option does not change `html()` or later wiring by `setReactivity()` or positional `view()`.

```js
import { createHTMLTag } from "hydro-js";

const parse = createHTMLTag({ reactivity: false });
const candidate = parse`${trustedMarkup}`;
```

To combine scoped parsing with Trusted Types, pass `{ policy, reactivity: false }`. The policy still checks every parse. Disabling reactivity does not sanitize markup.

### render

args:

- new Element (`ReturnType<typeof html> | reactive Proxy`)
- old Element (`ReturnType<typeof html> | string`)
- shouldSchedule?: `boolean` (default: true)

returns: `function` that unmounts the new Element

Accepts the return value of `html` and replaces <em>old Element</em>. If it is a string, it will be resolved with `querySelector`. If there is no second parameter, the Element will be appended to the `body`. When the selector matches nothing or an equal render keeps the mounted element, Hydro cleans up the unused detached candidate unless it belongs to another tree.

Calling the returned function before a scheduled render starts cancels it without replacing the target. After mounting, it removes nodes, runs cleanup hooks, and releases reactive bindings and tracked listeners. The handle follows signal-driven replacements of a root or a fragment's top-level children. A separate `render()` has its own handle. If native DOM code has already removed the nodes, call the saved unmount function afterward to run the same cleanup. Native removal alone does not trigger Hydro cleanup.

Where `DisposableStack` is available, pass unmount and unsubscribe functions to `stack.defer(...)`. They remain ordinary callable functions; Hydro does not require native explicit resource management.

#### Example

```js
render(html`<p>Text</p>`);
```

### discardRenderCandidate

Call `discardRenderCandidate(candidate)` when you own a detached tree that will never be mounted. It runs `onCleanup()` and, with default connectivity handling, releases reactive bindings and tracked listeners. It does not insert or remove DOM nodes, and ignores connected nodes or individual nodes already parented by another tree. Do not pass a candidate containing borrowed nodes you still intend to use. For previously mounted trees, call the handle returned by `render()` instead.

```js
const candidate = html`<main>${pageTitle}</main>`;
if (isCurrentNavigation()) render(candidate, outlet, false);
else discardRenderCandidate(candidate);
```

### setGlobalSchedule

args: `boolean`<br>

Schedules `render()` and reactive DOM updates by default (`true`). Pass `false` for synchronous rendering and updates. Each call clears previous `setAsyncUpdate()` overrides.

### setReuseElements

args: `boolean`<br>

Controls element reuse during `render()` diffing. Defaults to `true`. Reuse retains node identity and refreshes compatible event callbacks. Equal markup backed by different reactive bindings is not reused. Traditional DOM moves can still reset browser-managed state such as focus or an open popover.

### setInsertDiffing

args: `boolean`<br>

Connects the incoming tree before diffing. With a connected element target and native `moveBefore()` support, Hydro can move reused descendants without losing focus or open popovers. Unsupported browsers and other targets use traditional moves. Defaults to `false`.

Custom elements without `connectedMoveCallback()` can still run disconnect and reconnect hooks during a native move. If those hooks recreate the element's contents, preserving the host does not preserve its inputs or focus. Traditional moves, including the fallback used by keyed `view()`, can also reconnect custom elements.

### setTrackNativeEvents

args: `boolean`<br>

Controls whether `h()` and compiled templates record the native event props, such as `onclick`, that they set on an element. Defaults to `true`. With `false`, handlers are still validated and installed, but Hydro keeps no per-element record, so the browser can drop more element wrappers. In js-framework-benchmark, this saved 0.74 MB (4.6%) after creating 10,000 rows with two `onclick` links each, with no measurable change in speed.

Hydro then no longer knows about these handlers: `render()` diffing can reuse an element that has a different handler and keep the old one, hydration does not move them, and unmounting or failed compiled setup does not reset them to `null`. Turn tracking off only in apps that use `setReuseElements(false)` and do not hydrate. The setting applies to elements created after the call.

### setReactivity

args: `Node`<br>

Inserts Proxy values in the template HTML. This is useful, when HTML already exists, i.e. in a HTML file and you want to set the hydro Proxy Objects for the handlebars. Also, this can set event listener and remove the inline listener. This is a good way to send HTML over the wire.

#### Example 1

```js
// <p id="value">{{value}}</p> in HTML
const template = $("#value");
hydro.value = "Hello World";
setReactivity(template);
```

#### Example 2 (with event)

```js
// <button id="value" type="button" onclick="placeholder">{{value}}</button> in HTML
const template = $("#value")!;
hydro.value = "Hello World";
setReactivity(template, { placeholder: () => console.log("clicked") }); // placeholder should be unique
```

### getAttributeBindings

`getAttributeBindings(element)` returns a read-only snapshot with one `{ attribute, source }` record per tracked binding on that element, or `[]` if there are none. `attribute` can be `undefined` for an object spread. `source` is the associated `reactive()` object handle when available; bindings backed by scalar or named `hydro` state may have no source. This does not inspect descendants or create any bindings.

### onRender

args:

- `function`
- elem (`ReturnType<typeof html>`)
- ...args for passed `function`

Calls the passed in `function` with `...args`, after the Element is being inserted by `render`;

#### Example

```js
const elem = html`<p>Hello World</p>`;
onRender(() => console.log("rendered elem"), elem);
render(elem);
```

### onCleanup

args:

- `function`
- elem (`ReturnType<typeof html>`)
- ...args for passed `function`

Calls the function when Hydro removes the element or discards its unmounted render candidate. For cleanup that should run only if setup ran, use `onMount`.

#### Example

```js
const elem = html`<p>Hello World</p>`;
onCleanup(() => console.log("removed elem"), elem);
const unmount = render(elem);
unmount();
```

### onMount

Register `onMount(setup, element)` before rendering an element. After `render()` or `view()` inserts it into the browser DOM, `setup` receives the actual element and can return a disposer. A discarded or cancelled candidate runs neither. With default connectivity handling, Hydro runs the disposer once on replacement or unmount, including when you call the unmount handle after native removal. Server renders do not run setup.

On reuse, the mounted setup stays active if the candidate registered the same setup function references in the same order. Different setup functions prevent reuse, so stale resources are disposed and fresh ones are set up. Existing `onRender` and `onCleanup` callbacks keep their independent behavior. For refreshed event handlers on reused nodes, read `event.currentTarget` instead of closing over the element built for that render.

```js
const button = document.createElement("button");
onMount((element) => {
  const observer = new ResizeObserver(() => console.log(element.offsetWidth));
  observer.observe(element);
  return () => observer.disconnect();
}, button);
const unmount = render(button);
```

See [Cancellable Reads](docs/cancellable-reads.md) for a request that follows an element's lifetime.

### onTreeChange

args:

- `function`, called with the changed node's parent (`Node`)
- root: `Node`

returns: `function` that unsubscribes the listener

Subscribes to structural DOM changes performed by hydro-js below `root`. The
callback runs after a node is inserted, replaced, or removed, and receives the
parent where the change occurred. Changes are reported to subscriptions on
ancestor nodes as well. Creating HTML alone does not trigger the callback.

#### Example

```js
const root = html`<main><p>Initial content</p></main>`;
render(root, "", false);
const stop = onTreeChange((parent) => {
  console.log("Tree changed under", parent);
}, root);

render(html`<p>Updated content</p>`, root.firstChild, false);
stop(); // Stop listening
```

### onAttributeChange

args:

- `function`, called with the changed attribute name (`string`)
- element: `Element`

returns: `function` that unsubscribes the listener

Subscribes to attribute writes performed by hydro-js on exactly `element`.
Native `setAttribute()` and `removeAttribute()` calls are outside this contract.

#### Example

```js
const label = reactive("Save");
const button = html`<button aria-label=${label}>Save</button>`;
render(button, "", false);
const stop = onAttributeChange((name) => {
  console.log("Attribute changed", name);
}, button);

label("Submit");
stop(); // Stop listening
```

### Reactivity entry

Import from `hydro-js/reactivity` when a page only needs signals, for example to
add behavior to server-rendered HTML:

```js
import { observe, reactive } from "hydro-js/reactivity";

const button = document.querySelector("#counter");
const count = reactive(0);
observe(count, (value) => (button.textContent = `Count: ${value}`));
button.addEventListener("click", () => count((value) => value + 1));
```

Its public API is `reactive`, `observe`, `unobserve`, `unset`, `getValue`,
`ternary`, `watchEffect`, `setAsyncUpdate`, `setGlobalSchedule`, `hydro`, and
the types `ReactiveSignal`, `ReadonlySignal`, `ReadableSignal` and `reactiveObject`.
Other exports of this module are internal to Hydro's entries and may change in
any release. The public functions are the same functions as the ones exported by `hydro-js`, so signals created through
either entry work with `html`, `render`, `view`, and the optional entries.
The entry does not require a DOM. Bundlers cannot drop the DOM runtime from
`import { reactive } from "hydro-js"` because importing the core entry also
registers its DOM bindings.

### reactive

args: value: `any`<br>
returns: unique `Proxy`

Call the signal to write a value or pass an updater that receives the current
value. Returning `undefined` or `null` from an updater keeps the current value.
Calling `signal()` with no arguments writes `undefined`; use `getValue(signal)`
to read. Writing `signal(null)` directly deletes the value and its bindings.

#### Example

```js
const data = reactive({ value: 42 });
render(html`<p>${data.value} €</p>`);
data.value.setter(21); // Change just this field
```

### observe

args:

- `ReturnType<typeof reactive>`<br>
- `function`

Calls the function whenever the value of reactive Proxy changes. This is only one layer deep but chaining properties on reactive Proxys will return a Proxy too. Observing a prop of an object will look like:

```js
observe(person.name, ...)
```

#### Example

```js
const person = reactive({ name: "Steve" });
observe(person.name, (newValue) => console.log(`Name changed to ${newValue}`));
person.name.setter("Definitely not Steve"); // Change the value
```

`person.name("Definitely not Steve")` also writes the nested path. Use the
function returned by `observe()` to stop listening before unsetting the signal
if the callback cannot handle a final `null` value.

### unobserve

args:

- `ReturnType<typeof reactive>`

Removes all observers from the reactive Proxy. This will not be called recursively for properties.

### watchEffect

args: `function`
returns: a stop `function`

`watchEffect` runs immediately and subscribes to reactive values read synchronously during that first run. Reads after `await` do not become dependencies, and subsequent runs use the original subscriptions. The callback's return value is ignored. Call the stop function returned by `watchEffect` to unsubscribe.

#### Example

```js
const count = reactive(0);
const stop = watchEffect(() => console.log(getValue(count)));
// -> logs 0

count(1);
// -> logs 1
stop();
```

### getValue

args: `ReturnType<typeof reactive>`<br>
returns: currently set value

Pass the signal itself, including for nested paths. Reading a value does not clone it.

#### Example

```js
const person = reactive({ name: "Steve" });
console.log(getValue(person.name)); // "Steve"
```

### setAsyncUpdate

args:

- `ReturnType<typeof reactive>`<br>
- `boolean`

`setAsyncUpdate(count, false)` makes DOM writes for the top-level signal `count` synchronous without changing other signals. Pass `true` to schedule them. For a nested path such as `user.name`, the setting applies to the parent proxy, including its other fields, but not recursively to child objects. It lasts until that object is replaced. `setAsyncUpdate(user, false)` on a signal that holds an object does not change bindings to the object's fields.

A synchronous write supersedes pending DOM writes for the same binding. If `render()` has scheduled a mount, synchronous writes update the detached candidate immediately and its bindings stay live after mounting. `unset()` lets an already scheduled write finish, but unmounting the node cancels its binding. Consecutive scheduled writes of primitive values to a single whole-text binding can share one DOM write. Signal reads and observer notifications are unchanged; use `batch()` to group observer notifications too.

### unset

args: ReturnType<typeof reactive>

Deletes the Proxy object and removes all observers (both recursively). This is important for keeping memory low. This happens by setting the value to `null`.

If another signal still holds the same object, the object keeps its observers and views until that signal is unset as well.

### ternary

args:

- condition: `function | ReturnType<typeof reactive>`
- trueVal: `any`
- falseVal: `any`
- proxy?: `ReturnType<typeof reactive>`

returns: `ReturnType<typeof reactive>`

Use `ternary(signal, yes, no)` for a live condition. For a predicate, pass its
signal as the fourth argument: `ternary((n) => n > 9, "Full", "", count)`.
Pass markup as a function that returns one root element so each switch creates
fresh bindings. Use `""` to show nothing, e.g.
``ternary(open, () => html`<p>${message}</p>`, "")``.
For independent locations, create a separate `ternary()` for each slot: a DOM
node can only have one position, so interpolating the same node-valued signal
twice does not create two copies.

A ternary subscribes to its condition until its returned reactive value is unset. If it is owned by a DOM element, dispose it from that element's cleanup hook; otherwise call `unset()` when the derived value is no longer needed.

#### Example

```js
const toggleValue = reactive(true);
const state = ternary(toggleValue, "ON", "OFF");
const button = html`<button>${state}</button>`;
onCleanup(unset, button, state);
const unmount = render(button);
setTimeout(() => toggleValue(false), 1e3); // Will re-validate the ternary after 1s
// Later: unmount(); // runs onCleanup and disposes the ternary subscription
```

### keyedClass

`keyedClass(selected, active, inactive = "")` returns a function that maps a
stable string, number, or symbol key to a `class` binding. Use it with `h()`,
JSX, or compiled client templates when one selection controls a list of links,
tabs, or rows. Create the function once per list, outside the row builder.

```js
const selected = reactive("inbox");
const tabClass = keyedClass(selected, "tab active", "tab");
const tabs = reactive([{ id: "inbox" }, { id: "archive" }]);

view("#tabs", tabs, (tab) =>
  h(
    "button",
    { class: tabClass(tab.id), onclick: () => selected(tab.id) },
    tab.id,
  ),
);
```

Pass a synchronous, top-level Hydro signal. Each class string replaces the
entire class attribute; an empty string removes it. An unmatched selection
(including a reset to `null`) leaves every element inactive. Elements with
the same key change together. Only the previous and next keys update when the
selection changes. Hydro shares one subscription and releases it when the
last binding is removed. The binding is not a string or a signal; use
`ternary()` for `html` template interpolation or arbitrary predicates.

### hydro

The actual Proxy in the library. This cannot be used with `getValue`, `observe`, `ternary` or `unset` but it offers the same functionality in a different manner.
<br><em>Special behaviour for promises: only the promise still assigned to a key can publish its result or unset that key on rejection. Later assignments and `unset()` invalidate earlier promises. This also applies to values created with `reactive()`.</em>
<br><em> Special behaviour for null: null will delete all properties and observer for a value</em>

properties:<br>

- isProxy: `boolean` (default: true)<br>
- asyncUpdate: `boolean`, (default: true, derived from globalSchedule)<br>
- observe: `function`, args: `string` as key, fn: `function`<br>
- unobserve: `function`, args: `string | undefined` - unobserve key or all, , fn: `function`<br>
- getObservers: `function`, returns: map with all observers

#### Example

```js
hydro.fruit = "Banana";
render(html`<span>{{ fruit }}</span>`);
```

### view

Render the elements whenever the data changes. The default three-argument call retains its positional behavior and responds to the existing `setReuseElements` setting. Pass `{ key }` as a fourth argument to opt into keyed reconciliation.

args:

- root: `Element` or `string` (document CSS selector)<br>
- data: `ReturnType<typeof reactive>`; with `{ key }` also a nested path or a `computed()` array<br>
- renderFunction: `function`, args: item: `any`, i: `number`<br>

#### Example

```jsx
// #table-rows is the table's <tbody>.
const data = reactive([{ id: 4, label: "Red Onions" }]);
view("#table-rows", data, (item, index) => (
  <tr>
    <td>{data[index].id}</td>
    <td>{item.label}</td>
  </tr>
));
```

When a connected, empty `div`, `ol`, `section`, `table`, `tbody`, or `ul` root gets its first rows, Hydro detaches the root, appends the rows, and reinserts it at the same position, so the browser inserts the subtree once. Roots that are focused, have a `popover` or `is` attribute, or already have children get the rows through a fragment instead. A `MutationObserver` watching the root's parent sees the root removed and added again.

Pass the element directly for a root inside a shadow tree. Keep the unmount handle for renders inside that tree and call it when the host disconnects; native disconnection does not run Hydro cleanup.

In keyed mode, provide a unique key and return one element per item. A detached root starts its view when Hydro renders it. For native insertion, call `view()` after connecting the root. Assign a new array to reorder. A row is retained when its key and item reference are unchanged; replacing the item renders a new row. Render from `item` rather than binding to `data[index]`: the row keeps its identity as it moves. The keyed view stops observing on unmount without deleting the data you passed in.

Keyed moves use `moveBefore()` where available. See [the custom-element lifecycle caveat](#setinsertdiffing) before relying on moves to preserve a component's internal state.

```js
const rows = reactive([
  { id: 1, label: "First" },
  { id: 2, label: "Second" },
]);
view("#rows", rows, (item) => html`<li>${item.label}</li>`, {
  key: (item) => item.id,
});
rows(getValue(rows).slice().reverse());
```

### emit

args:

- event: `string`
- data: `any`
- who: `EventTarget`
- options: `object` (default: `{ bubbles: true }`)

Emits an event from the EventTarget <em>who</em>. This event bubbles by default.

#### Example 1

```js
render(
  html`<div onfav=${({ detail: cake }) => console.log(cake)}>
    <button
      type="button"
      onclick=${({ currentTarget }) => emit("fav", "Cheesecake", currentTarget)}
    >
      Choose cheesecake
    </button>
  </div>`,
);
```

#### Example 2

```js
// With event options
render(
  html`<div onfav=${({ detail: cake }) => console.log(cake)}>
    <button
      type="button"
      onclick=${{
        options: {
          once: true,
        },
        event: ({ currentTarget }) =>
          emit("fav", "Strawberry Cake", currentTarget),
      }}
    >
      Choose strawberry cake
    </button>
  </div>`,
);
```

Hydro removes listeners declared in `html` on unmount or rebinding. Reusing an element with a compatible callback preserves the listener's position. For listeners you need to remove by native callback identity, register them with `addEventListener` directly.

### \$

Shortcut for `querySelector`.

### \$\$

Shortcut for `querySelectorAll`.

### internals

An object with internal data / functions for testing or deeper dives for developers. This only includes a `compare` function for DOM Elements at the moment.

### Development Diagnostics

Import `traceUpdates` from `hydro-js/debug` to measure an explicit synchronous update. It records a `hydro:<label>` User Timing entry, counts Hydro tree changes under the root and attribute changes on opted-in elements, and warns above `slowMs` (16 ms by default). It does not record native writes or work committed after the callback returns. Call `stop()` when finished, and omit the debug import from production code.

```js
import { traceUpdates } from "hydro-js/debug";

const trace = traceUpdates(panel, { attributes: [status] });
try {
  trace.measure("refresh panel", () =>
    render(nextContent, currentContent, false),
  );
} finally {
  trace.stop();
}
```

### Attributes

- bind: binds a piece of data to an element. This is only useful, when an element should be removed from the DOM, when the data is being set to null.
- `two-way`: binds a native form control to a reactive value. For `<select multiple>`, use an array of option values. User changes produce a string array in option order; assigning `[]` clears the selection.

#### Example

```js
const data = reactive({ name: "Pet" });
render(html`<p bind=${data}>${data.name}</p>`);
setTimeout(() => unset(data), 1000); // will remove the element
```

### SSR

For Integrations, please refer here: https://github.com/Krutsch/hydro-js-integrations

After serializing an isolated server DOM, call `disposeServerRenders()` to run its pending render cleanups. The registry belongs to the Hydro module instance, so do not dispose it while another render sharing that instance still needs its nodes.

## Further

To enable HTML highlighting in your files, you could use [leet-html](https://marketplace.visualstudio.com/items?itemName=EldarGerfanov.leet-html) in VS Code.
