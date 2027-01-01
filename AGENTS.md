# Working on hydro-js

To **use** the library in an app, read
[skills/hydro-js/SKILL.md](skills/hydro-js/SKILL.md) instead.

## Layout

- `src/reactivity.ts`: signals, no DOM. `src/library.ts`: templates, `render`,
  `view`, bindings. It registers its DOM bindings with the former.
- `src/composition.ts`, `async.ts`, `hydrate.ts`, `renderer.ts`, `debug.ts`,
  `jsx-runtime.ts`: optional entries, listed in `package.json#exports`.
- `src/test.ts` and `src/testAdditional.ts` run in all DOMs and browsers;
  `testReactivity.ts` and `testRenderer.ts` run in Node without a DOM.
- `dist/` is generated but committed. Never edit it; run `npm run build`.
- `rust-mock/` is an executable Rust model of the library's ownership and
  cleanup, used to find leaks. It is not published. It does not cover
  `src/worker.ts` or `src/compiled.ts`.

## Commands

| Goal                      | Command                                                   |
| ------------------------- | --------------------------------------------------------- |
| Build                     | `npm run build`                                           |
| Fast check                | `npm run test:dom`                                        |
| DOM-free tests            | `node --test dist/testReactivity.js dist/testRenderer.js` |
| Everything, with browsers | `npm test`                                                |
| Bundle size               | `npm run bench:size`                                      |
| Lint                      | `deno lint`                                               |
| Rust model                | `cargo test --locked --manifest-path rust-mock/Cargo.toml` |
| Leaks, TypeScript vs Rust | `cargo run --locked --manifest-path rust-mock/Cargo.toml --example retention -- 1500 --browser` |

## Rules

- `h()`, `html`, `view()`, and signal reads and writes are hot paths. Put
  diagnostics on slow or error paths, and keep messages short since they ship.
- Compare performance with interleaved runs of
  `node dist/benchmark.perf.browser.node.js --json` on both versions. Single runs
  vary by about 30%. Do not regenerate `perf-baseline.browser.json` from one run.
- Prefer examples, JSDoc and type checks for usage guidance. Keep runtime
  behavior changes separate and measure their bundle cost.
- Exports of `reactivity.ts` beyond those listed in the README are internal.
- The compiler lives in `hydro-js-integrations`; only its runtime targets
  (`createCompiledTemplate`, `bindCompiledValue`) are here.
- `.npmignore` is an allowlist. Add new published files there.
- `VERSION` in `src/library.ts` must match `package.json`.

## When the library changes

A change to ownership, cleanup, scheduling, or binding in `library.ts`,
`reactivity.ts`, `composition.ts`, `async.ts`, `hydrate.ts`, or `renderer.ts` is
not finished until the Rust model matches:

1. Port the behavior to `rust-mock/src/` and add a Rust test for it.
2. For a new way to retain nodes or signals, add a workload with the same name
   and probe count to `src/benchmark.ts` and `rust-mock/examples/retention.rs`.
3. Run the Rust tests and the leak comparison above. Every paired workload must
   match with zero survivors.
4. Update `rust-mock/README.md` if the covered behavior or workload count changed.

`worker.ts` and `compiled.ts` have no Rust counterpart. Test their cleanup in
`examples/worker.test.ts` and `examples/compiled.test.ts` instead.

## When the public API changes

Update the JSDoc, the README, [the guide](skills/hydro-js/SKILL.md), and
`CHANGELOG.md` together. JSDoc ships in `dist/*.d.ts`. For changes to the agent
guide or declarations, check the examples under strict TypeScript against an
`npm pack` tarball, outside this package's module resolution scope.
