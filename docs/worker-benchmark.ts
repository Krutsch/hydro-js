// Compare row calculations and a separate visible-page update. See worker-comparison.md.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, devices, firefox, webkit, type Page } from "playwright-core";
import type { PerfReport, PerfResult } from "../dist/benchmark.perf.js";
import type { WorkerContext } from "../dist/worker.js";

type Config = PerfReport["config"];
type Row = { id: number; label: string };
type Patch = { index: number; label: string };
type Snapshot = { count: number; buffer: ArrayBuffer };
type Task =
  "update every 10th row" | "swap rows" | "remove row" | "sort" | "hash";
type Reply = number | Row[] | Uint32Array<ArrayBuffer>;
type Measurement = { result: number | Row[]; total: number; blocked: number };
type Result = Omit<PerfResult, "impl" | "operation"> & {
  impl: string;
  operation: string;
  blockedMedianMs: number;
};

const { values } = parseArgs({
  options: {
    browser: { type: "string", default: "chromium" },
    resident: { type: "boolean" },
    mobile: { type: "boolean" },
    "cdp-port": { type: "string" },
    json: { type: "boolean" },
    "write-baseline": { type: "string" },
  },
});
const engine = values.browser;
if (engine !== "chromium" && engine !== "firefox" && engine !== "webkit")
  throw new Error("Choose chromium, firefox or webkit");
const baseline = values["write-baseline"];
const port = Number(values["cdp-port"]);
if (
  values["cdp-port"] !== undefined &&
  (!Number.isInteger(port) || port < 1 || port > 65535)
)
  throw new Error("Expected --cdp-port 1..65535");
if (
  (values.mobile || port) &&
  (!values.resident || engine !== "chromium" || (values.mobile && port))
)
  throw new Error("Use --resident with either --mobile or --cdp-port on Chromium");
if (values.resident && baseline)
  throw new Error("Resident measurements are not calculation baselines");
if (
  baseline &&
  resolve(baseline) ===
    resolve(import.meta.dirname, "../perf-baseline.browser.json")
)
  throw new Error("Use a separate baseline for worker calculations");

const overrides: Partial<Config> = {};
for (const [key, name] of [
  ["rows", "PERF_ROWS"],
  ["manyRows", "PERF_MANY_ROWS"],
  ["repeats", "PERF_REPEATS"],
  ["warmups", "PERF_WARMUPS"],
] as const) {
  if (process.env[name] === undefined) continue;
  const value = Number(process.env[name]);
  const min = key === "warmups" ? 0 : key === "repeats" ? 1 : 6;
  if (!Number.isSafeInteger(value) || value < min || value > 1_000_000)
    throw new Error(`${name} must be an integer between ${min} and 1000000`);
  overrides[key] = value;
}

const rust = String.raw`
use std::alloc::{alloc, realloc, Layout};
#[unsafe(no_mangle)]
pub unsafe extern "C" fn reserve(base: *mut u8, capacity: usize, bytes: usize) -> *mut u8 {
    let layout = |size| Layout::from_size_align(size, 8).unwrap();
    if base.is_null() {
        unsafe { alloc(layout(bytes)) }
    } else {
        unsafe { realloc(base, layout(capacity), bytes) }
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn plan(out: *mut u32, count: usize, operation: usize) -> usize {
    let out = unsafe { std::slice::from_raw_parts_mut(out, count) };
    match operation {
        0 => {
            for (slot, row) in (0..count).step_by(10).enumerate() { out[slot] = row as u32; }
            count.div_ceil(10)
        }
        1 => { out[..2].copy_from_slice(&[1, count as u32 - 2]); 2 }
        2 => { out[0] = 4; 1 }
        _ => unreachable!(),
    }
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn hash(ids: *const u32, lengths: *const u32, count: usize, mut checksum: u32) -> u32 {
    let (ids, lengths) = unsafe {
        (std::slice::from_raw_parts(ids, count), std::slice::from_raw_parts(lengths, count))
    };
    for (&id, &length) in ids.iter().zip(lengths) {
        let mut value = id ^ length;
        for step in 0..512u32 {
            value = (value ^ step.wrapping_add(id)).wrapping_mul(16777619);
            value ^= value >> 13;
        }
        checksum = (checksum ^ value).wrapping_mul(16777619);
    }
    checksum
}
#[unsafe(no_mangle)]
pub unsafe extern "C" fn sort(
    ids: *const u32, bounds: *const [u32; 2], text: *const u8, bytes: usize, out: *mut u32, count: usize,
) -> usize {
    let (ids, bounds, text, out) = unsafe {
        (
            std::slice::from_raw_parts(ids, count),
            std::slice::from_raw_parts(bounds, count),
            std::slice::from_raw_parts(text, bytes),
            std::slice::from_raw_parts_mut(out, count),
        )
    };
    let label = |row: u32| {
        let [start, end] = bounds[row as usize];
        &text[start as usize..end as usize]
    };
    let mut rows: Vec<u32> = (0..count as u32).filter(|&row| ids[row as usize] % 3 != 0).collect();
    rows.sort_unstable_by(|&a, &b| {
        label(a).cmp(label(b)).then(ids[a as usize].cmp(&ids[b as usize])).then(a.cmp(&b))
    });
    out[..rows.len()].copy_from_slice(&rows);
    rows.len()
}`;

