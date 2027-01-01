import {
  attempt,
  combineErrors,
  ensureHandlers,
  getValue,
  keysOf,
  observe,
  rawTarget,
  reactive,
  reactiveSymbol,
  resolveObject,
  subscribe,
  unset,
  type reactiveObject,
  type ReadableSignal,
} from "./reactivity.js";

type FieldTarget = { node: Node; key: PropertyKey };
type Cleanup = {
  events: readonly string[];
  slots: (Node | (() => void) | undefined)[];
  fields: FieldTarget | FieldTarget[] | undefined;
};
const bindings = new WeakMap<Element, Cleanup>();
let current: Cleanup | undefined;
const fieldValue = Symbol();

/** An immutable record's text slot. Pass it straight to a compiled text child. */
export type RecordField<Value> = {
  readonly key: PropertyKey;
  readonly [fieldValue]: Value;
};

function clearEvent(node: Node, name: string) {
  if (!Reflect.set(node, name, null))
    throw new TypeError(`Cannot clear ${name}`);
}

function release({ events, slots }: Cleanup, errors: unknown[]) {
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    if (typeof slot === "function") attempt(errors, slot);
    else if (slot) attempt(errors, clearEvent, slot, events[i]);
  }
}

function releaseRoot(root: Element, errors: unknown[]) {
  const cleanup = bindings.get(root);
  if (cleanup) {
    bindings.delete(root);
    release(cleanup, errors);
  }
}

/** Release the bindings of a detached compact template. Lists do this automatically. */
export function disposeCompiled(root: Element) {
  const errors: unknown[] = [];
  releaseRoot(root, errors);
  if (errors.length) throw combineErrors(errors, "Compiled cleanup failed");
}

/**
 * Compiler target for trusted static HTML. Event names are shared by all clones;
 * each clone retains the original event targets, even if a child is moved.
 */
