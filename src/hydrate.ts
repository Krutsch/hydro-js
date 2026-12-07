import { batch } from "./composition.js";
import { internals } from "./library.js";

type BoundNode = Element | Text;
type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
type ControlValue = string | boolean | string[];
type Binding = ReturnType<typeof internals.hydration.bindings>[number];

export class HydrationMismatchError extends Error {
  constructor(readonly path: string, reason: string) {
    super(`Hydration mismatch at ${path}: ${reason}`);
    this.name = "HydrationMismatchError";
  }
}

const activeIslands = new WeakMap<Element, () => void>();
const adoptedCandidates = new WeakSet<Node>();
const ownership = internals.hydration;

function retainIsland(container: Element, unmount: () => void) {
  let owner: Element | undefined = container;
  let release: (() => void) | undefined = unmount;
  const dispose = () => {
    if (!owner || !release) return;
    const root = owner, stop = release;
    owner = undefined;
    release = undefined;
    activeIslands.delete(root);
    stop();
  };
  activeIslands.set(container, dispose);
  return dispose;
}

function controlValue(node: Control): ControlValue {
  if (
    node.localName === "input" && (node as HTMLInputElement).type === "checkbox"
  ) {
    return (node as HTMLInputElement).checked;
  }
  if (node.localName === "select" && (node as HTMLSelectElement).multiple) {
    return Array.from((node as HTMLSelectElement).options)
      .filter((option) => option.selected).map((option) => option.value);
  }
  return node.value;
}

function sameValue(first: ControlValue, second: ControlValue) {
  return Array.isArray(first) && Array.isArray(second)
    ? first.length === second.length &&
      first.every((value, index) => value === second[index])
    : first === second;
}

function edited(node: Control) {
  if (node.localName === "select") {
    const select = node as HTMLSelectElement;
    const options = Array.from(select.options);
    const defaults = options.filter((option) => option.defaultSelected);
    const values = defaults.map((option) => option.value);
    return !sameValue(
      controlValue(select),
      select.multiple ? values : values.at(-1) ?? options[0]?.value ?? "",
    );
  }
  if (node.localName === "input") {
    const input = node as HTMLInputElement;
    if (input.type === "checkbox" || input.type === "radio") {
      return input.checked !== input.defaultChecked;
    }
  }
  return node.value !==
    (node as HTMLInputElement | HTMLTextAreaElement).defaultValue;
}

function liveAttribute(node: Element, name: string) {
  return (node.localName === "input" &&
    (name === "value" || name === "checked")) ||
    (node.localName === "option" && name === "selected") ||
    (node.localName === "details" && name === "open");
}

