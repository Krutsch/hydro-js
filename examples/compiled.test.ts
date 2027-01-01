import { assert } from "@esm-bundle/chai";
import {
  getValue,
  reactive,
  unset,
  type ReactiveSignal,
} from "hydro-js/reactivity";
import {
  bindCompiledValue as bind,
  createCompiledTemplate as template,
  disposeCompiled,
  keyedList,
} from "hydro-js/compiled";

declare function describe(name: string, body: () => void): void;
declare function it(name: string, body: () => unknown): void;

describe("Incremental compiled lists", () => {
  it("updates one field, keeps keys and selection through moves, and detaches on removal", () => {
    const root = document.createElement("section");
    const selected = reactive("b");
    let renders = 0;
    const button = template(
      "<button> </button>",
      (node, values: { text: ReactiveSignal<string>; id: string }) => {
        bind(node.firstChild as Text, values.text);
        bind(node, () => selected(values.id), "onclick");
      },
    );
    const list = keyedList<{ id: string; text: string }, string>(root, {
      key: (item) => item.id,
      selection: { value: selected, className: "current" },
      render(item, id) {
        renders++;
        return button({ text: item.text, id });
      },
    });
    try {
      const input = ["a", "b", "c"].map((id) => ({ id, text: id }));
      list.append(input);
      const [a, b, c] = root.querySelectorAll("button");
      const field = list.at(0).text;
      assert.isTrue(b.classList.contains("current"));
      list.swap(2, 0);
      list.swap(0, 1);
      assert.strictEqual(root.children[0], b);
      assert.strictEqual(root.children[1], c);
      assert.strictEqual(root.children[2], a);
      field("<i>");
      assert.equal(a.textContent, "<i>");
      assert.equal(a.childElementCount, 0);
      assert.equal(getValue(list.at(2).text), "<i>");
      a.click();
      assert.isTrue(a.classList.contains("current"));
      assert.isFalse(b.classList.contains("current"));
      assert.equal(renders, 3);
      list.remove("a");
      assert.isNull(a.onclick);
      list.append(input.slice(0, 1));
      assert.notStrictEqual(root.children[2], a);
      assert.equal(root.children[2].textContent, "a");
      assert.equal(input[0].text, "a");
      list.dispose();
      assert.equal(root.childElementCount, 0);
      assert.throws(() => list.append([]), /disposed/);
      root.textContent = "new owner";
      list.dispose();
      assert.equal(root.textContent, "new owner");
    } finally {
      list.dispose();
      unset(selected);
    }
  });

  it("rolls back duplicate batches and failed setup without retaining signal bindings", () => {
    const root = document.createElement("div");
    const shared = reactive("one");
    let last: Element | undefined;
    const item = template("<p> </p>", (node, id: number) => {
      last = node;
      bind(node.firstChild as Text, shared);
      if (id === 3) bind(node, shared, "onclick");
    });
    const list = keyedList<{ id: number }, number>(root, {
      key: (row) => row.id,
      render(_, id): Element {
        if (id === 4) list.clear();
        return item(id);
      },
    });
    try {
      list.append([{ id: 1 }]);
      assert.throws(() => list.append([{ id: 2 }, { id: 1 }]), /unique/);
      const duplicate = last!;
      assert.throws(() => list.append([{ id: 3 }]), /event/);
      const failed = last!;
      shared("two");
      assert.equal(duplicate.textContent, "one");
      assert.equal(failed.textContent, "one");
      assert.equal(root.textContent, "two");
      assert.equal(list.length, 1);
      assert.throws(() => list.append([{ id: 2 }, { id: 4 }]), /Reentrant/);
      assert.equal(root.childElementCount, 1);
      list.append([{ id: 2 }]);
      assert.throws(() => list.swap(0, 2), RangeError);
      list.clear();
      shared("three");
      assert.equal(last!.textContent, "two");
      const single = item(4);
      disposeCompiled(single);
      shared("four");
      assert.equal(single.textContent, "three");
    } finally {
      list.dispose();
      unset(shared);
    }
  });
});