export function createCompiledTemplate<T>(
  markup: string,
  setup: (node: Element, values: T) => void,
  events: readonly string[] = [],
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
    const cleanup: Cleanup = {
      events,
      slots: new Array(events.length),
      fields: undefined,
    };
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

function text(value: unknown) {
  if (
    typeof value === "function" ||
    (value !== null && typeof value === "object")
  )
    throw new TypeError("Expected primitive text");
  return String(value);
}

/** Compiler target. Pass an event slot index or name, or omit it for scalar text. */
export function bindCompiledValue(
  node: Element | Text,
  value: unknown,
  event?: string | number,
) {
  if (!current) throw new Error("Expected compiled template setup");
  if (event !== undefined) {
    const attribute = typeof event === "number" ? current.events[event] : event;
    if (
      (typeof event === "number" && current.slots[event]) ||
      !/^on[a-z]+$/.test(attribute) ||
      !(attribute in node) ||
      (value != null &&
        (typeof value !== "function" || reactiveSymbol in value)) ||
      !Reflect.set(node, attribute, value)
    )
      throw new TypeError(`Invalid compiled event: ${attribute}`);
    if (value != null) {
      if (typeof event === "number") current.slots[event] = node;
      else current.slots.push(() => clearEvent(node, attribute));
    }
  } else if (typeof value === "function" && reactiveSymbol in value) {
    // Resolve once and subscribe without materializing a bound observe method per row.
    const keys = keysOf(value);
    const [initial, owner] = resolveObject(keys);
    const target = owner[rawTarget];
    if (!target) throw new TypeError("Expected a reactive text owner");
    node.nodeValue = text(initial);
    current.slots.push(
      subscribe(
        ensureHandlers(target),
        keys[keys.length - 1],
        (next: unknown) => {
          node.nodeValue = text(next);
        },
      ),
    );
  } else if (value && typeof value === "object" && fieldValue in value) {
    const field = value as RecordField<unknown>;
    node.nodeValue = text(field[fieldValue]);
    const target = { node, key: field.key };
    const fields = current.fields;
    if (Array.isArray(fields)) fields.push(target);
    else current.fields = fields ? [fields, target] : target;
  } else node.nodeValue = text(value);
}

type ListOptions<Item, Key, Row> = {
  key: (item: Item) => Key;
  render: (row: Row, key: Key) => Node;
  selection?: { value: ReadableSignal<Key | undefined>; className: string };
};

/**
 * Own an empty container and its compact compiled rows. Append flat records
 * with unique, stable keys. Change non-key fields via `at(index)`.
 * A single optional selection signal toggles a class on the matching root.
 * Call `dispose()` before abandoning the container. It does not own selection.
 */
export function keyedList<Item extends object, Key extends PropertyKey>(
  root: Element,
  options: ListOptions<Item, Key, reactiveObject<Item>>,
) {
  let slot = 0;
  const { list } = createList<Item, Key, reactiveObject<Item>>(
    root,
    options,
    (item) => {
      const row = store[slot++];
      row({ ...item });
      return row;
    },
    unset,
    () => unset(store),
  );
  // Allocate only after list validation. Slots stay stable across moves.
  const store = reactive<Record<number, Item>>({});
  return list;
}

/** Typed field accessor for a compiled component passed directly as `render`. */
export type RecordFields<Item> = <K extends keyof Item>(
  key: K,
) => RecordField<Item[K]>;

function patchText(node: Node, value: string) {
  if (node.nodeValue !== value) node.nodeValue = value;
}

/**
 * Own an empty container of immutable flat records. Render once per key with
 * `field("name")` text slots. `replace(index, next)` updates just that record's
 * slots without rerendering. Keep the key stable and never mutate a record.
 * Call `dispose()` on teardown. The selection signal remains caller-owned.
 */
export function keyedRecords<Item extends object, Key extends PropertyKey>(
  root: Element,
  options: ListOptions<Item, Key, RecordFields<Item>>,
) {
  const { list, edit } = createList<Item, Key, Readonly<Item>>(
    root,
    {
      ...options,
      render: (item, key) =>
        options.render(
          (name) => ({ key: name, [fieldValue]: item[name] }),
          key,
        ),
    },
    (item) => item,
  );
  return Object.assign(list, {
    replace(index: number, next: Item) {
      edit(index, next, (node) => {
        const fields = bindings.get(node)!.fields;
        if (!fields) return;
        if (!Array.isArray(fields))
          return patchText(fields.node, text(Reflect.get(next, fields.key)));
        // Validate all slots before changing any of them.
        const values = fields.map(({ key }) => text(Reflect.get(next, key)));
        for (let i = 0; i < fields.length; i++)
          patchText(fields[i].node, values[i]);
      });
    },
  });
}

function checkRecord(item: object) {
  if (Object.getPrototypeOf(item) !== Object.prototype)
    throw new TypeError("Expected a plain record");
}

function createList<Item extends object, Key extends PropertyKey, Row>(
  root: Element,
  options: ListOptions<Item, Key, Row>,
  prepare: (item: Item) => Row,
  releaseRow?: (row: Row) => void,
  releaseStore?: () => void,
) {
  if (root.hasChildNodes()) throw new Error("Expected an empty list");
  type Entry = { row: Row; node: Element };
  const order: Entry[] = [];
  const entries = new Map<Key, Entry>();
  const { selection } = options;
  if (selection && (!selection.className || /\s/.test(selection.className)))
    throw new TypeError("Expected a class token");
  // Appends during a batch must use the same selection as the mounted rows.
  let selected = selection && getValue(selection.value);
  const stop =
    selection &&
    observe(selection.value, (key) => {
      if (selected != null)
        entries.get(selected)?.node.classList.remove(selection.className);
      selected = key;
      if (key != null)
        entries.get(key)?.node.classList.add(selection.className);
    });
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
    releaseRoot(node, errors);
    if (releaseRow) attempt(errors, releaseRow, row);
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
  function edit(index: number, next: Item, patch: (node: Element) => void) {
    const record = entry(index);
    change(() => {
      checkRecord(next);
      if (entries.get(options.key(next)) !== record)
        throw new Error("Expected the same key");
      patch(record.node);
      record.row = prepare(next);
    });
  }
  const list = {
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
        try {
          for (const item of items) {
            const key = options.key(item);
            if (entries.has(key)) throw new Error("Expected unique keys");
            checkRecord(item);
            const row = prepare(item);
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
              if (releaseRow) attempt(errors, releaseRow, row);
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
        releaseStore?.();
      });
    },
  };
  return { list, edit };
}
