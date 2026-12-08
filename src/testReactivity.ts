import assert from "node:assert/strict";
import { test } from "node:test";
import { getValue, observe, reactive, ternary } from "hydro-js/reactivity";

test("public reactivity entry runs without a DOM", () => {
  assert.equal(typeof globalThis.document, "undefined");
  const count = reactive(1);
  const seen: number[] = [];
  observe(count, (value: number) => seen.push(value));
  count((value: number) => value + 1);
  count(5);
  assert.deepEqual(seen, [2, 5]);
  assert.equal(getValue(count), 5);

  const label = ternary(count, "many", "none", count);
  assert.equal(getValue(label), "many");
  count(0);
  assert.equal(getValue(label), "none");
});
