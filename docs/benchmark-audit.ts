import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { chromium } from "playwright-core";
import type { reactiveObject } from "../dist/library.js";

type Times = Record<string, number[]>;

const rounds = Number(process.env.ROUNDS ?? 12);
const samples = Number(process.env.SAMPLES ?? 12);
const filter = process.env.CASES ?? ".";
if (!Number.isInteger(rounds) || rounds < 1 || !Number.isInteger(samples) || samples < 4)
  throw new Error("Use at least one round and four samples");
const versions = process.argv.slice(2);
if (!versions.length) versions.push("HEAD", "index", "work");
const builds = versions.map((version) => {
  const files: Record<string, Buffer> = {};
  for (const name of ["library", "reactivity", "composition", "async"]) {
    const path = `dist/${name}.js`;
    files[`/${path}`] = version === "work"
      ? readFileSync(path)
      : execFileSync("git", ["show", `${version === "index" ? "" : version}:${path}`]);
  }
  files["/dist/benchmark.perf.js"] = readFileSync("dist/benchmark.perf.js");
  const times: Times = {};
  return { version, files, times };
});

async function measure({ samples, filter }: { samples: number; filter: string }) {
  const { reactive, getValue, unset, h, html, view, render, setGlobalSchedule, setReuseElements } =
    await import("../dist/library.js");
  setGlobalSchedule(false);
  const cases = new RegExp(filter);
  const times: Times = {};
  const { memory: heap } = performance as Performance & { memory: { usedJSHeapSize: number } };
  function time(name: string, action: () => void) {
    if (!cases.test(name)) return;
    gc!();
    const start = performance.now();
    action();
    (times[name] ??= []).push(performance.now() - start);
  }
  const makeRows = (size: number) => Array.from({ length: size }, (_, id) => ({ id, label: `item ${id}` }));
  if (!crossOriginIsolated) throw new Error("Need a high-resolution timer");
  for (let sample = 0; sample < samples; sample++) {
    const signals: reactiveObject<number>[] = [];
    time("signals", () => {
      for (let index = 0; index < 20000; index++) signals.push(reactive(index));
    });
    signals.forEach(unset);
    const count = reactive(0);
    time("writes", () => {
      for (let index = 1; index <= 100000; index++) count(index);
    });
    const remove = render(html`<p>${count}</p>`);
    time("text", () => {
      for (let index = 1; index <= 20000; index++) count(index);
    });
    remove();
    unset(count);
    const state = reactive({ label: "start" });
    const unmount = render(html`<p>${state.label}</p>`);
    time("objects", () => {
      for (let index = 0; index < 5000; index++) state({ label: index });
    });
    unmount();
    unset(state);
    time("html-node", () => {
      for (let index = 0; index < 3000; index++) html`<div>${html`<span>${index}</span>`}</div>`;
    });
    time("unmount", () => {
      for (let index = 0; index < 3000; index++) render(html`<div><b>${index}</b></div>`)();
    });
    if (cases.test("diff-events")) {
      const table = (tag: string) => h("main", null, h(tag, null), ...Array.from({ length: 1000 }, (_, index) =>
        html`<div id=${"r" + index}><a onclick=${() => index} onfocus=${() => -index}>${"t" + index}</a></div>`));
      const target = table("i");
      const same = table("i");
      const changed = table("b");
      const unmount = render(target);
      let remove!: () => void;
      time("diff-events", () => {
        render(same, target);
        remove = render(changed, target);
      });
      remove();
      unmount();
    }
    if (cases.test("deep-diff")) {
      const roots = Array.from({ length: 100 }, () => {
        const root = document.createElement("main");
        let leaf = root;
        for (let level = 0; level < 50; level++) leaf = leaf.appendChild(document.createElement("div"));
        leaf.textContent = "before";
        document.body.appendChild(root);
        return [root, document.createElement("aside")];
      });
      const disposers: Array<() => void> = [];
      time("deep-diff", () => {
        for (const [root, replacement] of roots) disposers.push(render(replacement, root));
      });
      for (const dispose of disposers) dispose();
    }
    if (cases.test("bound-swap")) {
      setReuseElements(false);
      const root = document.createElement("main");
      const dispose = render(root);
      const data = reactive(makeRows(3000));
      view(root, data, (_, index) => html`<div bind=${data[index]}>${data[index].label}</div>`);
      const rows = getValue(data);
      const first = root.firstChild;
      time("bound-swap", () => {
        for (let index = 0; index < 500; index++) {
          const last = 2999 - index;
          [rows[index], rows[last]] = [rows[last], rows[index]];
        }
      });
      if (root.lastChild !== first || rows[0].id !== 2999) throw new Error("bound-swap");
      dispose();
      setReuseElements(true);
    }
    for (const mode of ["html", "h", "single"]) {
      const create = `create-${mode}`;
      const swapName = mode === "single" ? "single-swap" : "swap";
      const memory = `heap-${mode}`;
      if (![create, memory, ...(mode === "single" ? [swapName] : mode === "h" ? [] :
          ["swap", "repeat-swap", "labels", "replace", "append", "clear"])].some(name => cases.test(name))) continue;
      const root = document.createElement("main");
      const dispose = render(root);
      const data = reactive(makeRows(3000));
      const mount = () => view(root, data, mode === "single"
        ? (_, index) => html`<div>${data[index].label}</div>`
        : mode === "html"
        ? (_, index) => html`<div bind=${data[index]}><b>${data[index].id}</b><i>${data[index].label}</i></div>`
        : (_, index) => h("div", { bind: data[index] }, h("b", null, data[index].id), h("i", null, data[index].label)));
      gc!();
      const before = heap.usedJSHeapSize;
      if (cases.test(create)) time(create, mount);
      else mount();
      if (cases.test(memory)) {
        gc!();
        (times[memory] ??= []).push((heap.usedJSHeapSize - before) / 3000);
      }
      if (mode !== "h") {
        const rows = getValue(data);
        const swap = (first: number, last: number) => {
          [rows[first], rows[last]] = [rows[last], rows[first]];
        };
        if (mode === "html") time("labels", () => {
          for (let index = 0; index < rows.length; index++) rows[index].label = `new ${index}`;
        });
        time(swapName, () => {
          for (let index = 0; index < 500; index++) swap(index, 2999 - index);
        });
        if (mode === "html") time("repeat-swap", () => {
          for (let index = 0; index < 500; index++) swap(1000, 1999);
        });
      }
      dispose();
    }
    if (["replace", "append", "clear"].some(name => cases.test(name))) {
      const root = document.createElement("main");
      const dispose = render(root);
      const data = reactive(makeRows(3000));
      view(root, data, (_, index) => html`<div bind=${data[index]}>${data[index].label}</div>`);
      if (cases.test("replace")) {
        const replacement = makeRows(3000);
        for (const row of replacement) row.label += "!";
        time("replace", () => data(replacement));
      }
      const extra = makeRows(1000);
      time("append", () => data([...getValue(data), ...extra]));
      time("clear", () => data([]));
      dispose();
    }
    if (cases.test("append-fresh")) {
      setReuseElements(false);
      const root = document.createElement("main");
      const dispose = render(root);
      const data = reactive(makeRows(3000));
      view(root, data, (_, index) => html`<div bind=${data[index]}>${data[index].label}</div>`);
      const extra = makeRows(1000);
      time("append-fresh", () => data([...getValue(data), ...extra]));
      dispose();
      setReuseElements(true);
    }
  }
  if (cases.test("table-html") || cases.test("table-h")) {
    const { createViewHtmlApp, createViewApp, createDataBuilder } = await import("../dist/benchmark.perf.js");
    setReuseElements(false);
    for (const [name, create] of [["table-html", createViewHtmlApp], ["table-h", createViewApp]] as const) {
      if (!cases.test(name)) continue;
      for (let sample = 0; sample < samples; sample++) {
        const rows = createDataBuilder(sample + 1)(10000);
        const app = create();
        time(name, () => app.run(rows));
        if (app.rowCount() !== rows.length) throw new Error(name);
        app.dispose();
      }
    }
    setReuseElements(true);
  }
  const { effect, computed, batch } = await import("../dist/composition.js");
  const { createResource } = await import("../dist/async.js");
  for (let sample = 0; sample < samples; sample++) {
    const count = reactive(0);
    const doubled = computed(() => getValue(count) * 2);
    let value: number | undefined;
    const stop = effect(() => { value = getValue(doubled); });
    for (const mode of ["computed", "batch"]) {
      const write = () => {
        for (let index = 1; index <= 10000; index++) count(index);
      };
      time(mode, mode === "batch" ? () => batch(write) : write);
      if (cases.test(mode) && value !== 20000) throw new Error(mode);
    }
    stop();
    doubled.dispose();
    unset(count);
    if (cases.test("fanout")) {
      const source = reactive(0);
      const stops = Array.from({ length: 3000 }, () => effect(() => { getValue(source); }));
      time("fanout", () => source(1));
      for (const dispose of stops) dispose();
      unset(source);
    }
    time("resource", () => {
      for (let index = 0; index < 1000; index++) createResource(() => undefined, () => 0).dispose();
    });
    if (cases.test("resource-ready")) {
      gc!();
      const start = performance.now();
      const resources = Array.from({ length: 1000 }, (_, index) =>
        createResource(() => index, key => key + 1));
      await Promise.resolve();
      await Promise.resolve();
      const state = getValue(resources[999].state);
      if (state?.status !== "ready" || state.value !== 1000) throw new Error("resource-ready");
      for (const resource of resources) resource.dispose();
      (times["resource-ready"] ??= []).push(performance.now() - start);
    }
  }
  return times;
}

