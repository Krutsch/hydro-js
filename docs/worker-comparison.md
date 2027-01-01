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
better. The worker and compiled variants were measured in separate runs.

| Variant                                       |  CPU | Memory | Compressed size |
| --------------------------------------------- | ---: | -----: | --------------: |
| Hand-written table on the page                 | 1.03 |   0.91 |         4.2 KiB |
| The same table driven by a worker              | 1.44 |   1.28 |         5.1 KiB |
| Hydro table, worker only for search            | 0.99 |   1.02 |        12.0 KiB |
| [Compiled field signals](#compiled-entry)      | 1.00 |   1.01 |         4.5 KiB |
| [Compiled immutable records](#compiled-entry) | 1.03 |   0.90 |         4.5 KiB |
| Published Hydro                               | 1.00 |   1.00 |         9.9 KiB |

Part of the worker's CPU gap comes from how the benchmark driver waits for rows.
Differences of a few percent are noise.

### Compiled entry

[`hydro-js/compiled`](../README.md#compact-keyed-lists-experimental) runs on
the page, without workers or Wasm. In a four-way comparison on 2027-01-01,
**immutable records** cut the application download by 54% vs published Hydro
and brought empty-page first paint forward by 10 ms. CPU was too close to
call: 3.2% worse in the first run, 0.6% better in the repeat. Creating 10,000
rows still took about 6% longer in both runs, despite less scripting.

| Same keyed app        | 1,000 rows | After five clears |   Brotli | First paint |
| --------------------- | ---------: | ----------------: | -------: | ----------: |
| Published 2.4.1       |  2.285 MiB |         0.957 MiB | 10,103 B |     48.0 ms |
| Previous compact list |  3.032 MiB |         0.924 MiB |  4,350 B |     38.2 ms |
| `keyedList`           |  2.863 MiB |         0.853 MiB |  4,658 B |     38.3 ms |
| `keyedRecords`        |  2.178 MiB |         0.803 MiB |  4,641 B |     38.0 ms |

In a separate 10,000-row Chrome heap check, subscribing directly to text
fields reduced JS heap per row from about 1,185 to 1,121 bytes. Sharing the
compiler's event cleanup plan brought it to 1,017. Keeping immutable records
and patching only their bound text brought it to 386. Both lists preserved
row identity and wrote exactly 100 text nodes per 1,000-row partial update.
After 20 create/edit/swap/remove/clear cycles, none of 20,000 weakly referenced
elements per list survived forced GC. This checks teardown, not all possible leaks.

The two CPU runs used 5 and 3 samples per operation respectively, plus 10
extra selections each. Memory uses 3 samples per case, first paint 25 fresh
launches per app. The apps passed the benchmark's keyed and HTML checks;
these are local experiments, not reviewed submissions.

A focused follow-up stored a single text target without an array, shared
cleanup errors across rows and used `RecordFields<T>` in the component.
Mounted memory fell from 2.186 to **2.127 MiB** (published: 2.291 MiB,
3 samples each). The final app was **4,639 B** compressed. In 5 samples
per operation, updates improved from 37.5 to 29.6 ms, but creating 10,000
rows went from 435.4 to 446.3 ms and clearing barely changed (22.3 to
22.0 ms). This was not a new full CPU or first-paint run. Choose immutable
records for smaller downloads and lower memory, not a guaranteed speedup.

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
