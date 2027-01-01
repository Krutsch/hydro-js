# Should this run in a worker?

| Situation | Use |
| --- | --- |
| Rendering, clicks, selection, ordinary tables | **The page.** A worker made every js-framework-benchmark action except selection slower. |
| A calculation that finishes within a frame on your target devices | **The page.** Messages add latency. |
| Search, sort, parsing or aggregation that blocks input, on data that is queried repeatedly | **[`hydro-js/worker`](../README.md#dedicated-workers-experimental) with plain JavaScript.** The page stays responsive; the result itself may arrive later. |
| The same, and the JavaScript worker is measurably too slow | **Worker + Wasm**, if the data fits a packed binary format and stays loaded. |
| One-off calculation | **Usually the page.** Starting a worker for a single sort was slower in every browser. |

The worker entry is usable in production for the third row, but its API is
experimental. The Wasm code below is a benchmark prototype, not a product.

## Which Wasm is this?

Four small Rust functions embedded in [worker-benchmark.ts](worker-benchmark.ts):
`reserve` (memory), `plan` (row indexes), `hash` (integer math) and `sort`
(filter and sort by label). The benchmark compiles them with plain `rustc`,
without crates or `wasm-bindgen`. They never touch the DOM and are **not** the
[Rust model](../rust-mock/README.md) of the library.

Strings are the hard part. The page packs IDs, label offsets and label bytes into
one `ArrayBuffer` and transfers it. Wasm sorts those bytes and returns row
indexes, which are also transferred. That format, including updates and
validation, is code you would have to write and maintain yourself.

## Results

Filter and sort 100,000 rows, then render the first 100 matches.
**Total / time the page is blocked**, in ms:

|                          |       Chromium |        Firefox |      WebKit |
| ------------------------ | -------------: | -------------: | ----------: |
| JavaScript on the page   |  22.15 / 22.15 |  23.69 / 23.67 |     22 / 22 |
| Worker, JavaScript       |   22.53 / 0.31 |   58.58 / 0.64 |     20 / <1 |
| **Worker, packed Wasm**  | **14.50 / 0.28** | **16.07 / 0.45** | **15 / <1** |
| New worker + Wasm each time | 27.72 / 7.79 |   37.71 / 8.02 |      32 / 7 |

- **The worker is what unblocks the page.** Wasm then shortens the wait by about
  a third compared with JavaScript on the page.
- **Wasm is not faster in general.** In the integer hash it won only in Firefox
  (195 to 64 ms) and was even in Chromium and WebKit.
- **Loading is not free.** Packing and loading 100,000 rows blocked the page for
  7–9 ms; cloning them as objects, 12–32 ms. Send small patches afterwards:
  100 changed labels took about 0.2 ms instead of 6–7 ms for a reload in Chromium
  and Firefox.
- **Memory is duplicated.** Wasm held 6.25 MiB for a 3.4 MB snapshot, in addition
  to the rows on the page.

## Can a worker drive the DOM?

Only by sending commands that the page applies; `document` does not exist there.
We tried this with 10,000 rows, and it is **not** part of the library:

- Applying changes still happens on the page, so it did not improve throughput.
- With a 4x CPU slowdown, the page handled a click during a full update after
  about 5 ms instead of 156 ms. Changes that had to wait for the worker, such as
  selecting a row, still took about 150 ms.
- Binary messages, shared memory and a second DOM in the worker added complexity
  without a consistent gain.

Keep input, focus and selection on the page.

## js-framework-benchmark

Geometric means relative to published Hydro 2.4.1 in the same run; lower is
better. Each row is a separate comparison, so do not rank rows against each other.

| Variant                                  |  CPU | Memory | Compressed size |
| ---------------------------------------- | ---: | -----: | --------------: |
| Hand-written table on the page           | 1.03 |   0.91 |         4.2 KiB |
| The same table driven by a worker        | 1.44 |   1.28 |         5.1 KiB |
| Hydro table, worker only for search      | 0.99 |   1.02 |        12.0 KiB |
| [Compiled entry](#compiled-entry)        | 1.07 |   1.05 |         4.2 KiB |
| Published Hydro                          | 1.00 |   1.00 |         9.9 KiB |

Part of the worker's CPU gap comes from how the benchmark driver waits for rows.
Differences of a few percent are noise.

### Compiled entry

`hydro-js/compiled` has nothing to do with workers or Wasm. It is the small
runtime for templates compiled by `hydro-js-integrations`. It makes the app
**57% smaller** and the empty page appear sooner (40 vs 52 ms), but it was not
faster: about 7% worse on CPU, and 33% more memory with 1,000 rows mounted
(3.04 vs 2.28 MiB).

## Limits

Measured on a desktop i9-14900K, 2026-12-30, with Chromium 161, Firefox 162 and
WebKit 27.2. Medians of 10 samples after 5 warmups, until the DOM write, not
paint. js-framework-benchmark ran in Chrome 159. WebKit rounds its timer. No phone was tested, so measure on your target
devices first. The DOM and js-framework-benchmark numbers come from local
experiments that are not in this repository.

## Reproduce

Needs Node 24, Playwright browsers and `rustc` with `wasm32-unknown-unknown`.

```sh
npm run bench:worker
PERF_MANY_ROWS=100000 node docs/worker-benchmark.ts --browser firefox
PERF_MANY_ROWS=100000 node docs/worker-benchmark.ts --resident # patches and memory
```

`--browser` accepts `chromium`, `firefox` and `webkit`; `--json` prints samples.
