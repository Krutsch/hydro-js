---
name: hydro-js
description: Build and debug UIs with hydro-js. Use when code imports hydro-js or its subpaths, or when adding Hydro templates, signals, live lists, forms, async data, or JSX.
---

# hydro-js

Components are plain functions that run **once** and return real DOM nodes.
There is no virtual DOM and no re-render. A signal placed in a template updates
that exact spot. To change the UI, write to a signal; do not call `render()` again.

Use the installed package's `README.md` and `dist/*.d.ts` for the API and
types. Match the app's existing template or JSX style. No compiler, JSX
runtime configuration or framework wrapper is needed for tagged templates.

## Start here

```ts
import { html, onCleanup, reactive, render, unset } from "hydro-js";

function Counter() {
  const count = reactive(0);
  const button = html`<button onclick=${() => count((n) => n + 1)}>
    Clicked ${count} times
  </button>`;
  onCleanup(unset, button, count);
  return button;
}

// render() REPLACES its target. This keeps #app and fills it.
const app = document.querySelector("#app");
if (!app) throw new Error("Missing #app");
const slot = app.appendChild(document.createElement("div"));
const unmount = render(Counter(), slot, false); // false: mount now
```

`render(node, "#app")` replaces `#app` itself and silently skips mounting if
there is no match. `render(node)` appends to `<body>`. Call `unmount()` when
leaving this screen.
Without `false`, mounting is scheduled, and unmounting before it ran leaves the
target in place. DOM updates are scheduled too; see [Testing](#testing).

For JSX, set this in `tsconfig.json`. Components stay plain functions.

```json
{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "hydro-js" } }
```

| Import                 | Use for                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hydro-js`             | `html`, `h`, `render`, `reactive`, `getValue`, `observe`, `ternary`, `view`, `keyedClass`, `unset`, `onMount`, `onCleanup`, `emit`, `setGlobalSchedule` |
| `hydro-js/composition` | `computed`, `effect`, `batch`                                                                                                                           |
| `hydro-js/async`       | `createResource`: cancellable loading with pending and error state                                                                                      |
| `hydro-js/worker`      | `createWorkerClient`, `exposeWorker`: expensive calculations in a dedicated module worker                                                               |
| `hydro-js/hydrate`     | `hydrate`: adopt server-rendered markup                                                                                                                 |
| `hydro-js/reactivity`  | Signals only, no DOM                                                                                                                                    |

Do not use `dist/library.standalone.min.js` with the other entries. It has its own signals.

## Habits from other libraries that fail here

| Do not write                           | Write                                               | Why                                                        |
| -------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------- |
| `count()`, `count.value`               | `getValue(count)`                                   | `count()` writes `undefined`                               |
| `count + 1`, `if (count)`              | `getValue(count) + 1`, `if (getValue(count))`       | A signal is a Proxy and always truthy                      |
| `${getValue(count)}` in a template     | `${count}`                                          | `getValue()` is a snapshot, so it never updates            |
| `${() => getValue(count) * 2}`         | `${computed(() => getValue(count) * 2)}`            | Functions in text slots are not evaluated                  |
| `${flag ? a : b}`, `${flag && a}`      | `${ternary(flag, a, b)}`                            | Always takes the truthy branch                             |
| `${getValue(items).map(row)}`          | `view(root, items, row, { key })`                   | The snapshot is mapped only once                           |
| `getValue(list).push(x)`               | `list((items) => [...items, x])`                    | Keyed lists and `computed` need a new array                |
| `onClick`, `onChange` in JSX or `h()`  | `onclick`, `oninput`                                | Props are DOM properties; native `change` fires on commit  |
| `{ok && <p/>}` for a plain boolean     | `{ok ? <p/> : ""}`                                  | `false` prints as text; `null` can too among siblings      |
| `` html`<button disabled=${false}>` `` | `disabled=${signal}`, or `h()`/JSX with a boolean   | A plain `false` becomes `disabled="false"`, which disables |
| `style=${{ color: "red" }}`            | `style="color: ${color}"`                           | No style objects                                           |
| `ref={fn}`                             | `` const input = html<HTMLInputElement>`<input>` `` | The template result is the element                         |
| `signal(null)` to clear                | `signal("")`, `signal([])`, `signal(undefined)`     | `null` deletes the signal and its bindings                 |
| `<my-comp />`, `<${Comp} />` in `html` | `${Comp({ ... })}`                                  | Components are function calls                              |

## Signals

```ts
import { getValue, observe, reactive } from "hydro-js";
import { batch, computed, effect } from "hydro-js/composition";

const count = reactive(0);
count(1); // write
count((n) => n + 1); // update; returning null or undefined keeps the old value
getValue(count); // read

const user = reactive({ name: "Ada", age: 36 });
getValue(user.name); // nested paths are signals too
user.name.setter("Grace"); // typed nested write
user({ name: "Alan", age: 41 }); // replaces the object; it does not merge

const isAdult = computed(() => getValue(user.age) >= 18); // read-only
const stop = effect(() => {
  document.title = getValue(user.name);
});
const stopObserving = observe(count, (value, previous) => {}); // changes only
batch(() => {
  count(5);
  user.age.setter(50);
}); // one update
```

`getValue(computedSignal)` is typed `T | undefined` because it is `undefined`
after disposal. Use `reactive<string | undefined>(undefined)` for values that
start empty, not `null`. Give empty arrays an item type, e.g. `reactive<Todo[]>([])`.
Use `ReactiveSignal<T>` for writable props and `ReadableSignal<T>` if a component
only reads. Pass the signal, not the result of `getValue()`.

## Conditional content

```ts
import { html, onCleanup, reactive, ternary, unset } from "hydro-js";

const count = reactive(0);
const open = reactive(false);
const label = ternary(open, "Open", "Closed");
const detail = ternary(open, () => html`<p>Count: ${count}</p>`, "");
const capacity = ternary((n) => n > 9, "Full", "", count);
const panel = html`<section>
  <span>${label}</span>
  <div>${detail}</div>
  <div>${capacity}</div>
</section>`;
onCleanup(() => {
  unset(label);
  unset(detail);
  unset(capacity);
  unset(open);
  unset(count);
}, panel);
```

- Write markup branches as functions. A node passed directly loses its inner
  bindings the first time it is hidden. Use `""` to show nothing.
- Give each branch **one** root element, and wrap the slot in its own element
  instead of mixing it with text. For independent positions, create a separate
  `ternary()` for each slot. A DOM node can only be mounted in one position.
- A predicate needs its signal as the fourth argument. If hiding should keep
  form values, focusable elements or widget state in the DOM, bind `hidden`
  to a boolean signal instead of replacing the branch.

## Lists

```ts
import { getValue, h, html, reactive, render, unset, view } from "hydro-js";
import type { ReactiveSignal } from "hydro-js";
import { computed } from "hydro-js/composition";

type Todo = { id: number; text: string; done: ReactiveSignal<boolean> };
let nextId = 1;
const todos = reactive<Todo[]>([]);
const openOnly = reactive(false);
const visible = computed(() =>
  getValue(todos).filter((todo) => !getValue(openOnly) || !getValue(todo.done)),
);

const list = html<HTMLUListElement>`<ul></ul>`;
view(
  list,
  visible,
  (todo) =>
    h(
      "li",
      null,
      h(
        "button",
        {
          "aria-pressed": todo.done,
          onclick: () => todo.done((done) => !done),
        },
        todo.text,
      ),
      h("button", { onclick: () => remove(todo) }, "Remove"),
    ),
  { key: (todo) => todo.id },
);
render(list);

const add = (text: string) =>
  todos((all) => [...all, { id: nextId++, text, done: reactive(false) }]);
const remove = (todo: Todo) => {
  todos((all) => all.filter((item) => item.id !== todo.id));
  unset(todo.done);
};
```

- Prefer a unique, stable `{ key }`. A row is kept while its key **and** item reference are
  unchanged. Without it, unmounting the root also unsets the data.
- A field that changes in place, such as `done`, is best its own signal: the row
  keeps its DOM and focus. Otherwise replace the item
  (`{ ...todo, text }`), which rebuilds that row.
- If a row is removed permanently, unset signals owned by that item. Do not
  unset them when merely filtering the row out.
- Pass the element, as above, or mount the root before `view("#list", ...)`.
- For one selected row, use `keyedClass(selectedId, "active")`.

For compiler-only lists of flat records, `hydro-js/compiled` is experimental.
Use matching builds of Hydro and `compileClient` with `runtime: "auto"` and
compact event slots. Prefer `view()` if you do not control compilation.

- `keyedList` copies records into signals. Write `list.at(i).title.setter("Tea")`.
- `keyedRecords` keeps immutable records by reference. Use `render: Item` with
  `function Item(field: RecordFields<Product>, key: number)`. Before returning
  JSX or `h`, assign `const title = field("title")` and pass `title` as a
  text child. Import `RecordFields` as a type from `hydro-js/compiled`. Update with
  `list.replace(i, { ...list.at(i), title: "Tea" })`. Only the bound text
  changes; use the stable key in callbacks, not a captured record.
- Both own an empty root. Use `append`, `swap`, `remove(key)` and `clear`;
  keep keys stable. Never return ordinary `h()` output instead of compact
  compiler output. Call `dispose()` and unset caller-owned selection separately.

## Forms

```ts
import { getValue, html, reactive } from "hydro-js";

const name = reactive("");
const agreed = reactive(false);
const form = html<HTMLFormElement>`<form
  onsubmit=${(event: SubmitEvent) => {
    event.preventDefault();
    console.log(getValue(name).trim(), getValue(agreed));
    name("");
  }}
>
  <input name="name" two-way=${name} />
  <input type="checkbox" two-way=${agreed} />
  <button>Save</button>
</form>`;
```

`two-way` works on `input`, `textarea`, and `select`. Checkboxes hold a boolean,
`<select multiple>` an array, and everything else a string, including
`type="number"`.

## Async data

```ts
import { getValue, html, reactive } from "hydro-js";
import { createResource } from "hydro-js/async";
import { computed } from "hydro-js/composition";

const query = reactive("");
const results = createResource(
  () => getValue(query).trim() || undefined, // undefined means idle
  async (text, { signal }) => {
    const response = await fetch(`/search?q=${encodeURIComponent(text)}`, {
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  },
);
const message = computed(() => {
  const state = getValue(results.state);
  if (state?.status === "ready") return state.value;
  if (state?.status === "error") return "Failed";
  return state?.status === "pending" ? "Loading" : "";
});
const status = html`<p role="status">${message}</p>`;
```

`results.reload()` retries. Use it for reads. For actions such as "save", write
a status signal from an `async` event handler.

## Worker calculations

Use the `hydro-js/worker` example in the README only for calculations that block
the page for longer than a frame, never for DOM updates or small lists. Call
`exposeWorker(operations)` only in the worker and import `typeof operations`
as a type on the page. List all mutation names, e.g.
`createWorkerClient<Search, "replace" | "patch">(worker)`, to keep writes out
of `run` and reads out of `update`. A `URL` starts a module worker; use
explicit `new Worker(new URL(...))` for bundler discovery. Omit the input
for zero-argument handlers. Send plain snapshots and patches with
`client.update(name, input, { transfer }?)`; never send signal proxies or DOM nodes.
Transferred input buffers detach at dispatch. Do not mutate queued inputs.
Return indexes in a fresh `Uint32Array` and push its buffer onto
`context.transfer`. Render on the page.

`client.run(name, input, { signal })` keeps only the newest waiting read per name.
Use it as a `createResource` loader with the supplied abort signal. Superseded
reads reject with `AbortError`; writes invalidate older reads across names.
For costly reads, accept `(input, { transfer, signal }: WorkerContext)` in the worker. Yield to
a task between chunks and check `signal.throwIfAborted()`. Cancellation cannot
interrupt a synchronous sort or Wasm call. Handler errors carry the remote
error name, message and available stack plus `cause.operation`, not its prototype.
Dispose the resource before the client. Do not use `run()` for mutations.

## Untrusted text

`html` parses plain strings as markup. Show untrusted text through a signal or
as an `h()`/JSX child. Those are not parsed as HTML, but `{{key}}` in them is
still replaced with `hydro.key`. If the text may contain double braces, set it
after the element is in the document. In lists this needs `{ key }`:

```ts
import { html, onRender } from "hydro-js";

const name = html`<span></span>`;
onRender(() => (name.textContent = "{{literal}} <b>text</b>"), name);
```

## Lifecycle and cleanup

- Signals that live as long as the page need no cleanup.
- Always unmount with the function `render()` returned. It follows signal-driven
  root replacements and still cleans up after native removal.
- `onMount(setup, element)` is for focus, observers, and widgets. Register it
  before rendering and return a disposer.
- For a component that goes away earlier, dispose consumers before what they
  read: effects, then `computed`/`ternary`/resources, then `unset()` the inputs.
  `onCleanup` callbacks are scheduled by default, so do not `unset()` an input
  right after `unmount()` while a cleanup still has to dispose its `computed`.

```ts
import { getValue, html, onCleanup, reactive, unset } from "hydro-js";
import { computed } from "hydro-js/composition";

function Price() {
  const amount = reactive(1);
  const total = computed(() => getValue(amount) * 9);
  const element = html`<p>${total}</p>`;
  onCleanup(() => {
    total.dispose();
    unset(amount);
  }, element);
  return element;
}
```

## Testing

- Call `setGlobalSchedule(false)` in synchronous DOM tests, not in components.
  Restore the previous setting after the test. Otherwise wait for the DOM change
  before asserting; awaiting a single resolved promise is not enough.
- For just one top-level signal, use `setAsyncUpdate(count, false)` from
  `hydro-js`. A nested path sets the policy for its parent proxy instead.
  `setGlobalSchedule()` clears these overrides.
- The DOM globals (`window`, `document`) must exist before `hydro-js` is imported.
- happy-dom, jsdom, and LinkeDOM count as servers: `onMount` setups do not run
  there. Test those in a real browser.
- Check the initial DOM, interact through the real control, check the update,
  then unmount. For a list, check a retained row's identity, not just its text.

## Symptoms

| You see                                                  | Cause                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------ |
| Nothing mounts                                           | The target selector matched nothing, or the scheduled render has not run |
| `#app` is gone                                           | `render()` replaced it; render into a child slot                         |
| Text such as `()=>getValue(...)`                         | A function in a text slot                                                |
| Text such as `false`, `null`, or `[object Object]`       | A plain value or props object in a child slot                            |
| `{{hydror1}}` or `hydro-reactive-` in text or a variable | A signal was converted to a string outside a template                    |
| `<hydro-event-0>` element                                | `<${Component} />` in `html`                                             |
| The value shows once and never updates                   | `getValue()` in the template, or `null` was written to the signal        |
| A list ignores a change                                  | The array or item was mutated instead of replaced                        |
| A handler never fires                                    | Check `onclick` vs `onClick`, and that the element is still mounted      |
| An observer or list never updates                        | Pass the signal itself, not a `getValue()` snapshot                      |
| `Duplicate instances` warning                            | Two copies of hydro-js; signals are not shared                           |

## Server rendering

Use `hydro-js-integrations` (Vite, Astro, or `createServerRenderer`). Do not
import `hydro-js` on a server before a DOM exists.
