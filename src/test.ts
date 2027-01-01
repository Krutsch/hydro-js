import {
  html,
  h,
  createCompiledTemplate,
  bindCompiledValue,
  hydro,
  render,
  setGlobalSchedule,
  setReuseElements,
  reactive,
  unset,
  emit,
  watchEffect,
  observe,
  getValue,
  onRender,
  onCleanup,
  onMount,
  disposeServerRenders,
  discardRenderCandidate,
  onAttributeChange,
  onTreeChange,
  internals,
  keyedClass,
  ternary,
  setInsertDiffing,
  $,
  unobserve,
  setAsyncUpdate,
  setReactivity,
  setIgnoreIsConnected,
  setTrackNativeEvents,
  view,
} from "./library.js";
import { registerAdditionalTests } from "./testAdditional.js";
import { isProxy } from "./reactivity.js";
import { jsx, Fragment } from "./jsx-runtime.js";
import { batch, computed, effect } from "./composition.js";
import { createResource } from "./async.js";
import { hydrate, HydrationMismatchError } from "./hydrate.js";
import { createRenderer, type RendererHost } from "./renderer.js";

export type TestRunner = {
  runtime: string;
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => boolean | Promise<boolean>) => void;
};

export function registerTestSuite(
  { runtime, describe, it }: TestRunner,
  sleep: (time: number) => Promise<unknown>,
) {
  setGlobalSchedule(false);
  const bodyElementCount = () =>
    Array.from(document.body.children).filter(
      (element) => element.localName !== "script",
    ).length;
  if (runtime !== "browser") {
    it("serializes reactive server markup and disposes it without client setup", () => {
      const label = reactive("before");
      const paragraph = html`<p data-label=${label}>${label}</p>` as Element;
      let mounted = 0;
      let cleaned = 0;
      onMount(() => {
        mounted++;
      }, paragraph);
      onCleanup(() => cleaned++, paragraph);
      const unmount = render(paragraph, "", false);
      try {
        label("after");
        const serialized =
          paragraph.outerHTML === '<p data-label="after">after</p>';
        disposeServerRenders();
        return (
          serialized && !paragraph.isConnected && mounted === 0 && cleaned === 1
        );
      } finally {
        unmount();
        unset(label);
      }
    });
  }
  registerAdditionalTests(
    {
      describe,
      it,
      html,
      h,
      render,
      reactive,
      unset,
      getValue,
      setReuseElements,
      setIgnoreIsConnected,
      setAsyncUpdate,
      watchEffect,
      onRender,
      onCleanup,
      onAttributeChange,
      onTreeChange,
      hydro,
      view,
      internals,
    },
    sleep,
  );

  // --------- TESTS START ------------

  describe("reactive composition", () => {
    it("runs cleanup returned after self-disposal and rejects late registration", () => {
      const source = reactive(false);
      let register!: (cleanup: () => void) => void;
      let calls = 0;
      const stop = effect((onCleanup) => {
        register = onCleanup;
        if (getValue(source)) stop();
        return () => calls++;
      });
      try {
        source(true);
        source(false);
        try {
          register(() => calls++);
          return false;
        } catch (error) {
          if (
            !(error instanceof Error) ||
            !error.message.includes("synchronously")
          )
            throw error;
        }
        return calls === 2;
      } finally {
        stop();
        unset(source);
      }
    });

    it("refreshes a shared computed branch before publishing batched DOM reads", () => {
      const input = reactive(1);
      const side = reactive(0);
      const shared = computed(() => getValue(input) % 2);
      const left = computed(() => (getValue(shared) ? "odd" : "even"));
      const right = computed(() => (getValue(shared) ? "+" : "-"));
      const output = computed(() => `${getValue(left)}${getValue(right)}`);
      const other = computed(() => getValue(side));
      const node = html`<p>${output}</p>`;
      const stop = render(node, "", false);
      try {
        const current = batch(() => {
          input(3);
          side(1);
          if (getValue(output) !== "odd+") return false;
          input(4);
          return getValue(output) === "even-" && node.textContent === "odd+";
        });
        return current && node.textContent === "even-" && getValue(other) === 1;
      } finally {
        stop();
        for (const value of [output, left, right, shared, other])
          value.dispose();
        unset(input);
        unset(side);
      }
    });

    it("does not rerun an effect stopped by its own invalidation cleanup", () => {
      const source = reactive(0);
      let runs = 0;
      let stop = () => {};
      stop = effect((cleanup) => {
        getValue(source);
        runs++;
        cleanup(() => stop());
      });
      try {
        source(1);
        source(2);
        return runs === 1;
      } finally {
        stop();
        unset(source);
      }
    });

    it("recollects effect branches, runs cleanup, and does not track writes", () => {
      const chooseLeft = reactive(true),
        left = reactive(1),
        right = reactive(10);
      const written = reactive(0);
      const values: number[] = [];
      let cleanups = 0;
      const stop = effect((cleanup) => {
        values.push(getValue(chooseLeft) ? getValue(left) : getValue(right));
        written(1);
        cleanup(() => cleanups++);
      });
      try {
        chooseLeft(false);
        right(11);
        left(2);
        written(2);
        const switched = values.join(",") === "1,10,11" && cleanups === 2;
        stop();
        stop();
        right(12);
        return switched && values.length === 3 && cleanups === 3;
      } finally {
        stop();
        [chooseLeft, left, right, written].forEach(unset);
      }
    });

    it("settles computed diamonds, suppresses equal results, and retains nullable bindings", () => {
      const source = reactive(1);
      const first = computed(() => getValue(source) * 2);
      const second = computed(() => getValue(source) + 1);
      let calculations = 0;
      const total = computed(() => {
        calculations++;
        return getValue(first)! + getValue(second)!;
      });
      const nullable = computed(() => (getValue(source) % 2 ? null : "even"));
      const values: number[] = [],
        publications: unknown[] = [];
      const stop = effect(() => {
        values.push(getValue(total)!);
      });
      const stopObserve = observe(nullable, (value: unknown) =>
        publications.push(value),
      );
      const node = html`<p>${nullable}</p>`;
      const unmount = render(node, "", false);
      try {
        batch(() => {
          source(2);
          source(4);
        });
        const settled =
          values.join(",") === "4,13" &&
          calculations === 2 &&
          node.textContent === "even";
        source(6);
        source(7);
        const empty = node.textContent === "";
        source(8);
        return (
          settled &&
          empty &&
          node.textContent === "even" &&
          JSON.stringify(publications) === '["even",null,"even"]'
        );
      } finally {
        unmount();
        stop();
        stopObserve?.();
        [total, first, second, nullable].forEach((value) => value.dispose());
        unset(source);
      }
    });

    it("batches observers and DOM publication while reads see current values", () => {
      const a = reactive(0),
        b = reactive(0);
      const sum = computed(() => getValue(a) + getValue(b));
      const pairs: number[][] = [],
        notifications: number[] = [];
      const stop = effect(() => {
        pairs.push([getValue(a), getValue(b), getValue(sum)!]);
      });
      const shared = (value: number) => notifications.push(value);
      const stopA = observe(a, shared),
        stopB = observe(b, shared);
      const node = html`<p data-count="${a}">${a}</p>` as Element;
      const unmount = render(node, "", false);
      let writes = 0;
      const stopWrites = onAttributeChange(() => writes++, node);
      let immediate = false;
      try {
        batch(() => {
          a(1);
          batch(() => {
            a(2);
            b(3);
          });
          immediate = getValue(sum) === 5 && node.textContent === "0";
        });
        return (
          immediate &&
          JSON.stringify(pairs) === "[[0,0,0],[2,3,5]]" &&
          notifications.join(",") === "2,3" &&
          node.textContent === "2" &&
          node.getAttribute("data-count") === "2" &&
          writes === 1
        );
      } finally {
        stopWrites();
        unmount();
        stop();
        stopA?.();
        stopB?.();
        sum.dispose();
        [a, b].forEach(unset);
      }
    });

    it("restores tracking after failures and flushes writes from a throwing batch", () => {
      const value = reactive(0);
      const expected = new Error("expected composition failure");
      let partialCleanup = 0,
        executions = 0,
        observed = 0;
      try {
        effect((cleanup) => {
          getValue(value);
          executions++;
          cleanup(() => partialCleanup++);
          throw expected;
        });
        return false;
      } catch (error) {
        if (error !== expected) throw error;
      }
      const stop = effect(() => {
        observed = getValue(value);
      });
      try {
        try {
          batch(() => {
            value(2);
            throw expected;
          });
          return false;
        } catch (error) {
          if (error !== expected) throw error;
        }
        return partialCleanup === 1 && executions === 1 && observed === 2;
      } finally {
        stop();
        unset(value);
      }
    });

    it("drains writes from DOM notifications and cancels stopped batch observers", () => {
      const a = reactive(0),
        b = reactive(0);
      const values: number[] = [];
      let notifications = 0;
      const node = html`<p data-value="${a}"></p>` as Element;
      const unmount = render(node, "", false);
      const stopObserve = observe(a, () => notifications++);
      const stopFirst = observe(a, () => stopSecond?.());
      const stopSecond = observe(a, () => notifications++);
      const stopEffect = effect(() => {
        values.push(getValue(b));
      });
      const stopWrites = onAttributeChange(() => b(2), node);
      try {
        batch(() => {
          a(1);
          stopObserve?.();
        });
        return notifications === 0 && values.join(",") === "0,2";
      } finally {
        stopWrites();
        stopObserve?.();
        stopFirst?.();
        stopSecond?.();
        stopEffect();
        unmount();
        [a, b].forEach(unset);
      }
    });

    it("distinguishes batched observer fan-out from cycles", () => {
      const source = reactive(0);
      const inputs = Array.from({ length: 150 }, () => reactive(0));
      let notifications = 0;
      const handler = () => notifications++;
      const stops = inputs.map((input) => observe(input, handler));
      let runs = 0;
      const stop = observe(source, () => {
        if (++runs > 150) throw new Error("Test safety limit");
        batch(() => source(getValue(source) + 1));
      });
      try {
        batch(() => inputs.forEach((input) => input(1)));
        if (notifications !== inputs.length) return false;
        try {
          batch(() => source(1));
          return false;
        } catch (error) {
          return (
            error instanceof Error &&
            error.message.includes("cycle") &&
            runs < 150
          );
        }
      } finally {
        stop?.();
        stops.forEach((stop) => stop?.());
        inputs.forEach(unset);
        unset(source);
      }
    });

    it("rejects computed writes and stops cyclic effects without retaining subscriptions", () => {
      const value = reactive(0);
      const derived = computed(() => getValue(value));
      let rejected = false,
        cycles = 0;
      try {
        try {
          Reflect.set(hydro, Reflect.get(derived, "keys")[0], 10);
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          rejected = true;
        }
        try {
          effect(() => {
            const previous = getValue(value);
            cycles++;
            value(previous + 1);
          });
          return false;
        } catch (error) {
          const errors =
            error instanceof AggregateError ? error.errors : [error];
          if (
            !errors.every(
              (error) =>
                error instanceof Error && error.message.includes("cycle"),
            )
          )
            throw error;
        }
        const before = cycles;
        value(0);
        derived.dispose();
        derived.dispose();
        return (
          rejected &&
          cycles === before &&
          cycles < 150 &&
          getValue(derived) === undefined
        );
      } finally {
        derived.dispose();
        unset(value);
      }
    });
  });

  describe("async resources", () => {
    it("aborts superseded reads and ignores late successes and failures", async () => {
      const key = reactive("a");
      const requests: {
        key: string;
        signal: AbortSignal;
        resolve(value: string): void;
        reject(error: unknown): void;
      }[] = [];
      const resource = createResource(
        () => getValue(key),
        (key, { signal }) =>
          new Promise<string>((resolve, reject) =>
            requests.push({ key, signal, resolve, reject }),
          ),
      );
      try {
        await sleep(0);
        key("b");
        await sleep(0);
        requests[1].resolve("B");
        await sleep(0);
        requests[0].reject(new Error("obsolete"));
        await sleep(0);
        const state = getValue(resource.state);
        const won =
          state?.status === "ready" &&
          state.value === "B" &&
          requests[0].signal.aborted;
        key("c");
        await sleep(0);
        resource.dispose();
        requests[2].resolve("C");
        await sleep(0);
        return (
          won &&
          requests[2].signal.aborted &&
          getValue(resource.state) === undefined
        );
      } finally {
        resource.dispose();
        unset(key);
      }
    });

    it("keeps previous success on refresh, exposes current errors, and retries", async () => {
      const key = reactive(1),
        loaderOnly = reactive(0);
      const expected = new Error("current failure");
      expected.name = "AbortError";
      let calls = 0;
      const resource = createResource(
        () => getValue(key),
        () => {
          getValue(loaderOnly);
          if (++calls === 2) throw expected;
          return calls === 1 ? null : undefined;
        },
      );
      try {
        await sleep(0);
        const initial = getValue(resource.state);
        loaderOnly(1);
        await sleep(0);
        const initialCalls = calls;
        if (
          initialCalls !== 1 ||
          initial?.status !== "ready" ||
          initial.value !== null
        )
          return false;
        resource.reload();
        const pending = getValue(resource.state);
        await sleep(0);
        const failed = getValue(resource.state);
        resource.reload();
        await sleep(0);
        const retried = getValue(resource.state);
        return (
          pending?.status === "pending" &&
          pending.previous?.value === null &&
          failed?.status === "error" &&
          failed.error === expected &&
          failed.previous?.value === null &&
          retried?.status === "ready" &&
          retried.value === undefined &&
          calls === 3
        );
      } finally {
        resource.dispose();
        [key, loaderOnly].forEach(unset);
      }
    });

    it("lets a source dispose its own resource before loading", async () => {
      const active = reactive(true);
      const failure = new Error("source stopped");
      let calls = 0;
      const resource = createResource(
        () => {
          if (!getValue(active)) resource.dispose();
          return "key";
        },
        () => ++calls,
      );
      const failing = createResource(
        () => {
          if (getValue(active)) return "key";
          failing.dispose();
          throw failure;
        },
        () => ++calls,
      );
      try {
        try {
          active(false);
          return false;
        } catch (error) {
          if (error !== failure) throw error;
        }
        active(true);
        await Promise.resolve();
        return (
          calls === 0 &&
          getValue(resource.state) === undefined &&
          getValue(failing.state) === undefined
        );
      } finally {
        resource.dispose();
        failing.dispose();
        unset(active);
      }
    });

    it("handles idle sources and source failures without losing ownership", async () => {
      const key = reactive(0);
      const expected = new Error("source failure");
      let calls = 0,
        aborted = 0;
      const resource = createResource(
        () => {
          const current = getValue(key);
          if (current < 0) throw expected;
          return current || undefined;
        },
        (_key, { signal }) => {
          calls++;
          signal.addEventListener("abort", () => aborted++, { once: true });
          return new Promise<number>(() => {});
        },
      );
      try {
        if (getValue(resource.state)?.status !== "idle" || resource.reload())
          return false;
        key(-1);
        const failed = getValue(resource.state);
        key(1);
        await sleep(0);
        key(0);
        const idle = getValue(resource.state)?.status === "idle";
        resource.dispose();
        resource.dispose();
        let rejected = false;
        try {
          resource.reload();
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          rejected = true;
        }
        return (
          failed?.status === "error" &&
          failed.error === expected &&
          idle &&
          rejected &&
          calls === 1 &&
          aborted === 1
        );
      } finally {
        resource.dispose();
        unset(key);
      }
    });
  });

  describe("hydration", () => {
    it("reserves the island during setup and releases it on teardown", () => {
      const host = document.createElement("div");
      host.innerHTML = "<p>content</p>";
      document.body.append(host);
      const first = html<HTMLParagraphElement>`<p>content</p>`;
      const second = html<HTMLParagraphElement>`<p>content</p>`;
      let rejected = false;
      onRender(() => {
        try {
          hydrate(second, host);
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("already"))
            throw error;
          rejected = true;
        }
      }, first);
      const stop = hydrate(first, host);
      try {
        if (runtime === "browser") stop();
        else disposeServerRenders();
        if (!rejected || host.hasChildNodes()) return false;
        host.innerHTML = "<p>content</p>";
        const again = hydrate(second, host);
        stop();
        const mounted = host.textContent === "content";
        again();
        return mounted && !host.hasChildNodes();
      } finally {
        stop();
        host.remove();
      }
    });

    it("rejects unsupported roots and mismatched comments before adoption", () => {
      const host = document.createElement("div");
      host.innerHTML = "<p><!--original--></p>";
      const original = host.firstChild;
      const comment = document.createDocumentFragment();
      comment.append(document.createComment("root"));
      const candidates = [
        comment,
        html<HTMLParagraphElement>`<p><!--different--></p>`,
        html<HTMLParagraphElement>`<p><i></i></p>`,
      ];
      for (const candidate of candidates) {
        try {
          hydrate(candidate, host);
          return false;
        } catch (error) {
          if (!(error instanceof HydrationMismatchError)) throw error;
          if (host.firstChild !== original || !error.path.startsWith("<div>"))
            return false;
        } finally {
          discardRenderCandidate(candidate);
        }
      }
      return true;
    });

    it("disposes hydrated roots replaced during activation and after it", () => {
      const host = document.createElement("div");
      host.textContent = "start";
      document.body.append(host);
      const value = reactive("start");
      const candidate = document.createDocumentFragment();
      candidate.append(html`${value}`);
      onRender(() => value(html`<b>first</b>`), candidate);
      const dispose = hydrate(candidate, host);
      try {
        if (host.innerHTML !== "<b>first</b>") return false;
        const next = html`<i>one</i><i>two</i>`;
        let cleaned = 0;
        onCleanup(() => cleaned++, next.lastChild as Element);
        value(next);
        const mounted = host.childElementCount === 2;
        dispose();
        return mounted && !host.hasChildNodes() && cleaned === 1;
      } finally {
        dispose();
        host.remove();
        unset(value);
      }
    });

    it("replaces adopted element and text slots in full", () => {
      const host = document.createElement("div");
      const long =
        "a server text longer than the string representation of a Text node";
      host.innerHTML = `<div><b>open</b><i>${long}</i></div>`;
      document.body.append(host);
      const open = reactive(true);
      const branch = ternary(open, () => html`<b>open</b>`, "");
      const text = reactive<Text | string>(document.createTextNode(long));
      const candidate = html<HTMLDivElement>`<div>${branch}<i>${text}</i></div>`;
      let dispose: (() => void) | undefined;
      try {
        dispose = hydrate(candidate, host);
        open(false);
        text("x");
        const closed = host.innerHTML === "<div><i>x</i></div>";
        open(true);
        text("again");
        return closed && host.innerHTML === "<div><b>open</b><i>again</i></div>";
      } finally {
        dispose?.();
        discardRenderCandidate(candidate);
        host.remove();
        unset(branch);
        unset(open);
        unset(text);
      }
    });

    it("moves keyed classes to the adopted element and releases them", () => {
      const selected = reactive("first");
      const rowClass = keyedClass(selected, "current");
      const host = document.createElement("div");
      host.innerHTML = '<p class="current"></p>';
      document.body.append(host);
      const live = host.firstElementChild!;
      const candidate = h("p", { class: rowClass("first") }) as Element;
      let dispose: (() => void) | undefined;
      try {
        dispose = hydrate(candidate, host);
        discardRenderCandidate(candidate);
        selected("second");
        const moved =
          live.className === "" && candidate.className === "current";
        dispose();
        selected("first");
        return moved && live.className === "";
      } finally {
        dispose?.();
        discardRenderCandidate(candidate);
        host.remove();
        unset(selected);
      }
    });

    it("validates initial one-way control values while preserving edits", () => {
      const host = document.createElement("div");
      host.innerHTML = '<input value="server">';
      document.body.append(host);
      const input = host.firstElementChild as HTMLInputElement;
      const source = reactive("client");
      const wrong = html`<input value=${source} />` as HTMLInputElement;
      let candidate: Element | undefined;
      let dispose: (() => void) | undefined;
      try {
        try {
          dispose = hydrate(wrong, host);
          return false;
        } catch (error) {
          if (!(error instanceof HydrationMismatchError)) throw error;
        }
        discardRenderCandidate(wrong);
        source("server");
        candidate = html`<input value=${source} />` as HTMLInputElement;
        input.value = "edited";
        dispose = hydrate(candidate, host);
        const preserved = host.firstChild === input && input.value === "edited";
        source("updated");
        return (
          preserved &&
          input.getAttribute("value") === "updated" &&
          input.value === "edited"
        );
      } finally {
        dispose?.();
        discardRenderCandidate(wrong);
        if (candidate) discardRenderCandidate(candidate);
        unset(source);
        host.remove();
      }
    });

    it("accepts detached template children but rejects parented and shadow candidates", () => {
      const host = document.createElement("div");
      host.innerHTML = "<p>server</p>";
      const original = host.firstChild;
      const parent = document.createElement("div");
      parent.innerHTML = "<p>server</p>";
      const shadow = document
        .createElement("div")
        .attachShadow({ mode: "open" });
      shadow.innerHTML = "<p>server</p>";
      for (const candidate of [
        parent.firstElementChild!,
        shadow,
        shadow.firstElementChild!,
      ]) {
        try {
          hydrate(candidate, host)();
          return false;
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
        }
      }
      const template = document.createElement("template");
      template.innerHTML = "<p>server</p>";
      const dispose = hydrate(template.content.firstElementChild!, host);
      try {
        return host.firstChild === original;
      } finally {
        dispose();
      }
    });

    it("reports attribute, child, and registered element mismatches by path", () => {
      const name = "hydro-hydration-registered";
      if (!window.customElements.get(name)) {
        window.customElements.define(name, class extends window.HTMLElement {});
      }
      const host = document.createElement("div");
      document.body.append(host);
      const merged = document.createElement("p");
      merged.append("a", "0", document.createElement("b"));
      const cases: [string, string | Element][] = [
        ['<p class="a" title="server"></p>', '<p class="a"></p>'],
        ['<p class="a"></p>', '<p title="client" class="a"></p>'],
        [
          '<form title="server"><input name="getAttributeNames"></form>',
          '<form><input name="getAttributeNames"></form>',
        ],
        ["<p><b></b></p>", "<p><b></b><i></i></p>"],
        ["<p><b></b><i></i></p>", "<p><b></b></p>"],
        ["<p>a0<i></i></p>", merged],
        [`<${name}></${name}>`, `<${name}></${name}>`],
        [`<p is="${name}"></p>`, `<p is="${name}"></p>`],
        ["<p><!--server--></p>", "<p><!--client--></p>"],
        ["<p><!--same--></p>", "<p><!--same--></p>"],
      ];
      const reasons: string[] = [];
      try {
        for (const [server, client] of cases) {
          host.innerHTML = server;
          const template = document.createElement("template");
          if (typeof client === "string") template.innerHTML = client;
          try {
            hydrate(
              typeof client === "string"
                ? template.content.firstElementChild!
                : client,
              host,
            )();
            reasons.push("hydrated");
          } catch (error) {
            if (!(error instanceof HydrationMismatchError)) throw error;
            reasons.push(error.message.replace("Hydration mismatch at ", ""));
          }
        }
        const registered =
          "templates, shadow roots, and registered custom elements require an adapter";
        host.innerHTML = "<p>server</p>";
        const original = host.firstChild;
        const template = document.createElement("template");
        template.innerHTML = "<p>server</p><p>sibling</p>";
        const dispose = hydrate(template.content.firstElementChild!, host);
        const adopted =
          host.firstChild === original && host.childNodes.length === 1;
        dispose();
        return (
          reasons.join("\n") ===
            [
              "<div>[0]@title: attribute differs",
              "<div>[0]@title: attribute differs",
              "<div>[0]@title: attribute differs",
              "<div>[0][1]: server child is missing",
              "<div>[0]: unexpected server children",
              "<div>[0][2]: element name or namespace differs",
              `<div>[0]: ${registered}`,
              `<div>[0]: ${registered}`,
              "<div>[0][0]: comment differs",
              "hydrated",
            ].join("\n") && adopted
        );
      } finally {
        host.remove();
      }
    });

    it("rejects server nodes Hydro already owns and read-only two-way sources", () => {
      const host = document.createElement("div");
      document.body.append(host);
      const count = reactive(1);
      const doubled = computed(() => getValue(count) * 2);
      const owned = h("p", null, "x") as Element;
      let cleanups = 0;
      onCleanup(() => cleanups++, owned);
      const placeholder = document.createElement("p");
      host.append(placeholder);
      const unmount = render(owned, placeholder, false);
      const reasons: string[] = [];
      const candidates: Element[] = [];
      const attempt = (candidate: Element) => {
        candidates.push(candidate);
        try {
          hydrate(candidate, host)();
          reasons.push("hydrated");
        } catch (error) {
          if (!(error instanceof HydrationMismatchError)) throw error;
          reasons.push(error.message.replace("Hydration mismatch at ", ""));
        }
      };
      try {
        attempt(h("p", null, "x") as Element);
        const untouched = host.firstChild === owned && cleanups === 0;
        unmount();
        host.innerHTML = '<input value="2">';
        attempt(html`<input two-way=${doubled} />` as Element);
        return (
          untouched &&
          cleanups === 1 &&
          getValue(doubled) === 2 &&
          reasons.join("\n") ===
            [
              "<div>[0]: the server node already has Hydro ownership",
              "<div>[0]: two-way bindings require a writable source",
            ].join("\n")
        );
      } finally {
        unmount();
        candidates.forEach(discardRenderCandidate);
        doubled.dispose();
        unset(count);
        host.remove();
      }
    });

    it("adopts compiled bindings, native handlers, and two-way ownership onto server nodes", () => {
      const host = document.createElement("div");
      host.innerHTML =
        '<section><button>0</button><input value="Original"></section>';
      document.body.append(host);
      const root = host.firstElementChild!,
        button = host.querySelector("button")!;
      const text = button.firstChild,
        input = host.querySelector("input")!;
      const count = reactive<number>(0),
        name = reactive<string>("Original");
      let cleanups = 0,
        mounted: Element | undefined;
      const template = createCompiledTemplate(
        "<section><button> </button><input></section>",
        (node) => {
          bindCompiledValue(node.firstChild!.firstChild as Text, count);
          bindCompiledValue(
            node.firstChild as Element,
            () => count(getValue(count) + 1),
            "onclick",
          );
          bindCompiledValue(node.lastChild as Element, name, "two-way");
          onMount((committed) => {
            mounted = committed;
          }, node);
          onCleanup(() => cleanups++, node);
        },
      );
      const candidate = template(undefined);
      let dispose: (() => void) | undefined;
      try {
        dispose = hydrate(candidate, host);
        discardRenderCandidate(candidate);
        button.dispatchEvent(new window.Event("click"));
        input.value = "Typed";
        input.dispatchEvent(new window.Event("input"));
        const adopted =
          host.firstElementChild === root &&
          button.firstChild === text &&
          button.textContent === "1" &&
          getValue(name) === "Typed" &&
          (runtime !== "browser" || mounted === root);
        dispose();
        dispose();
        button.dispatchEvent(new window.Event("click"));
        input.value = "Late";
        input.dispatchEvent(new window.Event("input"));
        return (
          adopted &&
          getValue(count) === 1 &&
          getValue(name) === "Typed" &&
          cleanups === 1 &&
          host.childNodes.length === 0
        );
      } finally {
        dispose?.();
        discardRenderCandidate(candidate);
        host.remove();
        [count, name].forEach(unset);
      }
    });

    it("reconstructs serialized text boundaries and disposes islands independently", () => {
      const first = document.createElement("div"),
        second = document.createElement("div");
      first.innerHTML = "<p>left0right</p>";
      second.innerHTML = "<p></p>";
      document.body.append(first, second);
      const original = first.firstChild!.firstChild;
      const count = reactive(0),
        label = reactive("");
      const candidate = h("p", null, "left", count, "right") as Element;
      const empty = h("p", null, label) as Element;
      const stopFirst = hydrate(candidate, first),
        stopSecond = hydrate(empty, second);
      try {
        count(2);
        label("ready");
        const updated =
          first.firstChild!.firstChild === original &&
          first.textContent === "left2right" &&
          second.textContent === "ready";
        stopFirst();
        label("independent");
        return (
          updated &&
          first.childNodes.length === 0 &&
          second.textContent === "independent"
        );
      } finally {
        stopFirst();
        stopSecond();
        first.remove();
        second.remove();
        [count, label].forEach(unset);
      }
    });

    it("validates the entire island before splitting text or moving ownership", () => {
      const host = document.createElement("div");
      host.innerHTML =
        "<section><p>left0right</p><aside>server</aside></section>";
      document.body.append(host);
      const original = host.firstChild,
        text = host.querySelector("p")!.firstChild;
      const before = host.innerHTML;
      const count = reactive(0);
      const candidate = h(
        "section",
        null,
        h("p", null, "left", count, "right"),
        h("aside", null, "client"),
      ) as Element;
      let cleanups = 0;
      onCleanup(() => cleanups++, candidate);
      try {
        try {
          hydrate(candidate, host);
          return false;
        } catch (error) {
          if (!(error instanceof HydrationMismatchError)) throw error;
        }
        const unchanged =
          host.innerHTML === before &&
          host.firstChild === original &&
          host.querySelector("p")!.firstChild === text &&
          cleanups === 0;
        discardRenderCandidate(candidate);
        return unchanged && cleanups === 1;
      } finally {
        discardRenderCandidate(candidate);
        host.remove();
        unset(count);
      }
    });

    it("rejects repeated activation and initialized views without duplicate listeners", () => {
      const host = document.createElement("div");
      host.innerHTML = "<button>press</button>";
      document.body.append(host);
      let clicks = 0;
      const candidate = h(
        "button",
        { onclick: () => clicks++ },
        "press",
      ) as Element;
      const second = h(
        "button",
        { onclick: () => clicks++ },
        "press",
      ) as Element;
      const dispose = hydrate(candidate, host);
      const viewHost = document.createElement("div");
      viewHost.innerHTML = "<section><p>row</p></section>";
      document.body.append(viewHost);
      const rows = reactive(["row"]);
      const viewCandidate = h("section", null) as Element;
      view(viewCandidate, rows, (value) => h("p", null, value));
      try {
        try {
          hydrate(second, host);
          return false;
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("already"))
            throw error;
        }
        host.firstElementChild!.dispatchEvent(new window.Event("click"));
        try {
          hydrate(viewCandidate, viewHost);
          return false;
        } catch (error) {
          if (!(error instanceof HydrationMismatchError)) throw error;
        }
        return (
          clicks === 1 && viewHost.innerHTML === "<section><p>row</p></section>"
        );
      } finally {
        dispose();
        discardRenderCandidate(second);
        discardRenderCandidate(viewCandidate);
        unset(rows);
        host.remove();
        viewHost.remove();
      }
    });

    it("cleans a failed activation without removing the server tree", () => {
      const host = document.createElement("div");
      host.innerHTML = "<button>0</button>";
      document.body.append(host);
      const original = host.firstChild;
      const count = reactive(0);
      const expected = new Error("failed hydration setup");
      let cleanups = 0;
      const candidate = h(
        "button",
        { onclick: () => count(1) },
        count,
      ) as Element;
      onRender(() => {
        throw expected;
      }, candidate);
      onCleanup(() => cleanups++, candidate);
      try {
        try {
          hydrate(candidate, host);
          return false;
        } catch (error) {
          if (error !== expected) throw error;
        }
        host.firstElementChild!.dispatchEvent(new window.Event("click"));
        const released = getValue(count) === 0;
        count(2);
        return (
          released &&
          cleanups === 1 &&
          host.firstChild === original &&
          host.textContent === "0"
        );
      } finally {
        discardRenderCandidate(candidate);
        host.remove();
        unset(count);
      }
    });

    it("reports failed activation and cleanup together and lets a new candidate retry", () => {
      const host = document.createElement("div");
      host.innerHTML = "<p>ready</p>";
      const original = host.firstChild;
      const setup = new Error("setup");
      const cleanup = new Error("cleanup");
      const candidate = html<HTMLParagraphElement>`<p>ready</p>`;
      onRender(() => {
        throw setup;
      }, candidate);
      onCleanup(() => {
        throw cleanup;
      }, candidate);
      try {
        hydrate(candidate, host)();
        return false;
      } catch (error) {
        if (
          !(error instanceof AggregateError) ||
          error.errors[0] !== setup ||
          error.errors[1] !== cleanup
        )
          throw error;
      }
      const stop = hydrate(html<HTMLParagraphElement>`<p>ready</p>`, host);
      const reused = host.firstChild === original;
      stop();
      return reused && !host.hasChildNodes();
    });

    it("transfers fragment lifecycle ownership without retaining the discarded candidate", () => {
      const host = document.createElement("div");
      host.innerHTML = "<p>0</p><p>tail</p>";
      document.body.append(host);
      const count = reactive(0);
      const candidate = h(
        { children: [h("p", null, count), h("p", null, "tail")] },
        null,
      ) as DocumentFragment;
      let cleanups = 0;
      onCleanup(() => cleanups++, candidate);
      const dispose = hydrate(candidate, host);
      try {
        discardRenderCandidate(candidate);
        const retained = cleanups === 0;
        count(2);
        const updated = host.textContent === "2tail";
        dispose();
        dispose();
        return (
          retained && updated && cleanups === 1 && host.childNodes.length === 0
        );
      } finally {
        dispose();
        host.remove();
        unset(count);
      }
    });

    if (runtime === "browser") {
      it("rejects conflicting two-way edits before adopting either control", () => {
        const host = document.createElement("div");
        host.innerHTML = `<p>
          <input><input>
        </p>`;
        document.body.append(host);
        const [first, second] = host.querySelectorAll("input");
        first.value = "one";
        second.value = "two";
        const name = reactive<string>("");
        const candidate = html<HTMLParagraphElement>`<p>
          <input two-way=${name} /><input two-way=${name} />
        </p>`;
        try {
          try {
            hydrate(candidate, host)();
            return false;
          } catch (error) {
            if (
              !(error instanceof HydrationMismatchError) ||
              !error.message.includes("disagree")
            )
              throw error;
          }
          if (
            getValue(name) !== "" ||
            first.value !== "one" ||
            second.value !== "two"
          )
            return false;
          second.value = "one";
          const stop = hydrate(candidate, host);
          const adopted =
            getValue(name) === "one" && first.isConnected && second.isConnected;
          stop();
          return adopted && !host.hasChildNodes();
        } finally {
          discardRenderCandidate(candidate);
          unset(name);
          host.remove();
        }
      });

      it("preserves edited controls, focus, selection, and disclosure state with default scheduling", async () => {
        setGlobalSchedule(true);
        const host = document.createElement("div");
        host.innerHTML = `<section>
          <input value="Original">
          <input type="checkbox">
          <select multiple>
            <option value="a" selected>A</option>
            <option value="b">B</option>
          </select>
          <textarea>Original</textarea>
          <details><summary>More</summary></details>
          <button>0</button>
        </section>`;
        document.body.append(host);
        const input = host.querySelector("input")!,
          checkbox = host.querySelector<HTMLInputElement>('[type="checkbox"]')!;
        const select = host.querySelector("select")!,
          textarea = host.querySelector("textarea")!;
        const details = host.querySelector("details")!,
          button = host.querySelector("button")!;
        const originals = Array.from(host.querySelectorAll("*"));
        input.value = "Edited";
        input.focus();
        input.setSelectionRange(1, 4);
        checkbox.checked = true;
        select.options[0].selected = false;
        select.options[1].selected = true;
        textarea.value = "Notes";
        details.open = true;
        const name = reactive<string>("Original"),
          checked = reactive<boolean>(false);
        const selected = reactive(["a"]),
          notes = reactive<string>("Original"),
          count = reactive<number>(0);
        const candidate = html`<section>
          <input two-way=${name} />
          <input type="checkbox" two-way=${checked} />
          <select multiple two-way=${selected}>
            <option value="a">A</option>
            <option value="b">B</option>
          </select>
          <textarea two-way=${notes}></textarea>
          <details><summary>More</summary></details>
          <button onclick=${() => count(getValue(count) + 1)}>${count}</button>
        </section>` as Element;
        let dispose: (() => void) | undefined;
        try {
          dispose = hydrate(candidate, host);
          await sleep(30);
          const retained = originals.every(
            (node, at) => host.querySelectorAll("*")[at] === node,
          );
          const preserved =
            document.activeElement === input &&
            input.value === "Edited" &&
            input.selectionStart === 1 &&
            input.selectionEnd === 4 &&
            checkbox.checked &&
            select.options[1].selected &&
            !select.options[0].selected &&
            textarea.value === "Notes" &&
            details.open &&
            getValue(name) === "Edited" &&
            getValue(checked) === true &&
            getValue(selected).join(",") === "b" &&
            getValue(notes) === "Notes";
          button.click();
          await sleep(30);
          const updated = getValue(count) === 1 && button.textContent === "1";
          dispose();
          input.value = "Late";
          input.dispatchEvent(new window.Event("input"));
          button.click();
          await sleep(30);
          return (
            retained &&
            preserved &&
            updated &&
            getValue(name) === "Edited" &&
            getValue(count) === 1 &&
            host.childNodes.length === 0
          );
        } finally {
          dispose?.();
          discardRenderCandidate(candidate);
          host.remove();
          [name, checked, selected, notes, count].forEach(unset);
          setGlobalSchedule(false);
        }
      });

      it("composes hydration, computed resources, batching, effects, and a custom renderer", async () => {
        setGlobalSchedule(true);
        const host = document.createElement("div");
        host.innerHTML = `<section>
          <input value="server">
          <button>go</button>
          <output>idle</output>
        </section>`;
        document.body.append(host);
        const section = host.firstElementChild!;
        const input = host.querySelector("input")!;
        const button = host.querySelector("button")!;
        const output = host.querySelector("output")!;
        input.value = "typed";
        input.focus();
        input.setSelectionRange(1, 3);

        const query = reactive<string | undefined>(undefined);
        const clicks = reactive<number>(0);
        const key = computed(() => getValue(query)?.toUpperCase());
        const requests: {
          key: string;
          signal: AbortSignal;
          resolve(value: string): void;
        }[] = [];
        const resource = createResource(
          () => getValue(key),
          (requestKey, { signal }) =>
            new Promise<string>((resolve) =>
              requests.push({ key: requestKey, signal, resolve }),
            ),
        );
        const display = computed(() => {
          const state = getValue(resource.state);
          if (!state || state.status === "idle") return "idle";
          if (state.status === "pending") {
            return `pending:${getValue(key) ?? ""}`;
          }
          return state.status === "ready"
            ? `ready:${state.value}`
            : `error:${String(state.error)}`;
        });
        const events: string[] = [];
        let cleanups = 0;
        const stopEffect = effect((onCleanup) => {
          events.push(getValue(display) ?? "undefined");
          onCleanup(() => cleanups++);
        });
        const candidate = html`<section>
          <input value=${query} two-way=${query} />
          <button onclick=${() => clicks(getValue(clicks) + 1)}>go</button>
          <output>${display}</output>
        </section>` as HTMLElement;
        const rendererRoot = document.createElement("div");
        document.body.append(rendererRoot);
        const rendererHost: RendererHost<
          HTMLElement,
          HTMLElement,
          Text,
          Comment
        > = {
          createElement: (tag) => document.createElement(tag),
          createText: (value) => document.createTextNode(value),
          createAnchor: () => document.createComment(""),
          insert: (parent, node, before) => parent.insertBefore(node, before),
          remove: (parent, node) => parent.removeChild(node),
          setText: (node, value) => {
            node.nodeValue = value;
          },
          patchProp: (node, name, _previous, next) => {
            if (next === undefined) node.removeAttribute(name);
            else node.setAttribute(name, String(next));
          },
        };
        const renderer = createRenderer(rendererHost);
        let disposeHydration: (() => void) | undefined;
        let unmountRenderer: (() => void) | undefined;
        try {
          disposeHydration = hydrate(candidate, host);
          unmountRenderer = renderer.mount(rendererRoot, () =>
            renderer.bind(display, (value) => value ?? "undefined"),
          );
          await sleep(30);
          const adopted =
            host.firstElementChild === section &&
            host.querySelector("input") === input &&
            document.activeElement === input &&
            input.selectionStart === 1 &&
            input.selectionEnd === 3 &&
            getValue(query) === "typed" &&
            getValue(key) === "TYPED" &&
            requests.length === 1 &&
            requests[0].key === "TYPED" &&
            output.textContent === "pending:TYPED" &&
            rendererRoot.textContent === "pending:TYPED";

          const beforeBatch = output.textContent;
          let deferredPublication = false;
          batch(() => {
            query("discarded");
            query("one");
            deferredPublication = output.textContent === beforeBatch;
          });
          await sleep(30);
          const batched =
            deferredPublication &&
            getValue(key) === "ONE" &&
            requests.length === 2 &&
            requests[0].signal.aborted &&
            requests[1].key === "ONE" &&
            output.textContent === "pending:ONE" &&
            rendererRoot.textContent === "pending:ONE";

          query("two");
          button.click();
          await sleep(30);
          const latest = requests[2];
          const superseded =
            requests.length === 3 &&
            requests[1].signal.aborted &&
            latest.key === "TWO" &&
            getValue(clicks) === 1;
          latest.resolve("fresh");
          await sleep(30);
          requests[0].resolve("stale");
          requests[1].resolve("stale");
          await sleep(30);
          const current =
            getValue(resource.state)?.status === "ready" &&
            output.textContent === "ready:fresh" &&
            rendererRoot.textContent === "ready:fresh" &&
            events.includes("ready:fresh");

          disposeHydration();
          unmountRenderer();
          stopEffect();
          resource.dispose();
          display.dispose();
          key.dispose();
          return (
            adopted &&
            batched &&
            superseded &&
            current &&
            requests[2].signal.aborted &&
            cleanups >= 2 &&
            getValue(resource.state) === undefined &&
            host.childNodes.length === 0 &&
            rendererRoot.childNodes.length === 0
          );
        } finally {
          disposeHydration?.();
          unmountRenderer?.();
          stopEffect();
          resource.dispose();
          display.dispose();
          key.dispose();
          unset(query);
          unset(clicks);
          host.remove();
          rendererRoot.remove();
          setGlobalSchedule(false);
        }
      });
    }
  });

  describe("library", () => {
    describe("functions", () => {
      describe("keyedClass", () => {
        it("updates only matching keys across compiled and h rows, including resets", () => {
          const selected = reactive(0);
          const rowClass = keyedClass(selected, "row active", "row");
          const template = createCompiledTemplate(
            "<li></li>",
            (node, key: number) =>
              bindCompiledValue(node, rowClass(key), "class"),
          );
          const first = template(0);
          const second = h("li", { class: rowClass(1) }) as Element;
          const other = template(2);
          const list = h("ul", null, first, second, other);
          const unmount = render(list, "", false);
          const writes: Element[] = [];
          const stops = [first, second, other].map((node) =>
            onAttributeChange(() => writes.push(node), node),
          );
          try {
            if (first.className !== "row active" || second.className !== "row")
              return false;
            selected(1);
            if (
              writes.length !== 2 ||
              writes[0] !== first ||
              writes[1] !== second
            )
              return false;
            selected(null);
            if (second.className !== "row") return false;
            selected(2);
            unmount();
            selected(0);
            return (
              first.getAttribute("class") === "row" &&
              other.className === "row active"
            );
          } finally {
            stops.forEach((stop) => stop());
            unmount();
            unset(selected);
          }
        });

        it("keeps a live key when another candidate is discarded or setup fails", () => {
          const selected = reactive("none");
          const binding = keyedClass(selected, "active")("item");
          const live = h("div", { class: binding }) as Element;
          const unmount = render(live, "", false);
          const abandoned = h("div", { class: binding }) as Element;
          let failed: Element | undefined;
          const template = createCompiledTemplate("<div></div>", (node) => {
            failed = node;
            bindCompiledValue(node, binding, "class");
            bindCompiledValue(node, false, "onclick");
          });
          try {
            selected("item");
            if (live.className !== "active" || abandoned.className !== "active")
              return false;
            discardRenderCandidate(abandoned);
            try {
              template(undefined);
              return false;
            } catch (error) {
              if (!(error instanceof TypeError)) throw error;
            }
            selected("none");
            return (
              !live.hasAttribute("class") &&
              abandoned.className === "active" &&
              failed?.className === "active"
            );
          } finally {
            discardRenderCandidate(abandoned);
            unmount();
            unset(selected);
          }
        });

        it("leaves no class attribute on keys with an empty inactive class", () => {
          const selected = reactive(0);
          const rowClass = keyedClass(selected, "danger");
          const template = createCompiledTemplate(
            "<li></li>",
            (node, key: number) =>
              bindCompiledValue(node, rowClass(key), "class"),
          );
          const first = template(0);
          const second = template(1);
          const unmount = render(h("ul", null, first, second), "", false);
          try {
            if (first.className !== "danger" || second.hasAttribute("class"))
              return false;
            selected(1);
            return (
              !first.hasAttribute("class") && second.className === "danger"
            );
          } finally {
            unmount();
            unset(selected);
          }
        });
      });

      describe("compiled templates", () => {
        it("rejects reactive and unknown native event props without writing attributes", () => {
          const label = reactive("data only");
          const button = document.createElement("button");
          const invalid: [unknown, string][] = [
            [label, "onclick"],
            [() => {}, "ONCLICK"],
            [() => {}, "onhydrotest"],
          ];
          try {
            for (const [value, name] of invalid) {
              try {
                bindCompiledValue(button, value, name);
                return false;
              } catch (error) {
                if (!(error instanceof TypeError)) throw error;
              }
            }
            return button.getAttributeNames().length === 0;
          } finally {
            unset(label);
          }
        });

        it("installs native event props without ownership records when tracking is off", () => {
          let clicks = 0;
          const onclick = () => clicks++;
          const template = createCompiledTemplate("<button></button>", (root) =>
            bindCompiledValue(root, onclick, "onclick"),
          );
          const tracked = template(undefined);
          setTrackNativeEvents(false);
          try {
            const compiled = template(undefined) as HTMLButtonElement;
            const element = h("button", { onclick }) as HTMLButtonElement;
            compiled.click();
            element.click();
            return (
              internals.hydration.hasOwnership(tracked) &&
              !internals.hydration.hasOwnership(compiled) &&
              !internals.hydration.hasOwnership(element) &&
              clicks === 2
            );
          } finally {
            setTrackNativeEvents(true);
          }
        });

        it("keeps reactive named values from writing other attributes", () => {
          const value = reactive<unknown>({
            onclick: "data only",
            title: "other",
          });
          const template = createCompiledTemplate(
            '<button title="static">Test</button>',
            (root) => bindCompiledValue(root, value, "data-value"),
          );
          const button = template(undefined);
          const unmount = render(button, "", false);
          const isScoped = () =>
            !button.hasAttribute("onclick") &&
            button.getAttribute("title") === "static";
          try {
            const initialized =
              isScoped() && !button.hasAttribute("data-value");
            value("first");
            const updated = button.getAttribute("data-value") === "first";
            value({ onclick: "data only", title: "other" });
            const ignored = isScoped() && !button.hasAttribute("data-value");
            value("second");
            return (
              initialized &&
              updated &&
              ignored &&
              isScoped() &&
              button.getAttribute("data-value") === "second"
            );
          } finally {
            unmount();
            unset(value);
          }
        });

        it("binds reactive text, attributes and native events, then cleans up bindings", () => {
          const label = reactive("before");
          const className = reactive("");
          let clicks = 0;
          const template = createCompiledTemplate(
            '<button type="button"> </button>',
            (root, text: typeof label) => {
              bindCompiledValue(root, className, "class");
              bindCompiledValue(root.firstChild as Text, text);
              bindCompiledValue(
                root,
                () => {
                  clicks++;
                  return false;
                },
                "onclick",
              );
            },
          );
          const button = template(label) as HTMLButtonElement;
          const unmount = render(button, "", false);
          try {
            label("after <&>");
            className("active");
            button.click();
            const updated =
              button.textContent === "after <&>" &&
              button.className === "active" &&
              clicks === 1;
            unmount();
            label("detached");
            return (
              updated && clicks === 1 && button.textContent === "after <&>"
            );
          } finally {
            unmount();
            unset(label);
            unset(className);
          }
        });

        it("preserves bound row identity through swaps, updates and removals", () => {
          setReuseElements(false);
          const data = reactive([
            { id: 1, label: "one" },
            { id: 2, label: "two" },
          ]);
          const table = h("table", null, h("tbody", null)) as HTMLTableElement;
          const tbody = table.firstChild as Element;
          const template = createCompiledTemplate(
            "<tr><td> </td></tr>",
            (root, row: (typeof data)[number]) => {
              bindCompiledValue(root, row, "bind");
              bindCompiledValue(root.firstChild!.firstChild as Text, row.label);
              bindCompiledValue(root, row.id, "data-id");
            },
          );
          const unmount = render(table, "", false);
          try {
            view(tbody, data, (_item, index) => template(data[index]));
            const first = tbody.firstChild;
            const second = tbody.lastChild;
            data((rows: typeof data) => {
              [rows[0], rows[1]] = [rows[1], rows[0]];
            });
            data[0].label("updated");
            data[0].id(3);
            const swapped =
              tbody.firstChild === second &&
              tbody.lastChild === first &&
              second!.textContent === "updated" &&
              (second as Element).getAttribute("data-id") === "3";
            data[1](null);
            return (
              swapped && tbody.children.length === 1 && !first!.isConnected
            );
          } finally {
            unmount();
            unset(data);
            setReuseElements(true);
          }
        });

        it("removes all bound elements after adopting their owner", () => {
          const owner = reactive({ label: "one" });
          const template = createCompiledTemplate("<p bind> </p>", (root) => {
            bindCompiledValue(root, owner, "bind");
            bindCompiledValue(root.firstChild as Text, owner.label);
          });
          const first = template(undefined);
          const second = template(undefined);
          const unmountFirst = render(first, "", false);
          const unmountSecond = render(second, "", false);
          try {
            owner({ label: "adopted" });
            const adopted =
              !first.hasAttribute("bind") &&
              first.textContent === "adopted" &&
              second.textContent === "adopted";
            unset(owner);
            return adopted && !first.isConnected && !second.isConnected;
          } finally {
            unmountFirst();
            unmountSecond();
            unset(owner);
          }
        });

        it("initializes a compiled select after its options are wired", () => {
          const selected = reactive("chosen");
          const optionValue = reactive("chosen");
          const option = createCompiledTemplate(
            "<option>Chosen</option>",
            (root) => bindCompiledValue(root, optionValue, "value"),
          );
          const template = createCompiledTemplate(
            '<select><option value="other">Other</option></select>',
            (root) => {
              bindCompiledValue(root, selected, "two-way");
              root.appendChild(option(undefined));
            },
          );
          const select = template(undefined) as HTMLSelectElement;
          const unmount = render(select, "", false);
          try {
            const initialized = select.value === "chosen";
            selected("other");
            const updated = select.value === "other";
            select.value = "chosen";
            select.dispatchEvent(new window.Event("change", { bubbles: true }));
            return (
              !select.hasAttribute("two-way") &&
              initialized &&
              updated &&
              getValue(selected) === "chosen"
            );
          } finally {
            unmount();
            unset(selected);
            unset(optionValue);
          }
        });

        it("does not add the two-way marker to compiled inputs", () => {
          const text = reactive<string>("before");
          const template = createCompiledTemplate("<input>", (root) =>
            bindCompiledValue(root, text, "two-way"),
          );
          const input = template(undefined) as HTMLInputElement;
          const unmount = render(input, "", false);
          try {
            input.value = "typed";
            input.dispatchEvent(new window.Event("input", { bubbles: true }));
            return (
              !input.hasAttribute("two-way") &&
              input.value === "typed" &&
              getValue(text) === "typed"
            );
          } finally {
            unmount();
            unset(text);
          }
        });

        it("disposes partial bindings when template setup throws", () => {
          const label = reactive("before");
          let abandonedRoot: HTMLElement | undefined;
          let abandonedButton: HTMLButtonElement | undefined;
          let abandoned: Text | undefined;
          let clicks = 0;
          const handleClick = () => {
            clicks++;
          };
          const template = createCompiledTemplate(
            '<section><button type="button"> </button></section>',
            (root) => {
              abandonedRoot = root as HTMLElement;
              abandonedButton = root.firstChild as HTMLButtonElement;
              abandoned = abandonedButton.firstChild as Text;
              bindCompiledValue(abandoned, label);
              bindCompiledValue(root, handleClick, "onclick");
              bindCompiledValue(abandonedButton, handleClick, "onclick");
              bindCompiledValue(root, 0, "bind");
            },
          );
          try {
            try {
              template(undefined);
              return false;
            } catch (error) {
              if (!(error instanceof TypeError)) throw error;
            }
            label("after");
            abandonedRoot?.click();
            abandonedButton?.click();
            return (
              abandoned?.nodeValue === "before" &&
              !internals.allNodeChanges.has(abandoned) &&
              clicks === 0 &&
              abandonedRoot?.onclick == null &&
              abandonedButton?.onclick == null
            );
          } finally {
            unset(label);
          }
        });
      });
      describe("h", () => {
        it("does not scan static nested elements for reactivity", () => {
          const prototype = window.Element.prototype;
          const getAttributeNames = prototype.getAttributeNames;
          let scans = 0;
          prototype.getAttributeNames = function () {
            scans++;
            return getAttributeNames.call(this);
          };

          try {
            const tree = h(
              "div",
              null,
              h("span", null, h("b", null, "static")),
            );
            const skipped = scans === 0;
            setReactivity(tree);
            return skipped && scans > 0;
          } finally {
            prototype.getAttributeNames = getAttributeNames;
          }
        });

        it("keeps event props on static elements", () => {
          let clicked = 0;
          const elem = h(
            "button",
            { onclick: () => clicked++ },
            "hit",
          ) as HTMLButtonElement;
          elem.click();

          return clicked === 1;
        });

        it("handles functions correctly", () => {
          return (
            h(() => h("p", null, ["Hello World"]), null, []).textContent ===
            "Hello World"
          );
        });

        it("returns a valid element", () => {
          const test = reactive("A");
          setTimeout(() => {
            unset(test);
          });
          return (h("div", null, [test]) as Element).localName === "div";
        });

        it("handles documentFragment", () => {
          return (
            (h(h, null, h("p", null, "hi"), h("p", null, "ho")) as Element)
              .nodeType === 11
          );
        });

        it("returns a valid element when it has children", () => {
          return (
            h("div", null, [h("p", null, ["test"])]).childNodes.length === 1
          );
        });

        it("sets conditional data attributes", () => {
          const image = (source?: string) =>
            h("img", {
              src: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=",
              ...(source ? { "data-src": source } : {}),
            }) as HTMLImageElement;

          return (
            image("/images/005.avif").getAttribute("data-src") ===
              "/images/005.avif" && !image().hasAttribute("data-src")
          );
        });

        it("flattens nested child arrays", () => {
          const List = ({ children }: { children: unknown[] }) =>
            h("ul", null, children);
          const list = h(
            List,
            null,
            ["a", "b"].map((item) => h("li", null, item)),
            [[h("li", null, "c")]],
          ) as Element;
          const fragment = jsx(Fragment, {
            children: [
              jsx("b", { children: "0" }),
              [jsx("i", { children: "a" }), [jsx("i", { children: "b" })]],
            ],
          });
          const host = document.createElement("div");
          host.append(fragment);

          return (
            list.outerHTML === "<ul><li>a</li><li>b</li><li>c</li></ul>" &&
            host.innerHTML === "<b>0</b><i>a</i><i>b</i>"
          );
        });

        it("wires direct signal children of a JSX fragment", () => {
          const value = reactive("one");
          const fragment = jsx(Fragment, { children: [[value], "!"] });
          const text = fragment.firstChild!;
          const stop = render(fragment, "", false);
          try {
            const initial = text.textContent;
            value("two");
            return initial === "one" && text.textContent === "two";
          } finally {
            stop();
            unset(value);
          }
        });
      });

      describe("documentFragment", () => {
        for (const insert of [false, true]) {
          it(`replaces all fragment roots and runs each cleanup once (insert: ${insert})`, () => {
            const host = document.createElement("div");
            host.append(
              document.createElement("hr"),
              document.createElement("br"),
            );
            document.body.append(host);
            const first = html`<i>old</i><b>old</b>`;
            const next = html`<i>one</i><i>two</i><i>three</i>`;
            let cleanups = 0;
            for (const node of [first, first.lastChild as Element, next])
              onCleanup(() => cleanups++, node);
            setInsertDiffing(insert);
            try {
              const old = render(first, host.firstChild as Element, false);
              const stop = render(next, first, false);
              old();
              const replaced =
                host.innerHTML === "<i>one</i><i>two</i><i>three</i><br>" &&
                cleanups === 2;
              stop();
              stop();
              return replaced && host.innerHTML === "<br>" && cleanups === 3;
            } finally {
              host.remove();
              setInsertDiffing(false);
            }
          });

          it(`unmounts reused top-level fragment children (insert: ${insert})`, () => {
            const previous = html`<div><i>same</i></div>`;
            const child = previous.firstChild!;
            const old = render(previous, "", false);
            setInsertDiffing(insert);
            try {
              const stop = render(
                html`<i>same</i><b>next</b>`,
                previous,
                false,
              );
              const reused = child.isConnected;
              stop();
              return reused && !child.isConnected;
            } finally {
              old();
              child.parentNode?.removeChild(child);
              setInsertDiffing(false);
            }
          });
        }
        it("render elem in fragment", () => {
          const initialCount = bodyElementCount();
          const fragment = html`<div>here</div>
            <div>and here</div>`;
          render(fragment);
          const unmount = render(html`<p>a</p>`, fragment);
          const condition = bodyElementCount() === initialCount + 1;
          unmount();

          return condition && bodyElementCount() === initialCount;
        });

        it("render fragment in fragment", () => {
          const initialCount = bodyElementCount();
          const fragment = html`<div>here</div>
            <div>and here</div>`;
          render(fragment);
          const unmount = render(html`<p>a</p><p>b</b>`, fragment);
          const condition = bodyElementCount() === initialCount + 2;
          unmount();

          return condition && bodyElementCount() === initialCount;
        });

        it("render fragment in elem", () => {
          const initialCount = bodyElementCount();
          const elem = html`<div>here</div>`;
          render(elem);
          const unmount = render(html`<p>a</p><p>b</b>`, elem);
          const condition = bodyElementCount() === initialCount + 2;
          unmount();

          return condition && bodyElementCount() === initialCount;
        });

        it("render text in fragment", () => {
          const initialCount = bodyElementCount();
          const fragment = html`<div>here</div>
            <div>and here</div>`;
          render(fragment);
          const unmount = render(html`text`, fragment);
          const condition = bodyElementCount() === initialCount;
          unmount();

          return condition && bodyElementCount() === initialCount;
        });

        it("render fragment in text", () => {
          const initialCount = bodyElementCount();
          const text = html`text`;
          render(text);
          const unmount = render(
            html`<div>here</div>
              <div>and here</div>`,
            text,
          );
          const condition = bodyElementCount() === initialCount + 2;
          unmount();

          return condition && bodyElementCount() === initialCount;
        });

        it("render elem in fragment - setInsertDiffing", () => {
          const initialCount = bodyElementCount();
          setInsertDiffing(true);
          const fragment = html`<div>here</div>
            <div>and here</div>`;
          render(fragment);
          const unmount = render(html`<p>a</p>`, fragment);
          const condition = bodyElementCount() === initialCount + 1;
          unmount();
          setInsertDiffing(false);
          return condition && bodyElementCount() === initialCount;
        });

        it("render fragment in fragment - setInsertDiffing", () => {
          const initialCount = bodyElementCount();
          setInsertDiffing(true);
          const fragment = html`<div>here</div>
            <div>and here</div>`;
          render(fragment);
          const unmount = render(html`<p>a</p><p>b</b>`, fragment);
          const condition = bodyElementCount() === initialCount + 2;
          unmount();
          setInsertDiffing(false);
          return condition && bodyElementCount() === initialCount;
        });

        it("render fragment in elem - setInsertDiffing", () => {
          const initialCount = bodyElementCount();
          setInsertDiffing(true);
          const elem = html`<div>here</div>`;
          render(elem);
          const unmount = render(html`<p>a</p><p>b</b>`, elem);
          const condition = bodyElementCount() === initialCount + 2;
          unmount();
          setInsertDiffing(false);
          return condition && bodyElementCount() === initialCount;
        });

        it("render text in fragment - setInsertDiffing", () => {
          const initialCount = bodyElementCount();
          setInsertDiffing(true);
          const fragment = html`<div>here</div>
            <div>and here</div>`;
          render(fragment);
          const unmount = render(html`text`, fragment);
          const condition = bodyElementCount() === initialCount;
          unmount();
          setInsertDiffing(false);
          return condition && bodyElementCount() === initialCount;
        });

        it("render fragment in text - setInsertDiffing", () => {
          const initialCount = bodyElementCount();
          setInsertDiffing(true);
          const text = html`text`;
          render(text);
          const unmount = render(
            html`<div>here</div>
              <div>and here</div>`,
            text,
          );
          const condition = bodyElementCount() === initialCount + 2;
          unmount();
          setInsertDiffing(false);
          return condition && bodyElementCount() === initialCount;
        });
      });

      describe("setGlobalSchedule", () => {
        it("applies the global schedule to existing hydro objects", () => {
          hydro.schedule = {};
          try {
            const before = hydro.schedule.asyncUpdate;
            setGlobalSchedule(true);
            const during = hydro.schedule.asyncUpdate;
            setGlobalSchedule(false);
            return !before && during && !hydro.schedule.asyncUpdate;
          } finally {
            setGlobalSchedule(false);
            hydro.schedule = null;
          }
        });
      });

      describe("setAsyncUpdate", () => {
        if (runtime === "browser") {
          it("combines scheduled text writes without skipping signal observers", async () => {
            const count = reactive(0);
            const row = html`<p>${count}</p>`;
            const unmount = render(row, "", false);
            let changes = 0;
            let writes = 0;
            const stop = observe(count, () => changes++);
            const observer = new MutationObserver((records) => {
              writes += records.length;
            });
            observer.observe(row, { subtree: true, characterData: true });
            try {
              setAsyncUpdate(count, true);
              for (let i = 1; i <= 100; i++) count(i);
              const before = row.textContent === "0" && changes === 100;
              await sleep(10);
              return before && row.textContent === "100" && writes === 1;
            } finally {
              observer.disconnect();
              stop?.();
              unmount();
              unset(count);
              setGlobalSchedule(false);
            }
          });
        }

        it("limits nested overrides to their owner and resets them on replacement", async () => {
          const state = reactive({ child: { a: 1, b: 2 } });
          const node = html`<p>${state.child.b}</p>`;
          const stop = render(node, "", false);
          try {
            setGlobalSchedule(true);
            setAsyncUpdate(state, false);
            state.child.b(3);
            const scheduled = node.textContent === "2";
            setAsyncUpdate(state.child.a, false);
            state.child.b(4);
            const immediate = node.textContent === "4";
            state.child({ a: 3, b: 4 });
            state.child.b(5);
            const reset = node.textContent === "4";
            await sleep(10);
            return scheduled && immediate && reset && node.textContent === "5";
          } finally {
            setGlobalSchedule(false);
            stop();
            unset(state);
          }
        });
      });

      describe("html", () => {
        it("upgrades custom elements and preserves reactive attributes across reconnects", () => {
          let connections = 0;
          let disconnections = 0;
          class HtmlComponent extends window.HTMLElement {
            static observedAttributes = ["value"];

            connectedCallback() {
              connections++;
              this.textContent = this.getAttribute("value");
            }

            disconnectedCallback() {
              disconnections++;
            }

            attributeChangedCallback() {
              if (this.isConnected)
                this.textContent = this.getAttribute("value");
            }
          }
          window.customElements.define("hydro-html-component", HtmlComponent);
          const props = reactive({ value: "initial" });
          const value = props.value;
          const makeComponent = () =>
            html`<hydro-html-component value=${value}></hydro-html-component>`;
          const first = makeComponent() as HTMLElement;
          const second = makeComponent() as HTMLElement;
          const nested = html`<div>
            <hydro-html-component value=${value}></hydro-html-component>
          </div>` as HTMLElement;
          const spread = html`<hydro-html-component
            ${props}
          ></hydro-html-component>` as HTMLElement;
          const row = html`<tr>
            <td>
              <hydro-html-component value=${value}></hydro-html-component>
            </td>
          </tr>` as HTMLTableRowElement;
          const unmountFirst = render(first);
          const unmountSecond = render(second);
          const unmountNested = render(nested);
          const unmountSpread = render(spread);
          const unmountRow = render(row);

          try {
            const child = nested.firstElementChild!;
            const components = [
              first,
              second,
              child,
              spread,
              row.querySelector("hydro-html-component")!,
            ];
            const initialized = components.every(
              (component) =>
                component instanceof HtmlComponent &&
                component.textContent === "initial",
            );
            value.setter("updated");
            const updated = components.every(
              (component) => component.textContent === "updated",
            );
            first.remove();
            document.body.append(first);
            value.setter("reconnected");
            return (
              initialized &&
              updated &&
              components.every(
                (component) => component.textContent === "reconnected",
              ) &&
              connections === 6 &&
              disconnections === 1
            );
          } finally {
            unmountFirst();
            unmountSecond();
            unmountNested();
            unmountSpread();
            unmountRow();
            unset(props);
          }
        });

        it("parses table rows without a table wrapper", () => {
          let clicked = false;
          const row = html`<tr>
            <td>1</td>
            <td><a onclick=${() => (clicked = true)}>select</a></td>
          </tr>` as HTMLTableRowElement;
          const tbody = document.createElement("tbody");
          tbody.append(row);
          row.querySelector("a")!.click();

          return (
            row.localName === "tr" &&
            row.querySelector("td")!.textContent === "1" &&
            clicked
          );
        });

        it("parses table cells and sections without wrappers", () => {
          const cell = html`<td data-cell="first">
            cell
          </td>` as HTMLTableCellElement;
          const section = html`<thead>
            <tr>
              <th>heading</th>
            </tr>
          </thead>` as HTMLTableSectionElement;

          return (
            cell.localName === "td" &&
            cell.dataset.cell === "first" &&
            section.localName === "thead" &&
            section.querySelector("th")?.textContent === "heading"
          );
        });

        it("reuses compiled templates with independent values and events", () => {
          let firstCalls = 0;
          let secondCalls = 0;
          const makeButton = (label: string, handler: () => void) =>
            html`<button data-label=${label} onclick=${handler}>
              ${label}
            </button>` as HTMLButtonElement;
          const first = makeButton("one", () => firstCalls++);
          const second = makeButton("two", () => secondCalls++);

          first.click();
          second.click();
          return (
            first !== second &&
            first.dataset.label === "one" &&
            second.dataset.label === "two" &&
            first.textContent?.trim() === "one" &&
            second.textContent?.trim() === "two" &&
            firstCalls === 1 &&
            secondCalls === 1
          );
        });

        it("keeps cached template reactive values wired", () => {
          const value = reactive("one");
          const makeElement = () =>
            html`<p class=${value}>${value}</p>` as HTMLParagraphElement;
          const first = makeElement();
          const second = makeElement();
          const unmountFirst = render(first);
          const unmountSecond = render(second);

          value("two");
          const condition =
            first.className === "two" &&
            first.textContent === "two" &&
            second.className === "two" &&
            second.textContent === "two";
          unmountFirst();
          unmountSecond();
          unset(value);
          return condition;
        });

        it("sets conditional data attributes", () => {
          const image = {
            src: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=",
            "data-src": "/images/005.avif",
          };
          const withPreview = true;
          const picture = html`<picture>
            <img
              src="${withPreview ? image.src : image["data-src"]}"
              ${withPreview ? `data-src="${image["data-src"]}"` : ""}
            />
          </picture>` as HTMLPictureElement;
          const imageElement = picture.querySelector("img")!;

          return (
            imageElement.getAttribute("data-src") === image["data-src"] &&
            !imageElement.hasAttribute("__hydro1__")
          );
        });

        // https://html.spec.whatwg.org/
        [
          "a",
          "abbr",
          "address",
          "area",
          "article",
          "aside",
          "audio",
          "b",
          "base",
          "bdi",
          "bdo",
          "blockquote",
          "body",
          "br",
          "button",
          "canvas",
          "caption",
          "cite",
          "code",
          "col",
          "colgroup",
          "data",
          "datalist",
          "dd",
          "del",
          "details",
          "dfn",
          "dialog",
          "div",
          "dl",
          "dt",
          "em",
          "embed",
          "fencedframe",
          "fieldset",
          "figcaption",
          "figure",
          "footer",
          "form",
          "h1",
          "h2",
          "h3",
          "h4",
          "h5",
          "h6",
          "head",
          "header",
          "hgroup",
          "hr",
          "html",
          "i",
          "iframe",
          "img",
          "input",
          "ins",
          "kbd",
          "label",
          "legend",
          "li",
          "link",
          "main",
          "map",
          "mark",
          "menu",
          "meta",
          "meter",
          "nav",
          "noscript",
          "object",
          "ol",
          "optgroup",
          "option",
          "output",
          "p",
          "picture",
          "pre",
          "progress",
          "q",
          "rp",
          "rt",
          "ruby",
          "s",
          "samp",
          "script",
          "search",
          "section",
          "select",
          "selectedcontent",
          "slot",
          "small",
          "source",
          "span",
          "strong",
          "style",
          "sub",
          "summary",
          "sup",
          "svg",
          "table",
          "tbody",
          "td",
          "template",
          "textarea",
          "tfoot",
          "th",
          "thead",
          "time",
          "title",
          "tr",
          "track",
          "u",
          "ul",
          "var",
          "video",
          "wbr",
          "custom-wc",
        ].forEach((tag) => {
          it(`is able to create element ${tag}`, () => {
            const elem = html`<${tag} />` as Element;
            return elem.localName === tag;
          });
        });

        it("handles false variables correctly", () => {
          return (
            html`<input type="checkbox" required=${false} />`.textContent === ""
          );
        });

        it("handles a new html doc correctly", () => {
          const elem = html`<html>
            <head></head>
            <body>
              a
            </body>
          </html>` as Element;
          return (
            elem.localName === "html" &&
            !!elem.querySelector("head") &&
            !!elem.querySelector("body")
          );
        });

        it("returns empty text node", () => {
          return document.createTextNode("").isEqualNode(html``);
        });

        it("returns text node", () => {
          return document.createTextNode("hello").isEqualNode(html`hello`);
        });

        it("returns document fragment", () => {
          const node = html`<div><p>hi</p></div>
            <div><span>ho</span></div>` as DocumentFragment;
          return (
            node.nodeName !== "svg" &&
            "getElementById" in node &&
            node.childElementCount === 2
          );
        });

        it("returns element", () => {
          const elem = html`<p>hello</p>` as Element;
          return elem.localName === "p" && elem.textContent!.includes("hello");
        });

        it("variable input (node)", () => {
          const p = html`<p>hi</p>`;
          const elem = html`<div>${p}</div>`;
          return elem.contains(p) && elem.textContent!.includes("hi");
        });

        it("variable input (primitive value)", () => {
          const test = "test";
          const elem = html`<div>${test}</div>`;
          return elem.textContent!.includes(test);
        });

        it("variable input (hydro)", () => {
          hydro.testValue = "test";
          const elem = html`<div>{{ testValue }}</div>`;
          setTimeout(() => {
            hydro.testValue = null;
          });
          return elem.textContent!.includes(hydro.testValue);
        });

        it("variable input (reactive) - does not include undefined", () => {
          const data = reactive({});
          const elem = html`<div>${data.test}</div>`;
          setTimeout(unset, 0, data);
          return !elem.textContent!.includes(String(undefined));
        });

        it("variable input (reactive)", () => {
          const test = reactive("test");
          const elem = html`<div>${test}</div>`;
          setTimeout(unset, 0, test);
          return elem.textContent!.includes(getValue(test));
        });

        it("variable input (eventListener)", () => {
          const onClick = (e: any) => (e.currentTarget.textContent = 1);
          const elem = html`<div onclick=${onClick}>0</div>` as HTMLDivElement;
          elem.click();
          return elem.textContent!.includes("1");
        });

        it("variable input (array - normal)", () => {
          const arr = [42, "test"];
          const elem = html`<div>${arr}</div>`;
          return (
            elem.textContent!.includes("42") &&
            elem.textContent!.includes("test")
          );
        });

        it("variable input (function)", () => {
          const onClick = (e: any) =>
            (e.currentTarget.textContent =
              Number(e.currentTarget.textContent) + 1);
          const elem = html`<div onclick=${onClick}>0</div>` as HTMLDivElement;
          elem.click();
          return elem.textContent!.includes("1");
        });

        it("variable input (eventListener as object)", () => {
          const onClick = {
            event: (e: any) =>
              (e.currentTarget.textContent =
                Number(e.currentTarget.textContent) + 1),
            options: {
              once: true,
            },
          };
          const elem = html`<div onclick=${onClick}>0</div>` as HTMLDivElement;
          elem.click();
          elem.click();
          return elem.textContent!.includes("1");
        });

        it("variable input (array - node)", () => {
          const p = html`<p>test</p>`;
          const arr = [42, p];
          const elem = html`<div>${arr}</div>`;
          return (
            elem.textContent!.includes("42") &&
            elem.textContent!.includes("test") &&
            elem.contains(p)
          );
        });

        it("variable input (object)", () => {
          const props = {
            id: "test",
            onclick: (e: any) =>
              (e.currentTarget.textContent =
                Number(e.currentTarget.textContent) + 1),
            target: "_blank",
          };
          const elem = html`<a ${props}>0</a>` as HTMLAnchorElement;
          elem.click();
          return (
            elem.id === "test" &&
            elem.target === "_blank" &&
            elem.textContent === "1"
          );
        });

        it("variable input (object - with eventListenerObject)", () => {
          const props = {
            id: "test",
            onclick: {
              event: (e: any) =>
                (e.currentTarget.textContent =
                  Number(e.currentTarget.textContent) + 1),
              options: {
                once: true,
              },
            },
            target: "_blank",
          };
          const elem = html`<a ${props}>0</a>` as HTMLAnchorElement;
          elem.click();
          elem.click();
          return (
            elem.id === "test" &&
            elem.target === "_blank" &&
            elem.textContent === "1"
          );
        });

        it("resolves deep reactive", () => {
          const person = reactive({
            firstname: "Fabian",
            lastname: "Krutsch",
            char: { int: 777 },
            items: [1, 2, 3],
          });

          const elem = html`
            <p>
              <span>His firstname is: </span><span>${person.firstname}</span
              ><br />
              <span>His int value is: </span><span>${person.char.int}</span
              ><br />
              <span>His first item is: </span><span>${person.items[0]}</span
              ><br />
            </p>
          `;
          const unmount = render(elem);

          person((curr) => {
            curr.char.int = 123;
            curr.items[0] = 0;
          });

          setTimeout(() => {
            unmount();
            unset(person);
          });

          return (
            (document.body.textContent?.includes("Fabian") &&
              document.body.textContent?.includes("123") &&
              document.body.textContent?.includes("0")) ??
            false
          );
        });

        it("nested reactive", () => {
          const list = reactive([
            { text: "Lorem", success: true },
            { text: "ipsum", success: true },
          ]);
          const elem = html`
            <div>
              ${getValue(list).map((_: any, index: string | number) => {
                return html`<p>${list[index].text}</p>`;
              })}
            </div>
          `;
          const unmount = render(elem);
          list((curr: typeof list) => {
            curr[0].text = "Changed";
          });
          const native = document.createElement("div");
          native.insertAdjacentHTML("beforeend", `<p>Changed</p><p>ipsum</p>`);

          setTimeout(() => {
            unset(list);
            unmount();
          });
          return (
            native.innerHTML.trim() ===
            (elem as HTMLDivElement).innerHTML.trim()
          );
        });

        it("removes {{..}}) from html attribute", () => {
          const attr = reactive({ id: "test" });
          const elem = html`<p ${attr}></p>` as Element;
          const unmount = render(elem);

          setTimeout(() => {
            unmount();
            unset(attr);
          });

          return elem.id === "test" && !elem.hasAttribute("{{attr}}");
        });

        it("binds two-way input and textarea attributes", () => {
          const text = reactive("text");
          const checked = reactive(true);
          const checkedRadio = reactive("A");
          const datetime = reactive("2018-06-08T00:00");

          const unmount = render(html`
            <div>
              <input id="text" type="text" two-way=${text} />
              <textarea two-way=${text}></textarea>

              <label>
                <input id="checkbox1" type="checkbox" two-way=${checked} />
                John
              </label>

              <label>
                <input
                  id="datetime"
                  type="datetime-local"
                  two-way=${datetime}
                  min="2018-06-07T00:00"
                  max="2020-06-14T00:00"
                />
              </label>

              <label>
                <input
                  id="radio1"
                  type="radio"
                  name="group"
                  value="A"
                  two-way=${checkedRadio}
                />
                A
              </label>
              <label>
                <input
                  id="radio2"
                  type="radio"
                  name="group"
                  value="B"
                  two-way=${checkedRadio}
                />
                B
              </label>
            </div>
          `);
          const input = (selector: string) => $(selector) as HTMLInputElement;
          const cond =
            input("#text").value === "text" &&
            $("textarea")!.value === "text" &&
            input("#checkbox1").checked &&
            input("#radio1").checked &&
            !input("#radio2").checked &&
            input("#datetime").value === "2018-06-08T00:00";

          // Code Coverage
          input("#radio1").dispatchEvent(new window.Event("change"));
          input("#checkbox1").click();

          text("haha");
          checked(false);
          checkedRadio("B");
          datetime("2018-06-09T00:00");

          setTimeout(() => {
            unmount();
            unset(text);
            unset(checked);
            unset(checkedRadio);
            unset(datetime);
          });

          return (
            cond &&
            input("#text").value === "haha" &&
            $("textarea")!.value === "haha" &&
            !input("#checkbox1").checked &&
            !input("#radio1").checked &&
            input("#radio2").checked &&
            input("#datetime").value === "2018-06-09T00:00"
          );
        });

        it("binds a two-way single select", () => {
          const value = reactive("cat");
          const select = html`<select two-way=${value}>
            <option value="dog">Dog</option>
            <option value="cat">Cat</option>
          </select>` as HTMLSelectElement;
          const unmount = render(select, "", false);
          try {
            if (select.value !== "cat") return false;
            value("dog");
            if (String(select.value) !== "dog") return false;
            select.value = "cat";
            select.dispatchEvent(new window.Event("change", { bubbles: true }));
            return getValue(value) === "cat";
          } finally {
            unmount();
            unset(value);
          }
        });

        it("binds every selection in a native multiple select", () => {
          const values = reactive(["one", "two"]);
          const select = html`<select multiple two-way=${values}>
            <option value="one">One</option>
            <option value="two">Two</option>
            <option value="three">Three</option>
          </select>` as HTMLSelectElement;
          const unmount = render(select, "", false);
          const selected = () =>
            Array.from(select.options)
              .filter((option) => option.selected)
              .map((option) => option.value)
              .join(",");
          try {
            if (selected() !== "one,two") return false;
            values(["three"]);
            if (selected() !== "three") return false;
            select.options[0].selected = true;
            select.dispatchEvent(new window.Event("change", { bubbles: true }));
            if (getValue(values).join(",") !== "one,three") return false;
            values([]);
            return selected() === "";
          } finally {
            unmount();
            unset(values);
          }
        });

        it("works with different events on one element", () => {
          let a, b, c;
          const elem = html`<p
            ona=${() => (a = true)}
            onb=${{ event: () => (b = true), options: {} }}
            onc=${() => (c = true)}
          >
            test
          </p>`;

          emit("a", {}, elem);
          emit("b", {}, elem);
          emit("c", {}, elem);

          return !!a && !!b && !!c;
        });

        it("stringifies object", () => {
          hydro.x = { a: 3 };
          const elem = html`<p>{{x}}</p>`;
          setTimeout(() => (hydro.x = null));
          return elem.textContent === '{"a":3}';
        });

        it("removes bind element", () => {
          hydro.y = { a: 3 };
          const elem = html`<p bind="{{y}}">asd</p>`;
          render(elem);
          hydro.y = null;
          return !elem.isConnected;
        });

        it("removes bind element with multiple elements", () => {
          hydro.z = 4;
          const elem = html`<p bind="{{z}}">asd</p>`;
          const elem2 = html`<p bind="{{z}}">asd2</p>`;
          render(elem);
          render(elem2);
          hydro.z = null;
          return !elem.isConnected && !elem2.isConnected;
        });

        it("rebinds a manually reset attribute or text once when it is parsed again", () => {
          hydro.abc = { id: "jja", href: "cool" };
          const elem = html`<a id="{{abc.id}}" href="{{abc.href}}"
            >a {{abc.id}} b</a
          >` as HTMLAnchorElement;
          const stop = render(html`<p>${elem}</p>`, "", false);
          try {
            elem.id = "{{abc.id}}";
            elem.firstChild!.nodeValue = "a {{abc.id}} b";
            const stopAgain = render(html`<p>${elem}</p>`, "", false);
            const reparsed = elem.id === "jja" && elem.textContent === "a jja b";
            hydro.abc.id = "three";
            const updated =
              elem.id === "three" &&
              elem.textContent === "a three b" &&
              elem.getAttribute("href") === "cool";
            stopAgain();
            return reparsed && updated;
          } finally {
            stop();
            hydro.abc = null;
          }
        });
      });

      describe("compare", () => {
        it("lifecycle hooks and text Nodes - false - length", () => {
          const renderFn1 = () => 2;
          const renderFn2 = () => 3;
          const cleanFn1 = () => 3;

          const elem1 = html`a` as Element;
          const elem2 = html`a` as Element;

          onRender(renderFn1, elem1);
          onRender(renderFn2, elem2);
          onCleanup(cleanFn1, elem1);

          return internals.compare(elem1, elem2) === false;
        });

        it("lifecycle hooks and text Nodes - false - string", () => {
          const renderFn1 = () => 2;
          const renderFn2 = () => 3;
          const cleanFn1 = () => 3;
          const cleanFn2 = () => 3;

          const elem1 = html`a` as Element;
          const elem2 = html`a` as Element;

          onRender(renderFn1, elem1);
          onRender(renderFn2, elem2);
          onCleanup(cleanFn1, elem1);
          onCleanup(cleanFn2, elem2);

          return internals.compare(elem1, elem2) === false;
        });

        it("returns false if child has different lifecycle hooks - onlyTextChildren", () => {
          const subelem1 = html`hello`;
          onRender(() => 2, subelem1);
          const elem1 = html`<p>${subelem1}</p>` as Element;

          const subelem2 = html`hello`;
          onRender(() => 3, subelem2);
          const elem2 = html`<p>${subelem2}</p>` as Element;

          return internals.compare(elem1, elem2, true) === false;
        });

        it("returns false if child has different lifecycle hooks", () => {
          const subelem1 = html`hello`;
          onRender(() => 2, subelem1);
          const elem1 = html`<p>${subelem1}</p>` as Element;

          const subelem2 = html`hello`;
          onRender(() => 3, subelem2);
          const elem2 = html`<p>${subelem2}</p>` as Element;

          return internals.compare(elem1, elem2) === false;
        });

        it("lifecycle hooks and text Nodes - true", () => {
          const renderFn1 = () => 2;
          const renderFn2 = () => 2;
          const cleanFn1 = () => 3;
          const cleanFn2 = () => 3;

          const elem1 = html`a` as Element;
          const elem2 = html`a` as Element;

          onRender(renderFn1, elem1);
          onRender(renderFn2, elem2);
          onCleanup(cleanFn1, elem1);
          onCleanup(cleanFn2, elem2);

          return internals.compare(elem1, elem2) === true;
        });

        it("same functions return true", () => {
          const fn1 = () => 2;
          const fn2 = () => 2;
          const elem1 = html`<p onclick=${fn1}></p>` as Element;
          const elem2 = html`<p onclick=${fn2}></p>` as Element;
          return internals.compare(elem1, elem2) === true;
        });

        it("the same event function returns true", () => {
          const handler = () => 2;
          const elem1 = html`<p onclick=${handler}></p>` as Element;
          const elem2 = html`<p onclick=${handler}></p>` as Element;
          return internals.compare(elem1, elem2) === true;
        });

        if (runtime === "browser") {
          it("preserves passive and abort options when refreshing a listener", () => {
            const controller = new window.AbortController();
            const calls: string[] = [];
            const makeButton = (label: string) =>
              html`<button
                onclick=${{
                  event: (event: Event) => {
                    calls.push(label);
                    event.preventDefault();
                  },
                  options: { passive: true, signal: controller.signal },
                }}
              ></button>` as HTMLButtonElement;
            const first = makeButton("old");
            const next = makeButton("new");
            const unmount = render(first, "", false);
            const unmountNext = render(next, first, false);

            try {
              const click = new window.Event("click", { cancelable: true });
              first.dispatchEvent(click);
              controller.abort();
              first.click();
              return (
                first.isConnected &&
                !click.defaultPrevented &&
                calls.join(",") === "new"
              );
            } finally {
              unmount();
              unmountNext();
            }
          });
        }

        it("same lifecycle hooks return true", () => {
          const fn1 = () => 2;
          const fn2 = () => 2;

          const elem1 = html`<p>1</p>` as Element;
          onRender(fn1, elem1);
          onCleanup(fn2, elem1);

          const elem2 = html`<p>1</p>` as Element;
          onRender(fn1, elem2);
          onCleanup(fn2, elem2);

          return internals.compare(elem1, elem2) === true;
        });

        it("different function return false", () => {
          const fn1 = () => 2;
          const fn2 = () => 3;
          const elem1 = html`<p onclick=${fn1}></p>` as Element;
          const elem2 = html`<p onclick=${fn2}></p>` as Element;
          return internals.compare(elem1, elem2) === false;
        });

        it("different lifecycle hooks return false", () => {
          const fn1 = () => 2;
          const fn2 = () => 3;

          const elem1 = html`<p>1</p>` as Element;
          onRender(fn1, elem1);
          onCleanup(fn2, elem1);

          const elem2 = html`<p>1</p>` as Element;
          onRender(fn1, elem2);
          onCleanup(fn1, elem2);

          return internals.compare(elem1, elem2) === false;
        });
      });

      describe("render", () => {
        it("does not reuse equal markup with different live bindings", () => {
          const first = reactive("same");
          const second = reactive("same");
          const host = document.createElement("div");
          host.append(document.createElement("hr"));
          document.body.append(host);
          const previous = html`<p><b>${first}</b></p>`;
          const old = render(previous, host.firstChild as Element, false);
          const stop = render(html`<p><b>${second}</b></p>`, previous, false);
          try {
            first("stale");
            second("current");
            return host.textContent === "current";
          } finally {
            stop();
            old();
            host.remove();
            unset(first);
            unset(second);
          }
        });

        it("does diffing with documentFragment", () => {
          setInsertDiffing(true);
          const elem1 = html`it`;
          const elem2 = html`<p>hello</p>
            <p>world</p>`;
          render(elem1);
          const unmount = render(elem2, elem1);
          setInsertDiffing(false);

          setTimeout(unmount);

          return (
            !document.body.textContent!.includes("hi") &&
            document.body.textContent!.includes("hello") &&
            document.body.textContent!.includes("world")
          );
        });

        it("do not reuseElements", () => {
          setReuseElements(false);
          const elem1 = html`a`;
          const elem2 = html`a`;
          render(elem1);
          const unmount = render(elem2, elem1 as Element);

          setTimeout(unmount);
          setReuseElements(true);
          return !elem1.isConnected && elem2.isConnected;
        });

        it("can render elements wrapped in reactive", async () => {
          const number = reactive(5);
          const elem = reactive(html`<p>${number}</p>`);
          const unmount = render(elem);
          try {
            const initial = getValue(elem).textContent === "5";
            await sleep(50);
            number(6);
            return initial && getValue(elem).textContent === "6";
          } finally {
            unmount();
            unset(number);
            unset(elem);
          }
        });

        it("where does not exist - no render", () => {
          const elemCount = document.body.querySelectorAll("*").length;
          const unmount = render(html`<p>what</p>`, "#doesNotExist");

          setTimeout(unmount);
          return document.body.querySelectorAll("*").length === elemCount;
        });

        it("releases a discarded candidate's bindings when the target is missing", () => {
          const elemCount = document.body.querySelectorAll("*").length;
          const value = reactive("what");
          const incoming = html`<p>${value}</p>` as Element;
          const text = incoming.firstChild as Text;
          const unmount = render(incoming, "#doesNotExist", false);
          const released = !internals.allNodeChanges.has(text);

          unmount();
          unset(value);
          return (
            released && document.body.querySelectorAll("*").length === elemCount
          );
        });

        it("preserves a detached child's bindings when render has no target", () => {
          const value = reactive("before");
          let clicks = 0;
          const child = html`<button onclick=${() => clicks++}>
            ${value}
          </button>` as HTMLButtonElement;
          const parent = document.createElement("section");
          parent.append(child);
          render(child, "#missing-child-target", false)();
          const unmount = render(parent, "", false);

          try {
            value("after");
            child.click();
            return child.textContent?.trim() === "after" && clicks === 1;
          } finally {
            unmount();
            unset(value);
          }
        });

        it("elem is DocumentFragment, no where", () => {
          const elem = html`<div id="first">1</div>
            <div id="second">2</div>`;
          const unmount = render(elem);

          setTimeout(unmount);
          return (
            $("#first")!.textContent!.includes("1") &&
            $("#second")!.textContent!.includes("2")
          );
        });

        it("elem is svg, no where", () => {
          const elem = html`<svg height="100" width="100">
            <circle
              cx="50"
              cy="50"
              r="40"
              stroke="black"
              stroke-width="3"
              fill="red"
            />
          </svg>`;
          const unmount = render(elem);

          setTimeout(unmount);
          return elem.isConnected && !!document.body.querySelector("circle");
        });

        it("elem is textNode, no where", () => {
          const elem = html`what`;
          const unmount = render(elem);

          setTimeout(unmount);
          return (
            elem.isConnected && document.body.textContent!.includes("what")
          );
        });

        it("elem is Element, no where", () => {
          const elem = html`<p id="whatWhere">what</p>`;
          const unmount = render(elem);

          setTimeout(unmount);
          return (
            elem.isConnected && $("#whatWhere")!.textContent!.includes("what")
          );
        });

        it("elem is DocumentFragment, with where", () => {
          document.body.insertAdjacentHTML(
            "beforeend",
            '<p id="hello">here</p>',
          );
          const elem = html`<div id="firstOne">1</div>
            <div id="secondOne">2</div>`;
          const unmount = render(elem, "#hello");

          setTimeout(unmount);
          return (
            $("#firstOne")!.textContent!.includes("1") &&
            $("#secondOne")!.textContent!.includes("2") &&
            !document.body.querySelector("#hello")
          );
        });

        it("elem is svg, with where", () => {
          document.body.insertAdjacentHTML(
            "beforeend",
            '<p id="hello2">here</p>',
          );
          const elem = html`<svg height="100" width="100">
            <circle
              cx="50"
              cy="50"
              r="40"
              stroke="black"
              stroke-width="3"
              fill="red"
            />
          </svg>`;
          const unmount = render(elem, "#hello2");

          setTimeout(unmount);
          return elem.isConnected && !!document.body.querySelector("circle");
        });

        it("elem is textNode, with where", () => {
          document.body.insertAdjacentHTML(
            "beforeend",
            '<p id="hello3">here</p>',
          );
          const elem = html`what`;
          const unmount = render(elem, "#hello3");

          setTimeout(unmount);
          return (
            elem.isConnected &&
            document.body.textContent!.includes("what") &&
            !document.body.querySelector("#hello3")
          );
        });

        it("elem is Element, with where", () => {
          document.body.insertAdjacentHTML(
            "beforeend",
            '<p id="hello4">here</p>',
          );
          const elem = html`<p id="testThisWhat">what</p>`;
          const unmount = render(elem, "#hello4");

          setTimeout(unmount);
          return (
            elem.isConnected &&
            $("#testThisWhat")!.textContent!.includes("what") &&
            !document.body.querySelector("#hello4")
          );
        });

        it("replace an element will replace the event", () => {
          const click1 = (e: any) => (e.currentTarget.textContent = 1);
          const click2 = (e: any) => (e.currentTarget.textContent = 2);
          let elem = html`<div id="event" onclick=${click1}>
            0
          </div>` as HTMLDivElement;

          render(elem);
          elem.click();
          const cond = elem.textContent!.includes("1");

          elem = html`<div id="event" onclick=${click2}>
            0
          </div>` as HTMLDivElement;
          const unmount = render(elem, "#event");
          elem.click();

          setTimeout(unmount);

          return cond && elem.textContent!.includes("2");
        });

        it("cleans up all event listeners on unmount, not just the first", () => {
          // Non-function/non-primitive variable (the plain object attr spread)
          // forces canCacheHTMLVariables() to false, so this goes through the
          // uncached fillDOM -> setReactivity(elem, eventFunctions) path instead
          // of the cached applyCompiledParts path.
          let clicked = 0;
          let hovered = 0;
          const elem = html`<div
            onclick=${() => clicked++}
            onmouseover=${() => hovered++}
            ${{ "data-x": "1" }}
          ></div>` as Element;
          const unmount = render(elem);

          elem.dispatchEvent(new window.Event("click"));
          elem.dispatchEvent(new window.Event("mouseover"));
          const firedBeforeUnmount = clicked === 1 && hovered === 1;

          unmount();
          elem.dispatchEvent(new window.Event("click"));
          elem.dispatchEvent(new window.Event("mouseover"));

          return firedBeforeUnmount && clicked === 1 && hovered === 1;
        });

        it("releases reactive traces when unmounting and replacing nodes", () => {
          const value = reactive("mounted");
          const elem = html`<p>${value}</p>` as HTMLParagraphElement;
          const text = elem.firstChild as Text;
          const unmount = render(elem);
          const trackedWhileMounted = internals.allNodeChanges.has(text);
          unmount();
          const releasedOnUnmount = !internals.allNodeChanges.has(text);

          setReuseElements(false);
          const replacementValue = reactive("replaced");
          const replacement = html`<p>
            ${replacementValue}
          </p>` as HTMLParagraphElement;
          const replacementText = replacement.firstChild as Text;
          render(replacement);
          const replacementUnmount = render(html`<p>next</p>`, replacement);
          const releasedOnReplace =
            !internals.allNodeChanges.has(replacementText);
          replacementUnmount();
          unset(value);
          unset(replacementValue);
          setReuseElements(true);

          return trackedWhileMounted && releasedOnUnmount && releasedOnReplace;
        });

        it("releases root and nested bindings in a detached subtree", () => {
          const value = reactive("tracked");
          let clicks = 0;
          const root = html`<section title=${value}>
            ${value}
            <div>
              <button title=${value} onclick=${() => clicks++}>${value}</button>
            </div>
            ${value}
          </section>` as Element;
          const button = root.querySelector("button")!;
          const nodes = [
            root,
            root.firstChild as Text,
            button,
            button.firstChild as Text,
            root.lastChild as Text,
          ];
          const unmount = render(root, "", false);
          const tracked = nodes.every((node) =>
            internals.allNodeChanges.has(node),
          );
          button.dispatchEvent(new window.Event("click"));
          const firedBeforeUnmount = clicks === 1;

          unmount();
          const released = nodes.every(
            (node) => !internals.allNodeChanges.has(node),
          );
          button.dispatchEvent(new window.Event("click"));
          unset(value);
          return tracked && released && firedBeforeUnmount && clicks === 1;
        });

        it("cleans up a mounted fragment after native removal", () => {
          const value = reactive("tracked");
          let clicks = 0;
          let cleanups = 0;
          const fragment = html`${value}<button onclick=${() => clicks++}>
              ${value}
            </button>` as DocumentFragment;
          const text = fragment.firstChild as Text;
          const button = fragment.lastChild as HTMLButtonElement;
          const buttonText = button.firstChild as Text;
          onCleanup(() => cleanups++, text);
          const unmount = render(fragment, "", false);
          const unmountButton = render(button, button, false);
          onCleanup(() => {
            cleanups++;
            unmountButton();
          }, button);
          const mounted = text.isConnected && button.isConnected;

          text.remove();
          button.remove();
          button.dispatchEvent(new window.Event("click"));
          const retained =
            internals.allNodeChanges.has(text) &&
            internals.allNodeChanges.has(buttonText) &&
            cleanups === 0;

          unmount();
          unmount();
          button.dispatchEvent(new window.Event("click"));
          const released =
            !internals.allNodeChanges.has(text) &&
            !internals.allNodeChanges.has(buttonText);
          unset(value);
          return (
            mounted && retained && released && clicks === 1 && cleanups === 2
          );
        });

        it("does not clean up a render that never connected", () => {
          const value = reactive("tracked");
          const text = html`${value}` as Text;
          let cleanups = 0;
          onCleanup(() => cleanups++, text);

          render(text, document.createElement("p"), false)();
          const preserved =
            !text.isConnected &&
            internals.allNodeChanges.has(text) &&
            cleanups === 0;
          render(text, "", false)();
          unset(value);
          return preserved && cleanups === 1;
        });

        it("preserves live diffed children when unmounting a former parent", () => {
          const value = reactive("tracked");
          const original = html`<main>
            <strong>${value}</strong>
          </main>` as Element;
          const reused = original.firstElementChild!;
          const text = reused.firstChild as Text;
          const unmountOriginal = render(original, "", false);
          const replacement = html`<article>
            <strong>${value}</strong>
          </article>` as Element;
          const unmountReplacement = render(replacement, original, false);

          unmountOriginal();
          const preserved =
            reused.isConnected &&
            replacement.firstElementChild === reused &&
            internals.allNodeChanges.has(text);
          unmountReplacement();
          unset(value);
          return preserved;
        });

        it("releases a reactive text root when diffing an element over it", () => {
          const value = reactive("replaced");
          const text = html`${value}` as Text;
          const unmountText = render(text, "", false);
          const tracked = internals.allNodeChanges.has(text);
          const replacement = html`<p>next</p>`;
          const unmount = render(replacement, text, false);
          const replaced = replacement.isConnected && !text.isConnected;
          const released = !internals.allNodeChanges.has(text);
          unmount();
          unmountText();
          unset(value);
          return tracked && replaced && released;
        });

        it("releases discarded reactive children of a consumed fragment", () => {
          const value = reactive("replaced");
          const fragment = html`<aside></aside>
            <p>${value}</p>` as DocumentFragment;
          const discarded = fragment.lastChild!;
          const text = discarded.firstChild as Text;
          const unmountFragment = render(fragment, "", false);
          const tracked = internals.allNodeChanges.has(text);
          const unmount = render(html`<article></article>`, fragment, false);
          const released = !internals.allNodeChanges.has(text);
          const removed = !discarded.isConnected;
          unmount();
          unmountFragment();
          unset(value);
          return tracked && removed && released;
        });

        it("releases a discarded equal render without touching the mounted element", () => {
          const value = reactive("same");
          const make = () => html`<p>${value}</p>` as Element;
          const original = make();
          const incoming = make();
          const incomingText = incoming.firstChild as Text;
          const originalText = original.firstChild as Text;
          const unmount = render(original, "", false);
          let cleanups = 0;
          const registerCleanup = (element: Element) =>
            onCleanup(() => cleanups++, element);
          registerCleanup(original);
          registerCleanup(incoming);

          render(incoming, original, false)();
          const released = !internals.allNodeChanges.has(incomingText);
          const preserved =
            original.isConnected &&
            !incoming.isConnected &&
            internals.allNodeChanges.has(originalText);
          unmount();
          unset(value);
          return released && preserved && cleanups === 2;
        });

        it("does not run render hooks for a discarded equal candidate", () => {
          const original = html`<p>equal</p>`;
          const incoming = html`<p>equal</p>`;
          const unmount = render(original, "", false);
          let rendered = 0;
          let cleaned = 0;
          const recordRender = () => rendered++;
          const recordCleanup = () => cleaned++;
          for (const node of [original, incoming]) {
            onRender(recordRender, node);
            onCleanup(recordCleanup, node);
          }

          try {
            render(incoming, original, false)();
            return original.isConnected && rendered === 0 && cleaned === 1;
          } finally {
            unmount();
          }
        });

        if (runtime === "browser") {
          it("pairs mount setup with the actual retained element", () => {
            const calls: string[] = [];
            const makeSetup = (label: string) => (node: HTMLButtonElement) => {
              if (!node.isConnected) throw new Error("Setup before commit");
              calls.push(`mount ${label}`);
              const listener = (event: Event) => {
                if (event.currentTarget === node) calls.push(`click ${label}`);
              };
              node.addEventListener("click", listener);
              return () => {
                node.removeEventListener("click", listener);
                calls.push(`dispose ${label}`);
              };
            };
            const firstSetup = makeSetup("first");
            const button = (setup: typeof firstSetup) => {
              const node = document.createElement("button");
              onMount(setup, node);
              return node;
            };
            const original = button(firstSetup);
            const unmountOriginal = render(original, "", false);
            const candidate = button(firstSetup);
            render(candidate, original, false)();
            original.click();

            const firstWrapper = document.createElement("main");
            original.before(firstWrapper);
            firstWrapper.append(original);
            const wrapper = html`<article>
              ${button(firstSetup)}
            </article>` as Element;
            const unmountWrapper = render(wrapper, firstWrapper, false);
            original.click();
            const retained = wrapper.firstElementChild === original;
            const replacement = button(makeSetup("second"));
            const unmountReplacement = render(replacement, original, false);
            replacement.click();
            replacement.remove();
            unmountReplacement();
            unmountReplacement();
            unmountWrapper();
            unmountOriginal();
            return (
              retained &&
              !candidate.isConnected &&
              calls.join(",") ===
                "mount first,click first,click first,dispose first,mount second,click second,dispose second"
            );
          });

          it("keeps the replacement target in place when a descendant is equal", () => {
            const original = html`<button>target</button>` as Element;
            const unmountOriginal = render(original, "", false);
            const wrapper = html`<article>
              <button>target</button>
            </article>` as Element;
            const inner = wrapper.firstElementChild!;
            const mounted: Element[] = [];
            const disposed: Element[] = [];
            const setup = (element: Element) => {
              mounted.push(element);
              return () => {
                disposed.push(element);
              };
            };
            onMount(setup, inner);
            const unmountWrapper = render(wrapper, original, false);
            const replaced = wrapper.isConnected && !original.isConnected;
            const incoming = html`<button>target</button>` as Element;
            onMount(setup, incoming);
            const unmountIncoming = render(incoming, wrapper, false);
            const entered =
              incoming.isConnected &&
              mounted[0] === inner &&
              mounted[1] === incoming;
            unmountIncoming();
            unmountOriginal();
            unmountWrapper();
            return (
              replaced &&
              inner !== original &&
              entered &&
              disposed.length === 2 &&
              disposed[0] === inner &&
              disposed[1] === incoming
            );
          });

          it("avoids pairwise comparisons for large changed DOM lists", () => {
            const list = (tag: string, label: string) => {
              const parent = document.createElement(tag);
              for (let index = 0; index < 96; index++) {
                const row = parent.appendChild(document.createElement("p"));
                row.appendChild(document.createElement("span")).textContent =
                  `${label} ${index}`;
              }
              return parent;
            };
            const previous = list("main", "old");
            const next = list("article", "new");
            const retained = previous.lastElementChild!;
            retained.setAttribute("data-left", "left");
            retained.setAttribute("data-right", "right");
            const matching = next.firstElementChild!;
            matching.firstElementChild!.textContent = "old 95";
            matching.setAttribute("data-right", "right");
            matching.setAttribute("data-left", "left");
            const unmount = render(previous, "", false);
            const prototype = window.Element.prototype;
            const equal = prototype.isEqualNode;
            let comparisons = 0;
            prototype.isEqualNode = function (other) {
              comparisons++;
              return equal.call(this, other);
            };
            try {
              const dispose = render(next, previous, false);
              const result =
                next.firstElementChild === retained && comparisons < 10;
              dispose();
              return result;
            } finally {
              prototype.isEqualNode = equal;
              unmount();
            }
          });

          it("reuses an indexed ancestor after a child moves out of it", () => {
            const row = (value: string) =>
              h("section", null, h("p", null, value));
            const moved = h("p", null, "move") as Element;
            const remaining = h("p", null, "stay") as Element;
            const retained = h("section", null, moved, remaining) as Element;
            const previous = h(
              "main",
              null,
              retained,
              row("stay"),
              ...Array.from({ length: 39 }, (_, index) => row(`old ${index}`)),
            );
            const next = h(
              "article",
              null,
              row("unmatched"),
              h("p", null, "move"),
              row("stay"),
              ...Array.from({ length: 39 }, (_, index) => row(`new ${index}`)),
            ) as Element;
            let calls = 0;
            retained.addEventListener("retained-parent", () => calls++);
            const unmountOld = render(previous, "", false);
            const unmount = render(next, previous, false);
            try {
              const parent = next.children[2];
              parent.dispatchEvent(new window.Event("retained-parent"));
              return (
                next.children[1] === moved &&
                parent === retained &&
                parent.firstElementChild === remaining &&
                calls === 1
              );
            } finally {
              unmount();
              unmountOld();
            }
          });

          it("does not set up or dispose a cancelled mount candidate", async () => {
            const node = document.createElement("div");
            let calls = 0;
            onMount(() => {
              calls++;
              return () => {
                calls++;
              };
            }, node);
            const unmount = render(node, "", true);
            unmount();
            await sleep(20);
            return calls === 0 && !node.isConnected;
          });
        }

        it("preserves focused and top-layer state during connected reuse", () => {
          const previous = html`<section class="before">
            <input id="reused-input" />
            <div id="reused-popup" popover="manual">Open</div>
          </section>` as Element;
          const next = html`<section class="after">
            <input id="reused-input" />
            <div id="reused-popup" popover="manual">Open</div>
          </section>` as Element;
          const field = previous.querySelector("input")!;
          const popup = previous.querySelector("div")!;
          const nativeMove =
            runtime === "browser" && typeof next.moveBefore === "function";
          const removePrevious = render(previous, "", false);
          let removeNext: (() => void) | undefined;
          try {
            if (nativeMove) {
              popup.showPopover?.();
              field.value = "typed";
              field.focus();
              field.setSelectionRange(1, 3);
            }
            setInsertDiffing(true);
            removeNext = render(next, previous, false);
            return (
              next.querySelector("input") === field &&
              next.querySelector("div") === popup &&
              (!nativeMove ||
                (document.activeElement === field &&
                  field.selectionStart === 1 &&
                  field.selectionEnd === 3 &&
                  popup.matches(":popover-open")))
            );
          } finally {
            setInsertDiffing(false);
            removeNext?.();
            removePrevious();
          }
        });

        it("replacing elements will not stop their state", async () => {
          await sleep(300);
          setInsertDiffing(true);
          const video1 = html`
            <div id="video">
              <p>Value: 0</p>
              <video width="400" controls autoplay loop muted>
                <source
                  src="https://www.w3schools.com/html/mov_bbb.mp4"
                  type="video/mp4"
                />
                <p>code coverage</p>
              </video>
            </div>
          `;
          const video2 = html`
            <div id="video">
              <p>Value: 1</p>
              <video width="400" controls autoplay loop muted>
                <source
                  src="https://www.w3schools.com/html/mov_bbb.mp4"
                  type="video/mp4"
                />
                <p>code coverage</p>
              </video>
            </div>
          `;
          // Video Test
          render(video1);

          await sleep(300);
          const time = $("video")!.currentTime;

          const unmount = render(video2, "#video");
          setInsertDiffing(false);

          await sleep(150);

          setTimeout(() => {
            unmount();
          });

          return time <= $("video")!.currentTime;
        });

        it("calls lifecyle hooks on deep elements", () => {
          let subOnRender = false;
          let subOnCleanup = false;
          let elemOnRender = false;
          let elemOnCleanup = false;

          function SubElem() {
            const subElem = html`<p></p>`;
            onRender(() => (subOnRender = true), subElem);
            onCleanup(() => (subOnCleanup = true), subElem);
            return subElem;
          }
          function Elem() {
            const elem = html`<p>${SubElem()}</p>`;
            onRender(() => (elemOnRender = true), elem);
            onCleanup(() => (elemOnCleanup = true), elem);
            return elem;
          }
          const unmount = render(Elem());
          unmount();

          return subOnRender && subOnCleanup && elemOnRender && elemOnCleanup;
        });

        it("calls the correct lifecyle hooks when replacing elements", () => {
          let subOnRender = false;
          let subOnCleanup = false;
          let elemOnRender = false;
          let elemOnCleanup = false;

          const subElem = html`<p id="replace"></p>`;
          onRender(() => (subOnRender = true), subElem);
          onCleanup(() => (subOnCleanup = true), subElem);
          render(subElem);

          const elem = html`<p id="replace"></p>`;
          onRender(() => (elemOnRender = true), elem);
          onCleanup(() => (elemOnCleanup = true), elem);
          const unmount = render(elem, "#replace");

          setTimeout(unmount);
          return subOnRender && subOnCleanup && elemOnRender && !elemOnCleanup;
        });

        it("diffs head against head", () => {
          const oldValue = document.head.outerHTML;
          const oldChildCount = document.head.childElementCount;
          setInsertDiffing(false);
          render(document.createElement("head"), document.head, false);
          const emptied = document.head.childElementCount === 0;
          render(html`${oldValue}`, document.head, false);
          return emptied && oldChildCount === document.head.childElementCount;
        });

        it("diffs body against body", () => {
          const oldValue = document.body.outerHTML;
          const oldChildCount = document.body.childElementCount;
          setInsertDiffing(false);
          render(document.createElement("body"), document.body, false);
          const emptied = document.body.childElementCount === 0;
          render(html`${oldValue}`, document.body, false);
          return emptied && oldChildCount === document.body.childElementCount;
        });

        it("diffs html against html", () => {
          const oldValue = document.documentElement.outerHTML;
          const oldChildCount = document.documentElement.childElementCount;
          setInsertDiffing(false);
          render(
            document.createElement("html"),
            document.documentElement,
            false,
          );
          const emptied = document.documentElement.childElementCount === 0;
          render(html`${oldValue}`, document.documentElement, false);
          return (
            emptied &&
            oldChildCount === document.documentElement.childElementCount
          );
        });

        it("diffs head against head - setInsertDiffing", () => {
          const oldValue = document.head.outerHTML;
          const oldChildCount = document.head.childElementCount;
          setInsertDiffing(true);
          render(document.createElement("head"), document.head, false);
          const emptied = document.head.childElementCount === 0;
          render(html`${oldValue}`, document.head, false);
          return emptied && oldChildCount === document.head.childElementCount;
        });

        it("diffs body against body - setInsertDiffing", () => {
          const oldValue = document.body.outerHTML;
          const oldChildCount = document.body.childElementCount;
          setInsertDiffing(true);
          render(document.createElement("body"), document.body, false);
          const emptied = document.body.childElementCount === 0;
          render(html`${oldValue}`, document.body, false);
          return emptied && oldChildCount === document.body.childElementCount;
        });

        it("diffs html against html - setInsertDiffing", () => {
          const oldValue = document.documentElement.outerHTML;
          const oldChildCount = document.documentElement.childElementCount;
          setInsertDiffing(true);
          render(
            document.createElement("html"),
            document.documentElement,
            false,
          );
          const emptied = document.documentElement.childElementCount === 0;
          render(html`${oldValue}`, document.documentElement, false);
          return (
            emptied &&
            oldChildCount === document.documentElement.childElementCount
          );
        });
      });

      describe("reactive", () => {
        it("primitive value", () => {
          const counter = reactive(0);
          const unmount = render(html`
            <div
              id="reactClick"
              onclick=${() => counter((prev: number) => prev + 1)}
            >
              ${counter}
            </div>
          `);
          document.getElementById("reactClick")!.click();

          setTimeout(() => {
            unmount();
            unset(counter);
          });

          return $("#reactClick")!.textContent!.includes("1");
        });

        it("reactive (object)", () => {
          const obj1 = reactive({ a: { b: 5 } });
          const obj2 = reactive({ a: { b: 5 } });

          const unmount = render(html`
            <div>
              <div
                id="reactiveObj1"
                onclick=${() =>
                  obj1((current) => {
                    current.a.b = 777;

                    return current;
                  })}
              >
                ${obj1.a.b}
              </div>
              <div
                id="reactiveObj2"
                onclick=${() =>
                  obj2((current) => {
                    current.a.b = 777;
                  })}
              >
                ${obj2.a.b}
              </div>
            </div>
          `);
          document.getElementById("reactiveObj1")!.click();
          document.getElementById("reactiveObj2")!.click();
          setTimeout(() => {
            unmount();
            unset(obj1);
            unset(obj2);
          });
          return (
            $("#reactiveObj1")!.textContent!.includes("777") &&
            $("#reactiveObj2")!.textContent!.includes("777")
          );
        });

        it("reactive (array)", () => {
          const arr1 = reactive([1, [2]]);
          const arr2 = reactive([3, [4]]);

          const unmount = render(html`
            <div
              id="reactiveArr1"
              onclick=${() =>
                arr1((current: any) => {
                  current[0] += 1;

                  return current;
                })}
            >
              ${arr1[0]}
            </div>
            <div
              id="reactiveArr2"
              onclick=${() =>
                arr1((current: any) => {
                  current[1][0] += 1;

                  return current;
                })}
            >
              ${arr1[1][0]}
            </div>
            <div
              id="reactiveArr3"
              onclick=${() =>
                arr2((current: any) => {
                  current[0] += 1;
                })}
            >
              ${arr2[0]}
            </div>
            <div
              id="reactiveArr4"
              onclick=${() =>
                arr2((current: any) => {
                  current[1][0] += 1;
                })}
            >
              ${arr2[1][0]}
            </div>
          `);
          document.getElementById("reactiveArr1")!.click();
          document.getElementById("reactiveArr2")!.click();
          document.getElementById("reactiveArr3")!.click();
          document.getElementById("reactiveArr4")!.click();

          setTimeout(() => {
            unmount();
            unset(arr1);
            unset(arr2);
          });

          return (
            $("#reactiveArr1")!.textContent!.includes("2") &&
            $("#reactiveArr2")!.textContent!.includes("3") &&
            $("#reactiveArr3")!.textContent!.includes("4") &&
            $("#reactiveArr4")!.textContent!.includes("5")
          );
        });

        it("special logic for prev functions", () => {
          const a = reactive(undefined);
          const b = reactive(44);
          b(undefined);
          hydro.c = undefined;
          hydro.d = 44;
          hydro.d = undefined;
          const e = reactive(44);
          e((_previous: any) => undefined);

          setTimeout(() => {
            unset(a);
            unset(b);
            hydro.c = null;
            hydro.d = null;
            unset(e);
          });

          return (
            getValue(a) === undefined &&
              getValue(b) === undefined &&
              hydro.c === undefined &&
              hydro.d === undefined,
            getValue(e) === 44
          );
        });

        it("releases object reactive mapping on unset", () => {
          const value = reactive({ label: "mapped" });
          const proxy = getValue(value);
          if (!isProxy(proxy)) return false;
          const wasMapped = internals.hydroToReactive.has(proxy);

          unset(value);

          return wasMapped && !internals.hydroToReactive.has(proxy);
        });

        it("shares observer methods between generated proxies", () => {
          const firstReactive = reactive({ value: 1 });
          const secondReactive = reactive({ value: 2 });
          const first = getValue(firstReactive);
          const second = getValue(secondReactive);
          const firstObserve = Object.getOwnPropertyDescriptor(
            first,
            "observe",
          )!.value;
          const secondObserve = Object.getOwnPropertyDescriptor(
            second,
            "observe",
          )!.value;
          unset(firstReactive);
          unset(secondReactive);

          return firstObserve === secondObserve;
        });
      });

      describe("watchEffect", () => {
        it("tracks and dependencies and re-runs the function (setter)", async () => {
          let watchCounter = 0;

          hydro.count1 = 0;
          hydro.count2 = 0;

          watchEffect(() => {
            hydro.count1 = 2;
            hydro.count2 = 2;
            watchCounter++;
          });

          hydro.count1 = 1;
          hydro.count2 = 1;

          setTimeout(() => {
            hydro.count1 = null;
            hydro.count2 = null;
          }, 200);

          await sleep(300);
          return watchCounter === 5;
        });

        it("tracks and dependencies and re-runs the function (getter)", () => {
          let watchCounter = 0;

          const count3 = reactive(0);
          const count4 = reactive(0);

          watchEffect(() => {
            getValue(count3);
            getValue(count4);
            watchCounter++;
          });

          count3(1);
          count4(1);

          setTimeout(() => {
            unset(count3);
            unset(count4);
          });

          return watchCounter === 3;
        });

        it("tracks and dependencies and re-runs the function (stop)", () => {
          let watchCounter = 0;

          const count5 = reactive(0);

          const stop = watchEffect(() => {
            getValue(count5);
            watchCounter++;
          });

          stop();
          count5(1);
          setTimeout(() => {
            unset(count5);
          });

          return watchCounter === 1;
        });

        it("releases observers and tolerates stopping twice", () => {
          const count = reactive(0);
          let calls = 0;
          const stop = watchEffect(() => {
            getValue(count);
            calls++;
          });

          stop();
          stop();
          count(1);
          unset(count);

          return calls === 1;
        });
      });

      describe("observe", () => {
        it("observe hydro", () => {
          let test = 0;
          hydro.test = 0;

          hydro.observe("test", () => {
            test++;
          });

          hydro.test++;

          setTimeout(() => {
            hydro.test = null;
          });

          return test === 1;
        });

        it("removes empty observer entries for a handler", () => {
          const handler = () => undefined;
          hydro.observerCleanup = 0;
          hydro.observe("observerCleanup", handler);
          hydro.unobserve("observerCleanup", handler);
          const released = !hydro.getObservers().has("observerCleanup");
          hydro.observerCleanup = null;

          return released;
        });

        it("observe reactive", () => {
          let result = 0;
          const test = reactive(0);

          observe(test, () => {
            result++;
          });

          test(1);

          setTimeout(() => {
            unobserve(test);
            unset(test);
          });

          return result === 1;
        });

        it("observe primitive - function", () => {
          let result = 0;
          const test = reactive(0);

          observe(test, () => {
            result++;
          });

          test((prev: typeof test) => ++prev);

          setTimeout(() => {
            unset(test);
          });

          return result === 1;
        });

        it("observe not working for primitive with function and no return", () => {
          let result = 0;
          const test = reactive(0);

          observe(test, () => {
            result++;
          });

          test((_previous: number) => {
            _previous = 1;
          });

          setTimeout(() => {
            unset(test);
          });

          return result === 0;
        });

        it("observe object", () => {
          let result = 0;
          const test = reactive({ value: 0 });

          observe(test, () => {
            result++;
          });

          test({ value: 1 });

          setTimeout(() => {
            unset(test);
          });

          return result === 1;
        });
        it("observe object (return another) function", () => {
          let result = 0;
          const test = reactive({ value: 0 });

          observe(test, () => {
            result++;
          });

          test(() => {
            return { value: 1 };
          });

          setTimeout(() => {
            unset(test);
          });

          return result === 1;
        });
        it("observe object (modified arg)", () => {
          let result = 0;
          const test = reactive({ value: 0 });

          observe(test.value, () => {
            result++;
          });

          test((prev: typeof test) => {
            prev.value++;
            return prev;
          });

          setTimeout(() => {
            unset(test);
          });

          return result === 1;
        });

        it("observe object and modify arg plus no return", () => {
          let result = 0;
          const test = reactive({ value: 0 });

          observe(test.value, () => {
            result++;
          });

          test((prev: typeof test) => {
            prev.value++;
          });

          setTimeout(() => {
            unset(test);
          });

          return result === 1;
        });

        it("observe object and modify arg plus no return - new syntax", () => {
          let result = 0;
          const test = reactive({ value: 0 });

          observe(test.value, () => {
            result++;
          });

          test.value.setter(5);

          setTimeout(() => {
            unset(test);
          });

          return result === 1;
        });
      });

      describe("getValue", () => {
        it("primitive value", () => {
          const x = reactive(4);
          setTimeout(unset, 0, x);
          return getValue(x) === 4;
        });

        it("object", () => {
          const obj = { test: 4 };
          const x = reactive(obj);
          setTimeout(unset, 0, x);
          return getValue(x).test === obj.test;
        });

        it("array", () => {
          const arr = [4];
          const x = reactive(arr);
          setTimeout(unset, 0, x);
          return getValue(x)[0] === arr[0];
        });
      });

      describe("unobserve", () => {
        it("removes a nested signal's observers but not its properties'", () => {
          const abc = reactive({ a: { b: 4 } });
          const seen: string[] = [];
          observe(abc.a, () => seen.push("a"));
          observe(abc.a.b, (value: number) => seen.push(`b${value}`));
          try {
            unobserve(abc.a);
            abc.a.b(5);
            abc.a({ b: 6 });
            return seen.join() === "b5,b6";
          } finally {
            unset(abc);
          }
        });
      });

      describe("unset", () => {
        it("works chained", () => {
          const abc = reactive({ a: { b: 4 } });
          unset(abc.a);
          setTimeout(unset, 0, abc);
          return !getValue(abc).a;
        });
      });

      describe("ternary", () => {
        it("switches a live node to empty text and releases the reopened branch", () => {
          const open = reactive(true);
          const label = reactive("before");
          const branch = ternary(
            open,
            () => html`<b title=${label}>${label}</b>`,
            "",
          );
          const root = html<HTMLDivElement>`<div>${branch}</div>`;
          const unmount = render(root, "", false);
          try {
            const first = root.querySelector("b")!;
            open(false);
            if (root.innerHTML !== "" || first.isConnected) return false;
            open(true);
            const second = root.querySelector("b")!;
            label("after");
            if (
              first === second ||
              first.title !== "before" ||
              second.title !== "after" ||
              second.textContent !== "after"
            )
              return false;

            unmount();
            document.body.append(root);
            open(false);
            label("detached");
            return (
              root.firstElementChild === second &&
              second.title === "after" &&
              second.textContent === "after"
            );
          } finally {
            root.remove();
            unmount();
            unset(branch);
            unset(open);
            unset(label);
          }
        });

        it("keeps text live after a node and disconnects it on unmount", () => {
          const slot = reactive<Element | string | undefined>(
            document.createElement("b"),
          );
          const root = html<HTMLDivElement>`<div>${slot}</div>`;
          const unmount = render(root, "", false);
          try {
            slot("none");
            if (root.innerHTML !== "none") return false;
            slot(document.createElement("i"));
            slot(undefined);
            if (root.firstElementChild || root.textContent) return false;
            slot("again");
            const text = root.lastChild as Text;
            if (text.data !== "again") return false;
            unmount();
            return !internals.allNodeChanges.has(text);
          } finally {
            unmount();
            unset(slot);
          }
        });

        it("condition as function", () => {
          const isTrue = reactive(true);

          let wasSetTrue = false;
          ternary(
            () => getValue(isTrue),
            () => (wasSetTrue = false),
            () => (wasSetTrue = true),
            isTrue,
          );

          isTrue(false);

          setTimeout(unset, 0, isTrue);

          return wasSetTrue;
        });

        it("stops observing its condition once the output is unset", () => {
          const condition = reactive(true);
          const value = ternary(condition, "yes", "no");
          unset(value);
          condition(false);
          const stayedUnset = getValue(value) === undefined;
          unset(value);
          unset(condition);
          return stayedUnset;
        });

        it("re-renders component", () => {
          const isToggleOn = reactive(false);
          const handleClick = () => isToggleOn((prev: Boolean) => !prev);

          const unmount = render(html`
            <button id="reRender" onclick=${handleClick}>
              ${ternary(isToggleOn, "ON", "OFF")}
            </button>
          `);

          document.getElementById("reRender")!.click();

          setTimeout(() => {
            unmount();
            unset(isToggleOn);
          });

          return $("#reRender")!.textContent!.includes("ON");
        });

        it("re-renders component - function", () => {
          const isToggleOn = reactive(false);
          const handleClick = () => isToggleOn((prev: Boolean) => !prev);

          const unmount = render(html`
            <button id="reRenderF" onclick=${handleClick}>
              ${ternary(
                isToggleOn,
                () => "ON",
                () => "OFF",
              )}
            </button>
          `);

          document.getElementById("reRenderF")!.click();

          setTimeout(() => {
            unmount();
            unset(isToggleOn);
          });

          return $("#reRenderF")!.textContent!.includes("ON");
        });
      });

      describe("onRender", () => {
        it("works with DocumentFragment", () => {
          const elem = html`<p>1</p>
            <p>2</p>`;
          let count = 0;
          onRender(() => count++, elem, 1);
          const unmount = render(elem);

          setTimeout(unmount);
          return count === 1;
        });

        it("onRender", () => {
          let count = 0;
          const x = reactive(4);
          const elem = html` <p id="x">${x}</p> `;

          onRender(() => {
            count++;
          }, elem);

          const unmount = render(elem);

          setTimeout(() => {
            unset(x);
            unmount();
          });

          return count === 1;
        });

        if (runtime === "browser") {
          it("continues synchronous render hooks after a node removes itself", () => {
            const elem = html`<div><i></i><b></b></div>` as Element;
            const first = elem.firstElementChild!;
            let rendered = 0;
            onRender(() => first.remove(), first);
            onRender(() => rendered++, elem.lastElementChild!);

            render(elem, "", false)();

            return first.parentNode === null && rendered === 1;
          });
        }

        it("runs every lifecycle callback registered on a node", () => {
          const elem = html`<p>lifecycle</p>`;
          let rendered = 0;
          let cleaned = 0;
          onRender(() => rendered++, elem);
          onRender(() => rendered++, elem);
          onCleanup(() => cleaned++, elem);
          onCleanup(() => cleaned++, elem);

          render(elem)();

          return rendered === 2 && cleaned === 2;
        });
      });

      describe("onCleanup", () => {
        it("onCleanup", () => {
          let count = 0;
          const x = reactive(4);
          const elem = html` <p id="x">${x}</p> `;

          onCleanup(() => {
            count++;
            unset(x);
          }, elem);

          const unmount = render(elem);
          unmount();

          return count === 1;
        });
      });

      describe("generateProxy", () => {
        it("add observer to observers", () => {
          hydro.x = 7;
          let firstObserver = false;
          let secondObserver = false;
          hydro.observe("x", () => {
            firstObserver = true;
          });
          hydro.observe("x", () => {
            secondObserver = true;
          });

          hydro.x = 777;

          setTimeout(() => {
            hydro.x = null;
          });

          return firstObserver && secondObserver;
        });

        it("handles swapping data correctly", () => {
          hydro.data = [{ name: "Sebastian" }, { name: "Peter" }];

          const unmount = render(
            html`<div>
              ${hydro.data.map(
                (_: unknown, i: number) =>
                  html`<p id="data-${i}">Name: {{data[${i}].name}}</p>`,
              )}
            </div>`,
          );

          [hydro.data[0], hydro.data[1]] = [hydro.data[1], hydro.data[0]];

          setTimeout(() => {
            unmount();
            hydro.data = null;
          });

          return (
            $("#data-0")!.textContent!.includes("Peter") &&
            $("#data-1")!.textContent!.includes("Sebastian")
          );
        });

        it("handles rejecting promise as expected", async () => {
          hydro.prom = Promise.reject("This is a Test for a rejected Promise");
          await sleep(1);
          return hydro.prom === void 0;
        });

        it("intern properties", () => {
          hydro.obj = {};

          const isProxy = hydro.obj.isProxy === true;
          const asyncUpdate = hydro.obj.asyncUpdate === false;
          hydro.obj.asyncUpdate = true;
          const asyncWritable = hydro.obj.asyncUpdate === true;

          setTimeout(() => {
            hydro.obj = null;
          });

          return isProxy && asyncUpdate && asyncWritable;
        });

        it("will not set falsy boolean attributes", () => {
          const checked = reactive(0);
          const elem = html`<input checked=${checked} />` as Element;
          const unmount = render(elem);

          let cond = elem.hasAttribute("checked") === false;
          checked(1);
          cond = cond && elem.hasAttribute("checked");
          checked(false);
          cond = cond && elem.hasAttribute("checked") === false;

          setTimeout(() => {
            unset(checked);
            unmount();
          });

          return cond;
        });

        it("will not set falsy boolean attributes on obj", () => {
          const checked = reactive({ disabled: "" });
          const attr = reactive({ id: "boolAttr" });
          const elem = html`<input ${checked} ${attr} />` as Element;
          const unmount = render(elem);

          setTimeout(() => {
            unset(checked);
            unset(attr);
            unmount();
          });

          return !elem.hasAttribute("checked");
        });

        it("writes enumerated draggable and spellcheck values as text", () => {
          const draggable = reactive(true);
          const elem = html`<div
            draggable=${draggable}
            spellcheck=${false}
          ></div>` as Element;
          const unmount = render(elem);
          const fromH = h("p", {
            draggable: false,
            spellcheck: "true",
          }) as Element;

          let cond =
            elem.getAttribute("draggable") === "true" &&
            elem.getAttribute("spellcheck") === "false" &&
            fromH.getAttribute("draggable") === "false" &&
            fromH.getAttribute("spellcheck") === "true";
          draggable(false);
          cond = cond && elem.getAttribute("draggable") === "false";
          draggable(true);
          cond = cond && elem.getAttribute("draggable") === "true";

          setTimeout(() => {
            unset(draggable);
            unmount();
          });

          return cond;
        });

        it("keeps hidden until-found apart from boolean hidden", () => {
          const hidden = reactive<string | boolean>("until-found");
          const elem = html`<p hidden=${hidden}>x</p>` as Element;
          const unmount = render(elem);

          let cond = elem.getAttribute("hidden") === "until-found";
          hidden(false);
          cond = cond && !elem.hasAttribute("hidden");
          hidden("until-found");
          cond = cond && elem.getAttribute("hidden") === "until-found";
          hidden(true);
          cond = cond && elem.getAttribute("hidden") === "";
          hidden("until-found");
          cond = cond && elem.getAttribute("hidden") === "until-found";

          setTimeout(() => {
            unset(hidden);
            unmount();
          });

          return cond;
        });

        it("updateDOM does not remove focus", () => {
          const count = reactive(0);
          const increment = () => count(1);

          const elem = html`
            <div>
              <span>${count}</span>
              <button type="button" id="thisB" onclick=${increment}>
                Increment
              </button>
            </div>
          `;

          const unmount = render(elem);
          // needed for automation
          const button = document.getElementById("thisB")!;
          button.focus();
          button.click();

          onCleanup(unset, elem, count);

          setTimeout(unmount);

          return document.activeElement === $("#thisB");
        });

        it("using reactive variables in one variable - variable will be updated too", () => {
          const dynamicOne = reactive("classA");
          const dynamicTwo = reactive("classB");
          const classes = reactive(`${dynamicOne} ${dynamicTwo}`);
          const unmount = render(html`
            <div id="classes" class=${classes}>test</div>
          `);

          let cond =
            $("#classes")!.classList.contains(getValue(dynamicOne)) &&
            $("#classes")!.classList.contains(getValue(dynamicTwo));

          dynamicOne("foo");
          dynamicTwo("bar");

          cond =
            cond &&
            !$("#classes")!.classList.contains("classA") &&
            !$("#classes")!.classList.contains("classA") &&
            $("#classes")!.classList.contains(getValue(dynamicOne)) &&
            $("#classes")!.classList.contains(getValue(dynamicTwo));

          classes("peter pan");

          cond =
            cond &&
            !$("#classes")!.classList.contains(getValue(dynamicOne)) &&
            !$("#classes")!.classList.contains(getValue(dynamicTwo)) &&
            $("#classes")!.classList.contains("peter") &&
            $("#classes")!.classList.contains("pan");

          setTimeout(() => {
            unmount();
            unset(classes);
            unset(dynamicOne);
            unset(dynamicTwo);
          });

          return cond;
        });

        it("swap operation (hydro)", () => {
          hydro.array = ["x", "y"];
          [hydro.array[0], hydro.array[1]] = [hydro.array[1], hydro.array[0]];

          setTimeout(() => {
            hydro.array = null;
          });

          return hydro.array[0] === "y";
        });

        it("swap operation (reactive)", () => {
          const array = reactive(["x", "y"]);

          array((arr: typeof array) => {
            [arr[0], arr[1]] = [arr[1], arr[0]];
          });

          setTimeout(unset, 0, array);

          return getValue(array)[0] === "y";
        });

        it("promise handling", async () => {
          const promise = reactive(
            new Promise((resolve) => setTimeout(() => resolve(777), 200)),
          );

          const unmount = render(
            html`<p id="async">
              ${ternary(
                promise,
                () => html`<h2>${promise}</h2>`,
                () => html`<h2>Loading...</h2>`,
              )}
            </p>`,
          );

          await sleep(201);

          const condition = $("#async")!.textContent!.includes("777");
          unmount();
          unset(promise);
          return condition;
        });
      });

      describe("view", () => {
        it("fills empty roots in place without blurring a focused root", () => {
          const host = document.createElement("div");
          const roots = [
            document.createElement("ul"),
            document.createElement("ul"),
          ];
          const order = [
            document.createElement("p"),
            ...roots,
            document.createElement("p"),
          ];
          roots[1].tabIndex = 0;
          host.append(...order);
          const unmount = render(host, "", false);
          const lists = [reactive(["a", "b"]), reactive(["c", "d"])];
          try {
            roots[1].focus();
            roots.forEach((root, index) =>
              view(root, lists[index], (item) => html`<li>${item}</li>`, {
                key: (item) => item,
              }),
            );
            return (
              roots[0].textContent === "ab" &&
              roots[1].textContent === "cd" &&
              Array.from(host.children).every(
                (child, index) => child === order[index],
              ) &&
              document.activeElement === roots[1]
            );
          } finally {
            unmount();
            lists.forEach((list) => unset(list));
          }
        });

        it("accepts a view root inside a shadow tree", () => {
          const host = document.createElement("div");
          const shadow = host.attachShadow({ mode: "open" });
          const oldRoot = document.createElement("ul");
          shadow.append(oldRoot);
          const unmountHost = render(host, "", false);
          const root = document.createElement("ul");
          root.setAttribute("data-view", "");
          const unmount = render(root, oldRoot, false);
          const list = reactive(["one"]);
          try {
            view(root, list, (item) => html`<li>${item}</li>`, {
              key: (item) => item,
            });
            list(["one", "two"]);
            if (root.textContent !== "onetwo") return false;
            unmount();
            return !root.isConnected && getValue(list).length === 2;
          } finally {
            unmount();
            unmountHost();
            unset(list);
          }
        });

        it("filters a keyed view through a computed array", () => {
          const items = reactive([{ id: 1 }, { id: 2 }, { id: 3 }]);
          const least = reactive(1);
          const visible = computed(() =>
            getValue(items).filter((item) => item.id >= getValue(least)),
          );
          const list = html<HTMLUListElement>`<ul></ul>`;
          view(list, visible, (item) => h("li", null, item.id), {
            key: (item) => item.id,
          });
          const unmount = render(list, "", false);
          try {
            const kept = list.children[1];
            least(2);
            return list.textContent === "23" && list.children[0] === kept;
          } finally {
            unmount();
            visible.dispose();
            unset(items);
            unset(least);
          }
        });

        it("starts a detached keyed view when its root is rendered", () => {
          const root = document.createElement("ul");
          const text = () => root.textContent;
          const list = reactive(["first"]);
          let rendered = 0;
          let unmount: (() => void) | undefined;
          try {
            view(
              root,
              list,
              (item) => {
                rendered++;
                return html`<li>${item}</li>`;
              },
              { key: (item) => item },
            );
            list(["second"]);
            if (rendered || root.childElementCount) return false;
            unmount = render(root, "", false);
            if (text() !== "second") return false;
            list(["third", "second"]);
            if (text() !== "thirdsecond") return false;
            unmount();
            list(["fourth"]);
            return Number(rendered) === 2 && text() === "thirdsecond";
          } finally {
            unmount?.();
            unset(list);
          }
        });

        it("reconciles an update issued while the keyed view is first rendered", () => {
          const root = html`<ul id="keyed-view-reentrant"></ul>` as Element;
          const unmount = render(root, "", false);
          const list = reactive(["first"]);
          try {
            view(
              "#keyed-view-reentrant",
              list,
              (item) => {
                if (item === "first") list(["second"]);
                return html`<li>${item}</li>`;
              },
              { key: (item) => item },
            );
            return root.children.length === 1 && root.textContent === "second";
          } finally {
            unmount();
            unset(list);
          }
        });

        it("clears keyed rows on a reentrant undefined write and accepts new rows", () => {
          const root = document.createElement("ul");
          const unmount = render(root, "", false);
          const list = reactive(["first"]);
          let cleaned = 0;
          try {
            view(
              root,
              list,
              (item) => {
                const row = html`<li>${item}</li>`;
                onCleanup(() => cleaned++, row);
                if (item === "first") list(undefined);
                return row;
              },
              { key: (item) => item },
            );
            if (root.hasChildNodes() || cleaned !== 1) return false;
            list(["second"]);
            return root.textContent === "second";
          } finally {
            unmount();
            unset(list);
          }
        });

        if (runtime === "browser") {
          it("disposes natively detached keyed rows on replacement or unmount", () => {
            const root = document.createElement("ul");
            const unmount = render(root, "", false);
            const list = reactive([1]);
            const release: Array<() => void> = [];
            let disposed = 0;
            let calls = 0;
            try {
              view(
                root,
                list,
                (item) => {
                  const row = h("li", null, item) as Element;
                  onMount((element) => {
                    const listener = () =>
                      (calls += Number(element.textContent));
                    const stop = () =>
                      window.removeEventListener(
                        "keyed-row-disposal",
                        listener,
                      );
                    window.addEventListener("keyed-row-disposal", listener);
                    release.push(stop);
                    return () => {
                      disposed++;
                      stop();
                    };
                  }, row);
                  return row;
                },
                { key: (item) => item },
              );
              const first = root.firstElementChild!;
              first.remove();
              list([1]);
              const replaced =
                root.childElementCount === 1 &&
                root.firstElementChild !== first;
              const afterReplacement = disposed;
              root.firstElementChild?.remove();
              unmount();
              window.dispatchEvent(new window.Event("keyed-row-disposal"));
              return (
                replaced && afterReplacement === 1 && disposed === 2 && !calls
              );
            } finally {
              unmount();
              unset(list);
              for (const stop of release) stop();
            }
          });

          it("does not render new keyed rows after deferred root cleanup", async () => {
            const root = html`<ul id="keyed-view-scheduled"></ul>` as Element;
            const unmount = render(root, "", false);
            const list = reactive(["first"]);
            let rendered = 0;
            setGlobalSchedule(true);
            try {
              view(
                "#keyed-view-scheduled",
                list,
                (item) => {
                  rendered++;
                  return html`<li>${item}</li>`;
                },
                { key: (item) => item },
              );
              unmount();
              list(["second"]);
              await sleep(20);
              list(["third"]);
              return rendered === 1 && root.textContent === "first";
            } finally {
              setGlobalSchedule(false);
              unmount();
              unset(list);
            }
          });

          it("moves one keyed row and retains the other elements and setups", () => {
            const root = html`<ul id="keyed-view-rows"></ul>` as Element;
            const unmount = render(root, "", false);
            const list = reactive([
              { id: 1, title: "one" },
              { id: 2, title: "two" },
              { id: 3, title: "three" },
              { id: 4, title: "four" },
            ]);
            const records = getValue(list).slice();
            let mounts = 0;
            let cleanups = 0;
            const observer = new window.MutationObserver(() => {});
            try {
              view(
                "#keyed-view-rows",
                list,
                (item) => {
                  const row = h("li", null, item.title) as Element;
                  onMount(() => {
                    mounts++;
                    return () => {
                      cleanups++;
                    };
                  }, row);
                  return row;
                },
                { key: (item) => item.id },
              );
              const original = Array.from(root.children);
              observer.observe(root, { childList: true });
              list([records[3], records[0], records[1], records[2]]);
              const insertions = observer
                .takeRecords()
                .reduce((count, record) => count + record.addedNodes.length, 0);
              const moved = original.every(
                (node, index) => root.children[(index + 1) % 4] === node,
              );
              const preserved = mounts === 4 && cleanups === 0;
              list([records[3], { id: 1, title: "updated" }, records[2]]);
              const updated =
                root.children[0] === original[3] &&
                root.children[1].textContent === "updated" &&
                root.children[2] === original[2] &&
                cleanups === 2;
              unmount();
              list([records[1]]);
              return (
                insertions === 1 &&
                moved &&
                preserved &&
                updated &&
                mounts === 5 &&
                cleanups === 5 &&
                root.children.length === 3
              );
            } finally {
              observer.disconnect();
              unmount();
              unset(list);
            }
          });
        }

        it("handles unset data while mounted", () => {
          setReuseElements(false);
          const data = reactive([{ id: 1 }]);
          const list = html`<ul id="viewUnset"></ul>` as HTMLUListElement;
          const unmount = render(list);

          view("#viewUnset", data, (_item, i) => html`<li>${data[i].id}</li>`);
          unset(data);

          const condition = list.childElementCount === 0;
          unmount();
          setReuseElements(true);
          return condition;
        });

        it("rejects a missing view root before rendering rows", () => {
          const data = reactive([{}]);
          let threw = false;

          try {
            view("#view-root-missing", data, () => html`<li>ignored</li>`);
          } catch {
            threw = true;
          }

          let clicked = 0;
          const button = html`<button onclick=${() => clicked++}>
            click
          </button>` as HTMLButtonElement;
          const unmount = render(button, "", false);
          button.click();
          unmount();
          unset(data);

          return threw && clicked === 1;
        });

        it("keeps nested view event wiring isolated", () => {
          let outerClicks = 0;
          let innerClicks = 0;
          const outerData = reactive([{}]);
          const innerData = reactive([{}]);
          const outerList = html`<ul
            id="nested-view-outer"
          ></ul>` as HTMLUListElement;
          const innerList = html`<ul
            id="nested-view-inner"
          ></ul>` as HTMLUListElement;
          const unmountOuterList = render(outerList, "", false);
          const unmountInnerList = render(innerList, "", false);

          view("#nested-view-outer", outerData, () => {
            const outerButton = html`
              <button onclick=${() => outerClicks++}>outer</button>
            `;
            view(
              "#nested-view-inner",
              innerData,
              () => html`<button onclick=${() => innerClicks++}>inner</button>`,
            );
            return outerButton;
          });

          outerList.querySelector("button")?.click();
          innerList.querySelector("button")?.click();
          unmountOuterList();
          unmountInnerList();
          unset(outerData);
          unset(innerData);

          return outerClicks === 1 && innerClicks === 1;
        });

        it("runs row cleanup after resetting view data", async () => {
          let cleaned = 0;
          const data = reactive([{ id: 1 }]);
          const list = html`<ul
            id="viewResetCleanup"
          ></ul>` as HTMLUListElement;
          const unmount = render(list);

          view("#viewResetCleanup", data, (_item, index) => {
            const row = html`<li>${data[index].id}</li>`;
            onCleanup(() => cleaned++, row);
            return row;
          });
          data([]);
          await sleep(10);

          const condition = cleaned === 1 && list.childElementCount === 0;
          unmount();
          unset(data);
          return condition;
        });

        it("sets reactivity and events for appended rows", () => {
          setReuseElements(false);
          let clicked = 0;
          const data = reactive([{ id: 1 }]);
          const list = html`<ul id="viewAppend"></ul>` as HTMLUListElement;
          const unmount = render(list);

          view(
            "#viewAppend",
            data,
            (_item, i) =>
              html`<li onclick=${() => clicked++}>${data[i].id}</li>`,
          );

          data((curr: typeof data) => [...curr, { id: 2 }]);
          (list.lastElementChild as HTMLLIElement).click();
          data[1].setter((curr: (typeof data)[number]) => {
            curr.id = 3;
          });

          const condition = clicked === 1 && list.textContent!.includes("3");
          setTimeout(() => {
            unset(data);
            unmount();
            setReuseElements(true);
          });

          return condition;
        });

        it("prewires JSX-shaped view rows without a root scan", () => {
          let selected = -1;
          const data = reactive([{ id: 1, label: "first" }]);
          const list = html`<ul id="viewHPrewire"></ul>` as HTMLUListElement;
          const unmount = render(list);

          view("#viewHPrewire", data, (item, index) =>
            h(
              "li",
              { class: data[index].id, bind: data[index] },
              h(
                "a",
                { onclick: () => (selected = item.id) },
                data[index].label,
              ),
            ),
          );
          (list.querySelector("a") as HTMLAnchorElement).click();
          data[0].setter((row: (typeof data)[number]) => {
            row.id = 2;
            row.label = "second";
          });

          const condition =
            selected === 1 &&
            list.firstElementChild?.className === "2" &&
            list.textContent === "second";
          unmount();
          unset(data);
          return condition;
        });

        it("skips root scanning for cache-wired view-html rows", () => {
          let clicked = 0;
          const data = reactive([{ id: 1 }]);
          const list = html`<ul id="viewCachedRows"></ul>` as HTMLUListElement;
          const unmount = render(list);

          view(
            "#viewCachedRows",
            data,
            (_item, index) =>
              html`<li onclick=${() => clicked++}>${data[index].id}</li>`,
          );
          (list.firstElementChild as HTMLLIElement).click();
          data[0].setter((row: (typeof data)[number]) => {
            row.id = 2;
          });

          const condition =
            clicked === 1 && list.firstElementChild?.textContent === "2";
          unmount();
          unset(data);
          return condition;
        });

        it("creates a view that will handle add, delete and swap", async () => {
          let condition: boolean;
          let triggeredEvent = false;

          const data = reactive([
            { id: 4, label: "Red Onions" },
            { id: 5, label: "Green Socks" },
          ]);
          const list = html`<ul id="view"></ul>` as HTMLUListElement;
          const unmount = render(list);
          view(
            "#view",
            data,
            (item, i) =>
              html`<li
                onclick="${() => {
                  triggeredEvent = true;
                }}"
              >
                Reactive: ${data[i].id}, Non-reactive: ${item.label}
              </li>`,
          );

          await sleep(300);

          (list.firstElementChild as HTMLLinkElement).click();

          condition =
            list.textContent!.includes("Red Onions") &&
            list.textContent!.includes("Green Socks");

          data[0].setter((curr: (typeof data)[number]) => {
            curr.id = 6;
            curr.label = "Orange Hat";
          });

          condition =
            condition &&
            !list.textContent!.includes("Orange Hat") &&
            list.textContent!.includes("6");

          data((curr: typeof data) => {
            [curr[0], curr[1]] = [curr[1], curr[0]];
          });

          condition = condition && getValue(data)[0].id === 5;

          setTimeout(() => {
            unset(data);
            unmount();
          }, 300);

          return triggeredEvent && condition;
        });

        it("creates a view that will handle add, delete and swap with (keyed)", async () => {
          setReuseElements(false);
          let condition: boolean;
          let triggeredEvent = false;

          const data = reactive([
            { id: 4, label: "Red Onions" },
            { id: 5, label: "Green Socks" },
          ]);
          const list = html`<ul id="keyed"></ul>` as HTMLUListElement;
          const unmount = render(list);
          view(
            "#keyed",
            data,
            (item, i) =>
              html`<li
                onclick="${() => {
                  triggeredEvent = true;
                }}"
              >
                Reactive: ${data[i].id}, Non-reactive: ${item.label}
              </li>`,
          );

          await sleep(300);

          (list.firstElementChild as HTMLLIElement).click();

          condition =
            list.textContent!.includes("Red Onions") &&
            list.textContent!.includes("Green Socks");

          data[0].setter((curr: (typeof data)[number]) => {
            curr.id = 6;
            curr.label = "Orange Hat";
          });

          condition =
            condition &&
            !list.textContent!.includes("Orange Hat") &&
            list.textContent!.includes("6");

          data((curr: typeof data) => {
            [curr[0], curr[1]] = [curr[1], curr[0]];
          });

          condition = condition && getValue(data)[0].id === 5;

          setTimeout(() => {
            unset(data);
            unmount();
          }, 300);

          setReuseElements(true);

          return triggeredEvent && condition;
        });
      });
    });

    describe("legacy coverage", () => {
      it("parses table rows and sections without wrappers", () => {
        let clicked = false;
        const row = html`<tr id="row" data-row="1">
          <td>1</td>
          <td><a onclick=${() => (clicked = true)}>select</a></td>
        </tr>` as HTMLTableRowElement;
        const cell = html`<td data-cell="first">
          cell
        </td>` as HTMLTableCellElement;
        const section = html`<thead>
          <tr>
            <th>heading</th>
          </tr>
        </thead>` as HTMLTableSectionElement;
        document.body.append(row);
        row.querySelector("a")!.click();
        row.remove();

        return (
          row.localName === "tr" &&
          row.id === "row" &&
          row.dataset.row === "1" &&
          cell.localName === "td" &&
          cell.dataset.cell === "first" &&
          section.localName === "thead" &&
          section.querySelector("th")!.textContent === "heading" &&
          clicked
        );
      });

      it("purges detached reactive nodes during updates", () => {
        const value = reactive("before");
        const elem = html`<p>${value}</p>` as HTMLParagraphElement;
        const text = elem.firstChild as Text;
        const unmount = render(elem, "", false);

        elem.remove();
        setIgnoreIsConnected(false);
        value("after");
        const purged = !internals.allNodeChanges.has(text);

        setIgnoreIsConnected(true);
        setIgnoreIsConnected(false);
        unmount();
        unset(value);
        return purged;
      });

      it("covers reactive values rendered into multiple nodes", () => {
        const value = reactive("one");
        const first = html`<p>${value}</p>`;
        const second = html`<span>${value}</span>`;
        const unmountFirst = render(first, "", false);
        const unmountSecond = render(second, "", false);

        value("two");
        const condition =
          first.textContent === "two" && second.textContent === "two";
        unmountFirst();
        unmountSecond();
        unset(value);
        return condition;
      });

      it("keeps adopted nested bindings live through promotion and cleanup", () => {
        const owner = reactive({ label: "one", detail: "original" });
        const first = html`<p>${owner.label}</p>`;
        const second = html`<span>${owner.label}</span>`;
        const unmountFirst = render(first, "", false);
        const unmountSecond = render(second, "", false);

        owner({ label: "two", detail: "adopted" });
        const adopted =
          first.textContent === "two" && second.textContent === "two";
        const detail = html`<strong>${owner.detail}</strong>`;
        const unmountDetail = render(detail, "", false);
        try {
          owner({ label: "three", detail: "promoted" });
          const promoted =
            first.textContent === "three" &&
            second.textContent === "three" &&
            detail.textContent === "promoted";

          unmountFirst();
          owner((current) => {
            current.label = "remaining";
          });
          const oneNodeRemoved =
            first.textContent === "three" && second.textContent === "remaining";

          unmountSecond();
          owner((current) => {
            current.label = "detached";
            current.detail = "live";
          });
          return (
            adopted &&
            promoted &&
            oneNodeRemoved &&
            second.textContent === "remaining" &&
            !internals.allNodeChanges.has(second.firstChild as Text) &&
            detail.textContent === "live"
          );
        } finally {
          unmountFirst();
          unmountSecond();
          unmountDetail();
          unset(owner);
        }
      });

      it("replaces reactive text with an element and fragment", () => {
        const value = reactive("text");
        const elem = html`<div>${value}</div>` as HTMLDivElement;
        const unmount = render(elem, "", false);
        const node = html`<span>node</span>`;
        value(node);
        const nodeCondition = elem.querySelector("span") === node;
        const fragment = html`<i>one</i><b>two</b>`;
        value(fragment);
        const fragmentCondition =
          elem.querySelector("i")?.textContent === "one" &&
          elem.querySelector("b")?.textContent === "two";
        unmount();
        unset(value);
        return nodeCondition && fragmentCondition;
      });

      it("removes an item when nested reactive value is unset", () => {
        const list = reactive([{ id: 1 }, { id: 2 }]);
        unset(list[0]);
        const condition =
          getValue(list).length === 1 && getValue(list)[0].id === 2;
        unset(list);
        return condition;
      });

      it("covers uncached parser and cache fallbacks", () => {
        const child = html`<em>child</em>`;
        const fragment = html`<p>${child}</p>
          <span>second</span>`;
        const fragmentElementCount = Array.from(fragment.childNodes).filter(
          (node) => node.nodeType === window.Node.ELEMENT_NODE,
        ).length;
        const unmount = render(fragment, "", false);
        const empty = html`${new Date()}`;
        const parsed = html`<div>${"<span>parsed</span>"}</div>`;
        const nestedReactive = reactive(1);
        const nestedProps = { values: [nestedReactive] };
        html`<p ${nestedProps}></p>`;
        const condition =
          fragmentElementCount === 2 &&
          empty.nodeType === 3 &&
          (parsed as Element).querySelector("span")?.textContent === "parsed";
        unmount();
        unset(nestedReactive);
        return condition;
      });

      it("restores nested document tags before inserting uncached nodes", () => {
        const inserted = document.createTextNode("inserted");
        const root = html`<section>
          <div>
            <body data-restored="yes">
              ${inserted}
            </body>
          </div>
        </section>` as Element;
        const body = root.querySelector("div")?.firstElementChild;
        return (
          body?.localName === "body" &&
          body.getAttribute("data-restored") === "yes" &&
          inserted.parentNode === body
        );
      });

      it("covers repeated compiled markers and object text wiring", () => {
        const repeated = html`<p>${"__hydro1__"}${"x"}</p>`;
        const objectValue = reactive({ value: 1 });
        const objectText = html`<p>${objectValue}</p>`;
        const sameKey = reactive("a");
        const sameKeyElem = html`<p
          data-value="${sameKey}-${sameKey}"
        ></p>` as HTMLParagraphElement;

        sameKey("b");
        const condition =
          repeated.textContent === "__hydro1__x" &&
          objectText.textContent === '{"value":1}' &&
          sameKeyElem.localName === "p";
        unset(objectValue);
        unset(sameKey);
        return condition;
      });

      it("covers h property, fragment, and nested child paths", () => {
        const value = reactive("value");
        const element = h("div", { "data-value": value }, [
          { first: "nested" },
        ]) as Element;
        h("div", { "data-array": [value] });
        const fragment = h(
          { children: [h("span", null, "fragment")] },
          { textContent: "" },
        );
        const node = html`<i>node</i>`;
        const withNode = h("div", null, node) as Element;
        const condition =
          element.getAttribute("data-value") !== null &&
          element.textContent === "[object Object]" &&
          fragment.nodeType === 11 &&
          fragment.firstChild?.textContent === "fragment" &&
          withNode.firstChild === node;
        unset(value);
        return condition;
      });

      it("covers direct binding and plain setReactivity maps", () => {
        const bound = reactive({ id: 1 });
        const boundElem = html`<p bind=${bound}>bound</p>`;
        const unmount = render(boundElem, "", false);
        const button = document.createElement("button");
        let calls = 0;
        button.setAttribute("onclick", "event-key");
        setReactivity(button, {
          "event-key": () => calls++,
        });
        button.click();
        const text = document.createTextNode("{{direct}}");
        hydro.direct = "text";
        setReactivity(text);
        const condition =
          calls === 1 && text.nodeValue === "text" && boundElem.isConnected;
        unset(bound);
        unmount();
        hydro.direct = null;
        return condition;
      });

      it("tracks and purges multiple handlers for one event", () => {
        let firstCalls = 0;
        let secondCalls = 0;
        let thirdCalls = 0;
        const first = reactive({ onclick: () => firstCalls++ });
        const second = reactive({ onclick: () => secondCalls++ });
        const third = reactive({ onclick: () => thirdCalls++ });
        const button = html`<button ${first} ${second} ${third}>
          click
        </button>` as HTMLButtonElement;
        const unmount = render(button, "", false);

        button.click();
        const fired = firstCalls === 1 && secondCalls === 1 && thirdCalls === 1;
        unmount();
        button.click();
        unset(first);
        unset(second);
        unset(third);
        return (
          fired && firstCalls === 1 && secondCalls === 1 && thirdCalls === 1
        );
      });

      it("tracks multiple bound proxies on one element", () => {
        const first = reactive({ id: 1 });
        const second = reactive({ id: 2 });
        const third = reactive({ id: 3 });
        const props = reactive({ bind: first });
        const props2 = reactive({ bind: second });
        const props3 = reactive({ bind: third });
        const elem = html`<p ${props} ${props2} ${props3}>bound</p>`;
        const unmount = render(elem, "", false);
        const connected = elem.isConnected;
        unmount();
        unset(first);
        unset(second);
        unset(third);
        unset(props);
        unset(props2);
        unset(props3);
        return connected;
      });

      it("covers reactive helper edge paths", () => {
        const value = reactive({ x: 1 });
        const marker = value.reactive === true;
        const observedUndefined = observe(undefined, () => undefined);
        const valueUndefined = getValue(undefined as any) === undefined;
        const elem = html`<p>lifecycle</p>` as HTMLParagraphElement;
        let rendered = 0;
        let cleaned = 0;
        onRender(() => rendered++, elem);
        onRender(() => rendered++, elem);
        onRender(() => rendered++, elem);
        onCleanup(() => cleaned++, elem);
        onCleanup(() => cleaned++, elem);
        onCleanup(() => cleaned++, elem);
        const compared = internals.compare(elem, elem);
        render(elem, "", false)();
        const ternaryCondition = reactive(true);
        const ternaryValue = ternary(ternaryCondition, "yes", "no");
        unset(ternaryValue);
        unset(ternaryValue);
        unset(ternaryCondition);
        unset(value);
        return (
          marker &&
          observedUndefined === undefined &&
          valueUndefined &&
          compared &&
          rendered === 3 &&
          cleaned === 3
        );
      });

      it("covers invalid-root attribute copying and missing event maps", () => {
        const root = html`<html lang="en">
          <head data-head="yes"></head>
          <body data-body="yes">
            content
          </body>
        </html>` as HTMLHtmlElement;
        const button = document.createElement("button");
        button.setAttribute("onclick", "missing-event");
        setReactivity(button, {});
        const emptyName = document.createElement("input");
        emptyName.setAttribute("data-empty", "");
        setReactivity(emptyName);
        hydro.required = false;
        const input = html`<input
          required="{{required}}"
        />` as HTMLInputElement;
        const condition =
          root.localName === "html" &&
          root.lang === "en" &&
          root.querySelector("head")!.dataset.head === "yes" &&
          root.querySelector("body")!.dataset.body === "yes" &&
          button.getAttribute("onclick") === "missing-event" &&
          !input.hasAttribute("required") &&
          emptyName.hasAttribute("data-empty");
        hydro.required = null;
        return condition;
      });

      it("covers same-node traces after multi-node mapping", () => {
        const value = reactive("one");
        const first = html`<p>${value}</p>` as HTMLParagraphElement;
        const second = html`<p>${value}</p>` as HTMLParagraphElement;
        const repeated = html`<p>${value}-${value}</p>` as HTMLParagraphElement;
        const duplicate = html`<p>__hydro0____hydro0__${"x"}</p>`;
        const unmountFirst = render(first, "", false);
        const unmountSecond = render(second, "", false);
        const unmountRepeated = render(repeated, "", false);
        value("two");
        const condition =
          first.textContent === "two" &&
          second.textContent === "two" &&
          repeated.textContent === "two-two" &&
          duplicate.textContent === "__hydro0____hydro0__x";
        unmountFirst();
        unmountSecond();
        unmountRepeated();
        unset(value);
        return condition;
      });

      it("covers reactive node and primitive bind fast-path fallbacks", () => {
        const node = html`<em>${new Date()}</em>`;
        const nodeValue = reactive(node);
        const object = reactive({ value: 1 });
        const text = html`<p>${nodeValue}</p>` as HTMLParagraphElement;
        const bound = html`<p bind=${object.value}>bound</p>`;
        const condition = text.querySelector("em") === node;
        unset(nodeValue);
        unset(object);
        return condition && bound.nodeType === 1;
      });

      it("covers reactive JSX wiring fallback cases", () => {
        const node = html`<em>${new Date()}</em>`;
        const data = reactive([
          {
            value: 1,
            object: { nested: 2 },
            nullable: null,
            node,
            fn: () => 3,
          },
        ]);
        const list = html`<ul id="viewHFallback"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);

        view("#viewHFallback", data, (_item, index) =>
          h(
            "li",
            {
              bind: "plain",
              id: data[index].value,
              disabled: data[index].value,
              "two-way": data[index].value,
              "data-object": data[index].object,
              "data-null": data[index].nullable,
              "data-node": data[index].node,
              "data-function": data[index].fn,
            },
            data[index].object,
            node,
            h("span", { bind: data[index].value }, "primitive"),
          ),
        );

        const condition =
          list.firstElementChild?.id === "1" &&
          list.textContent?.includes('{"nested":2}');
        unmount();
        unset(data);
        return condition;
      });

      it("covers scheduled lifecycle execution", async () => {
        const elem = html`<p>scheduled lifecycle</p>`;
        let rendered = 0;
        onRender(() => rendered++, elem);
        setGlobalSchedule(true);
        const unmount = render(elem, "", false);
        await sleep(10);
        setGlobalSchedule(false);
        unmount();
        return rendered === 1;
      });

      it("runs scheduled descendant render and cleanup hooks in order", async () => {
        const elem = html`<p>root<b>nested</b></p>` as Element;
        const nested = elem.firstElementChild!;
        const nodes = [
          elem,
          elem.firstChild as Text,
          nested,
          nested.firstChild as Text,
        ];
        const rendered: Node[] = [];
        const cleaned: Node[] = [];
        for (const node of nodes) {
          onRender(() => rendered.push(node), node);
          onCleanup(() => cleaned.push(node), node);
        }
        setGlobalSchedule(true);
        try {
          render(elem, "", false)();
          const deferred = rendered.length === 0 && cleaned.length === 0;
          if ("scheduler" in window) {
            await (window as any).scheduler.postTask(() => undefined, {
              priority: "user-blocking",
            });
          } else {
            await sleep(0);
          }
          return (
            deferred &&
            rendered.length === nodes.length &&
            cleaned.length === nodes.length &&
            nodes.every(
              (node, index) =>
                rendered[index] === node && cleaned[index] === node,
            )
          );
        } finally {
          setGlobalSchedule(false);
        }
      });

      it("covers bound keyed swaps and proxy cleanup", async () => {
        setReuseElements(false);
        const data = reactive([{ id: 1 }, { id: 2 }, { id: 3 }]);
        const list = html`<ul id="boundSwap"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#boundSwap", data, (_item, index) =>
          h("li", { bind: data[index] }, data[index].id),
        );
        data((current: typeof data) => {
          [current[1], current[2]] = [current[2], current[1]];
        });
        await sleep(5);
        const condition = list.textContent === "132";
        unmount();
        unset(data);
        setReuseElements(true);
        return condition;
      });

      it("flushes large view cleanup batches", async () => {
        const data = reactive(
          Array.from({ length: 2001 }, (_, index) => ({ id: index })),
        );
        const list = html`<ul id="largeCleanup"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#largeCleanup", data, (item) => html`<li>${item.id}</li>`);
        data([]);
        await sleep(5);
        const condition = list.childElementCount === 0;
        unmount();
        unset(data);
        return condition;
      });

      it("resets non-reused rows before changed-length replacement", async () => {
        setReuseElements(false);
        const data = reactive([{ id: 1 }]);
        const list = html`<ul id="changedLength"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#changedLength", data, (item) => html`<li>${item.id}</li>`);
        data([{ id: 2 }, { id: 3 }]);
        await sleep(5);
        const condition = list.textContent === "23";
        unmount();
        unset(data);
        setReuseElements(true);
        return condition;
      });

      it("updates object sub-keys through scheduled and direct paths", async () => {
        const value = reactive({ label: "one", extra: "unused" });
        const elem = html`<p>${value.label}</p>` as HTMLParagraphElement;
        const unmount = render(elem, "", false);
        setAsyncUpdate(value, true);
        value({ label: "two", extra: "changed" });
        await sleep(10);
        const condition = elem.textContent === "two";
        setAsyncUpdate(value, false);
        unmount();
        unset(value);
        return condition;
      });

      it("updates radio groups from array values", () => {
        const selected = reactive(["one"]);
        const elem = html`<div>
          <input type="radio" name="one" value="one" two-way=${selected} />
          <input type="radio" name="two" value="two" two-way=${selected} />
        </div>` as HTMLDivElement;
        const unmount = render(elem, "", false);
        selected(["two"]);
        const radios = elem.querySelectorAll("input");
        const condition = !radios[0].checked && radios[1].checked;
        unmount();
        unset(selected);
        return condition;
      });

      it("replaces event objects with normal functions", () => {
        let calls = 0;
        const event = reactive({
          event: () => (calls += 1),
          options: { once: true },
        });
        const button = html`<button onclick=${event}>
          event
        </button>` as HTMLButtonElement;
        const unmount = render(button, "", false);
        event(() => () => (calls += 10));
        button.click();
        unmount();
        unset(event);
        return calls === 10;
      });

      it("replaces normal event functions with event objects", () => {
        let calls = 0;
        const event = reactive(() => (calls += 1));
        const button = html`<button onclick=${event}>
          event
        </button>` as HTMLButtonElement;
        const unmount = render(button, "", false);
        event({
          event: () => (calls += 10),
          options: { capture: true },
        });
        button.click();
        unmount();
        unset(event);
        return calls === 10;
      });

      it("replaces reactive function handlers without keeping earlier callbacks", () => {
        const calls: number[] = [];
        const handler = reactive(() => calls.push(0));
        const button = html`<button onclick=${handler}></button>` as Element;
        const unmount = render(button);
        button.dispatchEvent(new window.Event("click"));
        handler(() => () => calls.push(1));
        handler(() => () => calls.push(2));
        button.dispatchEvent(new window.Event("click"));
        unmount();
        unset(handler);
        return calls.join(",") === "0,2";
      });

      it("replaces object event handlers as a whole", () => {
        let calls = 0;
        const props = reactive({
          onclick: {
            event: () => (calls += 1),
            options: { capture: true },
          },
        });
        const button = html`<button data-props=${props}>
          event
        </button>` as HTMLButtonElement;
        const unmount = render(button, "", false);
        props({
          onclick: {
            event: () => (calls += 10),
            options: { capture: true },
          },
        });
        button.click();
        unmount();
        unset(props);
        return calls === 10;
      });

      it("cleans bound elements when replacing child proxies", () => {
        setReuseElements(false);
        const parent = reactive({ child: { id: 1 } });
        const child = parent.child;
        const elem = html`<p bind=${child}>bound</p>`;
        const unmount = render(elem, "", false);
        unset(child);
        const removed = !elem.isConnected;
        unmount();
        unset(parent);
        setReuseElements(true);
        return removed;
      });

      it("updates array sub-keys through scheduled lookup", async () => {
        const list = reactive(["one", "two"]);
        const elem = html`<p>${list[0]}</p>` as HTMLParagraphElement;
        const unmount = render(elem, "", false);
        setAsyncUpdate(list[0], true);
        list(["three", "four"]);
        await sleep(10);
        const condition = elem.textContent === "three";
        setAsyncUpdate(list[0], false);
        unmount();
        unset(list);
        return condition;
      });

      it("rekeys multiple reactive nodes replaced by a fragment", () => {
        const value = reactive("one");
        const first = html`<p>${value}</p>`;
        const second = html`<p>${value}</p>`;
        const repeated = html`<p>${value}-${value}</p>`;
        const unmountFirst = render(first, "", false);
        const unmountSecond = render(second, "", false);
        const unmountRepeated = render(repeated, "", false);
        value(html`<i>one</i><b>two</b>`);
        const condition = document.body.textContent!.includes("onetwo");
        unmountFirst();
        unmountSecond();
        unmountRepeated();
        unset(value);
        return condition;
      });

      it("rekeys multiple reactive nodes replaced by an element", () => {
        const value = reactive("one");
        const first = html`<p>${value}</p>`;
        const second = html`<p>${value}</p>`;
        const replacement = html`<i>replacement</i>`;
        const unmountFirst = render(first, "", false);
        const unmountSecond = render(second, "", false);
        value(replacement);
        const condition = document.body.textContent!.includes("replacement");
        unmountFirst();
        unmountSecond();
        unset(value);
        return condition;
      });

      it("checks the live output before skipping identical ternary values", () => {
        const condition = reactive(true);
        const value = ternary(condition, "same", "same");
        condition(false);
        const unchanged = getValue(value) === "same";
        value("override");
        condition(true);
        const restored = getValue(value) === "same";
        unset(value);
        unset(condition);
        return unchanged && restored;
      });

      it("keeps tracking when the schedule changes inside a watchEffect", () => {
        const value = reactive({ child: { value: 1 } });
        let runs = 0;
        const stop = watchEffect(() => {
          runs++;
          setGlobalSchedule(false);
          getValue(value).child;
        });
        try {
          value({ child: { value: 2 } });
          const rerun = runs === 2;
          stop();
          value({ child: { value: 3 } });
          return rerun && runs === 2;
        } finally {
          stop();
          unset(value);
        }
      });

      it("covers observer cleanup and shared proxy methods", () => {
        const handler = () => undefined;
        hydro.observerCleanup = 0;
        hydro.observe("observerCleanup", handler);
        hydro.unobserve("observerCleanup", handler);
        const released = !hydro.getObservers().has("observerCleanup");

        const firstReactive = reactive({ value: 1 });
        const secondReactive = reactive({ value: 2 });
        const first = getValue(firstReactive);
        const second = getValue(secondReactive);
        const shared =
          Object.getOwnPropertyDescriptor(first, "observe")!.value ===
          Object.getOwnPropertyDescriptor(second, "observe")!.value;

        hydro.observerCleanup = null;
        unset(firstReactive);
        unset(secondReactive);
        return released && shared;
      });

      it("covers Promise watch effects and undefined values", async () => {
        const value = reactive(1);
        let runs = 0;
        const stop = watchEffect(async () => {
          await Promise.resolve();
          getValue(value);
          runs++;
        });
        await sleep(1);
        value(2);
        await sleep(1);
        stop();
        unset(value);
        return runs === 1 && getValue(undefined as any) === undefined;
      });

      it("runs every lifecycle callback registered on a node", () => {
        const elem = html`<p>lifecycle</p>`;
        let rendered = 0;
        let cleaned = 0;
        onRender(() => rendered++, elem);
        onRender(() => rendered++, elem);
        onCleanup(() => cleaned++, elem);
        onCleanup(() => cleaned++, elem);

        render(elem, "", false)();
        return rendered === 2 && cleaned === 2;
      });

      it("replaces capture-phase event object handlers", () => {
        let calls = 0;
        const event = reactive({
          event: () => (calls += 1),
          options: { capture: true },
        });
        const button = html`<button onclick=${event}>
          replace
        </button>` as HTMLButtonElement;
        const unmount = render(button, "", false);
        event({
          event: () => (calls += 10),
          options: { capture: true },
        });
        button.click();
        unmount();
        unset(event);
        return calls === 10;
      });

      it("renders asynchronously when global scheduling is enabled", async () => {
        const elem = html`<p>scheduled</p>`;
        setGlobalSchedule(true);
        const unmount = render(elem);
        await sleep(10);
        const connected = elem.isConnected;
        setGlobalSchedule(false);
        unmount();
        return connected;
      });

      it("unmounting before a scheduled render commits leaves nothing mounted", async () => {
        const elem = html`<p>cancelled</p>`;
        setGlobalSchedule(true);
        try {
          render(elem)();
          await sleep(10);
          return !elem.isConnected;
        } finally {
          setGlobalSchedule(false);
        }
      });

      it("keeps the original node when a scheduled replacement is canceled", async () => {
        const value = reactive("replacement");
        const original = html`<p>original</p>`;
        const incoming = html`<p>${value}</p>`;
        const text = incoming.firstChild as Text;
        const unmount = render(original, "", false);
        let rendered = 0;
        let cleaned = 0;
        onRender(() => rendered++, incoming);
        onCleanup(() => cleaned++, incoming);

        try {
          render(incoming, original, true)();
          await sleep(10);
          return (
            original.isConnected &&
            !incoming.isConnected &&
            rendered === 0 &&
            cleaned === 1 &&
            !internals.allNodeChanges.has(text)
          );
        } finally {
          unmount();
          unset(value);
        }
      });

      it("cleans reactive traces when replacing nodes", () => {
        const value = reactive("mounted");
        const elem = html`<p>${value}</p>` as HTMLParagraphElement;
        const text = elem.firstChild as Text;
        const unmount = render(elem, "", false);
        const tracked = internals.allNodeChanges.has(text);
        unmount();
        const released = !internals.allNodeChanges.has(text);
        unset(value);
        return tracked && released;
      });

      it("collects object event functions while rendering a view", () => {
        let clicked = 0;
        const data = reactive([{ id: 1 }]);
        const list = html`<ul id="viewObjectEvent"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#viewObjectEvent", data, () => {
          const props = { onclick: () => clicked++ };
          return html`<li ${props}>${data[0].id}</li>`;
        });
        (list.firstElementChild as HTMLLIElement).click();
        const condition = clicked === 1;
        unmount();
        unset(data);
        return condition;
      });

      it("collects uncached function events while rendering a view", () => {
        let clicked = 0;
        const data = reactive([{ id: 1 }]);
        const list = html`<ul id="viewFunctionEvent"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#viewFunctionEvent", data, () => {
          const handler = () => clicked++;
          return html`<li onclick=${handler} ${{ "data-x": "1" }}>
            ${data[0].id}
          </li>`;
        });
        (list.firstElementChild as HTMLLIElement).click();
        const condition = clicked === 1;
        unmount();
        unset(data);
        return condition;
      });

      it("wires reactive Node children through view fallback", () => {
        const node = html`<em>${new Date()}</em>`;
        const data = reactive([{ node }]);
        const list = html`<ul id="viewNodeChild"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#viewNodeChild", data, (_item, index) =>
          h("li", null, data[index].node),
        );
        const condition = !list.textContent!.includes("node");
        unmount();
        unset(data);
        return condition;
      });

      it("covers view append, reuse, replacement, and reset", async () => {
        const data = reactive([]);
        const list = html`<ul id="viewStates"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view("#viewStates", data, (item) => html`<li>${item.id}</li>`);

        data([{ id: 1 }]);
        await sleep(5);
        setReuseElements(true);
        data([{ id: 2 }]);
        await sleep(5);
        setReuseElements(false);
        data([{ id: 3 }]);
        await sleep(5);
        data([]);
        await sleep(5);

        const condition = list.childElementCount === 0;
        unmount();
        unset(data);
        setReuseElements(true);
        return condition;
      });

      it("covers appended view rows with events", async () => {
        setReuseElements(false);
        let clicked = 0;
        const data = reactive([{ id: 1 }]);
        const list = html`<ul
          id="viewAppendCoverage"
        ></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view(
          "#viewAppendCoverage",
          data,
          (_item, index) =>
            html`<li onclick=${() => clicked++}>${data[index].id}</li>`,
        );
        data((current: typeof data) => [...current, { id: 2 }]);
        await sleep(5);
        (list.lastElementChild as HTMLLIElement).click();
        const condition = clicked === 1 && list.childElementCount === 2;
        unmount();
        unset(data);
        setReuseElements(true);
        return condition;
      });
    });

    describe("integration", () => {
      it("attributes are reactive", () => {
        const id = "firstId";
        const href = "https://www.google.com/";

        const props = reactive({ id, href });
        const elem = html` <a ${props}>link</a> `;

        const unmount = render(elem);

        props({ id: "secondId", href: "https://www.netlify.com/" });

        setTimeout(() => {
          unmount();
          unset(props);
        });

        const { id: id2, href: href2 } = getValue(props);
        return $(`#${id2}`)! && $(`#${id2}`)!.getAttribute("href") === href2;
      });

      it("event is reactive", () => {
        const props = reactive({
          onclick: (e: any) => (e.currentTarget.textContent = 1),
        });
        const elem = html`<p id="testREvent" ${props}>
          0
        </p>` as HTMLParagraphElement;
        const unmount = render(elem);

        props({ onclick: (e: any) => (e.currentTarget.textContent = 2) });

        elem.click();

        setTimeout(() => {
          unmount();
          unset(props);
        });

        return $("#testREvent")!.textContent === "2";
      });

      it("event is reactive with eventobject", () => {
        const props = reactive({
          onclick: (e: any) => (e.currentTarget.textContent = 1),
        });
        const elem = html`<p id="testREvent" ${props}>
          0
        </p>` as HTMLParagraphElement;
        const unmount = render(elem);

        props({
          onclick: {
            event: (e: any) => (e.currentTarget.textContent = 2),
            options: {},
          },
          id: "testREvent2",
        });

        elem.click();

        setTimeout(() => {
          unmount();
          unset(props);
        });

        return $("#testREvent2")!.textContent === "2";
      });

      it("eventObject is reactive", () => {
        const testEvent = reactive({
          event: (e: any) =>
            (e.currentTarget.textContent =
              Number(e.currentTarget.textContent) + 5),
          options: { once: true },
        });

        const unmount = render(html`
          <p id="testEvent" onclick=${testEvent}>0</p>
        `);

        document.getElementById("testEvent")!.click();
        document.getElementById("testEvent")!.click();

        const cond = $("#testEvent")!.textContent!.includes("5");

        testEvent({
          event: (e: any) =>
            (e.currentTarget.textContent =
              Number(e.currentTarget.textContent) + 42),
          options: { once: true },
        });

        document.getElementById("testEvent")!.click();
        document.getElementById("testEvent")!.click();

        setTimeout(() => {
          unset(testEvent);
          unmount();
        });

        return cond && $("#testEvent")!.textContent!.includes("47");
      });

      it("replaces capture phase eventObject handlers", () => {
        let calls = 0;
        const event = reactive({
          event: () => (calls += 1),
          options: { capture: true },
        });
        const button = html`<button onclick=${event}>
          replace
        </button>` as HTMLButtonElement;
        const unmount = render(button, "", false);

        event({
          event: () => (calls += 10),
          options: { capture: true },
        });
        button.click();
        unmount();
        unset(event);

        return calls === 10;
      });

      it("eventObject can be replaced by normal fn", () => {
        const testEvent2 = reactive({
          event: (e: any) =>
            (e.currentTarget.textContent =
              Number(e.currentTarget.textContent) + 5),
          options: { once: true },
        });

        const unmount = render(html`
          <p id="testEvent2" onclick=${testEvent2}>0</p>
        `);

        document.getElementById("testEvent2")!.click();
        document.getElementById("testEvent2")!.click();

        const cond = $("#testEvent2")!.textContent!.includes("5");

        testEvent2(
          (_previous: any) => (e: any) =>
            (e.currentTarget.textContent =
              Number(e.currentTarget.textContent) + 10),
        );

        document.getElementById("testEvent2")!.click();
        document.getElementById("testEvent2")!.click();

        setTimeout(() => {
          unset(testEvent2);
          unmount();
        });

        return cond && $("#testEvent2")!.textContent!.includes("25");
      });
    });

    describe("data handling check", () => {
      it("hydro is {}", async () => {
        await sleep(700);
        return JSON.stringify(hydro) === JSON.stringify({});
      });

      it("hydro does not have any observers", async () => {
        await sleep(700);
        return hydro.getObservers().size === 0;
      });

      it("body has DOM Elements - unmount", async () => {
        await sleep(900);
        return bodyElementCount() === 0;
      });
    });

    describe("regression guards", () => {
      it("unmounts a scheduled DocumentFragment render", async () => {
        const initialCount = bodyElementCount();
        setGlobalSchedule(true);
        const fragment = html`<p>scheduled one</p>
          <p>scheduled two</p>`;
        const children = Array.from(fragment.childNodes);
        const unmount = render(fragment);
        await new Promise<void>((resolvePromise) => {
          if ("scheduler" in window) {
            (window as any).scheduler.postTask(resolvePromise, {
              priority: "user-blocking",
            });
          } else {
            (window as any).setTimeout(resolvePromise, 0);
          }
        });
        unmount();
        const detached = children.every((child) => !child.isConnected);
        for (const child of children) child.parentNode?.removeChild(child);
        setGlobalSchedule(false);
        return detached && bodyElementCount() === initialCount;
      });

      it("releases bindings for children added after scheduling a fragment render", async () => {
        const initialCount = bodyElementCount();
        setGlobalSchedule(true);
        const fragment = html`<p>scheduled one</p>
          <p>scheduled two</p>`;
        const children = Array.from(fragment.childNodes);
        const value = reactive("tracked");
        const lateText = html`${value}` as Text;
        const unmount = render(fragment);
        fragment.appendChild(lateText);
        await new Promise<void>((resolvePromise) => {
          if ("scheduler" in window) {
            (window as any).scheduler.postTask(resolvePromise, {
              priority: "user-blocking",
            });
          } else {
            (window as any).setTimeout(resolvePromise, 0);
          }
        });
        const mounted = lateText.isConnected;
        lateText.remove();
        unmount();
        const released = !internals.allNodeChanges.has(lateText);
        const detached = children.every((child) => !child.isConnected);
        for (const child of children) child.parentNode?.removeChild(child);
        unset(value);
        setGlobalSchedule(false);
        return (
          mounted && released && detached && bodyElementCount() === initialCount
        );
      });

      it("restores dependency tracking when watchEffect throws", () => {
        const value = reactive({ count: 0 });
        try {
          watchEffect(() => {
            throw new Error("expected test error");
          });
        } catch {
          // Expected: the test checks that the failure doesn't poison tracking.
        }

        getValue(value).count;
        let runs = 0;
        const stop = watchEffect(() => runs++);
        getValue(value).count = 1;
        stop();
        unset(value);
        return runs === 1;
      });

      it("keeps later template slots on their Nodes after a reactive Node slot", () => {
        const slot = reactive(html`<i>inserted</i>`);
        const build = () =>
          html`<div>${slot}<b class="${"target"}"></b></div>` as Element;
        build(); // the second call runs the compiled template parts
        const div = build();
        const ok =
          div.querySelector("b")?.getAttribute("class") === "target" &&
          !div.querySelector("i")?.hasAttribute("class");
        unset(slot);
        return ok;
      });

      it("replaces a mounted node when a promise resolves to text", async () => {
        const slot = reactive(html`<b>pending</b>`);
        const root = html<HTMLDivElement>`<div>${slot}</div>`;
        const unmount = render(root, "", false);
        try {
          slot(Promise.resolve("done"));
          await sleep(0);
          return root.textContent === "done" && !root.firstElementChild;
        } finally {
          unmount();
          unset(slot);
        }
      });

      it("moves every binding when two slots share one node", () => {
        const node = document.createElement("b");
        const slot = reactive<Element | string>(node);
        const root = html<HTMLDivElement>`<div><i>${slot}</i><u>${slot}</u></div>`;
        const unmount = render(root, "", false);
        try {
          slot("x");
          const long = "a replacement longer than the original node marker";
          slot(long);
          const text = root.querySelector("u")!.lastChild as Text;
          return (
            root.textContent === long &&
            !internals.allNodeChanges.has(node) &&
            internals.hydration
              .bindings(text)
              .every((change) => change.node === text)
          );
        } finally {
          unmount();
          unset(slot);
        }
      });

      it("keeps DOM nodes intact when replacing their signal parent", () => {
        const first = document.createElement("b");
        const state = reactive({ slot: first });
        const root = html<HTMLDivElement>`<div>${state.slot}</div>`;
        const unmount = render(root, "", false);
        try {
          if (root.firstElementChild !== first) return false;
          const next = document.createElement("i");
          state({ slot: next });
          if (root.firstElementChild !== next) return false;
          state({ slot: "done" });
          return root.innerHTML === "done";
        } finally {
          unmount();
          unset(state);
        }
      });

      it("moves only the slot binding when reusing detached nodes", () => {
        const label = reactive("before");
        const first = html<HTMLButtonElement>`<button title=${label}></button>`;
        const second = document.createElement("i");
        const slot = reactive<Element | string>("initial");
        const unmount = render(
          html`<div><i>${slot}</i><u>${slot}</u></div>`,
          "",
          false,
        );
        setIgnoreIsConnected(true);
        try {
          slot(first);
          for (let i = 0; i < 100; i++) {
            slot(second);
            slot(first);
          }
          slot(second);
          label("after");
          const { bindings } = internals.hydration;
          return (
            first.title === "after" &&
            bindings(first).length === 1 &&
            bindings(second).length === 2
          );
        } finally {
          setIgnoreIsConnected(false);
          unmount();
          discardRenderCandidate(first);
          unset(slot);
          unset(label);
        }
      });

      it("releases the bindings inside a replaced reactive Node value", () => {
        const user = reactive({ name: "before" });
        const slot = reactive(html`<section></section>`);
        const unmount = render(html`<main>${slot}</main>`, "", false);
        const first = html`<p>${user.name}</p>` as Element;
        slot(first);
        const firstText = first.firstChild as Text;
        const tracked = internals.allNodeChanges.has(firstText);
        const second = html`<p>${user.name}</p>` as Element;
        slot(second);
        const released = !internals.allNodeChanges.has(firstText);
        user.name.setter("after");
        const updated = second.textContent === "after";
        unmount();
        unset(slot);
        unset(user);
        return tracked && released && updated;
      });

      if (runtime === "browser") {
        it("releases bindings when unmounting a deeply nested DOM tree", () => {
          const root = document.createElement("div");
          let parent = root;
          // 20000: a recursive walk passes 10000 once the JIT warmed it up in
          // this suite, but overflows here in Chromium and Firefox. Firefox
          // cannot build 40000 levels at all, so stay well below that.
          for (let depth = 0; depth < 20000; depth++) {
            parent = parent.appendChild(document.createElement("div"));
          }
          const value = reactive("tracked");
          const text = html`${value}` as Text;
          parent.appendChild(text);
          const unmount = render(root, "", false);

          try {
            const tracked = internals.allNodeChanges.has(text);
            unmount();
            return (
              tracked &&
              !root.isConnected &&
              !internals.allNodeChanges.has(text)
            );
          } finally {
            unset(value);
          }
        });
      }

      it("reuses an equal element that follows a reused subtree", () => {
        setReuseElements(true);
        const mounted = html`<div>
          <article><p>a</p></article>
          <p>a</p>
        </div>`;
        render(mounted, "", false);
        const standalone = (mounted as Element).lastElementChild;
        // The new <article> reuses the old one. Its own <p> is discarded with
        // it and must not take the old standalone <p> the live <p> needs.
        const next = html`<div>
          <article><p>a</p></article>
          <p>a</p>
          <span></span>
        </div>`;
        const unmount = render(next, mounted, false);
        const reused =
          (next as Element).isConnected &&
          (next as Element).children[1] === standalone;
        unmount();
        return reused;
      });

      it("keeps a reactive object reactive after it is replaced", () => {
        const state = reactive({ count: 1, tone: "low" });
        const elem = html`<p class="${state.tone}">
          ${state.count}
        </p>` as HTMLParagraphElement;
        const unmount = render(elem, "", false);
        state({ count: 2, tone: "mid" });
        state({ count: 3, tone: "high" });
        const replaced =
          elem.textContent!.trim() === "3" && elem.className === "high";
        state.count.setter(4);
        const updated = elem.textContent!.trim() === "4";
        unmount();
        unset(state);
        return replaced && updated;
      });

      it("writes to the called reactive path rather than its receiver", () => {
        const user = reactive({ name: "before", address: { city: "Old" } });
        const callable = user as unknown as {
          name: (value: string | ((current: string) => string)) => void;
        };
        const names: string[] = [];
        const stop = observe(user.name, (name: string) => names.push(name))!;
        const node = html`<p>${user.name}/${user.address.city}</p>` as Element;
        const unmount = render(node, "", false);

        try {
          const setName = callable.name;
          callable.name("method");
          setName((current) => `${current}!`);
          user.address.city.setter("New");
          return (
            getValue(user).address.city === "New" &&
            names.join(",") === "method,method!" &&
            node.textContent === "method!/New"
          );
        } finally {
          unmount();
          stop();
          unset(user);
        }
      });

      it("keeps nested objects reactive when they or their parent are replaced", () => {
        const state = reactive({ inner: { value: 1 } });
        const elem = html`<p>${state.inner.value}</p>` as HTMLParagraphElement;
        const unmount = render(elem, "", false);
        state.inner.setter({ value: 2 });
        state.inner.setter({ value: 3 });
        const nested = elem.textContent === "3";
        state({ inner: { value: 4 } });
        const parent = elem.textContent === "4";
        state.inner.value.setter(5);
        const updated = elem.textContent === "5";
        unmount();
        unset(state);
        return nested && parent && updated;
      });

      it("removes an element bound to a replaced object on unset", () => {
        const state = reactive({ count: 1 });
        const elem = html`<p bind="${state}">${state.count}</p>` as Element;
        render(elem, "", false);
        state({ count: 2 });
        unset(state);
        const removed = !elem.isConnected;
        elem.remove();
        return removed;
      });

      it("removes a replaced view row", () => {
        const data = reactive([{ id: 1 }, { id: 2 }]);
        const list = html`<ul id="replacedRow"></ul>` as HTMLUListElement;
        const unmount = render(list, "", false);
        view(
          "#replacedRow",
          data,
          (_item, index) =>
            html`<li bind="${data[index]}">${data[index].id}</li>`,
        );
        data[0].setter({ id: 9 });
        const replaced = list.textContent === "92";
        data((current: typeof data) => {
          current[0] = null as any;
        });
        const removed = list.textContent === "2";
        unmount();
        unset(data);
        return replaced && removed;
      });

      it("keeps a reactive array reactive after it is replaced", () => {
        const list = reactive(["a", "b"]);
        const elem = html`<p bind="${list}">${list[0]}</p>` as Element;
        render(elem, "", false);
        list(["c", "d"]);
        list(["e", "f"]);
        const replaced = elem.textContent === "e";
        list[0].setter("g");
        const updated = elem.textContent === "g";
        unset(list);
        const removed = !elem.isConnected;
        elem.remove();
        return replaced && updated && removed;
      });

      it("notifies observers of a replaced object's properties once", () => {
        const state = reactive({ count: 1, label: "x" });
        const seen: unknown[] = [];
        const stop = observe(state.count, (value: unknown) =>
          seen.push(value),
        )!;
        state({ count: 2, label: "x" }); // count changed
        state({ count: 2, label: "y" }); // count unchanged
        state.count.setter(3);
        stop();
        state.count.setter(4); // after stop
        unset(state);
        return JSON.stringify(seen) === "[2,3]";
      });

      it("keeps ternary values of a replaced object current", () => {
        const user = reactive({ loggedIn: false });
        const label = ternary(user.loggedIn, "Logout", "Login");
        const elem = html`<button>${label}</button>` as HTMLButtonElement;
        const unmount = render(elem, "", false);
        user({ loggedIn: true });
        const replaced = elem.textContent === "Logout";
        user({ loggedIn: false });
        const replacedBack = elem.textContent === "Login";
        user.loggedIn.setter(true);
        const updated = elem.textContent === "Logout";
        unmount();
        unset(label);
        unset(user);
        return replaced && replacedBack && updated;
      });

      it("keeps watchEffect subscribed to a replaced object and stoppable", () => {
        const state = reactive({ count: 1 });
        let runs = 0;
        let last: unknown;
        const stop = watchEffect(() => {
          runs++;
          last = getValue(state).count;
        });
        state({ count: 2 }); // one run, although two subscriptions match
        const replaced = runs === 2 && last === 2;
        state.count.setter(3);
        const updated = runs === 3 && last === 3;
        stop();
        state.count.setter(4);
        const stopped = runs === 3;
        unset(state);
        return replaced && updated && stopped;
      });

      it("unobserves a property of a replaced object", () => {
        const state = reactive({ count: 1 });
        let calls = 0;
        observe(state.count, () => calls++);
        state({ count: 2 });
        unobserve(state.count);
        state.count.setter(3);
        unset(state);
        return calls === 1;
      });

      it("writes two-way input into a replaced object", () => {
        const state = reactive({ text: "a" });
        const input = html`<input
          two-way="${state.text}"
        />` as HTMLInputElement;
        const unmount = render(input, "", false);
        state({ text: "b" });
        state({ text: "c" });
        const shown = input.value === "c";
        input.value = "typed";
        input.dispatchEvent(new window.Event("input"));
        const written = getValue(state).text === "typed";
        unmount();
        unset(state);
        return shown && written;
      });

      it("ignores two-way input during deferred cleanup after unmount", () => {
        const state = reactive({ text: "initial" });
        const input = html`<input
          title="${state.text}"
          two-way="${state.text}"
        />` as HTMLInputElement;
        const unmount = render(input, "", false);
        try {
          input.value = "typed";
          input.dispatchEvent(new window.Event("input"));
          const written = getValue(state).text === "typed";

          setGlobalSchedule(true);
          unmount();
          input.value = "obsolete";
          input.dispatchEvent(new window.Event("input"));
          return (
            written && !input.isConnected && getValue(state).text === "typed"
          );
        } finally {
          setGlobalSchedule(false);
          unmount();
          unset(state);
        }
      });
    });
  });
}