const quantile = (values: number[], fraction = 0.5) => {
  const sorted = values.toSorted((left, right) => left - right);
  const index = (sorted.length - 1) * fraction;
  const lower = sorted[Math.floor(index)];
  return lower + (sorted[Math.ceil(index)] - lower) * (index % 1);
};
const browser = await chromium.launch({ args: ["--js-flags=--expose-gc", "--enable-precise-memory-info"] });
try {
  console.error(`Chromium ${browser.version()}, ${rounds} rounds x ${samples} samples`);
  for (let round = 0; round < rounds; round++) {
    for (let offset = 0; offset < builds.length; offset++) {
      const build = builds[(round + offset) % builds.length];
      const page = await browser.newPage();
      await page.route("**/*", (route) => {
        const path = new URL(route.request().url()).pathname;
        return route.fulfill(path === "/" ? {
          headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" },
          contentType: "text/html", body: "<!doctype html><body>",
        } : { contentType: "text/javascript", body: build.files[path] });
      });
      await page.goto("http://localhost/");
      const times = await page.evaluate(measure, { samples, filter });
      await page.close();
      for (const [name, values] of Object.entries(times)) {
        (build.times[name] ??= []).push(quantile(values.slice(3), 0.25));
      }
    }
  }
} finally {
  await browser.close();
}
const candidate = builds.at(-1)!;
for (const [name, values] of Object.entries(candidate.times)) {
  const comparisons = builds.slice(0, -1).map(({ version, times }, buildIndex) => {
    const control = versions.indexOf(version) !== buildIndex;
    const measured = control ? builds[versions.indexOf(version)].times[name] : values;
    const changes = measured.map((value, index) => 100 * (value / times[name][index] - 1));
    const estimates = Array.from({ length: 5000 }, () =>
      quantile(changes.map(() => changes[Math.floor(Math.random() * rounds)])));
    const interval = [0.025, 0.975].map(percent => quantile(estimates, percent).toFixed(1));
    return `${control ? "control" : "vs"} ${version} ${quantile(changes).toFixed(1)}% [${interval.join(", ")}]`;
  });
  console.log(name, ...builds.map(build => quantile(build.times[name]).toFixed(3)), ...comparisons);
}
