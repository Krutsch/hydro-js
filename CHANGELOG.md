# Changelog

## 2.5.0 2027-01-01

- Added the optional experimental `hydro-js/compiled` target. `keyedList` binds field signals directly; `keyedRecords` patches immutable records by index without rerendering. Use `RecordFields<T>` to type a row component passed directly as `render`. Both lists use compiler-assigned event cleanup slots. Requires a matching `hydro-js-integrations` compiler with `runtime: "auto"`; the default DOM entry does not import it.
- Added experimental `hydro-js/worker` for typed calculations in dedicated module workers, with ordered updates, `{ transfer }` and `{ signal }` options, newest-only reads per operation and cooperative cancellation. Clients accept a worker or module URL, support zero-input calls and optional type-checked mutation names, and report remote error names, stacks and operations.
- The original `render()` unmount handle now follows signal-driven root replacements, including fragment children and replacements made during cleanup.
- `setAsyncUpdate()` now isolates top-level signals. Switching to synchronous writes prevents older scheduled work from overwriting the DOM.
- Synchronous writes between `render()` and a scheduled mount now update the pending tree without dropping its bindings.
- Unmounting a node prevents queued writes from restoring disposed bindings or listeners if the node is reused before the queue flushes.
- Consecutive scheduled primitive updates to a single whole-text binding share one DOM write. Observers still receive each change outside `batch()`.
- Computed chains now refresh before reads in batches and observers. Publishing `null` keeps watchers and ternaries live. Final observers can repeat teardown, and a failing observer or cleanup no longer prevents release of the remaining bindings.
- Rendering distinguishes equal markup with different bindings, clears omitted fields and obsolete listeners, and tracks every root through fragment replacement and unmount. JSX fragments now wire direct signal children.
- Hydration follows root replacements and releases the island on server teardown. Resources can dispose during source evaluation, custom renderers can unmount during a rebuild, and keyed views handle reentrant clears.
- Compiled lists keep one selection across batched appends. Worker clients handle unreadable replies and report thrown values that cannot be cloned without blocking later reads.
- Parsing an attribute or text with `{{…}}` placeholders again replaces its earlier bindings instead of adding to them, so later writes no longer corrupt the value (e.g. `"ththree"`).

## 2.4.1 2026-12-28

### Added

- The package ships a [guide for coding agents](skills/hydro-js/SKILL.md) with tested patterns, common mistakes, and a symptom table.
- Core API examples and usage notes are available in editor hovers through JSDoc.

### Types

- Under `strict`, `signal((value) => ...)`, `observe(signal, (value) => ...)`, and `ternary()` predicates infer their parameters, and `getValue(user.name)` accepts nested primitives.
- `getValue()` returns the value type rather than a callable signal. Pass signals to `getValue()` and `observe()`, not snapshots.
- `hydro-js` exports the types `ReactiveSignal`, `ReadonlySignal`, `ReadableSignal`, and `reactiveObject`.
- `` html<HTMLButtonElement>`...` `` sets the returned node type.
- Keyed `view()` accepts `computed()` arrays and nested paths.

### Fixes

- Switching a signal or `ternary()` from a node to text, `""` or `undefined` replaces the entire node, including after hydration or promise resolution.
- Slots sharing a node no longer duplicate text or retain the old node. Switching between reused nodes with `setIgnoreIsConnected(true)` no longer accumulates bindings.
- Nodes stored in a signal's direct properties keep their DOM identity when the parent object is created or replaced.

### Performance

- Keep one record per binding and store `bind` and `keyedClass()` ownership on the element. Whole-text bindings skip marker offsets, and single text updates bypass marker processing. This reduces memory per row in the keyed js-framework-benchmark app.
- Static compiled templates no longer pull in select setup through the template factory. Cleanup skips listener lookups until the first tracked listener is registered.

## 2.4.0 2026-12-28

### Added

