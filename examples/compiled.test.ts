import { assert } from "@esm-bundle/chai";
import {
  getValue,
  observe,
  reactive,
  unset,
  type ReactiveSignal,
} from "hydro-js/reactivity";
import { batch, computed } from "hydro-js/composition";
import {
  bindCompiledValue as bind,
  createCompiledTemplate as template,
  disposeCompiled,
  keyedList,
  keyedRecords,
  type RecordField,
  type RecordFields,
} from "hydro-js/compiled";

declare function describe(name: string, body: () => void): void;
declare function it(name: string, body: () => unknown): void;

describe("Compact event slots", () => {
  it("restores the outer setup after a nested template rolls back", () => {
    const label = reactive("live");
    const inner = template("<b> </b>", (node) => {
      bind(node.firstChild as Text, label);
      bind(node, label, "onclick");
    });
    const outer = template(
      "<button><i> </i> </button>",
      (node) => {
        assert.throws(() => inner(undefined), /event/);
        bind(node.firstChild!.firstChild as Text, "outer:");
        bind(node.lastChild as Text, label);
        bind(node, () => label("updated"), 0);
      },
      ["onclick"],
    );
    const button = outer(undefined) as HTMLButtonElement;
    try {
      assert.throws(() => bind(button, null, 0), /setup/);
      button.click();
      assert.equal(button.textContent, "outer:updated");
      disposeCompiled(button);
      label("late");
      assert.equal(button.textContent, "outer:updated");
      assert.isNull(button.onclick);
    } finally {
      disposeCompiled(button);
      unset(label);
    }
  });

  it("clears original indexed targets on rollback and after children move", () => {
    const label = reactive("A");
    let first: HTMLButtonElement;
    let second: HTMLButtonElement;
    const pair = template(
      "<p><button> </button><button></button></p>",
      (node, fail: boolean) => {
        first = node.firstChild as HTMLButtonElement;
        second = node.lastChild as HTMLButtonElement;
        bind(first, () => label("B"), 0);
        bind(first.firstChild as Text, label);
        bind(second, fail ? label : () => label("C"), 1);
      },
      ["onclick", "onclick"],
    );
    try {
      assert.throws(() => pair(true), /event/);
      assert.isNull(first!.onclick);
      label("D");
      assert.equal(first!.textContent, "A");
      const root = pair(false);
      first!.remove();
      second!.click();
      disposeCompiled(root);
      label("E");
      assert.equal(first!.textContent, "C");
      assert.isNull(first!.onclick);
      assert.isNull(second!.onclick);
    } finally {
      unset(label);
    }
  });
});

