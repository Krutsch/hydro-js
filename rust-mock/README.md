# Hydro ownership lab

This crate is a source-guided Rust port of Hydro 2.4.1's ownership and cleanup paths. It uses a mock DOM by default and has an opt-in Wasm build for the browser audit. It is not a production runtime and is not included in the npm package.

## Run

From the repository root with Rust 1.101 or later. The repository's `rust-toolchain.toml` selects the compiler and Wasm target for rustup:

```sh
cargo test --locked --manifest-path rust-mock/Cargo.toml
cargo run --locked --manifest-path rust-mock/Cargo.toml --example retention -- 1500
cargo run --locked --manifest-path rust-mock/Cargo.toml --example retention -- 1500 --browser
npm run bench:mem
```

The audit should retain every sample in the raw `detach()` control and none in the 40 paired workloads. It prints a retainer path for the control. With npm dependencies and Playwright Chromium installed, `--browser` also compiles and runs the actual TypeScript library with forced GC. It checks the workload names in both directions, rejects duplicates, and compares iterations, actual probe counts and survivors. At 1,500 iterations each list-clear workload samples 375 rows. Scheduled renders and unmount after reactive root replacement each sample 3,000 nodes. Neither command makes the Rust model use browser nodes; the opt-in audit below does.

Matching results cover these ownership paths, not every JavaScript behavior. The model covers the default DOM entry's compiled templates, not the optional `hydro-js/compiled` lists (`keyedList` and `keyedRecords`). Their cleanup is tested [in browsers](../examples/compiled.test.ts). The `hydro-js/worker` transport and the standalone Rust calculation kernels in the [worker benchmark](../docs/worker-comparison.md) are separate from this crate.

[tests/parity.rs](tests/parity.rs) covers behavior added since 2.0.0. [tests/fixed_defects.rs](tests/fixed_defects.rs) covers defects that this model helped find and that are now fixed in both versions, including node slots after hydration, promise resolution, and repeated reuse.

## Model

