import {
  attempt,
  combineErrors,
  getValue,
  observe,
  reactive,
  reactiveSymbol,
  unset,
  type reactiveObject,
  type ReadableSignal,
} from "./reactivity.js";

type Cleanup = Array<() => void>;
const bindings = new WeakMap<Element, Cleanup>();
let current: Cleanup | undefined;

function release(cleanup: Cleanup, errors: unknown[]) {
  for (const stop of cleanup) attempt(errors, stop);
}

/** Release the bindings of a detached compact template. Lists do this automatically. */
export function disposeCompiled(root: Element) {
  const cleanup = bindings.get(root);
  if (cleanup) {
    bindings.delete(root);
    const errors: unknown[] = [];
    release(cleanup, errors);
    if (errors.length) throw combineErrors(errors, "Compiled cleanup failed");
  }
}

/** Compiler target for trusted static HTML with scalar text and native events. */
export function createCompiledTemplate<T>(
  markup: string,
  setup: (node: Element, values: T) => void,
) {
  let template: Element | undefined;
  return (values: T): Element => {
    if (!template) {
      const parser = document.createElement("template");
      parser.innerHTML = markup;
      const first = parser.content.firstChild;
      if (!(first instanceof Element) || first.nextSibling)
        throw new TypeError("Expected one compiled element");
      template = first;
    }
    const node = template.cloneNode(true) as Element;
    const previous = current;
    const cleanup: Cleanup = [];
    current = cleanup;
    try {
      setup(node, values);
      bindings.set(node, cleanup);
      return node;
    } catch (error) {
      const errors = [error];
      release(cleanup, errors);
      throw combineErrors(errors, "Compiled setup failed");
    } finally {
      current = previous;
    }
  };
}

function writeText(node: Node, value: unknown) {
  if (
    typeof value === "function" ||
    (value !== null && typeof value === "object")
  )
    throw new TypeError("Expected primitive text");
  node.nodeValue = String(value);
}

/** Compiler target. Signal text is observed synchronously, without parsing HTML. */
export function bindCompiledValue(
  node: Element | Text,
  value: unknown,
  attribute?: string,
) {
  if (!current) throw new Error("Expected compiled template setup");
  if (attribute !== undefined) {
    if (
      !/^on[a-z]+$/.test(attribute) ||
      !(attribute in node) ||
      (value != null &&
        (typeof value !== "function" || reactiveSymbol in value)) ||
      !Reflect.set(node, attribute, value)
    )
      throw new TypeError(`Invalid compiled event: ${attribute}`);
    if (value != null)
      current.push(() => {
        if (!Reflect.set(node, attribute, null))
          throw new TypeError(`Cannot clear ${attribute}`);
      });
  } else if (typeof value === "function" && reactiveSymbol in value) {
    const signal = value as ReadableSignal<unknown>;
    writeText(node, getValue(signal));
    current.push(observe(signal, (next) => writeText(node, next)));
  } else writeText(node, value);
}

/**
 * Own an empty container and its compact compiled rows. Append flat records
 * with unique, stable keys. Change non-key fields via `at(index)`.
 * A single optional selection signal toggles a class on the matching root.
 * Call `dispose()` before abandoning the container. It does not own selection.
 */
export function keyedList<Item extends object, Key extends PropertyKey>(
  root: Element,
  options: {
    key: (item: Item) => Key;
    render: (row: reactiveObject<Item>, key: Key) => Node;
    selection?: { value: ReadableSignal<Key | undefined>; className: string };
  },
) {
  if (root.hasChildNodes()) throw new Error("Expected an empty list");
  type Entry = { row: reactiveObject<Item>; node: Element };
  const order: Entry[] = [];
  const entries = new Map<Key, Entry>();
  const { selection } = options;
  if (selection && (!selection.className || /\s/.test(selection.className)))
    throw new TypeError("Expected a class token");
  const stop =
    selection &&
    observe(selection.value, (key, previous) => {
      if (previous != null)
        entries.get(previous)?.node.classList.remove(selection.className);
      if (key != null)
        entries.get(key)?.node.classList.add(selection.className);
    });
  // Stable slots keep field subscriptions attached when display order changes.
  const store = reactive<Record<number, Item>>({});
  let slot = 0;
  let closed = false;
  let changing = false;
  function check() {
    if (closed) throw new Error("List disposed");
    if (changing) throw new Error("Reentrant list mutation");
  }
  function entry(index: number) {
    check();
    if (!Number.isInteger(index) || !order[index])
      throw new RangeError("Unknown index");
    return order[index];
  }
  function discard({ row, node }: Entry, errors: unknown[]) {
    attempt(errors, disposeCompiled, node);
    attempt(errors, unset, row);
  }
  function reset(errors: unknown[]) {
    root.replaceChildren();
    for (const item of order) discard(item, errors);
    order.length = 0;
    entries.clear();
  }
  function change(run: (errors: unknown[]) => void) {
    check();
    changing = true;
    const errors: unknown[] = [];
    try {
      run(errors);
    } finally {
      changing = false;
    }
    if (errors.length) throw combineErrors(errors, "List cleanup failed");
  }
  return {
    get length() {
      return order.length;
    },
    at(index: number) {
      return entry(index).row;
    },
    append(items: readonly Item[]) {
      change((errors) => {
        const fragment = document.createDocumentFragment();
        const added: Key[] = [];
        const selected = selection && getValue(selection.value);
        try {
          for (const item of items) {
            const key = options.key(item);
            if (entries.has(key)) throw new Error("Expected unique keys");
            if (Object.getPrototypeOf(item) !== Object.prototype)
              throw new TypeError("Expected a plain record");
            const row = store[slot++];
            row({ ...item });
            let node: Node;
            try {
              node = options.render(row, key);
              if (
                !(node instanceof Element) ||
                !bindings.has(node) ||
                node.parentNode
              )
                throw new TypeError("Expected a fresh compact template");
            } catch (error) {
              attempt(errors, unset, row);
              throw error;
            }
            const record = { node, row };
            entries.set(key, record);
            added.push(key);
            order.push(record);
            if (selection && key === selected)
              node.classList.add(selection.className);
            fragment.appendChild(node);
          }
          root.appendChild(fragment);
        } catch (error) {
          errors.unshift(error);
          for (const key of added) entries.delete(key);
          for (const record of order.splice(order.length - added.length))
            discard(record, errors);
        }
      });
    },
    swap(a: number, b: number) {
      const first = entry(a);
      const last = entry(b);
      if (a === b) return;
      change(() => {
        const left = a < b ? first.node : last.node;
        const right = a < b ? last.node : first.node;
        const after = right.nextSibling;
        const move = root.moveBefore ?? root.insertBefore;
        move.call(root, right, left);
        if (Math.abs(a - b) > 1) move.call(root, left, after);
        [order[a], order[b]] = [last, first];
      });
    },
    remove(key: Key) {
      change((errors) => {
        const item = entries.get(key);
        if (!item) throw new RangeError("Unknown key");
        entries.delete(key);
        order.splice(order.indexOf(item), 1);
        item.node.remove();
        discard(item, errors);
      });
    },
    clear() {
      change(reset);
    },
    dispose() {
      if (closed) return;
      change((errors) => {
        closed = true;
        stop?.();
        reset(errors);
        unset(store);
      });
    },
  };
}
