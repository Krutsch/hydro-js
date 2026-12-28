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

## Commands

| Goal                      | Command                                                   |
| ------------------------- | --------------------------------------------------------- |
| Build                     | `npm run build`                                           |
| Fast check                | `npm run test:dom`                                        |
| DOM-free tests            | `node --test dist/testReactivity.js dist/testRenderer.js` |
| Everything, with browsers | `npm test`                                                |
| Bundle size               | `npm run bench:size`                                      |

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

## When the public API changes

Update the JSDoc, the README, [the guide](skills/hydro-js/SKILL.md), and
`CHANGELOG.md` together. JSDoc ships in `dist/*.d.ts`. For changes to the agent
guide or declarations, check the examples under strict TypeScript against an
`npm pack` tarball, outside this package's module resolution scope.