// Shared by the page and the worker.
function kernels() {
  const compare = (a: Row, b: Row) =>
    a.label < b.label ? -1 : a.label > b.label ? 1 : a.id - b.id;
  const isRow = (row: Row) =>
    !!row &&
    typeof row === "object" &&
    typeof row.id === "number" &&
    typeof row.label === "string";
  function hash(rows: Row[]) {
    let checksum = 2166136261;
    for (const { id, label } of rows) {
      let value = (id ^ label.length) >>> 0;
      for (let step = 0; step < 512; step++) {
        value = Math.imul(value ^ (step + id), 16777619) >>> 0;
        value ^= value >>> 13;
      }
      checksum = Math.imul(checksum ^ value, 16777619) >>> 0;
    }
    return checksum;
  }
  const sort = (rows: Row[]) => rows.filter((row) => row.id % 3).sort(compare);
  function indexes(task: Task, rows: Row[]) {
    if (task === "update every 10th row")
      return Uint32Array.from(
        { length: Math.ceil(rows.length / 10) },
        (_, i) => i * 10,
      );
    if (task === "swap rows") return Uint32Array.of(1, rows.length - 2);
    if (task === "remove row") return Uint32Array.of(4);
    const indexes = [];
    for (let index = 0; index < rows.length; index++)
      if (rows[index].id % 3) indexes.push(index);
    return Uint32Array.from(indexes.sort((a, b) => compare(rows[a], rows[b])));
  }
  function apply(task: Task, rows: Row[], plan: Uint32Array) {
    if (task === "sort") return Array.from(plan, (index) => rows[index]);
    if (task === "update every 10th row") {
      for (const index of plan) rows[index].label += " !!!";
    } else if (task === "swap rows") {
      const [a, b] = plan;
      [rows[a], rows[b]] = [rows[b], rows[a]];
    } else rows.splice(plan[0], 1);
    return rows;
  }
  function direct(task: Task, rows: Row[]) {
    if (task === "hash") return hash(rows);
    if (task === "sort") return sort(rows);
    if (task === "update every 10th row") {
      for (let i = 0; i < rows.length; i += 10) rows[i].label += " !!!";
    } else if (task === "swap rows") {
      const last = rows.length - 2;
      [rows[1], rows[last]] = [rows[last], rows[1]];
    } else rows.splice(4, 1);
    return rows;
  }
  // Escape code units >= 255 with 0xff and their big-endian value. A Unicode
  // patch preserves JS string order without widening every other label.
  function labelSize(label: string) {
    let bytes = label.length;
    for (let i = 0; i < label.length; i++)
      if (label.charCodeAt(i) >= 255) bytes += 2;
    return bytes;
  }
  function writeLabel(text: Uint8Array, start: number, label: string) {
    let offset = start;
    for (let i = 0; i < label.length; i++) {
      const unit = label.charCodeAt(i);
      if (unit >= 255) {
        text[offset++] = 255;
        text[offset++] = unit >>> 8;
      }
      text[offset++] = unit;
    }
    return offset;
  }
  function pack(rows: Row[]): Snapshot {
    const count = rows.length;
    let size = count * 16;
    for (const { label } of rows) size += labelSize(label);
    const buffer = new ArrayBuffer(size);
    const columns = new Uint32Array(buffer, 0, count * 4);
    const text = new Uint8Array(buffer, count * 16);
    let offset = 0;
    for (let i = 0; i < count; i++) {
      const { id, label } = rows[i];
      if ((id >>> 0) !== id) throw new Error("Expected unsigned 32-bit IDs");
      columns[i] = id;
      columns[count + i] = label.length;
      columns[count * 2 + 2 * i] = offset;
      offset = writeLabel(text, offset, label);
      columns[count * 2 + 2 * i + 1] = offset;
    }
    return { count, buffer };
  }
  function wasm(module: WebAssembly.Module) {
    const { exports } = new WebAssembly.Instance(module);
    const { memory, reserve, plan, hash, sort } = exports;
    if (
      !(memory instanceof WebAssembly.Memory) ||
      typeof reserve !== "function" ||
      typeof plan !== "function" ||
      typeof hash !== "function" ||
      typeof sort !== "function"
    )
      throw new Error("Invalid Wasm kernel");
    let base = 0,
      capacity = 0;
    const allocate = (size: number) => {
      if (size <= capacity) return base;
      base = reserve(base, capacity, size);
      if (!base) throw new Error("Wasm allocation failed");
      capacity = size;
      return base;
    };
    const operations = {
      "update every 10th row": 0,
      "swap rows": 1,
      "remove row": 2,
    };
    // Browser benchmark labels are ASCII, so string lengths are byte lengths.
    const run = (task: Task, rows: Row[]) => {
      const count = rows.length;
      const text = task === "sort" ? rows.map((row) => row.label).join("") : "";
      const size = count * 16 + text.length;
      allocate(size);
      const { buffer } = memory;
      const out = base + count * 12;
      if (task !== "hash" && task !== "sort") {
        const length = plan(out, count, operations[task]);
        return new Uint32Array(buffer, out, length).slice();
      }
      const ids = new Uint32Array(buffer, base, count);
      const bounds = new Uint32Array(buffer, base + count * 4, count * 2);
      let end = 0;
      for (let index = 0; index < count; index++) {
        ids[index] = rows[index].id;
        const { length } = rows[index].label;
        if (task === "sort") {
          bounds[index * 2] = end;
          end += length;
          bounds[index * 2 + 1] = end;
        } else bounds[index] = length;
      }
      if (task === "hash")
        return hash(base, base + count * 4, count, 2166136261) >>> 0;
      const bytes = new Uint8Array(buffer, base + count * 16, text.length);
      if (new TextEncoder().encodeInto(text, bytes).read !== text.length)
        throw new Error("Expected ASCII benchmark labels");
      const length = sort(
        base,
        base + count * 4,
        base + count * 16,
        text.length,
        out,
        count,
      );
      return new Uint32Array(memory.buffer, out, length).slice();
    };
    const load = ({ buffer, count }: Snapshot) => {
      const stride = count * 4;
      const header = 5 * stride;
      let used = buffer.byteLength - 4 * stride;
      let live = used;
      let compactions = 0;
      const slack = () => Math.max(4096, Math.ceil(live / 4));
      allocate(header + live + slack());
      new Uint8Array(memory.buffer, base + stride, buffer.byteLength).set(
        new Uint8Array(buffer),
      );
      // Both realloc and Wasm's sort scratch space can invalidate JS views.
      const views = () => ({
        lengths: new Uint32Array(memory.buffer, base + 2 * stride, count),
        bounds: new Uint32Array(memory.buffer, base + 3 * stride, count * 2),
        text: new Uint8Array(memory.buffer, base + header, capacity - header),
      });
      function compact(extra: number) {
        const { bounds, text } = views();
        const copy = new Uint8Array(live);
        used = 0;
        for (let i = 0; i < bounds.length; i += 2) {
          const start = bounds[i];
          const end = bounds[i + 1];
          copy.set(text.subarray(start, end), used);
          bounds[i] = used;
          used += end - start;
          bounds[i + 1] = used;
        }
        if (header + live + extra + slack() / 2 > capacity)
          allocate(header + live + extra + slack());
        const next = views();
        next.text.set(copy);
        compactions++;
        return next;
      }
      return {
        patch(changes: Patch[]) {
          let { lengths, bounds, text } = views();
          for (const { index, label } of changes) {
            if (!Number.isInteger(index) || index < 0 || index >= count)
              throw new RangeError("Unknown row");
            const size = labelSize(label);
            const at = index * 2;
            let start = bounds[at];
            const previous = bounds[at + 1] - start;
            if (size > previous) {
              if (used + size > text.length)
                ({ lengths, bounds, text } = compact(size));
              start = used;
              used += size;
            }
            lengths[index] = label.length;
            bounds[at] = start;
            bounds[at + 1] = writeLabel(text, start, label);
            live += size - previous;
          }
          return changes.length;
        },
        stats() {
          return {
            wasmBytes: memory.buffer.byteLength,
            capacity,
            used,
            live,
            compactions,
          };
        },
        sort() {
          const length = sort(
            base + stride,
            base + 3 * stride,
            base + header,
            used,
            base,
            count,
          );
          return new Uint32Array(memory.buffer, base, length).slice();
        },
        async checksum(signal: AbortSignal) {
          let state = 2166136261;
          const chunk = 16384;
          for (let i = 0; i < count; i += chunk) {
            if (i) {
              await new Promise((resolve) => setTimeout(resolve, 0));
              signal.throwIfAborted();
            }
            const start = base + stride + i * 4;
            state =
              hash(start, start + stride, Math.min(chunk, count - i), state) >>> 0;
          }
          return state;
        },
      };
    };
    return { run, load };
  }
  return { isRow, direct, hash, indexes, apply, pack, wasm };
}