- When distinct slots merge onto a single node, whole-text updates write once per binding, as in TypeScript. Partial cleanup matches bindings by identity, not by value.
- Compiled templates queue two-way select callbacks until their options are ready. Native event properties and direct form listeners do not enable tracked-listener checks; the first managed registration does.
- [Reactivity](src/reactive.rs) follows the source's forward and reverse trace indexes, including one trace group per position an object holds in its parent, and the alias map for signals that share an object. Each binding is one record that names its owner, key, node and, unless it covers a whole text node, its offsets. A key holds a single record until a second binding turns it into a map. Replacing a mounted node, also with text, moves the record to the new node. It also models `bind` indexes, the one-slot chain cache, bound-function identity, observer maps, and ternary disposers. Fresh `set_object()` and `set_array()` assignments move bindings and observer maps; `set()` with an existing `Proxy` moves only the traces at that position. `chain(&handle, "setter")` writes the parent path while still reading the full path. `Reactive::path()` and `.at()` resolve properties without allocating proxy handles.
- Top-level scheduling overrides are keyed by signal and cleared when the signal is unset. Nested overrides are weakly keyed by parent proxy. `set_global_schedule()` drops all overrides, including those for objects temporarily outside the signal tree. A synchronous write updates a pending render candidate and supersedes queued writes to the same binding. Consecutive primitive writes to a single whole-text binding can share a task. Queued writes survive `unset()` but skip disposed bindings even when their nodes reconnect.
- An unmount handle and a retained fragment share the current top-level nodes and fragment cleanup. Diffing compares binding owners and records the roots actually reused. Reactive replacements update the list through a weak reference, so keeping a binding alive does not retain its siblings. Cleanup can unmount a replacement without restoring its binding.
- [Composition](src/composition.rs) covers `effect()`, `computed()`, `batch()`, and async resources with abort signals. Computations reuse subscriptions by observer bucket across object replacements, ignore writes before a dependency's first read in a run, and drop unread dependencies afterward. `getter()` creates the callbacks that return values.
- [Hydration](src/hydrate.rs) matches a detached candidate against mock server nodes, reserves the island during activation and tracks adopted roots through replacement. The retention audit keeps spent disposers and a shared signal alive while probing replaced roots. It does not model selection ranges, shadow roots, or the custom element registry.
- [The custom renderer](src/renderer.rs) runs against a `RendererHost`. Include `renderer.roots()` when collecting with live host props. Its scopes are explicit records, not collected objects, so check `live()` for leaks.
- [keyedClass](src/keyed_class.rs) holds its nodes strongly while it is subscribed, as the source does. `unset()` on the selection releases them.
- [Templates](src/template.rs) use `html5ever` for fragment parsing and cache cloneable prototypes by caller-defined `Template` site. Unfinished character references across slots bypass caching, and two-way selects initialize after their options are wired. `html_with_options()` bypasses the cache and can override wiring for one call. It supports the same per-fragment policy hook as `html_with_policy()`; neither enforces browser Trusted Types. `compiled_template()` and `bind_compiled_value()` stand in for generated client templates.
- [Rendering](src/dom.rs) tries in-order matches before fingerprinting large groups, skips self-replacement when a child replaces its parent, and updates stale fingerprint buckets after a descendant moves. `discard_render_candidate()` releases the bindings and managed listeners of an unused detached candidate without touching nodes in caller-owned trees or connected nodes. `mount_setup()` creates a setup handler with declared captures, and `on_mount()` registers it for a connected client element. Its returned disposer is owned by the element until cleanup; cancelled and server-side mounts do not run setup.
- [Views](src/view.rs) model deferred wiring and background cleanup for `view()`. Modeled objects have no prototype, so rows that are class instances, `Date`s or `Map`s are not covered. `keyed_view()` starts observing on mount if its root is detached. It retains rows with equal keys and item identity, moves only rows outside the retained subsequence, and disposes removed and parentless former rows without touching adopted rows.
- [Promise reactions](src/promise.rs) model JS-side assignment and continuation lifetimes before scheduled DOM tasks. Superseding an assignment releases its receiver without waiting for settlement. The DOM tree, element properties, selection, event dispatch, form values, and task scheduling are host substitutes.
- Tree and attribute subscriptions return stop handles. Pass a retained handle as `Root::Subscription` and call `stop_observing()` to release it. A stop still removes its handler after hydration moves the registration to a server node.
- [The collector](src/lib.rs) follows the document, `hydro`, queued work, SSR registrations, and explicit caller roots. Weak-map values are followed only after their keys are reached. That includes both weak keys in the bound-function cache. Unreachable cycles are collectable, unlike an implementation based entirely on `Rc`.
- A copied ID is a probe, not a GC root. At workload boundaries pass the `Root` for any handle the JS caller would still hold, including a stop function, template site, unmount handle, or `signal.root()`. Declare captured handles when creating callbacks. Call `flush()` and collect again to separate queued cleanup from persistent retention. Keep only the roots the test intends to keep.

`memory_stats()` and `retainer_path()` report modeled counts and ownership paths, not byte estimates. This is not a mechanical translation of JavaScript. Rust uses typed proxy objects, values, promise handles, and explicit captures; it does not reproduce arbitrary JS getters, coercion, thenables, or engine-level closure reachability. The DOM mock does not implement full CSS selectors, custom-element upgrades, briefly detaching empty view roots, native layout, resource loading, or browser performance traces. It models listener identity, capture, and once, but not browser passive or abort signal behavior. Passing the Chromium comparison verifies the covered workloads, not every combination of input and runtime behavior.

## Real DOM Audit

With Node 24 or newer, `wasm-pack`, the Rust `wasm32-unknown-unknown` target, npm dependencies, and Playwright Chromium installed, run from the repository root:

```sh
npm run build
wasm-pack build rust-mock --target web --dev --out-dir target/web-dom-audit -- --locked --features web-dom-audit
node rust-mock/run-web-dom-audit.ts 1500
```

The feature backs the replacement and removal workloads with actual `web-sys` nodes: creation, insertion, removal, equality, connectivity, and selector lookup use the browser. The audit also checks focus preservation across connected diff and keyed moves when `moveBefore` is available. The Rust port still owns the reactive bindings and decides which handles its model sweep drops. The audit checks both that decision and actual browser collection via `WeakRef` across separate tasks. This is not a complete `web-sys` backend for templates, forms, or the Rust port's event dispatch. The callback control exercises native listener swaps directly and through the shipped JavaScript Hydro with Rust-owned callbacks.

