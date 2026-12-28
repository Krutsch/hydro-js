import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { getValue, observe, reactive, ternary, unset } from "hydro-js/reactivity";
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