function workerOperations() {
  const { isRow, direct, hash, indexes, wasm } = kernels();
  type Kernel = ReturnType<typeof wasm>;
  let kept: Row[], native: Kernel, resident: Kernel;
  let packed: ReturnType<Kernel["load"]>;
  const calculate = (task: Task) =>
    (
      mode: "js" | "wasm" | "packed",
      { transfer, signal }: WorkerContext,
    ) => {
      if (mode === "packed" && task === "hash") return packed.checksum(signal);
      const result =
        mode === "packed"
          ? packed.sort()
          : mode === "wasm"
            ? native.run(task, kept)
            : task === "hash"
              ? hash(kept)
              : indexes(task, kept);
      if (typeof result !== "number") transfer.push(result.buffer);
      return result;
    };
  return {
    start(module: WebAssembly.Module) {
      native = wasm(module);
    },
    load(snapshot: Snapshot & { module?: WebAssembly.Module }) {
      if (snapshot.module) resident = wasm(snapshot.module);
      packed = resident.load(snapshot);
      return 0;
    },
    patch(changes: Patch[]) {
      return packed.patch(changes);
    },
    stats() {
      return packed.stats();
    },
    keep(rows: Row[]) {
      kept = rows;
      return 0;
    },
    clone({ task, rows }: { task: Task; rows: Row[] }) {
      if (!rows.every(isRow)) throw new Error("Invalid rows");
      return direct(task, rows);
    },
    sort: calculate("sort"),
    hash: calculate("hash"),
    "update every 10th row": calculate("update every 10th row"),
    "swap rows": calculate("swap rows"),
    "remove row": calculate("remove row"),
  };
}