Chromium 158, 1,500 iterations:

| Workload                                                                                   |    Before releasing the relevant owner |                                         After release |
| ------------------------------------------------------------------------------------------ | -------------------------------------: | ----------------------------------------------------: |
| Detached nodes held only in Rust, without Hydro                                            |                                  1,500 |                          0 after dropping the handles |
| Text root, consumed fragment, equal render, and missing selector in the real-DOM Rust port |      1,500 each before the model sweep |    0 each after the sweep, with the signal still live |
| Native removal bypassing Hydro cleanup, in Rust and JavaScript                             | 1,500 each with the binding still live |    0 each after `unset()` and the applicable GC/sweep |
| Native removal followed by the saved unmount, in Rust and JavaScript                       |  1,500 each in the native-only control | 0 each with the signal and spent unmount handles live |
| Replaced `Closure` callbacks on a mounted button, with and without Hydro                   |   3,000 each (callbacks plus payloads) |               0 each after dropping the Rust closures |

Held handles and closures are positive controls: the objects are still owned, and they become collectible on release. Native removal alone does not run Hydro cleanup. Calling the saved unmount handle afterward cleans up nodes the render mounted. Unsetting a signal can release its binding, but does not substitute for lifecycle cleanup.

The standalone node control's Chromium DOM node count went from 7 to 1,507 and back to 7, while Wasm linear memory grew from 1,152 KiB to 1,216 KiB and stayed there. Freed Rust allocations can be reused without shrinking the Wasm buffer. Neither `WeakRef` wrapper counts nor buffer capacity alone establishes native heap usage or rules out leaks on untested paths.

## Browser Timing

With the same prerequisites as the real DOM audit, build optimized Wasm separately from the debug memory fixture:

```sh
npm run build
wasm-pack build rust-mock --target web --release --out-dir target/web-dom-perf -- --locked --features web-dom-audit
node rust-mock/run-web-dom-audit.ts 5000 --perf
node rust-mock/run-web-dom-audit.ts 1000 --perf --walker-control
```

The runner alternates warmed browser trials and checks the resulting tree. Rust constructs bound text nodes directly; the JavaScript emitted by `npm run build` uses a warmed `html()` text slot. Both do the same insertions and replacements with synchronous scheduling, without `WeakRef` probes. Timings exclude loading, painting, forced collection, and final teardown. The extra sweep column includes releasing unreachable Rust node records and their browser handles.

Before the JavaScript traversal fix, Chromium 158 on an i9-14900K measured these medians for 5,000 operations (12 rounds after 4 warmups):

| Workload                    | JavaScript | Release Wasm | Wasm plus sweep |
| --------------------------- | ---------: | -----------: | --------------: |
| Replace reactive text       |     287.00 |        18.45 |           19.55 |
| Replace a consumed fragment |   3,307.80 |        42.35 |           44.75 |
| Discard an equal render     |      11.75 |        10.95 |           11.85 |
| Miss a target selector      |       8.55 |         8.65 |            9.25 |

The large gap came from repeated DOM removals in a long synchronous batch. Rust walks its modeled child lists; JavaScript previously allocated a `NodeIterator` during subtree cleanup. Plain DOM attach/remove with 5,000 live `NodeIterator`s took 313.45 ms, versus 1.00 ms with none. The page-only `--walker-control` isolated that cost before the library changed.

An earlier version switched subtree cleanup to `TreeWalker` with a leaf shortcut. When only the cleanup function was swapped in the same JavaScript module, the medians for 1,000 fragment replacements were 127.95 to 8.35 ms (Chromium 158), 16 to 13 ms (Firefox 159), and 471.50 to 8 ms (WebKit 27.2). The current runtime uses a direct child walk for subtree cleanup. These historical measurements are for synchronous replacement batches, not application startup or frame time.

After the fix, the same 5,000-operation Chromium run took 16.55 ms in JavaScript versus 20.25 ms in Wasm for text replacement, and 37.65 ms versus 50.30 ms for fragment replacement. Discarding equal candidates was close (12.05 vs. 11.35 ms, or 12.80 ms with the Rust sweep); missing a selector took 8.95 vs. 11.10 ms.