export function hydrate(
  candidate: Element | DocumentFragment,
  container: Element,
): () => void {
  const view = container.ownerDocument.defaultView;
  const root = candidate.getRootNode();
  if (
    candidate.isConnected ||
    (candidate.parentNode && candidate.parentNode.nodeType !== 11) ||
    (root.nodeType === 11 && "host" in root) ||
    !view || !(candidate instanceof view.Node)
  ) {
    throw new TypeError(
      "Hydration requires an owned detached candidate in the same DOM realm, outside shadow roots",
    );
  }
  if (activeIslands.has(container) || adoptedCandidates.has(candidate)) {
    throw new Error("This island or candidate has already been hydrated");
  }
  const pairs: [BoundNode, BoundNode][] = [];
  const edits: (() => void)[] = [];
  const changedParents = new Set<Node>();
  const controls: { change: Binding; value: ControlValue }[] = [];
  const rootPath = container.id
    ? `#${container.id}`
    : `<${container.localName}>`;
  const fail = (path: string, reason: string): never => {
    throw new HydrationMismatchError(path, reason);
  };
  const document = container.ownerDocument;
  const focused = document.activeElement;
  const selection = focused &&
      (focused.localName === "input" || focused.localName === "textarea")
    ? focused as HTMLInputElement | HTMLTextAreaElement
    : undefined;
  const range = selection?.selectionStart == null ? undefined : [
    selection.selectionStart,
    selection.selectionEnd!,
    selection.selectionDirection ?? undefined,
  ] as const;

  function pair(from: BoundNode, to: BoundNode, path: string) {
    if (!ownership.canAdopt(from) || !ownership.canAdopt(to)) {
      fail(path, "initialized views and mounted candidates require an adapter");
    }
    if (ownership.hasOwnership(to)) {
      fail(path, "the server node already has Hydro ownership");
    }
    pairs.push([from, to]);
  }

  function match(from: Node, to: Node, path: string) {
    if (from.nodeType !== to.nodeType) fail(path, "node type differs");
    if (from.nodeType === 8) {
      if (from.nodeValue !== to.nodeValue) fail(path, "comment differs");
      return;
    }
    if (from.nodeType !== 1) fail(path, "unsupported node");
    const next = from as Element, previous = to as Element;
    if (
      next.localName !== previous.localName ||
      next.namespaceURI !== previous.namespaceURI
    ) {
      fail(path, "element name or namespace differs");
    }
    const customElements = document.defaultView?.customElements;
    if (
      next.localName === "template" || next.shadowRoot || previous.shadowRoot ||
      customElements?.get(next.localName) ||
      customElements?.get(next.getAttribute("is") ?? "")
    ) {
      fail(
        path,
        "templates, shadow roots, and registered custom elements require an adapter",
      );
    }
    pair(next, previous, path);
    const names = new Set([
      ...next.getAttributeNames(),
      ...previous.getAttributeNames(),
    ]);
    for (const name of names) {
      if (
        !liveAttribute(next, name) &&
        next.getAttribute(name) !== previous.getAttribute(name)
      ) {
        fail(`${path}@${name}`, "attribute differs");
      }
    }
    if (
      next.localName === "input" || next.localName === "textarea" ||
      next.localName === "select"
    ) {
      const control = previous as Control;
      const wasEdited = edited(control);
      const value = controlValue(control);
      if (!wasEdited && !sameValue(value, controlValue(next as Control))) {
        fail(path, "initial control value differs");
      }
      const bindings = ownership.bindings(next);
      for (const change of bindings) {
        if (change[2] !== "two-way") continue;
        if (!ownership.canWriteReactiveValue(change[3], change[4])) {
          fail(path, "two-way bindings require a writable source");
        }
        const input = previous as HTMLInputElement;
        if (
          previous.localName === "input" && input.type === "radio" &&
          !input.checked
        ) continue;
        if (wasEdited) {
          const existing = controls.find(({ change: other }) =>
            change[3] === other[3] && change[4] === other[4]
          );
          if (existing && !sameValue(existing.value, value)) {
            fail(path, "edited controls disagree about their shared source");
          }
          if (!existing) controls.push({ change, value });
        }
      }
    }
    if (next.localName === "textarea" && !next.hasChildNodes()) return;
    matchChildren(Array.from(next.childNodes), previous, path);
  }

  function matchChildren(children: Node[], parent: Node, path: string) {
    const previous = Array.from(parent.childNodes);
    let before = 0;
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      const location = `${path}[${index}]`;
      if (child.nodeType !== 3) {
        if (!previous[before]) fail(location, "server child is missing");
        match(child, previous[before++], location);
        continue;
      }
      const nextTexts = [child as Text];
      while (children[index + 1]?.nodeType === 3) {
        nextTexts.push(children[++index] as Text);
      }
      const oldTexts: Text[] = [];
      while (previous[before]?.nodeType === 3) {
        oldTexts.push(previous[before++] as Text);
      }
      if (
        nextTexts.map((node) => node.data).join("") !==
          oldTexts.map((node) => node.data).join("")
      ) {
        fail(location, "text differs");
      }
      if (
        nextTexts.length === oldTexts.length &&
        nextTexts.every((node, at) => node.data === oldTexts[at].data)
      ) {
        nextTexts.forEach((node, at) => pair(node, oldTexts[at], location));
      } else {
        if (oldTexts.length > 1) fail(location, "ambiguous text boundaries");
        const anchor = previous[before] ?? null;
        const targets = nextTexts.map((node, at) =>
          at === 0 && oldTexts[0]
            ? oldTexts[0]
            : document.createTextNode(node.data)
        );
        nextTexts.forEach((node, at) => pair(node, targets[at], location));
        edits.push(() => {
          targets[0].data = nextTexts[0].data;
          for (const node of targets) {
            if (node !== oldTexts[0]) parent.insertBefore(node, anchor);
          }
          changedParents.add(parent);
        });
      }
    }
    if (before !== previous.length) fail(path, "unexpected server children");
  }

  const children = candidate.nodeType === 11
    ? Array.from(candidate.childNodes)
    : [candidate];
  if (children.some((node) => node.nodeType !== 1 && node.nodeType !== 3)) {
    fail(rootPath, "island roots must be elements or text");
  }
  matchChildren(children, container, rootPath);
  const fragment = candidate.nodeType === 11
    ? candidate as DocumentFragment
    : undefined;
  let roots = Array.from(container.childNodes) as BoundNode[];
  adoptedCandidates.add(candidate);
  try {
    for (const edit of edits) edit();
    roots = Array.from(container.childNodes) as BoundNode[];
    for (const [from, to] of pairs) ownership.adoptNode(from, to);
    batch(() => {
      for (const { change, value } of controls) {
        Reflect.set(change[3], change[4], value);
      }
    });
    if (selection && range && document.activeElement === selection) {
      selection.setSelectionRange(...range);
    }
    for (const parent of changedParents) ownership.notifyTreeChange(parent);
    const unmount = ownership.activateAdopted(roots, fragment);
    return retainIsland(container, unmount);
  } catch (error) {
    try {
      ownership.releaseAdopted(roots, fragment, false);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Hydration activation and cleanup failed",
      );
    }
    throw error;
  }
}