describe("Immutable compiled records", () => {
  it("keeps one selected row across an append between batched writes", () => {
    const root = document.createElement("div");
    const selected = reactive("a");
    const list = keyedRecords<{ id: string }, string>(root, {
      key: (item) => item.id,
      render: template("<p></p>", () => {}),
      selection: { value: selected, className: "active" },
    });
    try {
      list.append([{ id: "a" }, { id: "c" }]);
      batch(() => {
        selected("b");
        list.append([{ id: "b" }]);
        selected("c");
      });
      assert.deepEqual(
        [...root.querySelectorAll(".active")],
        [root.children[1]],
      );
    } finally {
      list.dispose();
      unset(selected);
    }
  });

  it("validates a single text slot before changing the record or its node", () => {
    type Item = { id: number; label: unknown };
    const root = document.createElement("ul");
    const item = template("<li> </li>", (node, field: RecordFields<Item>) =>
      bind(node.firstChild as Text, field("label")),
    );
    const list = keyedRecords<Item, number>(root, {
      key: (row) => row.id,
      render: item,
    });
    const original = { id: 1, label: "Tea" };
    const observer = new MutationObserver(() => {});
    try {
      list.append([original]);
      const label = root.firstChild!.firstChild!;
      observer.observe(label, { characterData: true });
      assert.throws(() => list.replace(0, { id: 1, label: {} }), /primitive/);
      assert.strictEqual(list.at(0), original);
      list.replace(0, { ...original });
      assert.isEmpty(observer.takeRecords());
      list.replace(0, { id: 1, label: "Coffee" });
      assert.equal(label.nodeValue, "Coffee");
      assert.lengthOf(observer.takeRecords(), 1);
    } finally {
      observer.disconnect();
      list.dispose();
    }
  });

  it("reports all failed event removals and still releases later rows", () => {
    const root = document.createElement("div");
    const row = template(
      "<button></button>",
      (node) => {
        bind(node, () => {}, 0);
        bind(node, () => {}, 1);
      },
      ["onclick", "onfocus"],
    );
    const list = keyedRecords<{ id: number }, number>(root, {
      key: (item) => item.id,
      render: row,
    });
    list.append([{ id: 1 }, { id: 2 }, { id: 3 }]);
    const [first, second, last] = root.querySelectorAll("button");
    Object.defineProperty(first, "onclick", { writable: false });
    Object.defineProperty(first, "onfocus", { writable: false });
    Object.defineProperty(second, "onclick", { writable: false });
    try {
      list.clear();
      assert.fail("Expected list cleanup to fail");
    } catch (error) {
      if (!(error instanceof AggregateError)) throw error;
      assert.deepEqual(
        error.errors.map((cause: Error) => cause.message),
        [
          "Cannot clear onclick",
          "Cannot clear onfocus",
          "Cannot clear onclick",
        ],
      );
    }
    assert.isNull(second.onfocus);
    assert.isNull(last.onclick);
    assert.isNull(last.onfocus);
    assert.equal(list.length, 0);
    list.dispose();
  });

  it("patches only changed text, keeping aliases, selection and callbacks through moves", () => {
    type Item = { id: string; title: string; count: number };
    const selected = reactive("b");
    const root = document.createElement("section");
    const card = template(
      "<button><b> </b><i> </i><em> </em></button>",
      (node, values: [RecordField<string>, RecordField<number>, string]) => {
        bind(node, () => selected(values[2]), 0);
        bind(node.children[0].firstChild as Text, values[0]);
        bind(node.children[1].firstChild as Text, values[1]);
        bind(node.children[2].firstChild as Text, values[0]);
      },
      ["onclick"],
    );
    let renders = 0;
    const list = keyedRecords<Item, string>(root, {
      key: (item) => item.id,
      selection: { value: selected, className: "active" },
      render(field, id) {
        renders++;
        return card([field("title"), field("count"), id]);
      },
    });
    const observer = new MutationObserver(() => {});
    try {
      const original = Object.freeze({ id: "a", title: "A", count: 1 });
      list.append([original, { id: "b", title: "B", count: 2 }]);
      const [a, b] = root.querySelectorAll("button");
      list.swap(0, 1);
      observer.observe(root, {
        subtree: true,
        characterData: true,
        childList: true,
      });
      list.replace(1, { ...list.at(1), title: "<i>" });
      const writes = observer.takeRecords();
      assert.lengthOf(writes, 2);
      assert.strictEqual(writes[0].target, a.firstChild!.firstChild);
      assert.strictEqual(writes[1].target, a.lastChild!.firstChild);
      assert.equal(a.textContent, "<i>1<i>");
      assert.equal(original.title, "A");
      assert.equal(renders, 2);
      assert.strictEqual(root.lastChild, a);
      assert.isTrue(b.classList.contains("active"));
      a.click();
      assert.isTrue(a.classList.contains("active"));
      assert.isFalse(b.classList.contains("active"));
      assert.throws(() => list.replace(1, list.at(0)), /same key/);
      assert.equal(list.at(1).title, "<i>");
      list.remove("a");
      assert.isNull(a.onclick);
      list.append([original]);
      assert.notStrictEqual(root.lastChild, a);
      list.clear();
      assert.isNull(b.onclick);
    } finally {
      observer.disconnect();
      list.dispose();
      unset(selected);
    }
  });

  it("rejects invalid replacements atomically and rolls back duplicate appends", () => {
    const root = document.createElement("div");
    type Pair = { id: number; start: string; end: unknown };
    const pair = template(
      "<p><b> </b><i> </i></p>",
      (node, fields: unknown[]) => {
        bind(node.firstChild!.firstChild as Text, fields[0]);
        bind(node.lastChild!.firstChild as Text, fields[1]);
      },
    );
    const list = keyedRecords<Pair, number>(root, {
      key: (item) => item.id,
      render: (field) => pair([field("start"), field("end")]),
    });
    const item = { id: 1, start: "A", end: "B" };
    try {
      list.append([item]);
      assert.throws(() => list.append([{ ...item, id: 2 }, item]), /unique/);
      assert.throws(
        () => list.replace(0, { ...item, start: "C", end: {} }),
        /primitive/,
      );
      assert.equal(root.textContent, "AB");
      assert.strictEqual(list.at(0), item);
      list.replace(0, { ...item, end: "D" });
      assert.equal(root.textContent, "AD");
      list.dispose();
      assert.throws(() => list.replace(0, item), /disposed/);
    } finally {
      list.dispose();
    }
  });
});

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

describe("Compact text with composition", () => {
  it("tracks adopted fields and computed text, cancelling queued writes on disposal", () => {
    const item = reactive({ title: "one" });
    const title = computed(() => getValue(item.title) + "!");
    const pair = template("<p><b> </b><i> </i></p>", (node) => {
      bind(node.firstChild!.firstChild as Text, item.title);
      bind(node.lastChild!.firstChild as Text, title);
    });
    const root = pair(undefined);
    try {
      item({ title: "two" });
      assert.equal(root.textContent, "twotwo!");
      let observed = "";
      const stop = observe(item.title, (value) => (observed = value));
      batch(() => {
        item.title("three");
        disposeCompiled(root);
      });
      assert.equal(root.textContent, "twotwo!");
      assert.equal(observed, "three");
      stop();
    } finally {
      disposeCompiled(root);
      title.dispose();
      unset(item);
    }
  });
});