## Browser Table Comparison

After the release build above, run:

```sh
node rust-mock/run-web-dom-audit.ts --table-perf
```

This compares the direct `html` and `h` apps from the [browser benchmark](../src/benchmark.perf.browser.node.ts) with the Rust port's `html` and `h` row builders. Both run the same nine operations on seeded data in Chromium. The runner alternates order and checks every row's ID, label and selection, plus the first row's element and attribute structure. The Rust fixture realizes its modeled values in real DOM and bridges native click listeners; those costs are included. Setup, module load, forced browser GC, painting, and final disposal are outside the timer. The modeled Rust sweep is reported separately, not as a GC-inclusive comparison.

Chromium 158.0.8127.18, medians in ms (10 paired samples after 5 warmups):

| Operation          | JavaScript `html` | Rust/Wasm `html` | JavaScript `h` | Rust/Wasm `h` |
| ------------------ | ----------------: | ---------------: | -------------: | ------------: |
| Create 1,000 rows  |              8.35 |            37.60 |           6.15 |         20.50 |
| Replace 1,000 rows |              7.20 |            37.45 |           5.55 |         19.85 |
| Update 100 labels  |              0.20 |             0.50 |           0.10 |          0.40 |
| Create 10,000 rows |             68.15 |           368.70 |          53.65 |        218.00 |
| Append 1,000 rows  |              5.90 |            31.80 |           4.05 |         22.40 |
| Clear 1,000 rows   |              0.45 |             0.70 |           0.30 |          0.50 |

Single-row select, swap, and remove medians were at most 0.10 ms on both sides, too close to the timer resolution for useful speed ratios. For 10,000 rows, Rust work plus the modeled sweep took 451.85 ms for `html` and 258.35 ms for `h`. The comparison measures this port, not Rust versus JavaScript in general; it predates 2.4.0 and does not cover `view`, `view-html`, the modeled `keyed_view()`, or first paint.

Use `PERF_ROWS`, `PERF_MANY_ROWS`, `PERF_REPEATS`, and `PERF_WARMUPS` to adjust the same settings as the browser benchmark. Add `--json` for raw samples and summaries.

## Findings

With the source signal still live and no caller handles to the sampled objects, Chromium reported the following after forced collection:

| Workload                                                            | Before its fix | After its fix |
| ------------------------------------------------------------------- | -------------: | ------------: |
| Element replaces a standalone reactive text node                    |  1,500 / 1,500 |     0 / 1,500 |
| Element replaces a consumed fragment, discarding a reactive sibling |  1,500 / 1,500 |     0 / 1,500 |
| An equal render discards the incoming reactive element              |  1,500 / 1,500 |     0 / 1,500 |
| A render selector resolves to no target                             |  1,500 / 1,500 |     0 / 1,500 |
| Reactive function listeners are replaced on a live button           |  1,500 / 1,500 |     0 / 1,500 |
| A pending promise outlives superseded property assignments          |  1,500 / 1,500 |     0 / 1,500 |
| A retained `keyedClass()` factory outlives its unset selection      |  1,500 / 1,500 |     0 / 1,500 |

The element traversal in `treeDiff()` cannot visit standalone text or the former children of a consumed fragment. Equal renders and missing selectors skipped insertion altogether. The [TypeScript implementation](../src/library.ts) and the Rust port now purge those detached nodes, without clearing the source signal or touching connected children. For reactive function listeners, the initial getter returned a bound function while later DOM writes used an unbound one. Both attach and removal now use the bound identity, so old listeners and their payloads can be collected while the button is still live.

Checking whether a promise is still current prevents stale writes but does not release the receiver captured by its callbacks. The promise probe deliberately keeps one never-settling promise alive. The class probe likewise keeps the factory alive, so it tests release of the element index rather than collection of the whole factory.

These fixes reduce retention under the measured workloads. To estimate application-wide savings or investigate another lifecycle, compare equivalent app states and repeated interactions in actual browser heap snapshots. A smaller Rust object count is evidence of fewer modeled retainers, not a browser heap measurement or a proof of leak freedom.
