import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getValue, hydro, observe, reactive, ternary, unset, watchEffect, } from "hydro-js/reactivity";
import { batch, computed, effect } from "./composition.js";
test("signal paths read, write and format per path", () => {
    const state = reactive({ user: { name: "a", age: 1 } });
    assert.equal(state.user, state.user);
    assert.notEqual(state.user.name, state.user.age);
    assert.deepEqual(state.user.name.keys.slice(1), ["user", "name"]);
    assert.match(`${state.user.name}`, /^\{\{hydror\d+\.user\.name\}\}$/);
    state.user.name("b");
    assert.equal(getValue(state.user.name), "b");
    state.user.age.setter((age) => age + 1);
    assert.equal(getValue(state.user.age), 2);
    state.user.name.setter((name) => name + "!");
    assert.equal(getValue(state.user.name), "b!");
    unset(state);
});
test("setters on reactive objects notify observers of the fields they write", () => {
    class Temperature {
        celsius = 0;
        get fahrenheit() {
            return this.celsius * 1.8 + 32;
        }
        set fahrenheit(value) {
            this.celsius = (value - 32) / 1.8;
        }
    }
    const own = {
        celsius: 0,
        set fahrenheit(value) {
            this.celsius = (value - 32) / 1.8;
        },
    };
    for (const source of [new Temperature(), own]) {
        const state = reactive(source);
        const seen = [];
        observe(state.celsius, (value) => seen.push(value));
        state.fahrenheit(212);
        assert.deepEqual(seen, [100]);
        unset(state);
    }
});
test("updaters, observers and nested reads infer their value types", () => {
    const user = reactive({ name: "a", age: 1 });
    const count = reactive(1);
    const names = [];
    const stop = observe(user.name, (name) => names.push(name.toUpperCase()));
    user.name.setter("b");
    count((value) => value + 1);
    const big = ternary((value) => value.toFixed(0) === "2", "yes", "no", count);
    try {
        assert.deepEqual(names, ["B"]);
        assert.equal(getValue(user.name).length, 1);
        assert.equal(getValue(user.age).toFixed(1), "1.0");
        assert.equal(getValue(big), "yes");
    }
    finally {
        stop();
        unset(big);
        unset(count);
        unset(user);
    }
});
test("public reactivity entry runs without a DOM", () => {
    assert.equal(typeof globalThis.document, "undefined");
    const count = reactive(1);
    const seen = [];
    observe(count, (value) => seen.push(value));
    count((value) => value + 1);
    count(5);
    assert.deepEqual(seen, [2, 5]);
    assert.equal(getValue(count), 5);
    const label = ternary(count, "many", "none", count);
    assert.equal(getValue(label), "many");
    count(0);
    assert.equal(getValue(label), "none");
    unset(count);
    assert.equal(getValue(label), undefined);
});
test("a throwing final observer cannot retain the value or its subscriptions", () => {
    const count = reactive(1);
    const failure = new Error("final notification");
    const stop = observe(count, () => {
        throw failure;
    });
    const label = ternary(count, "yes", "no");
    try {
        assert.throws(() => unset(count), (error) => error === failure);
        assert.equal(getValue(count), undefined);
        assert.equal(getValue(label), undefined);
        count(2);
        assert.equal(getValue(count), 2);
    }
    finally {
        stop();
        unset(label);
        unset(count);
    }
});
test("a final observer can read derived state and repeat teardown", () => {
    const source = reactive("live");
    const label = computed(() => getValue(source) ?? "gone");
    const seen = [];
    observe(source, (value, previous) => {
        seen.push(value, previous, getValue(label));
        unset(source);
    });
    try {
        unset(source);
        assert.deepEqual(seen, [null, "live", "gone"]);
        assert.equal(getValue(label), "gone");
    }
    finally {
        label.dispose();
        unset(source);
    }
});
test("reads through a clean computed chain see dirty inputs inside a batch", () => {
    const input = reactive(1);
    const parity = computed(() => getValue(input) % 2);
    let runs = 0;
    const label = computed(() => {
        runs++;
        return getValue(parity) ? "odd" : "even";
    });
    const message = computed(() => `${getValue(label)}!`);
    try {
        batch(() => {
            input(2);
            assert.equal(getValue(message), "even!");
            input(4);
            assert.equal(getValue(message), "even!");
            input(5);
            assert.equal(getValue(message), "odd!");
        });
        assert.equal(runs, 3);
    }
    finally {
        message.dispose();
        label.dispose();
        parity.dispose();
        unset(input);
    }
});
test("an earlier observer reads fresh derivations even when it throws", () => {
    const input = reactive(1);
    const seen = [];
    const stop = observe(input, () => {
        seen.push(getValue(doubled));
        throw new Error("observer failed");
    });
    const doubled = computed(() => getValue(input) * 2);
    try {
        assert.throws(() => input(2), /observer failed/);
        assert.deepEqual(seen, [4]);
        assert.equal(getValue(doubled), 4);
        stop();
        input(3);
        assert.equal(getValue(doubled), 6);
    }
    finally {
        stop();
        doubled.dispose();
        unset(input);
    }
});
test("derived signals reject writes and unset() disposes them once", () => {
    const source = reactive(1);
    const doubled = computed(() => getValue(source) * 2);
    const seen = [];
    observe(doubled, (value) => seen.push(value));
    try {
        assert.throws(() => doubled(5), /read-only/);
        assert.throws(() => {
            hydro[doubled.keys[0]] = 5;
        }, /read-only/);
        assert.equal(getValue(doubled), 2);
        unset(doubled);
        unset(doubled);
        source(2);
        assert.equal(getValue(doubled), undefined);
        assert.deepEqual(seen, [null]);
    }
    finally {
        doubled.dispose();
        unset(source);
    }
});
test("computed null is data for watchers and ternaries, disposal is not", () => {
    const source = reactive(true);
    const derived = computed(() => (getValue(source) ? "yes" : null));
    const label = ternary(derived, "on", "off");
    const seen = [];
    const stop = watchEffect(() => seen.push(getValue(derived)));
    try {
        source(false);
        assert.equal(getValue(label), "off");
        source(true);
        assert.equal(getValue(label), "on");
        derived.dispose();
        assert.equal(getValue(label), undefined);
        assert.deepEqual(seen, ["yes", null, "yes"]);
    }
    finally {
        stop();
        unset(label);
        derived.dispose();
        unset(source);
    }
});
test("rejected asynchronous computations leave no subscriptions or tracking state", () => {
    const input = reactive(1);
    const before = hydro.getObservers().size;
    try {
        const read = () => Promise.resolve(getValue(input));
        assert.throws(() => computed(read), /synchronous/);
        assert.throws(
        // @ts-expect-error JavaScript callers can pass async effects.
        () => effect(read), /synchronous/);
        assert.equal(hydro.getObservers().size, before);
    }
    finally {
        unset(input);
    }
});
const distDir = fileURLToPath(new URL(".", import.meta.url));
async function bundle(source) {
    const result = await build({
        stdin: { contents: source, resolveDir: distDir },
        bundle: true,
        write: false,
        format: "esm",
        minify: false,
        treeShaking: true,
        logLevel: "silent",
    });
    return result.outputFiles[0].text;
}
test("render and tree diffing stay out of bundles that do not use render", async () => {
    const withoutRender = await bundle(`import { reactive, view } from "./library.js"; console.log(reactive, view);`);
    assert.doesNotMatch(withoutRender, /function render\(/);
    assert.doesNotMatch(withoutRender, /function treeDiff\(/);
    const withRender = await bundle(`import { render } from "./library.js"; console.log(render);`);
    assert.match(withRender, /function render\(/);
    assert.match(withRender, /function treeDiff\(/);
});
