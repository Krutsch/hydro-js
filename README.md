# hydro-js

> A lightweight reactive UI library via template literal tags.<br> Support in all modern Browsers and with Server-Side Rendering!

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
<script type="module">
  import { render, html } from "https://unpkg.com/hydro-js";
</script>
```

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

Calling the returned function before a scheduled render starts cancels it without replacing the target. After mounting, it removes nodes, runs cleanup hooks, and releases reactive bindings and tracked listeners. If native DOM code has already removed the nodes, call the saved unmount function afterward to run the same cleanup. Native removal alone does not trigger Hydro cleanup.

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

Will enable/disable the schedule logic for `render` and <em>DOM Updates</em>. Intern value defaults to `true`.

### setReuseElements

args: `boolean`<br>

Controls element reuse during `render()` diffing. Defaults to `true`. Reuse retains node identity and refreshes compatible event callbacks. Traditional DOM moves can still reset browser-managed state such as focus or an open popover.

### setInsertDiffing

args: `boolean`<br>

Connects the incoming tree before diffing. With a connected element target and native `moveBefore()` support, Hydro can move reused descendants without losing focus or open popovers. Unsupported browsers and other targets use traditional moves. Defaults to `false`.

Custom elements without `connectedMoveCallback()` can still run disconnect and reconnect hooks during a native move. If those hooks recreate the element's contents, preserving the host does not preserve its inputs or focus. Traditional moves, including the fallback used by keyed `view()`, can also reconnect custom elements.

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

### reactive

args: value: `any`<br>
returns: unique `Proxy`

Returns a Proxy object that can be used within `html`. The Proxy is wrapping a function that can set the value. There are two ways to call the function (see `Nested Reactivity 2`. If the Proxy will be called with a function, then the argument of the passed in function will be provided as the current value for the Proxy, otherwise it will take the new argument as new value.
The actual value will be set on the hydro Proxy.
<br><em> Special behaviour for (prev) functions: the old value will be kept, if the returned value is undefined.</em>

#### Example

```js
const data = reactive({ value: 42 });
render(html`<p>${data.value} €</p>`);
data((prev) => (prev.value = 21)); // Change the value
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

In JavaScript, `person.name("Definitely not Steve")` also writes the nested path. Use `.setter()` for the typed nested form in TypeScript.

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

Returns the value inside the the Proxy. getValue is needed because a reactive Proxy does not have access to the value.

#### Example

```js
const person = reactive({ name: "Steve" });
console.log(getValue(person.name)); // Get curent name
```

### setAsyncUpdate

args:

- `ReturnType<typeof reactive>`<br>
- `boolean`

Sets the schedule behavior for DOM Updates that are connected to this Proxy. This will not be called recursively for properties.

### unset

args: ReturnType<typeof reactive>

Deletes the Proxy object and removes all observers (both recursively). This is important for keeping memory low. This happens by setting the value to `null`.

### ternary

args:

- condition: `function | ReturnType<typeof reactive>`
- trueVal: `any`
- falseVal: `any`
- proxy?: `ReturnType<typeof reactive>`

returns: `ReturnType<typeof reactive>`

In order to track a ternary in a template literal, this function has to be used. The proxy parameter (4th) is optional, if the first parameter is a reactive Proxy. Otherwise, the condition function is being executed, whenever the Proxy value changes, which will update the DOM to either the trueVal or the falseVal, depending on the return value. If trueVal is a function, then it will be executed. The same applies for falseVal.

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
- data: `ReturnType<typeof reactive>`<br>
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