- [`keyedClass()`](README.md#keyedclass) lets one selection control classes across a list in `h()`, JSX, or compiled client templates, with automatic cleanup.
- [`setTrackNativeEvents(false)`](README.md#settracknativeevents) saves memory by skipping bookkeeping for native event props such as `onclick` in `h()` and compiled templates. Only disable tracking if you use `setReuseElements(false)` and do not hydrate.

### Compatibility

- On an object created with `Object.create(state)`, assigning a non-`null` value to a writable data property defined on reactive `state` now updates `state` itself instead of shadowing the property. Setters are unchanged.

### Fixes

- Swapping, sorting, or sharing reactive objects in an array keeps text, attributes, and two-way inputs bound to the correct positions, including in batches.
- Assigning a new object to an alias updates its text and attributes even if the original signal was reassigned or unset. Signals sharing an object keep independent nested views, and the object's observers stay active until its last signal is unset.
- Positional `view()` rebuilds its rows when replacements cannot be updated in place (such as strings, numbers, or `null`) or omit fields. Omitted fields are removed from the data and DOM, and their observers receive `undefined`.
- With `setReuseElements(false)`, all changed rows render even when the same update appends rows.
- Shrinking a positional `view()` removes every node belonging to each removed row. Unmounting releases fragment children, bindings, and native listeners even if a cleanup callback throws.
- Stopping observers releases their callbacks, disposing computed values releases their last value (including `null`), and effects clean up when their initial flush fails.
- Disposing resources releases their loaders and request state. Aborted requests no longer apply late results or errors.
- `html` renders nullish slots as empty, preserves caller-owned child arrays, and handles empty attribute spreads. It also preserves literal text and slot values that look like internal markers, such as `__hydro1__`.
- Rows stay bound when they are replaced after array methods, a removed (`null`) item, a filtered copy, or a move to another list.
- Reordering or inserting existing items in a positional `view()` no longer overwrites their data; the rows are rendered again.
- Replacing class instances, `Date`, `Map`, and other built-in objects in a positional `view()` renders the new rows instead of keeping old values. Only arrays and plain objects are updated in place.
- A scheduled update for a removed node no longer drops newer bindings to the same signal, and binding another node during a `batch()` no longer skips the first one.
- An object that arrives through a promise takes over the bindings and observers of the object it replaced. Overwriting a pending assignment releases its receiver even if the promise never settles.
- Unsetting a nested reference keeps the object bound while another signal holds it. Replacing a nested object no longer writes its fields to parent bindings with the same name.
- Handlers inside a spread object can be replaced individually.
- A throwing lifecycle callback no longer stops the remaining ones or leaks cleared rows, replaced roots, partly built `view()` rows, or server renders. Errors are thrown once the work is done, and a scheduled render can still be unmounted after its `onMount` failed.
- `unset()` on a `keyedClass()` selection releases its elements.
- Methods of a row that a positional `view()` updates in place use the data of that row instead of the replaced object.
- With `setInsertDiffing(true)`, rendering an element over its own parent keeps the element's children.
- A duplicate key in a keyed `view()` releases the rows that were already built for that update.

### Performance

- Reduce work in DOM diffing, cached `html` templates, view appends, and setup for signals, `ternary` values, observers, and compiled event props. Writes to signals and plain reactive fields avoid an extra Proxy trap.
- Fill empty view roots (`div`, `ol`, `section`, `table`, `tbody`, `ul`) while briefly detached and omit the `class` attribute for empty `keyedClass()` values. Together these cut 10,000-row creation time by 20 ms (4.7%) in js-framework-benchmark.
- Store event listeners in one flat record per element, saving about 180 B per row with two `html` event handlers.
- Split each `html` template once instead of rescanning it for every slot. Templates with several slots in the same text or attribute are 12 to 14% faster, and bundles that use `html` are about 220 B smaller (Brotli).

- Effects and computed values keep their subscriptions between runs. Reruns take 60 to 75% less time, and each effect or computed value uses 120 to 270 B less memory, or about 500 B less with five dependencies.
- Writes to top-level signals take about half the time, and bound text and attributes update 14 to 20% faster.
- `asyncUpdate` is no longer stored on every reactive object, which makes assigning arrays of objects about 30% faster. `setGlobalSchedule()` no longer walks all reactive data.
- Diffing a mostly unchanged tree skips fingerprints for elements that match in order, which makes it 10 to 25% faster.

### Build and Tests

- Use `oxc-minify` to shorten names in `library.min.js` and `library.standalone.min.js`, making both files about 5% smaller (Brotli).
- Target ES2024 so that newer built-ins unavailable in Node 22 and 24 fail type checking.
- Add binding and retention regression tests, update the reactive sort fixture, and enable Deno lint for authored sources.

## 2.3.5 2026-12-16

- perf: use the single-argument `createElement()` path in `h()` unless an `is` option is supplied
- fix: release eagerly constructed renderer children before their parents, including during failed builds, and prevent duplicate disposal when host callbacks unmount

## 2.3.4 2026-12-09

- perf: omit unused `render()` and DOM diffing from bundles; improve tree shaking for lifecycle hooks and dependency tracking
- perf: reduce signal memory and nested-path allocations

## 2.3.3 2026-12-08

- perf: compare attribute names during hydration without asking the DOM to materialize an `Attr` node for each attribute

## 2.3.2 2026-12-08

- feat: add `hydro-js/reactivity`, a DOM-free entry for the public signal API (`reactive`, `observe`, `unobserve`, `unset`, `getValue`, `ternary`, `watchEffect`, `setAsyncUpdate`, `setGlobalSchedule`, `hydro`). It shares one runtime with `hydro-js`; a bundle that only uses signals is 2.48 KB instead of 8.29 KB gzipped
- test: run the reactivity entry without a DOM, check that shared exports are identical to the core entry, and include it in `bench:size`
- build: refresh `dist/library.min.js` and `dist/library.standalone.min.js`, which were stale after the 2.3.1 performance changes

## 2.3.1 2026-12-07

- perf: `hydrate()` walks candidate and server children in place, compares attributes without building name sets, and only consults the custom element registry for hyphenated names and `is` values
- test: cover hydration mismatch paths for attributes, child counts, merged text, registered custom elements, and template candidates with siblings

## 2.3.0 2026-12-07

- feat: add optional `hydro-js/composition` with dynamically tracked effects, per-run cleanup, read-only computed values, and explicit batching; preserve legacy `watchEffect` behavior
- feat: add optional `hydro-js/async` read resources with observable state, cancellation, stale-result protection, reload, and disposal
- feat: add optional `hydro-js/hydrate` for strict candidate adoption, preserving matching server nodes and edited controls with explicit mismatch diagnostics
- test: cover composition and resource lifetime, hydration ownership and browser control state, and collection with retained disposers; measure optional entries and the complete direct-module graph
- feat: add the experimental `hydro-js/renderer` entry point for mounting reactive interfaces through custom host adapters, without requiring the DOM
- feat: extract the shared reactivity runtime so signals can be used across the DOM and custom renderer entry points
- examples: add Canvas and terminal custom-renderer examples, with TypeScript sources and renderer lifecycle tests
- feat: ship `dist/library.standalone.min.js`, a self-contained core build that loads in one request without a bundler; `dist/library.min.js` still shares the runtime with the other entries
- perf: optional composition no longer flushes when no work is queued, allocates no closure per reactive write, and instruments reads only after the first `effect()` or `computed()`
- test: `bench:size` reports and limits native-ESM import round trips for each direct entry

## 2.2.0 2026-12-07

- feat: add experimental `createCompiledTemplate()` and `bindCompiledValue()` APIs for generated client templates in `hydro-js-integrations`. Factories clone trusted static markup, support a caller-owned Trusted Types policy, and wire known DOM positions without a `view()` reactivity scan
- test: cover compiled updates and bound row identity, native event validation and cleanup after failed setup, and two-way select initialization

## 2.1.1 2026-12-05

- fix: `h()` and `html` write `draggable` and `spellcheck` values as text (`"true"`/`"false"`) instead of treating them as boolean attributes, and keep `hidden="until-found"` distinct from `hidden=""`
- fix: `h()` and the `hydro-js/jsx-runtime` `Fragment` flatten nested child arrays at any depth. A plain-object child is no longer expanded to its values when an array sibling is present
- fix: unmounted two-way controls ignore late events while listener cleanup is pending

## 2.1.0 2026-12-04

- feat: support LinkeDOM for server-side rendering
- fix: swapping bound keyed rows no longer throws when a swapped row has no previous sibling

## 2.0.0 2026-12-03

### Breaking Changes

- `html()` registers a stable listener object so it can refresh handlers on reused elements. Calling `removeEventListener()` with the original template callback no longer removes it. For listeners you need to remove yourself, omit the template handler and register the callback natively on the mounted element. See the [upgrade example](README.md#upgrading-from-1x).
- Two-way bindings on `<select multiple>` now write an array of selected option values, including `[]` for no selection, instead of a single string. A bound array controls all selected options.

### Added

- `onMount(setup, element)` pairs setup on a committed browser element with a disposer that runs on teardown.
- `view()` accepts an `Element` or a selector. An optional fourth argument, `{ key }`, preserves rows with unchanged keys and item references while minimizing moves. Three-argument calls still use positional rendering.
- `discardRenderCandidate()` releases bindings and tracked listeners for an owned detached tree that will not be rendered.
- `createHTMLTag()` accepts a caller-owned Trusted Types policy or options for tag-local reactivity and policy. Hydro does not install a default policy.
- `getAttributeBindings()` exposes attribute names and their associated reactive sources without exposing internal binding records.
- `hydro-js/debug` is an optional entry point for scoped update timings and DOM-write counts.
- The package ships a minified ESM build at `dist/library.min.js` alongside the existing entry point.
- The [cancellable reads recipe](docs/cancellable-reads.md) shows how to abort superseded requests and clean up on unmount using existing APIs.

### Fixes and Changes

- Preserve bindings, observers, two-way inputs, and source lookup when reactive objects or arrays are replaced, and keep adjacent reactive text and attribute bindings aligned as values change.
- Ignore stale promise results and rejections after reassignment or `unset()`.
- Refresh `html()` and JSX event handlers on reused elements without replacing the node.
- Cancel pending renders when their unmount handles are called. After native DOM removal, the saved handle still runs cleanup. Discarded and replaced nodes release their reactive bindings.
- Direct nested reactive calls write to their own path instead of replacing their parent. `.setter()` remains supported.
- With `setInsertDiffing(true)`, connected element targets use `moveBefore()` where supported to preserve state such as focus and open popovers. Other targets and browsers fall back to traditional moves.

### Performance and Tests

- Speed up template rendering, element reuse, and subtree cleanup. Cache plain quoted attributes with multiple interpolations and index candidates for large DOM diffs without skipping exact equality.
- Give small deferred view cleanup batches background priority without changing render priority.
- Reject incomplete or duplicate workload and first-paint cases in benchmark baselines.

## 1.10.3 2026-11-09

- fix: initialize the custom element registry for Firefox 159 template parsing

## 1.10.2 2026-09-25

- fix: preserve scheduled DocumentFragment children in unmount handles
- fix: restore dependency tracking when `watchEffect` callbacks throw
- fix: restore view wiring state when a row renderer throws
- fix: clean detached view rows and dispose owned ternary subscriptions
- perf: reduce proxy slots and compact the common reactive-trace record
- perf: wire only newly-added view rows and simplify event marker generation
- perf: remove the global `requestIdleCallback` polyfill
- test: add leak regression guards (scheduled fragment unmount, scoped view wiring, generic reuse, proxy virtualization)
- perf: create the HTML parser `Range` on first `html()` parse instead of at module evaluation, so `h()`-only apps skip it during script bootup before first paint
- perf: build the `internals` boolean-attribute list on first access instead of at module evaluation

## 1.10.1 2026-09-07

- feat: track and dispose server-side render unmounts for SSR integrations
- fix: version bump in code

## 1.10.0 2026-09-01

- feat: add exact-element `onAttributeChange` subscriptions for attribute writes performed by hydro-js
- feat: add scoped `onTreeChange` subscriptions for structural DOM writes performed by hydro-js
- fix: a nullish attribute value removes the attribute instead of writing the literal `"null"` / `"undefined"`

## 1.9.5 2026-08-12

- use guard for multiple instances

## 1.9.4 2026-08-04

- performance and memory refactor

## 1.9.3 2026-07-25

- fix bug where conditional attr was not set

## 1.9.2 2026-07-23

- refactor: keep old code style but keep performance, improve file size and first paint

## 1.9.1 2026-07-08

- performance improvements: cached html() output now marked wired, improved boundElemProxies and resetViewRows cleanup

## 1.9.0 2026-07-03

- refactor: better performance and memory

## 1.8.16 2026-06-23

- try: add jsx runtime for better integration

## 1.8.15 2026-03-11

- add undefined checks

## 1.8.14 2025-10-22

- little refactoring

## 1.8.13 2025-08-05

- cache the serverside function

## 1.8.12 2025-08-05

- refactor some code back with the help of the isServerCode function

## 1.8.11 2025-08-04

- minor refactor to Map

## 1.8.10 2025-08-03

- fix bug in view function where event functions were not added in combination with html function

## 1.8.9 2025-07-31

- minor code refactoring
- increase priority for scheduler

## 1.8.8 2025-05-29

- fix missing function

## 1.8.7 2025-05-29

- fix bug when rendering the html element in a html element

## 1.8.6 2025-05-22

- update bool attr list and testing elements

## 1.8.5 2025-05-21

- undo change as the error may be in the integration

## 1.8.4 2025-05-21

- fix document instance for jsdom

## 1.8.3 2025-05-16

- move integrations to own package

## 1.8.2 2025-05-12

-fix: move happy-dom and jsdom to deps

## 1.8.1 2025-05-12

- fix: build the files and fix types

## 1.8.0 2025-05-12

- ship hydro-js/server for better Vite SSR integration

## 1.7.1 2025-04-08

- fix reactive bug when using SSR with happy-dom

## 1.7.0 2025-04-07

- feat: make library happy-dom compatible

## 1.6.0 2025-04-04

- improve prev change
- remove code from previous change
- feat: make library jsdom compatible

## 1.5.24 2025-04-02

## 1.5.23 2025-04-02

- make use of window object in order to work on the server for upcoming SSR

## 1.5.22 2024-09-29

- export bool attrs

## 1.5.21 2024-09-25

- fix a TypeScript type

## 1.5.20 2024-09-19

- fix correct boolean setting for attr
- add new internal variables for a new project
- improve scheduling

## 1.5.19 2024-06-07

- add function to toggle whether connected should be considered (defaults to false). This can be useful with non-rendered elements in combination with a router

## 1.5.18 2024-02-21

- enable DocumentFragment in h function

## 1.5.17 2024-02-16

- little refactor of html function

## 1.5.16- 2024-02-16

- Fix bug where false variable matched incorrectly in the switch

## 1.5.15- 2024-02-14

- Fix bug where web components where not registered correctly in the h function

## 1.5.14- 2023-04-04

- feat: add inert boolean attribute

## 1.5.13- 2022-04-30

- Undo attribute set twice bugfix as the reactive value was called falsly

## 1.5.12- 2022-04-30

- Fix bug where attribute was set twice
- Fix bug where bool attribute was incorrectly set on JSX elements with reactive function

## 1.5.11- 2022-04-30

- Fix bug where old events where not correctly removed

## 1.5.10- 2022-01-27

- Fix intense memory bug, that lead to Bug too

## 1.5.9- 2022-01-23

- Minor perf upgrade
- Fix bug where setReactivity returned too early

## 1.5.8- 2022-01-19

- Minor perf upgrade
- Added code example

## 1.5.7- 2022-01-06

- Performance and Memory improvements

## 1.5.6- 2022-01-05

- Repair h function

## 1.5.5- 2022-01-02

- Improve TypeScript types of $ and $$

## 1.5.4- 2021-12-30

- Perf Tweak in view function

## 1.5.3- 2021-12-30

- Performance Improvements

## 1.5.2- 2021-12-23

- Fix bug where attributes where not copied from (html|head|body) element

## 1.5.1- 2021-12-23

- Fix bug where document-fragment was added to internal tracking list.

## 1.5.0- 2021-12-22

- Fix bug where two-way bindings did not work on other input element types (type file: can only be set by a user)

## 1.4.7- 2021-12-15

- Bug fix, where variable was undefined
- Rewrite using less inline functions
- Add two pseudo-boolean attributes: draggable and spellcheck

## 1.4.6- 2021-09-22

- Update deps

## 1.4.5- 2021-07-27

- Change checkbox two-way behavior: this will now take a boolean instead of an array associated with the name on the element.
- Fix ternary bug in combination with two-way logic

## 1.4.4- 2021-06-18

- Pass children in h function as prop

## 1.4.3- 2021-05-28

- Use another parser revert

## 1.4.2- 2021-05-27

- Use another parser
- Use cache for setReactivity
- Add minor tweaks

## 1.4.1- 2021-05-21

- Use better RegExp
- Little performance gain

## 1.4.0- 2021-05-06

- Refactor h function. Breaking Change: Does not really support SVG anymore. Use html function for this case.
- Performance improvements
- Add non-keyed solution and default to it

## 1.3.5- 2021-05-03

- Refactor Memory Cleanup
- Add functionality for keyed solutions

## 1.3.4- 2021-04-28

- Run build

## 1.3.3- 2021-04-28

- Add template function
- Revert using setTimeout for setReactivity

## 1.3.2- 2021-04-28

- Fix critical bug

## 1.3.1- 2021-04-28

- Update docs with bind
- Schedule reactivity better

## 1.3.0- 2021-04-14

- Fix props bug with h function
- Refactor scheduler

## 1.2.14- 2021-03-15

- Update deps
- Fix bug regarding scope issues

## 1.2.13- 2021-02-20

- Fix bug where a passed in function would not work in JSX

## 1.2.12- 2021-01-30

- Add experimental h function

## 1.2.11- 2021-01-28

- Fix bugs where diffing did not work well with document fragments

## 1.2.10- 2021-01-25

- Add new function `setShouldSetReactivity`

## 1.2.9- 2021-01-24

- Fix bug where html was not diffable

## 1.2.8- 2021-01-24

- Add support for `html`, `head` and `body` element. The html function can create every element now

## 1.2.7- 2021-01-17

- Add test and update README.md
- Refactor HTML function to use String.raw
- Add new function `watchEffect`

## 1.2.6- 2021-01-01

- Add examples for README.md
- Move test file to dist
- Fix newValue bug in 'observe'

## 1.2.5- 2020-12-22

- Add feat: display empty string instead of undefined for undefined reactive values
- Bump deps

## 1.2.4- 2020-12-17

- Export setReactivity

## 1.2.3- 2020-12-04

- Remove Web Worker goal - tried options:
  - `@ampproject/worker-dom` does not cover enough APIs to make it possible
  - `via.js` does not really make it possible to use the windows object
  - `DOM-Proxy` made it possible to run ~50% of the code but was not efficient enough to make it worthwhile
- Remove Broadcast Channel goal, because this is something that the App Developer has to take care of. Structured cloning will fail for the most important calls
- Add MIT License

## 1.2.2- 2020-11-29

- Improve performance

## 1.2.1- 2020-11-29

- Add deleted .cjs file
- Add CHANGELOG.md
- Refactor schedule logic

## 1.2.0 - 2020-11-24

- Add Code Coverage for 100%
- Improve types
- Fix bind bug
- Improve prformance when comparing elements
- Add functions asyncUpdate and unset for `reactive` Proxy (<em>this functionality already existed on hydro</em>)

## 1.1.1 - 2020-11-24

- Improve performance
- Add support for custom `bind` attribute, that will remove a DOM Element when the Proxy will be removed

## 1.1.0 - 2020-11-22

- Replace internal testing tool with @web/test-runner
- Fix tests

## 1.0.9 - 2020-11-22

- Add npx support to bootstrap starter project

## 1.0.8 - 2020-11-21

- Update README.md and code comments

## 1.0.7 - 2020-11-20

- Add GC Test
- Add support for boolean attributes
- Support export dual module
- Update README.md

## 1.0.6 - 2020-11-16

- Change window.$ to exported value

## 1.0.5 - 2020-11-16

- Update README.md and code comments
- Add test

## 1.0.4 - 2020-11-15

- Add better Support for Promises and DOM Nodes
- Update README.md

## 1.0.3 - 2020-11-15

- No relevant changes

## 1.0.2 - 2020-11-15

- Add Code examples
- Update README.md
- Fix test

## 1.0.1 - 2020-11-15

- Update README.md