async function measureResident(overrides: Partial<Config>) {
  const { configDefaults, createSampleData, median } =
    await import("../dist/benchmark.perf.js");
  const { createWorkerClient } = await import("../dist/worker.js");
  const { direct, pack } = kernels();
  const config = { ...configDefaults, ...overrides };
  const input = createSampleData(config, 1).many;
  const count = input.length;
  const module = await WebAssembly.compileStreaming(fetch("/kernel.wasm"));
  const start = () =>
    createWorkerClient<ReturnType<typeof workerOperations>>(
      new Worker("/rows.js", { type: "module" }),
    );
  type Client = ReturnType<typeof start>;
  const memory: { stage: string; estimatedBytes: number | null }[] = [];
  const perf = performance as Performance & {
    measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
  };
  let memoryUnavailable = perf.measureUserAgentSpecificMemory
    ? undefined
    : "Browser does not expose measureUserAgentSpecificMemory";
  async function sample(stage: string) {
    if (memoryUnavailable) return;
    try {
      const { bytes } = await perf.measureUserAgentSpecificMemory!();
      memory.push({ stage, estimatedBytes: bytes });
    } catch (error) {
      if (
        !(error instanceof DOMException) ||
        (error.name !== "SecurityError" && error.name !== "NotSupportedError")
      )
        throw error;
      memoryUnavailable = error.message;
    }
  }
  async function verify(client: Client, mode: "js" | "packed", hash = false) {
    const indexes = await client.run("sort", mode);
    const expected = direct("sort", input);
    if (
      !(indexes instanceof Uint32Array) ||
      !Array.isArray(expected) ||
      expected.length !== indexes.length ||
      indexes.some((index, i) => input[index] !== expected[i])
    )
      throw new Error(`Incorrect ${mode} index order`);
    if (hash && (await client.run("hash", mode)) !== direct("hash", input))
      throw new Error("Incorrect patched lengths");
  }

  // Flatten the same input strings before measuring either worker.
  const snapshotBytes = pack(input).buffer.byteLength;
  await sample("page with rows");
  const js = start();
  try {
    await js.update("keep", input);
    await verify(js, "js");
    await sample("JS worker after sort");
  } finally {
    js.dispose();
  }
  await sample("JS worker disposed");
  const client = start();
  const load = (module?: WebAssembly.Module) => {
    const snapshot = pack(input);
    return client.update("load", { ...snapshot, module }, {
      transfer: [snapshot.buffer],
    });
  };
  function apply(changes: Patch[]) {
    for (const { index, label } of changes) input[index].label = label;
  }
  const timings = [];
  try {
    await load(module);
    await verify(client, "packed");
    await sample("Wasm worker after sort");
    const initial = await client.run("stats", undefined);
    const sizes = new Set([1, Math.ceil(count / 1000), Math.ceil(count / 10)]);
    for (const size of sizes) {
      const patches: number[] = [];
      const reloads: number[] = [];
      const original = Array.from({ length: size }, (_, i) => {
        const index = Math.floor(i * count / size);
        return { index, label: input[index].label };
      });
      for (let round = 0; round < config.warmups + config.repeats; round++) {
        const changes = original.map(({ index, label }) => ({
          index,
          label: `${round} ${label} !!!`,
        }));
        for (const patch of [round % 2 === 0, round % 2 !== 0]) {
          if (patch) {
            apply(original);
            await load();
          }
          apply(changes);
          const start = performance.now();
          if (patch) await client.update("patch", changes);
          else await load();
          const elapsed = performance.now() - start;
          if (round >= config.warmups)
            (patch ? patches : reloads).push(elapsed);
          await verify(client, "packed");
        }
      }
      timings.push({
        labels: size,
        patchMs: median(patches),
        reloadMs: median(reloads),
      });
      apply(original);
    }
    await load();
    // An ordered batch can overwrite the same slot, shrink it to empty, or
    // introduce wide text into an all-ASCII table. Force compaction repeatedly.
    const edge = ["", "\u00fe", "\u00ff", "\u0100", "\ud83c\udf4e", "\ue000"];
    const changes = edge.map((label, index) => ({ index, label }));
    changes.unshift({ index: 0, label: "discarded" });
    apply(changes);
    await client.update("patch", changes);
    await verify(client, "packed", true);
    const updates = Math.ceil(count / 100);
    const stress: number[] = [];
    for (let round = 0; round < 64; round++) {
      const batch = Array.from({ length: updates }, (_, index) => ({
        index,
        label: round % 2 ? "" : `${round}:${index} ${"x".repeat(80)}`,
      }));
      apply(batch);
      const start = performance.now();
      await client.update("patch", batch);
      stress.push(performance.now() - start);
      if (round === 62) await verify(client, "packed", true);
    }
    await verify(client, "packed", true);
    const final = await client.run("stats", undefined);
    if (final.live + 16 * count !== pack(input).buffer.byteLength)
      throw new Error("Incorrect live label bytes after compaction");
    await sample("Wasm after 64 patch batches");
    client.dispose();
    await sample("Wasm worker disposed");
    return {
      count,
      snapshotBytes,
      timings,
      churn: { updates, medianMs: median(stress), maxMs: Math.max(...stress) },
      initial,
      final,
      memory,
      memoryUnavailable,
      pass: true,
    };
  } finally {
    client.dispose();
  }
}

async function measure(overrides: Partial<Config>) {
  const { configDefaults, createSampleData, median, spread } =
    await import("../dist/benchmark.perf.js");
  const { createWorkerClient } = await import("../dist/worker.js");
  const { h, reactive, render, setGlobalSchedule, unset, view } =
    await import("../dist/library.js");
  setGlobalSchedule(false);
  const config = { ...configDefaults, ...overrides };
  const { isRow, direct, apply, pack, wasm } = kernels();
  const compileStart = performance.now();
  const compile = () => WebAssembly.compileStreaming(fetch("/kernel.wasm"));
  const module = await compile();
  const compileMs = performance.now() - compileStart;
  const native = wasm(module).run;
  let received = 0;
  function startWorker() {
    const worker = new Worker("/rows.js", { type: "module" });
    worker.addEventListener("message", () => (received = performance.now()));
    return createWorkerClient<ReturnType<typeof workerOperations>>(worker);
  }
  // `blocked` is the time the page spends sending and receiving.
  async function ask(
    request: () => Promise<Reply>,
    receive: (data: Reply) => Measurement["result"] = (data) => {
      if (
        typeof data === "number" ||
        (Array.isArray(data) && data.every(isRow))
      )
        return data;
      throw new Error("Invalid worker result");
    },
  ) {
    const start = performance.now();
    const reply = request();
    const sent = performance.now() - start;
    const result = receive(await reply);
    const end = performance.now();
    return { result, total: end - start, blocked: sent + end - received };
  }
  function local(run: () => Measurement["result"]) {
    const start = performance.now();
    const result = run();
    const total = performance.now() - start;
    return { result, total, blocked: total };
  }
  const starts = [];
  for (let index = 0; index < 10; index++) {
    const start = performance.now();
    const worker = startWorker();
    await worker.update("keep", []);
    starts.push(performance.now() - start);
    worker.dispose();
  }
  const worker = startWorker();
  await worker.update("start", module);
  function load(rows: Row[], module?: WebAssembly.Module) {
    const snapshot = pack(rows);
    return worker.update("load", { ...snapshot, module }, {
      transfer: [snapshot.buffer],
    });
  }
  const unicode = ["\ue000", "\ud83c\udf4e", "a", "", "a", "\u00e9"].map(
    (label, i) => ({ id: i + 1, label }),
  );
  await load(unicode, module);
  const sorted = await worker.run("sort", "packed");
  if (
    !(sorted instanceof Uint32Array) ||
    JSON.stringify(apply("sort", unicode, sorted)) !==
      JSON.stringify(direct("sort", unicode)) ||
    (await worker.run("hash", "packed")) !== direct("hash", unicode)
  )
    throw new Error("Packed data mismatch");
  const results: Result[] = [];
  const handoff = [];
  const visible = [];
  const modes = ["page", "js", "packed", "fresh-packed"] as const;
  const trials = modes.map((impl) => ({
    impl,
    total: new Array<number>(),
    blocked: new Array<number>(),
  }));
  async function renderPage(input: Row[], round: number) {
    const expected = direct("sort", input);
    if (!Array.isArray(expected)) throw new Error("Expected sorted rows");
    const pageSize = Math.min(100, expected.length);
    for (let offset = 0; offset < trials.length; offset++) {
      const trial = trials[(round + offset) % trials.length];
      const root = document.createElement("ol");
      const stop = render(root, "", false);
      const rows = reactive<Row[]>([]);
      let fresh: ReturnType<typeof startWorker> | undefined;
      try {
        view(root, rows, (row) => h("li", null, `${row.id}: ${row.label}`), {
          key: (row) => row.id,
        });
        const start = performance.now();
        let blocked: number;
        if (trial.impl === "page") {
          const sorted = direct("sort", input);
          if (!Array.isArray(sorted)) throw new Error("Expected sorted rows");
          rows(sorted.slice(0, pageSize));
          blocked = performance.now() - start;
        } else {
          let setup = 0;
          if (trial.impl === "fresh-packed") {
            const compiling = compile();
            const client = startWorker();
            fresh = client;
            const snapshot = pack(input);
            setup = performance.now() - start;
            const module = await compiling;
            const loaded = await ask(() =>
              client.update("load", { ...snapshot, module }, {
      transfer: [snapshot.buffer],
    }),
            );
            setup += loaded.blocked;
          }
          const sending = performance.now();
          const reply = (fresh ?? worker).run(
            "sort",
            trial.impl === "js" ? "js" : "packed",
          );
          const sent = performance.now() - sending;
          const indexes = await reply;
          if (!(indexes instanceof Uint32Array))
            throw new Error("Expected indexes");
          rows(Array.from(indexes.subarray(0, pageSize), (i) => input[i]));
          blocked = setup + sent + performance.now() - received;
        }
        const elapsed = performance.now() - start;
        if (root.childElementCount !== pageSize)
          throw new Error("Wrong page length");
        for (let i = 0; i < pageSize; i++) {
          const { id, label } = expected[i];
          if (root.children[i].textContent !== `${id}: ${label}`)
            throw new Error(`Wrong visible row ${i} for ${trial.impl}`);
        }
        if (round >= config.warmups) {
          trial.total.push(elapsed);
          trial.blocked.push(blocked);
        }
      } finally {
        fresh?.dispose();
        stop();
        unset(rows);
      }
    }
  }
  for (const size of ["base", "many"] as const) {
    const tasks: Task[] =
      size === "base"
        ? ["update every 10th row", "swap rows", "remove row", "sort", "hash"]
        : ["sort", "hash"];
    const count = size === "base" ? config.rows : config.manyRows;
    const times = new Map<
      string,
      { operation: string; impl: string; samples: number[]; blocked: number[] }
    >();
    const sent = [],
      total = [],
      packedSent = [],
      packedTotal = [];
    for (let round = 0; round < config.warmups + config.repeats; round++) {
      const input = createSampleData(config, round + 1)[size];
      const clone = () => ask(() => worker.update("keep", input));
      const transfer = () => ask(() => load(input));
      const first = await (round % 2 ? clone : transfer)();
      const second = await (round % 2 ? transfer : clone)();
      const [keep, packed] = round % 2 ? [first, second] : [second, first];
      if (round >= config.warmups) {
        sent.push(keep.blocked);
        total.push(keep.total);
        packedSent.push(packed.blocked);
        packedTotal.push(packed.total);
      }
      for (const task of tasks) {
        const operation = size === "base" ? task : `${task} many rows`;
        const copy = () => input.map(({ id, label }) => ({ id, label }));
        const expected = JSON.stringify(direct(task, copy()));
        const receive = (rows: Row[], result: Reply) => {
          if (typeof result === "number") return result;
          if (!(result instanceof Uint32Array))
            throw new Error("Expected row indexes");
          return apply(task, rows, result);
        };
        const cases: [
          string,
          (rows: Row[]) => Measurement | Promise<Measurement>,
        ][] = [
          ["ts", (rows) => local(() => direct(task, rows))],
          ["wasm", (rows) => local(() => receive(rows, native(task, rows)))],
          [
            "worker-clone",
            () => ask(() => worker.run("clone", { task, rows: copy() })),
          ],
          [
            "worker",
            (rows) =>
              ask(
                () => worker.run(task, "js"),
                (result) => receive(rows, result),
              ),
          ],
          [
            "worker-wasm",
            (rows) =>
              ask(
                () => worker.run(task, "wasm"),
                (result) => receive(rows, result),
              ),
          ],
        ];
        if (task === "sort" || task === "hash")
          cases.push([
            "worker-packed",
            (rows) =>
              ask(
                () => worker.run(task, "packed"),
                (result) => receive(rows, result),
              ),
          ]);
        for (let offset = 0; offset < cases.length; offset++) {
          const [impl, run] = cases[(round + offset) % cases.length];
          const sample = await run(
            task === "hash" || task === "sort" || impl === "worker-clone"
              ? input
              : copy(),
          );
          const key = `${impl} | ${operation}`;
          if (JSON.stringify(sample.result) !== expected)
            throw new Error(`Wrong result: ${key}, seed ${round + 1}`);
          if (!times.has(key))
            times.set(key, { impl, operation, samples: [], blocked: [] });
          if (round >= config.warmups) {
            const timing = times.get(key)!;
            timing.samples.push(sample.total);
            timing.blocked.push(sample.blocked);
          }
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
      }
      if (size === "many") await renderPage(input, round);
    }
    handoff.push({
      rows: count,
      medianMs: median(total),
      blockedMedianMs: median(sent),
      packedMedianMs: median(packedTotal),
      packedBlockedMedianMs: median(packedSent),
    });
    for (const { impl, operation, samples, blocked } of times.values()) {
      results.push({
        impl,
        operation,
        rows:
          operation === "swap rows"
            ? 2
            : operation === "remove row"
              ? 1
              : operation === "update every 10th row"
                ? Math.ceil(count / 10)
                : count,
        samples,
        medianMs: median(samples),
        minMs: samples.reduce((a, b) => Math.min(a, b)),
        spreadPct: spread(samples),
        blockedMedianMs: median(blocked),
        ok: true,
      });
    }
  }
  worker.dispose();
  for (const { impl, total, blocked } of trials) {
    visible.push({
      impl,
      medianMs: median(total),
      blockedMedianMs: median(blocked),
      samples: total,
    });
  }
  return {
    config,
    results,
    startMs: median(starts),
    compileMs,
    handoff,
    visible,
    pass: true,
  };
}

const browser = port
  ? await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  : values.resident && engine === "chromium"
    ? await chromium.launch({
        channel: "chromium",
        args: ["--enable-blink-features=ForceEagerMeasureMemory"],
      })
    : await { chromium, firefox, webkit }[engine].launch();
const temp = mkdtempSync(join(tmpdir(), "hydro-worker-"));
let page: Page | undefined;
try {
  const output = join(temp, "kernel.wasm");
  execFileSync(
    "rustc",
    [
      "--edition=2024",
      "--target=wasm32-unknown-unknown",
      "--crate-type=cdylib",
      "-Copt-level=3",
      "-Cstrip=symbols",
      "-o",
      output,
      "-",
    ],
    { input: rust, stdio: ["pipe", "inherit", "inherit"] },
  );
  const wasm = readFileSync(output);
  page = port
    ? await browser.contexts()[0].newPage()
    : await browser.newPage(values.mobile ? devices["Pixel 7"] : {});
  // Isolation permits higher timer resolution where supported.
  const headers = {
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
  };
  await page.route("**/*", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/rows.js")
      return route.fulfill({
        contentType: "text/javascript",
        body: `import { exposeWorker } from "/dist/worker.js";
          ${kernels}
          exposeWorker((${workerOperations})());`,
        headers,
      });
    if (path === "/kernel.wasm")
      return route.fulfill({
        contentType: "application/wasm",
        body: wasm,
        headers,
      });
    if (
      [
        "/dist/benchmark.perf.js",
        "/dist/library.js",
        "/dist/reactivity.js",
        "/dist/worker.js",
      ].includes(path)
    )
      return route.fulfill({
        contentType: "text/javascript",
        path: join(import.meta.dirname, "..", path),
        headers,
      });
    if (path !== "/") return route.abort();
    return route.fulfill({
      contentType: "text/html",
      body: `<script>${kernels}</script>`,
      headers,
    });
  });
  await page.goto("http://localhost/");
  if (values.resident) {
    const profile = port
      ? "connected"
      : values.mobile
        ? "Pixel 7 emulation"
        : "desktop";
    const report = await page.evaluate(measureResident, overrides);
    if (values.json)
      console.log(JSON.stringify({ engine, profile, report }, null, 2));
    else {
      console.log(
        `${engine} ${browser.version()}, ${profile}, ${report.count} rows`,
      );
      console.table(report.timings);
      console.log("64 patch batches:", report.churn);
      if (report.memoryUnavailable)
        console.warn(`Browser memory unavailable: ${report.memoryUnavailable}`);
      if (report.memory.length) console.table(report.memory);
      console.log("Wasm memory (bytes, separate from browser estimates)");
      console.table([report.initial, report.final]);
      console.log("RESULT: PASS (patched sorts and checksums matched)");
    }
  } else printReport(await page.evaluate(measure, overrides));
} finally {
  await page?.close();
  await browser.close();
  rmSync(temp, { recursive: true });
}

function printReport(report: Awaited<ReturnType<typeof measure>>) {
  if (baseline) {
    const snapshot = {
      generatedAt: new Date().toISOString(),
      config: report.config,
      entries: report.results.map(({ impl, operation, minMs, medianMs }) => ({
        impl,
        operation,
        minMs,
        medianMs,
      })),
    };
    writeFileSync(baseline, JSON.stringify(snapshot, null, 2) + "\n");
  }
  if (values.json) console.log(JSON.stringify({ engine, report }, null, 2));
  else {
    const { repeats, warmups } = report.config;
    console.log(
      `${engine} ${browser.version()}, ${repeats} samples (${warmups} warmups), worker start ${report.startMs.toFixed(2)} ms, local Wasm fetch + compile ${report.compileMs.toFixed(2)} ms`,
    );
    for (const {
      rows,
      medianMs,
      blockedMedianMs,
      packedMedianMs,
      packedBlockedMedianMs,
    } of report.handoff)
      console.log(
        `Hand ${rows} rows to the worker once: ${medianMs.toFixed(2)} ms, blocked ${blockedMedianMs.toFixed(2)} ms; packed ${packedMedianMs.toFixed(2)} ms, blocked ${packedBlockedMedianMs.toFixed(2)} ms`,
      );
    console.table(
      report.results.map(
        ({ impl, operation, rows, minMs, medianMs, blockedMedianMs }) => ({
          impl,
          operation,
          rows,
          minMs: minMs.toFixed(3),
          medianMs: medianMs.toFixed(3),
          blockedMedianMs: blockedMedianMs.toFixed(3),
        }),
      ),
    );
    console.log("Sort many rows and render the first 100 matches (before paint)");
    console.table(
      report.visible.map(({ impl, medianMs, blockedMedianMs }) => ({
        impl,
        medianMs: medianMs.toFixed(3),
        blockedMedianMs: blockedMedianMs.toFixed(3),
      })),
    );
    console.log("RESULT: PASS (all results matched in every sample)");
  }
}
