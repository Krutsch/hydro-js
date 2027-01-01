import {
  attempt,
  combineErrors,
  getValue,
  deferPublication,
  canWriteReactiveValue,
  globalSchedule,
  hydro,
  hydroToReactive,
  isAsync,
  isFunction,
  isObject,
  isProxy,
  keysOf,
  observe,
  proxyValue,
  rawOf,
  reactive,
  reactiveAliases,
  reactiveSymbol,
  readRendererSignal,
  registerNodeBindings,
  rendererSignalKey,
  resolveObject,
  reuseElements,
  setAsyncUpdate,
  setGlobalSchedule,
  setReuseElements,
  subscribe,
  subscribeRendererSignal,
  ternary,
  unobserve,
  unset,
  watchEffect,
  type hydroObject,
  type ReadableSignal,
  type reactiveObject,
} from "./reactivity.js";

export type {
  hydroObject,
  reactiveObject,
  ReactiveSignal,
  ReadableSignal,
  ReadonlySignal,
} from "./reactivity.js";

declare global {
  interface Window {
    $: Document["querySelector"];
    $$: Document["querySelectorAll"];
  }
  interface Number {
    setter(val: any): void;
  }
  interface String {
    setter(val: any): void;
  }
  interface Symbol {
    setter(val: any): void;
  }
  interface Boolean {
    setter(val: any): void;
  }
  interface BigInt {
    setter(val: any): void;
  }
  interface Object {
    setter(val: any): void;
  }
  interface Navigator {
    scheduling: {
      isInputPending(IsInputPendingOptions?: isInputPendingOptions): boolean;
    };
  }
}
type isInputPendingOptions = {
  includeContinuous: boolean;
};

// A node supplied by a signal is replaced, unlike text we created and can edit.
const NODE_SLOT = -1;
// One flat record per binding: a long list holds at least one per row.
type nodeChange = {
  owner: hydroObject;
  key: string;
  node: Element | Text;
  // Whole-text bindings don't need offsets or an attribute name.
  start?: number;
  end?: number;
  attr?: string;
  source?: PropertyKey;
  compiled?: true;
};
// Keep one change inline for the common case; upgrade to an array only when a
// Node carries multiple reactive markers.
type nodeChanges = nodeChange | nodeChange[];

type nodeToChangeMap = Map<Element | Text, nodeChanges>;
// A tracked key usually has exactly one binding (one row, one cell). Only the
// rare key with several upgrades to a Map.
type nodeChangeEntry = nodeChange | nodeToChangeMap;
type domTask = { value: unknown; order: number };
type domQueue = {
  entry: nodeChangeEntry;
  // What the DOM shows until the next task of this queue runs.
  previous: unknown;
  last: domTask;
  // Nodes bound while tasks were pending already show the value of that task.
  added?: WeakMap<Node, domTask>;
};
// Holds an entry only until its last scheduled update ran.
const domQueues = new Map<nodeChangeEntry, domQueue>();
const tracePosition = Symbol();
const traceCount = Symbol();
const nextGroup = Symbol();
const traceParent = Symbol();
const traceList = Symbol();
const emptyTraces = Object.create(null);
type TraceGroup = Record<string, nodeChangeEntry | undefined> & {
  [tracePosition]: PropertyKey | undefined;
  [traceCount]: number;
  [nextGroup]?: TraceGroup;
  // Set only if the object already had a group at this position when it came.
  [traceParent]?: hydroObject;
  // Path of the array that a numeric position belongs to.
  [traceList]?: PropertyKey | PropertyKey[];
};

interface EventObject {
  event: EventListener;
  options: AddEventListenerOptions;
}
type eventType = EventListener | EventObject;
type eventFunctions = Map<string, eventType>;
type lifecycleFn = Function | Function[];
type htmlPart = {
  path: number[];
  attr: string | undefined;
  markers: number[];
  strings: string[]; // static text around the markers
  whole: boolean; // nothing but the single marker
};

const enum Placeholder {
  attribute = "attribute",
  text = "text",
  string = "string",
  isProxy = "isProxy",
  asyncUpdate = "asyncUpdate",
  function = "function",
  template = "template",
  event = "event",
  options = "options",
  observe = "observe",
  getObservers = "getObservers",
  unobserve = "unobserve",
  twoWay = "two-way",
  change = "change",
  radio = "radio",
  checkbox = "checkbox",
  dummy = "-dummy",
  reactiveKey = "hydro-reactive-",
}

const enum NodeType {
  element = 1,
  text = 3,
  cdata = 4,
  document = 9,
  fragment = 11,
}

// Hoisted out of the hot paths: every `window.X` is a global object lookup.
const NodeConstructor = window.Node;
const SHOW_ELEMENT = 0x1; // NodeFilter.SHOW_ELEMENT; LinkeDOM has no NodeFilter

// The Range and its template-context setup are only needed to parse HTML
// strings, so they are created on the first html() parse instead of at module
// evaluation. Apps that only use h() never pay for them, which shortens script
// bootup before first paint.
let fragmentRange: Range | undefined;
function defaultParser(DOMString: string): DocumentFragment {
  if (!fragmentRange) {
    fragmentRange = document.createRange();
    fragmentRange.selectNodeContents(
      typeof fragmentRange.setStart === "function"
        ? document.createElement("template")
        : document,
    );
  }
  const fragment = fragmentRange.createContextualFragment(DOMString);
  // Firefox 159 leaves template-context nodes without a custom element registry.
  if (fragment.ownerDocument === document)
    window.customElements.initialize?.(fragment);
  return fragment;
}

const allNodeChanges = new WeakMap<Text | Element, nodeChanges>(); // Each Node starts with one inline change and upgrades only when needed.
type trackedListener = EventListenerObject & {
  name: string;
  event: EventListener;
  options?: AddEventListenerOptions;
};
type trackedHandlers = trackedListener | trackedListener[];
// Compiled native handlers need no listener registry or per-element cleanup lookup.
let elemEventFunctions: WeakMap<Element, trackedHandlers> | undefined;
function addToOneOrMany<T>(current: T | T[] | undefined, value: T): T | T[] {
  if (current === undefined) return value;
  if (Array.isArray(current)) {
    current.push(value);
    return current;
  }
  return [current, value];
}
function listOf<T>(value: T | T[]): T[] {
  return Array.isArray(value) ? value : [value];
}
type elementIndex<Key> = {
  get(key: Key): Element | Element[] | undefined;
  set(key: Key, value: Element | Element[]): void;
  delete(key: Key): void;
};
function untrackElement<Key>(
  index: elementIndex<Key>,
  key: Key,
  elem: Element,
) {
  const targets = index.get(key);
  if (targets === elem) index.delete(key);
  else if (Array.isArray(targets)) {
    const position = targets.indexOf(elem);
    if (position !== -1) targets.splice(position, 1);
    if (targets.length === 1) index.set(key, targets[0]);
  }
}
function runOneOrMany(value: Function | Function[]) {
  const errors: unknown[] = [];
  for (const fn of listOf(value)) attempt(errors, fn);
  reportErrors(errors);
}
const reactivityMap = new WeakMap<hydroObject, TraceGroup>();
const bindMap = new WeakMap<hydroObject, Element | Element[]>(); // Bind an Element to data. If the data is being unset, the DOM Element disappears too.
// Kept on the Element: a row root has properties anyway, so that costs less than WeakMap entries.
const boundOwners = Symbol(); // Reverse of bindMap: which Proxies an Element is bound to.
const keyedBinding = Symbol();
type ownedElement = Element & {
  [boundOwners]?: hydroObject | hydroObject[];
  [keyedBinding]?: KeyedClassBinding;
};
const onRenderMap = new WeakMap<ReturnType<typeof html>, lifecycleFn>(); // Lifecycle Hook that is being called after rendering
const onCleanupMap = new WeakMap<ReturnType<typeof html>, lifecycleFn>(); // Lifecycle Hook that is being called when unmount function is being called
type treeChangeHandler = (parent: Node) => void;
// Created on first use, so that writes skip the lookup until someone subscribes.
let treeChangeHandlers: WeakMap<Node, Set<treeChangeHandler>> | undefined;
type attributeChangeHandler = (name: string) => void;
let attributeChangeHandlers:
  | WeakMap<Element, Set<attributeChangeHandler>>
  | undefined;
type renderTargets = {
  nodes: ChildNode[];
  connected: boolean[];
  owner?: WeakRef<renderTargets>;
  cleanup?: lifecycleFn;
};
const fragmentToElements = new WeakMap<DocumentFragment, renderTargets>();
// A live binding must not keep its discarded unmount handle or sibling roots alive.
const mountedRoots = new WeakMap<Node, WeakRef<renderTargets>>();
type htmlCacheEntry = {
  dom: DocumentFragment;
  parts: htmlPart[];
  requiresPlainValues: boolean;
};
// Before parsing: false = never cacheable, true = plain values only, null = normal.
const htmlCache = new WeakMap<
  TemplateStringsArray,
  htmlCacheEntry | boolean | null
>();
const prewiredSymbol = Symbol("prewired");
let viewEvents: eventFunctions | undefined;
const isServerSideCached = isServerSide();
const serverRenderUnmounts = new Set<() => void>();

// Every map and flag above lives in module scope, so two copies of hydro-js in
// one page each get their own reactivity registry: elements rendered by one
// instance are invisible to the other's updates. That failure is silent, so
// leave a marker on globalThis and warn when a second instance boots.
// Skipped on the server: SSR toolchains (Vite's ssr/client graphs, Vitest)
// legitimately evaluate the module more than once per realm.
// Keep VERSION in sync with package.json — the build is a plain `tsc`, so
// there is no define step to inject it.
const VERSION = "2.5.0";
/* c8 ignore start */
if (!isServerSideCached) {
  const instanceKey = Symbol.for("hydro-js.instance");
  const registry = globalThis as Record<symbol, string>;
  const previousVersion = registry[instanceKey];

  if (previousVersion === undefined) {
    registry[instanceKey] = VERSION;
  } else {
    console.warn(
      `[hydro-js] Duplicate instances (${previousVersion}, ${VERSION}); ` +
        `separate reactivity state. Deduplicate with \`npm ls hydro-js\`, ` +
        `aligned ranges, or an "overrides" entry.`,
    );
  }
}
/* c8 ignore stop */

let insertBeforeDiffing = false; // Makes sense in Chrome only
let shouldSetReactivity = true;
let ignoreIsConnected = false;
let trackNativeEvents = true;
// Declared before their first use so bundlers can fold them away in apps that never call onRender, onCleanup or onMount.
let calledOnRender = false;
let calledOnCleanup = false;
let elementMounts: WeakMap<Element, elementMount> | undefined;
let initializedViews: WeakSet<Element> | undefined;
type twoWayBinding = {
  node: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  eventName: string;
  handleEvent(): void;
};
let twoWayBindings:
  | WeakMap<Element, twoWayBinding | twoWayBinding[]>
  | undefined;

/* c8 ignore start */
const reactivityRegex = new RegExp(
  isServerSideCached
    ? `\\{\\{([^]*?)\\}\\}|${Placeholder.reactiveKey}([a-zA-Z0-9_.-]+):`
    : `\\{\\{([^]*?)\\}\\}`,
);
/* c8 ignore end */
const HTML_FIND_INVALID = /<(\/?)(html|head|body)(>|\s.*?>)/g;
// A variable right after `<`/`</`, or in attribute-name position (`<p ${x}>`).
const HTML_UNCACHEABLE_POSITION = /<(?:\/?|[^>]*\s)$/;
const HTML_QUOTED_VALUE_POSITION =
  /<[a-zA-Z][\w:-]*(?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+))?)*\s+[^\s"'<>/=]+\s*=\s*(?:"[^"]*|'[^']*)$/;
const HTML_NONPLAIN_VALUE = /[\s"'&=<>`\0]|__hydro/;
const HTML_FIND_TABLE_PART =
  /^<(?:(tr)|(t[dh])|(col)|tbody|thead|tfoot|caption|colgroup)(?=[>\s/])/i;
const newLineRegex = /\n/g;
const propChainRegex = /[\.\[\]]/;
const onEventRegex = /^on/;

// https://html.spec.whatwg.org/#attributes-3
// if value for bool attr is falsy, then remove attr
// INFO: hidden is not really a bool attr, but is making use of the empty string too - except for its distinct "until-found" state. Might consider to add 'translate' (yes and no as string)
const boolAttrSet = new Set(
  (
    "allowfullscreen alpha async autofocus autoplay checked controls default " +
    "defer disabled formnovalidate hidden inert ismap itemscope loop multiple " +
    "muted nomodule novalidate open playsinline readonly required reversed " +
    "selected shadowrootclonable shadowrootcustomelementregistry " +
    "shadowrootdelegatesfocus shadowrootserializable"
  ).split(" "),
);
// Enumerated attributes take "true"/"false" as text, so h() must not assign
// their IDL properties: those coerce nullish to false and "false" to true.
const attributeOnlySet = new Set([...boolAttrSet, "draggable", "spellcheck"]);

function isPrimitive(value: unknown) {
  return value != null && typeof value !== "object" && !isFunction(value);
}
function isTextNode(node: Node): node is Text {
  return isTextType(node.nodeType);
}
function isTextType(type: number) {
  return type === NodeType.text || type === NodeType.cdata;
}
function isNode(node: unknown): node is Node {
  return isObject(node) && node instanceof NodeConstructor;
}
function isDocumentFragment(node: Node): node is DocumentFragment {
  return node.nodeType === 11;
}
function isEventObject(obj: object | unknown): obj is EventObject {
  return (
    isObject(obj) && Placeholder.event in obj && Placeholder.options in obj
  );
}
function isEvent(value: unknown): value is eventType {
  return isFunction(value) || isEventObject(value);
}
function proxyOr(value: unknown, fallback: hydroObject): hydroObject {
  return isObject(value) && isProxy(value) ? value : fallback;
}
/** `true` when running in Node, Deno, Bun, or a DOM shim such as jsdom or happy-dom. */
function isServerSide() {
  return (
    // LinkeDOM reports a Chrome user agent but, unlike browsers, has no NodeFilter.
    !window.NodeFilter ||
    /Node\.js|Deno|Bun|HappyDOM|jsdom/.test(window.navigator.userAgent)
  );
}
let eventFunctionCounter = 0;
function randomText() {
  return `hydro-event-${eventFunctionCounter++}`;
}

/** Connects the incoming tree before `render()` diffs it, so moves can keep focus. Default: `false`. */
function setInsertDiffing(willInsert: boolean): void {
  insertBeforeDiffing = willInsert;
}
/** Turns binding and listener setup in `html` on or off globally. Prefer `createHTMLTag({ reactivity: false })`. */
function setShouldSetReactivity(willSet: boolean): void {
  shouldSetReactivity = willSet;
}
/** Applies updates to detached nodes too and skips cleanup of bindings on removal. Default: `false`. */
function setIgnoreIsConnected(ignore: boolean): void {
  ignoreIsConnected = ignore;
}
/**
 * Chooses whether `h()` records the `on*` properties it sets. Default: `true`.
 * Pass `false` only with `setReuseElements(false)` and without hydration.
 */
function setTrackNativeEvents(track: boolean): void {
  trackNativeEvents = track;
}
function isBoolAttr(key: string, val: unknown) {
  return boolAttrSet.has(key) && !(key === "hidden" && val === "until-found");
}
class KeyedClassBinding {
  constructor(
    readonly key: PropertyKey,
    readonly attach: (key: PropertyKey, node: Element) => string,
    readonly detach: (key: PropertyKey, node: Element) => void,
  ) {}
}
export type { KeyedClassBinding };
// Set on first use, so bundlers can drop the checks in apps without keyedClass.
let usesKeyedClass = false;

/**
 * Selects one item of a list by class. Create it once, outside the row builder,
 * and use the result as a `class` prop in `h()` or JSX.
 *
 * @example
 * const rowClass = keyedClass(selectedId, "active");
 * h("li", { class: rowClass(item.id) }, item.name);
 */
function keyedClass(
  selected: ReadableSignal<PropertyKey | null | undefined>,
  active: string,
  inactive = "",
): (key: PropertyKey) => KeyedClassBinding {
  const signal = rendererSignalKey(selected);
  const nodes = new Map<unknown, Element | Element[]>();
  let current: unknown;
  let stop: (() => void) | undefined;
  usesKeyedClass = true;

  // An empty class string removes the attribute.
  function write(key: unknown, value: string) {
    const targets = nodes.get(key);
    if (Array.isArray(targets)) {
      for (const target of targets)
        setAttribute(target, "class", value || null);
    } else if (targets) setAttribute(targets, "class", value || null);
  }
  function update(released?: true) {
    const previous = current;
    current = released ? undefined : readRendererSignal(signal);
    if (previous !== current) {
      write(previous, inactive);
      write(current, active);
    }
    if (released) {
      nodes.clear();
      stop!();
      stop = undefined;
    }
  }
  function attach(key: PropertyKey, node: Element) {
    if (!stop) {
      current = readRendererSignal(signal);
      stop = subscribeRendererSignal(signal, update);
    }
    nodes.set(key, addToOneOrMany(nodes.get(key), node));
    return key === current ? active : inactive;
  }
  function detach(key: PropertyKey, node: Element) {
    untrackElement(nodes, key, node);
    if (!nodes.size) {
      stop?.();
      stop = undefined;
    }
  }
  return (key) => new KeyedClassBinding(key, attach, detach);
}

function bindKeyedClass(node: ownedElement, binding: KeyedClassBinding) {
  const previous = node[keyedBinding];
  if (previous) previous.detach(previous.key, node);
  const value = binding.attach(binding.key, node);
  node[keyedBinding] = binding;
  // Like write(), "" means no class attribute; a fresh row has none to remove.
  if (value !== "" || node.hasAttribute("class"))
    setAttribute(node, "class", value || null);
}

function setAttribute(node: Element, key: string, val: any): boolean {
  const isBool = isBoolAttr(key, val);
  // Nullish means "no value" - stringifying it would write the literal
  // "null"/"undefined" as the attribute content.
  if (val == null || (isBool && !val)) {
    node.removeAttribute(key);
    notifyAttributeChange(node, key);
    return false;
  }

  node.setAttribute(
    key,
    isFunction(val) && reactiveSymbol in val ? val : isBool ? "" : val,
  );
  notifyAttributeChange(node, key);
  return true;
}
function addEventListener(
  node: Element,
  eventName: string,
  listener: eventType,
) {
  let event: EventListener;
  let options: AddEventListenerOptions | undefined;
  if (isFunction(listener)) {
    event = listener;
  } else {
    event = listener.event;
    const input = listener.options;
    options = {
      capture:
        (input as AddEventListenerOptions | boolean) === true ||
        !!input?.capture,
      once: !!input?.once,
      passive: input?.passive,
      signal: input?.signal,
    };
  }

  const current = (elemEventFunctions ??= new WeakMap()).get(node);
  const isSame = (entry: trackedListener) =>
    entry.name === eventName && sameListener(entry, event, options);
  const existing = current && listOf(current).find(isSame);
  // An object literal: a class instance made diffing rows with events slower.
  const registration = existing ?? {
    name: eventName,
    event,
    options,
    handleEvent: dispatchTrackedEvent,
  };
  node.addEventListener(eventName, registration, options);
  if (!existing)
    elemEventFunctions.set(node, addToOneOrMany(current, registration));
}
function dispatchTrackedEvent(this: trackedListener, event: Event) {
  Reflect.apply(this.event, event.currentTarget, [event]);
}
function sameListener(
  registration: trackedListener,
  event: EventListener,
  options?: AddEventListenerOptions,
) {
  return (
    registration.event === event &&
    !!registration.options?.capture === !!options?.capture
  );
}
function sameCallback(first: Function, second: Function) {
  return (
    first === second ||
    Function.prototype.toString.call(first) ===
      Function.prototype.toString.call(second)
  );
}
function sameRegistration(first: trackedListener, second: trackedListener) {
  const options = first.options;
  const previous = second.options;
  return (
    !options?.once &&
    !previous?.once &&
    !!options?.capture === !!previous?.capture &&
    options?.passive === previous?.passive &&
    options?.signal === previous?.signal &&
    sameCallback(first.event, second.event)
  );
}

function getEventHandler(value: unknown): EventListener | undefined {
  return isFunction(value)
    ? (value as EventListener)
    : isEventObject(value)
      ? value.event
      : undefined;
}
// One shared string per name: the browser looks up a fresh copy more slowly.
const eventNames = new Map<string, string>();
function bindEvent(
  node: Element,
  attribute: string,
  value: eventType,
  previous?: unknown,
  removeAttribute = true,
) {
  let eventName = eventNames.get(attribute);
  if (eventName === undefined) {
    eventName = attribute.replace(onEventRegex, "");
    eventNames.set(attribute, eventName);
  }
  const previousHandler = getEventHandler(previous);
  if (previousHandler)
    removeTrackedEventListener(node, eventName, previousHandler);
  if (removeAttribute) node.removeAttribute(attribute);
  addEventListener(node, eventName, value);
}
function removeTrackedEventListener(
  node: Element,
  eventName: string,
  handler: EventListener,
) {
  if (!elemEventFunctions) return;
  const handlers = elemEventFunctions.get(node);
  if (!handlers) return;

  const remaining: trackedListener[] = [];
  for (const entry of listOf(handlers)) {
    if (entry.name === eventName && entry.event === handler)
      removeRegistrations(node, entry);
    else remaining.push(entry);
  }
  if (remaining.length === 0) elemEventFunctions.delete(node);
  else
    elemEventFunctions.set(
      node,
      remaining.length === 1 ? remaining[0] : remaining,
    );
}

function removeRegistrations(node: Element, handlers: trackedHandlers) {
  for (const entry of listOf(handlers))
    node.removeEventListener(entry.name, entry, entry.options?.capture);
}

function purgeTrackedEventListeners(node: Element) {
  if (!elemEventFunctions) return;
  const handlers = elemEventFunctions.get(node);
  if (!handlers) return;
  removeRegistrations(node, handlers);
  elemEventFunctions.delete(node);
}

function trackBoundElement(proxy: hydroObject, elem: ownedElement) {
  const owners = elem[boundOwners];
  if (owners === proxy || (Array.isArray(owners) && owners.includes(proxy)))
    return;
  // An array can itself be an owner, even without a Proxy on deep paths.
  elem[boundOwners] =
    !owners && Array.isArray(proxy) ? [proxy] : addToOneOrMany(owners, proxy);
  bindMap.set(proxy, addToOneOrMany(bindMap.get(proxy), elem));
}

function firstBoundElement(proxy: hydroObject) {
  const elements = bindMap.get(proxy);
  return Array.isArray(elements) ? elements[0] : elements;
}

function removeBoundElements(proxy: hydroObject) {
  const elements = bindMap.get(proxy);
  if (!elements) return;
  bindMap.delete(proxy);
  const errors: unknown[] = [];
  for (const elem of listOf(elements)) removeRenderTarget(elem, false, errors);
  reportErrors(errors);
}

type HTMLRoot = Element | DocumentFragment | Text;

/**
 * Creates real DOM nodes from trusted markup. Returns the element for one root
 * node, a `DocumentFragment` for several, or an empty `Text`. Specify the root
 * with `html<HTMLButtonElement>` only when you know its type.
 *
 * Slots accept signals (live), nodes, arrays of nodes, event handlers
 * (`onclick=${fn}`), and `two-way=${signal}` on form fields.
 *
 * - Plain strings are parsed as HTML. Use a signal or an `h()` child for text.
 *   `{{key}}` in them is still replaced with `hydro.key` during binding.
 * - `false` prints "false". Use `condition ? node : ""`, or `ternary()` if live.
 * - Functions are not live expressions. Use `computed()` or `ternary()`.
 *
 * @example
 * html`<button onclick=${() => count((n) => n + 1)}>Clicked ${count}</button>`;
 */
function html(htmlArray: TemplateStringsArray, ...variables: any[]): HTMLRoot;
function html<Root extends HTMLRoot>(
  htmlArray: TemplateStringsArray,
  ...variables: any[]
): Root;
function html(htmlArray: TemplateStringsArray, ...variables: any[]): HTMLRoot {
  return (
    createCachedHTML(htmlArray, variables) ?? buildHTML(htmlArray, variables)
  );
}

type htmlPolicy = { createHTML(markup: string): object | string };
type htmlTagOptions = { policy?: htmlPolicy; reactivity?: boolean };

/** Creates an `html` tag with its own Trusted Types policy or with binding setup turned off. */
function createHTMLTag(
  policyOrOptions: htmlPolicy | htmlTagOptions,
): typeof html {
  const { policy, reactivity }: htmlTagOptions =
    "createHTML" in policyOrOptions
      ? { policy: policyOrOptions }
      : policyOrOptions;
  return <Root extends HTMLRoot>(
    htmlArray: TemplateStringsArray,
    ...variables: any[]
  ) => buildHTML(htmlArray, variables, policy, reactivity) as Root;
}

function buildHTML(
  htmlArray: TemplateStringsArray,
  variables: any[],
  policy?: htmlPolicy,
  reactivity?: boolean,
): ReturnType<typeof html> {
  const deferred = reactivity === true ? undefined : viewEvents;
  const eventFunctions: eventFunctions = deferred ?? new Map();
  const insertNodes: Node[] = []; // Nodes, that will be added after the parsing
  const template = `<${Placeholder.template} id="lbInsertNodes"></${Placeholder.template}>`;

  const resolvedVariables = new Array<string>(variables.length);
  for (let i = 0; i < variables.length; i++) {
    const variable = variables[i];

    if (isNode(variable)) {
      insertNodes.push(variable);
      resolvedVariables[i] = template;
    } else if (variable == null) {
      resolvedVariables[i] = "";
    } else if (isPrimitive(variable) || reactiveSymbol in variable) {
      resolvedVariables[i] = String(variable);
    } else if (isEvent(variable)) {
      const funcName = randomText();
      eventFunctions.set(funcName, variable);
      resolvedVariables[i] = funcName;
    } else if (Array.isArray(variable)) {
      resolvedVariables[i] = variable
        .map((item) => {
          if (!isNode(item)) return item;
          insertNodes.push(item);
          return template;
        })
        .join("");
    } else if (isObject(variable)) {
      let result = "";
      for (const [key, value] of Object.entries(variable)) {
        if (isEvent(value)) {
          const funcName = randomText();
          eventFunctions.set(funcName, value);
          result += `${key}="${funcName}"`;
        } else {
          result += `${key}="${value}"`;
        }
      }
      resolvedVariables[i] = result;
    }
  }

  // Find elements <html|head|body>, as they cannot be created by the parser. Replace them by fake Custom Elements and replace them afterwards.
  const markup = String.raw(htmlArray, ...resolvedVariables).trim();
  const DOMString = markup.replace(
    HTML_FIND_INVALID,
    `<$1$2${Placeholder.dummy}$3`,
  );
  const DOM = parser(DOMString, policy);

  // Delay Element iteration and manipulation after the elements have been added to the DOM.
  if (DOMString !== markup) restoreInvalidTags(DOM);
  if (insertNodes.length) {
    let index = 0;
    for (const template of DOM.querySelectorAll("template[id^=lbInsertNodes]"))
      template.replaceWith(insertNodes[index++]);
  }
  if (!deferred && (reactivity ?? shouldSetReactivity))
    setReactivity(DOM, eventFunctions);

  return parsedHTML(DOM, reactivity === true);
}
function parser(DOMString: string, policy?: htmlPolicy) {
  const markup = policy ? (policy.createHTML(DOMString) as string) : DOMString;
  const part = HTML_FIND_TABLE_PART.exec(DOMString.trimStart());
  if (!part) return defaultParser(markup);
  // Only inside its parent does the parser accept a part of a table.
  return parseTableFragment(
    part[1] ? "tbody" : part[2] ? "tr" : part[3] ? "colgroup" : "table",
    markup,
  );
}
function parseTableFragment(parentName: string, DOMString: string) {
  const parent = document.createElement(parentName);
  parent.innerHTML = DOMString;
  const fragment = document.createDocumentFragment();
  fragment.append(...parent.childNodes);
  return fragment;
}
function isReactiveValue(value: unknown): value is reactiveObject<any> {
  return (isObject(value) || isFunction(value)) && reactiveSymbol in value;
}
function containsReactiveMarker(value: string) {
  return (
    value.includes("{{") ||
    /* c8 ignore next */
    (isServerSideCached && value.includes(Placeholder.reactiveKey))
  );
}
function startsWithReactiveMarker(value: string) {
  return (
    value.startsWith("{{") ||
    (isServerSideCached && value.startsWith(Placeholder.reactiveKey))
  );
}
function containsReactiveValue(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsReactiveValue);
  if (isReactiveValue(value)) return true;
  if (typeof value === "string") return containsReactiveMarker(value);
  if (isObject(value) && !isNode(value)) {
    return Object.values(value).some(containsReactiveValue);
  }
  return false;
}
function containsParsedHTML(value: string) {
  return value.includes("<") || containsReactiveMarker(value);
}
// Decided by the static strings alone, so it runs once per template.
function templateCacheMode(htmlArray: TemplateStringsArray) {
  let before = "";
  let requiresPlainValues = false;
  for (let index = 0; index < htmlArray.length; index++) {
    const part = htmlArray[index];
    if (containsReactiveMarker(part)) return false;
    before += part;
    if (index === htmlArray.length - 1) continue;
    if (/&[#a-z0-9]*$/i.test(part)) return false;
    if (HTML_UNCACHEABLE_POSITION.test(before)) {
      if (!HTML_QUOTED_VALUE_POSITION.test(before)) return false;
      requiresPlainValues = true;
    }
  }
  // <html|head|body> need the placeholder elements of the generic path. The
  // joined strings can only over-report a tag split by a variable, which
  // merely skips the cache.
  if (before.search(HTML_FIND_INVALID) !== -1 || before.includes("__hydro"))
    return false;
  return requiresPlainValues ? true : null;
}
function canCacheHTMLVariables(
  variables: unknown[],
  requiresPlainValues: boolean,
) {
  for (const variable of variables) {
    if (isFunction(variable)) continue;
    if (
      typeof variable === "string" &&
      (containsParsedHTML(variable) ||
        (requiresPlainValues &&
          (!variable || HTML_NONPLAIN_VALUE.test(variable))))
    ) {
      return false;
    }
    if (isPrimitive(variable)) continue;
    if (isNode(variable) || Array.isArray(variable)) return false;
    if (
      !isReactiveValue(variable) &&
      (!isEventObject(variable) || containsReactiveValue(variable))
    )
      return false;
  }
  return true;
}
function createCachedHTML(
  htmlArray: TemplateStringsArray,
  variables: unknown[],
): Element | DocumentFragment | Text | undefined {
  if (!shouldSetReactivity) return undefined;

  let cached = htmlCache.get(htmlArray);
  if (cached === undefined) {
    cached = templateCacheMode(htmlArray);
    htmlCache.set(htmlArray, cached);
  }
  if (cached === false) return undefined;
  const requiresPlainValues =
    cached === true || (cached !== null && cached.requiresPlainValues);
  if (!canCacheHTMLVariables(variables, requiresPlainValues)) return undefined;

  if (cached === null || cached === true) {
    const markers = variables.map((_, index) => `__hydro${index}__`);
    const dom = parser(String.raw(htmlArray, ...markers).trim());
    const parts = findHTMLParts(dom);
    if (requiresPlainValues) {
      const found = new Set(parts.flatMap((part) => part.markers));
      if (markers.some((_, index) => !found.has(index))) {
        htmlCache.set(htmlArray, false);
        return undefined;
      }
    }
    cached = { dom, parts, requiresPlainValues };
    htmlCache.set(htmlArray, cached);
  }

  const DOM = cached.dom.cloneNode(true) as DocumentFragment;
  applyCompiledParts(DOM, cached.parts, variables);
  return parsedHTML(DOM, true);
}
const parsedRootId = Symbol();
let parsedRootCounter = 0;
type parsedNode = Node & { [parsedRootId]?: number };
function parsedHTML(
  fragment: DocumentFragment,
  wired?: boolean,
): ReturnType<typeof html> {
  const first = fragment.firstChild;
  if (!first) return document.createTextNode("");
  const node = first.nextSibling ? fragment : (first as Element | Text);
  if (node === first) {
    (fragment as parsedNode)[parsedRootId] = (first as parsedNode)[
      parsedRootId
    ] = ++parsedRootCounter;
  }
  if (wired) markCachedHTMLWired(node);
  return node;
}
type prewirable = Node & Record<symbol, boolean | undefined>;
function markCachedHTMLWired(node: Node) {
  (node as prewirable)[prewiredSymbol] = true;
}
function isViewPrewired(node: Node) {
  return (node as prewirable)[prewiredSymbol] === true;
}
// Keep the form-binding implementation out of static-only template bundles.
const emptyCompiledSelectBindings: Array<() => void> = [];
let compiledSelectBindings: Array<() => void> | undefined;
/** Experimental: runtime target of the `hydro-js-integrations` compiler. Use `html` or `h()` in app code. */
function createCompiledTemplate<T>(
  markup: string,
  setup: (root: Element, values: T) => void,
  policy?: htmlPolicy,
): (values: T) => Element {
  let template: Element | undefined;
  return (values) => {
    if (!template) {
      const fragment = parser(markup, policy);
      const root = fragment.firstChild;
      if (!root || root.nextSibling || root.nodeType !== NodeType.element) {
        throw new TypeError("A compiled template must have one element root");
      }
      template = root as Element;
    }
    const root = template.cloneNode(true) as Element;
    try {
      const previousSelectBindings = compiledSelectBindings;
      compiledSelectBindings = emptyCompiledSelectBindings;
      let selectBindings: Array<() => void>;
      try {
        setup(root, values);
        selectBindings = compiledSelectBindings;
      } finally {
        compiledSelectBindings = previousSelectBindings;
      }
      if (selectBindings !== emptyCompiledSelectBindings) {
        for (const bind of selectBindings) bind();
      }
      markCachedHTMLWired(root);
      return root;
    } catch (error) {
      const errors = [error];
      purgeSubtree(root, errors, undefined, true);
      throw lifecycleError(errors);
    }
  };
}
// `/^on/i` without a RegExp call: compiled templates check every binding.
function isEventName(attribute: string) {
  return (
    (attribute.charCodeAt(0) | 32) === 111 &&
    (attribute.charCodeAt(1) | 32) === 110
  );
}
/** Experimental: runtime target of the `hydro-js-integrations` compiler. Use `html` or `h()` in app code. */
function bindCompiledValue(
  node: Element | Text,
  value: unknown,
  attribute?: string,
): void {
  if (
    usesKeyedClass &&
    attribute === "class" &&
    value instanceof KeyedClassBinding
  ) {
    bindKeyedClass(node as Element, value);
    return;
  }
  if (attribute !== undefined && isEventName(attribute)) {
    if (value != null && (!isFunction(value) || reactiveSymbol in value)) {
      throw new TypeError(
        "Compiled event props require non-reactive functions or nullish values",
      );
    }
    // attributeOnlySet holds no on* names, so only the property check applies.
    if (!isElementProperty(node as Element, attribute, false)) {
      throw new TypeError(`Unknown compiled event property ${attribute}`);
    }
    // A keyed store hits V8's store IC; Reflect.set takes the generic runtime
    // path. Strict mode still throws a TypeError for getter-only properties.
    (node as unknown as Record<string, unknown>)[attribute] = value;
    if (value != null) trackNativeEvent(node as Element, attribute);
    return;
  }
  if (isReactiveValue(value)) {
    if (
      attribute === Placeholder.twoWay &&
      compiledSelectBindings !== undefined &&
      node instanceof window.HTMLSelectElement
    ) {
      if (compiledSelectBindings === emptyCompiledSelectBindings) {
        compiledSelectBindings = [];
      }
      const marker = String(value);
      compiledSelectBindings.push(() =>
        setReactivitySingle(node, Placeholder.twoWay, marker),
      );
      return;
    }
    const compiledAttribute =
      attribute !== undefined &&
      attribute !== "bind" &&
      attribute !== Placeholder.twoWay;
    if (wireReactiveValue(node, value, attribute, compiledAttribute)) return;
    if (attribute === undefined) {
      node.nodeValue = String(value);
      setReactivitySingle(node as Text);
    } else {
      setReactivitySingle(
        node as Element,
        attribute,
        String(value),
        compiledAttribute,
      );
    }
    return;
  }
  if (attribute === undefined) {
    if (
      value !== null &&
      (typeof value === "object" || typeof value === "function")
    ) {
      throw new TypeError(
        "Compiled text bindings require primitives or Hydro reactive values",
      );
    }
    node.nodeValue = String(value);
    return;
  }
  if (attribute === "bind") {
    throw new TypeError("A compiled bind prop requires a Hydro reactive value");
  }
  const elem = node as Element;
  if (
    isElementProperty(elem, attribute, false) &&
    !attributeOnlySet.has(attribute)
  ) {
    if (!Reflect.set(elem, attribute, value)) {
      throw new TypeError(`Cannot set compiled property ${attribute}`);
    }
  } else {
    setAttribute(elem, attribute, value);
  }
}
function findHTMLParts(
  node: Node,
  parts: htmlPart[] = [],
  parentPath: number[] = [],
) {
  let index = 0;
  for (let child = node.firstChild; child; child = child.nextSibling) {
    const path = [...parentPath, index++];
    if (isTextNode(child)) addHTMLPart(parts, path, child.nodeValue!);
    else if (child.nodeType === NodeType.element) {
      const elem = child as Element;
      for (const attr of elem.getAttributeNames())
        addHTMLPart(parts, path, elem.getAttribute(attr)!, attr);
      findHTMLParts(elem, parts, path);
    }
  }
  return parts;
}
function addHTMLPart(
  parts: htmlPart[],
  path: number[],
  value: string,
  attr?: string,
) {
  // Splitting with a group alternates static text and marker indexes.
  const pieces = value.split(/__hydro(\d+)__/);
  if (pieces.length === 1) return;
  const strings = [pieces[0]];
  const markers: number[] = [];
  for (let index = 1; index < pieces.length; index += 2) {
    markers.push(Number(pieces[index]));
    strings.push(pieces[index + 1]);
  }
  parts.push({
    path,
    attr,
    markers,
    strings,
    whole: markers.length === 1 && value === `__hydro${markers[0]}__`,
  });
}
function joinHTMLPart({ strings, markers }: htmlPart, variables: unknown[]) {
  let value = strings[0];
  for (let slot = 0; slot < markers.length; slot++)
    value += String(variables[markers[slot]]) + strings[slot + 1];
  return value;
}
function hasReactiveMarkerValue(markers: number[], variables: unknown[]) {
  return markers.some((index) => isReactiveValue(variables[index]));
}
function resolveCompiledPath(root: DocumentFragment, path: number[]) {
  let node: Node = root;
  for (let level = 0; level < path.length; level++) {
    // firstChild/nextSibling beats childNodes[i]: no live NodeList round trip
    // per step, and template paths are short.
    let child = node.firstChild!;
    for (let index = path[level]; index > 0; index--)
      child = child.nextSibling!;
    node = child;
  }
  return node;
}
function applyCompiledParts(
  root: DocumentFragment,
  parts: htmlPart[],
  variables: unknown[],
) {
  let selectBindings: selectBinding[] | undefined;
  // Resolve every Node before applying any part: a part that inserts Nodes
  // would otherwise shift the child indexes of later parts.
  const nodes = parts.map((part) => resolveCompiledPath(root, part.path));
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const node = nodes[p];
    const { attr, markers } = part;

    // Whole slot is exactly one reactive variable (`${value}` / `x="${value}"`),
    // which is the common case: wire it straight from the key chain instead of
    // stringifying it and parsing the {{...}} marker back out of the DOM.
    const variable = variables[markers[0]];
    if (
      part.whole &&
      isReactiveValue(variable) &&
      wireReactiveValue(node as Element | Text, variable, attr)
    )
      continue;
    if (
      markers.length === 1 &&
      attr?.startsWith("on") &&
      !isReactiveValue(variable) &&
      isEvent(variable)
    ) {
      bindEvent(node as Element, attr, variable);
      continue;
    }

    const value = part.whole ? String(variable) : joinHTMLPart(part, variables);
    if (attr === undefined) {
      (node as Text).nodeValue = value;
      if (hasReactiveMarkerValue(markers, variables)) {
        setReactivitySingle(node as Text);
      }
      continue;
    }

    const elem = node as Element;
    if (hasReactiveMarkerValue(markers, variables)) {
      if (
        attr === Placeholder.twoWay &&
        elem instanceof window.HTMLSelectElement
      ) {
        (selectBindings ??= []).push([elem, value]);
      } else {
        setReactivitySingle(elem, attr, value);
      }
    } else {
      setAttribute(elem, attr, value);
    }
  }
  wireSelectBindings(selectBindings);
}
// Fast path for a slot that is exactly one reactive value. Returns false when
// the value needs the generic (string parsing) path in setReactivitySingle.
function textOf(value: unknown) {
  return String(isObject(value) ? JSON.stringify(value) : (value ?? ""));
}
function wireReactiveValue(
  node: Element | Text,
  variable: reactiveObject<any>,
  key?: string,
  compiledAttribute?: boolean,
): boolean {
  const keys = keysOf(variable);
  const [resolvedValue, resolvedObj] = resolveObject(keys);
  // Test the target: walking a Proxy's prototype chain is slow.
  if (isObject(resolvedValue) && isNode(rawOf(resolvedValue))) return false;
  // A reactive value may itself hold further {{...}} markers, which only the
  // generic path resolves recursively.
  if (
    typeof resolvedValue === Placeholder.string &&
    containsReactiveMarker(resolvedValue)
  ) {
    return false;
  }

  if (key === undefined) {
    const text = textOf(resolvedValue);
    node.nodeValue = text;
    setTraces(node, keys, resolvedObj);
    return true;
  }

  const elem = node as Element;
  if (key === "bind") {
    elem.removeAttribute(key);
    trackBoundElement(proxyOr(resolvedValue, resolvedObj), elem);
    return true;
  }

  if (
    key === Placeholder.twoWay ||
    resolvedValue == null ||
    isObject(resolvedValue) ||
    isFunction(resolvedValue)
  ) {
    return false;
  }

  const applied = setAttribute(elem, key, resolvedValue);
  const length =
    applied && !isBoolAttr(key, resolvedValue)
      ? String(resolvedValue).length
      : 0;
  setTraces(elem, keys, resolvedObj, 0, length, key, compiledAttribute);
  return true;
}
function restoreInvalidTags(elem: DocumentFragment) {
  const walker = document.createTreeWalker(elem, SHOW_ELEMENT);
  const nodes: Element[] = [];
  let node: Element | null;
  while ((node = walker.nextNode() as Element | null)) {
    if (node.localName.endsWith(Placeholder.dummy)) nodes.push(node);
  }

  for (const node of nodes) {
    const tag = node.localName.replace(Placeholder.dummy, "");
    const replacement = document.createElement(tag);

    /* c8 ignore next 3 */
    for (const key of node.getAttributeNames()) {
      replacement.setAttribute(key, node.getAttribute(key)!);
    }
    replacement.append(...node.childNodes);
    node.replaceWith(replacement);
  }
}
/* c8 ignore start */
type FragmentCase = { children: ReturnType<typeof h>[] };
function wireViewHChild(elem: Element | DocumentFragment, child: unknown) {
  const keys = keysOf(child as object);
  const [resolvedValue, resolvedObj] = resolveObject(keys);
  if (isNode(resolvedValue)) return false;

  const textNode = document.createTextNode(textOf(resolvedValue));
  elem.appendChild(textNode);
  setTraces(textNode, keys, resolvedObj);
  return true;
}
/**
 * Hyperscript and classic JSX factory: `h("button", { onclick: save }, "Save")`.
 * Children are text or nodes, not HTML. `{{key}}` in text is still a binding.
 *
 * - Event props are the lowercase DOM properties (`onclick`, `oninput`), not
 *   `onClick`. For custom events use `html` or `addEventListener`.
 * - `null` and `false` children print as text. Use `condition ? node : ""`.
 */
function h(
  name: string | ((...args: any[]) => ReturnType<typeof h>) | FragmentCase,
  props: Record<keyof any, any> | null,
  ...children: Array<any>
): ReturnType<typeof html> {
  if (isFunction(name)) return name({ ...props, children });

  const isFragment = typeof name !== "string";
  const elem = isFragment
    ? document.createDocumentFragment()
    : props?.["is"] === undefined
      ? document.createElement(name)
      : document.createElement(name, { is: props["is"] });
  const viewElements = !!viewEvents;
  let viewPrewired = viewElements;
  let needsScan = false;
  for (const i in props) {
    const value = props[i];
    if (
      usesKeyedClass &&
      i === "class" &&
      value instanceof KeyedClassBinding &&
      !isFragment
    ) {
      bindKeyedClass(elem as Element, value);
      continue;
    }
    const isReactive = viewElements && isReactiveValue(value);
    if (isReactive || (viewElements && i === "bind")) {
      // Properties and boolean attributes are assigned below.
      if (
        isReactive &&
        (i === "bind" ||
          !(i === Placeholder.twoWay || i in elem || boolAttrSet.has(i))) &&
        wireReactiveValue(elem as Element, value, i)
      )
        continue;
      viewPrewired = false;
    } else if (
      !viewElements &&
      !needsScan &&
      (i === "bind" || i === Placeholder.twoWay || containsReactiveValue(value))
    ) {
      needsScan = true;
    }
    if (isElementProperty(elem, i, isFragment) && !attributeOnlySet.has(i)) {
      (elem as any)[i] = value;
      if (!isFragment && i.startsWith("on") && isFunction(value))
        trackNativeEvent(elem as Element, i);
    } else {
      setAttribute(elem as HTMLElement, i, value);
    }
  }

  if (isFragment) {
    children = name.children;
  }
  // Manual scan: `children.some((i) => Array.isArray(i))` allocates a closure
  // per element, which is per row * per tag in a list render.
  let hasNestedChildren = false;
  for (let index = 0; index < children.length; index++) {
    if (Array.isArray(children[index])) {
      hasNestedChildren = true;
      break;
    }
  }
  const flatChildren = hasNestedChildren ? children.flat(Infinity) : children;
  for (let index = 0; index < flatChildren.length; index++) {
    const child = flatChildren[index];
    let childIsNode = false;
    if (viewElements) {
      childIsNode = isNode(child);
      if (childIsNode) {
        if (!isViewPrewired(child)) viewPrewired = false;
      } else if (isReactiveValue(child)) {
        if (wireViewHChild(elem, child)) continue;
        viewPrewired = false;
      }
    } else if (!needsScan) {
      childIsNode = isNode(child);
      needsScan = childIsNode
        ? !isViewPrewired(child as Node)
        : containsReactiveValue(child);
    }
    childIsNode ? elem.appendChild(child as Node) : elem.append(child);
  }
  if (!viewElements) {
    if (needsScan) setReactivity(elem);
    markCachedHTMLWired(elem);
  } else if (viewPrewired) {
    markCachedHTMLWired(elem);
  }
  return elem;
}
// `prop in element` walks the whole prototype chain across the JS/DOM
// boundary. The answer only depends on the element interface, so cache it per
// constructor - a not yet defined custom element never shares an entry with
// the upgraded one, and customized built-ins keep their own entry.
const elementProperties = new WeakMap<Function, Map<string, boolean>>();
const nativeEventNames = Symbol();
type jsxEventElement = Element & { [nativeEventNames]?: string | string[] };
function trackNativeEvent(elem: jsxEventElement, name: string) {
  if (trackNativeEvents)
    elem[nativeEventNames] = addToOneOrMany(elem[nativeEventNames], name);
}
function isElementProperty(
  elem: Element | DocumentFragment,
  prop: string,
  isFragment: boolean,
) {
  if (isFragment) return prop in elem;

  const interfaceConstructor = elem.constructor;
  let properties = elementProperties.get(interfaceConstructor);
  if (!properties) {
    properties = new Map();
    elementProperties.set(interfaceConstructor, properties);
  }
  let known = properties.get(prop);
  if (known === undefined) {
    known = prop in elem;
    properties.set(prop, known);
  }
  return known;
}
/* c8 ignore end */
type selectBinding = [HTMLSelectElement, string];
function wireSelectBindings(bindings: selectBinding[] | undefined) {
  if (!bindings) return;
  for (const [select, value] of bindings) {
    setReactivitySingle(select, Placeholder.twoWay, value);
  }
}
/**
 * Wires `{{ key }}` markers in existing DOM to `hydro.key`. Listeners are looked
 * up by attribute value: `onclick="save"` uses `{ save: () => {} }`.
 */
function setReactivity(
  DOM: ReturnType<typeof html>,
  eventFunctions?: eventFunctions | Record<string, eventType>,
) {
  if (isTextNode(DOM)) {
    setReactivitySingle(DOM);
    return;
  }

  let selectBindings: selectBinding[] | undefined;
  // A depth-first walk instead of a NodeIterator: it sees nodes inserted while
  // wiring (LinkeDOM's iterator is not live), leaves no iterator registered on
  // the document, and only descends into elements and fragments.
  let node: Node | null = DOM;
  while (node) {
    const parent: Node | null = node === DOM ? null : node.parentNode;
    const following: Node | null = parent ? node.nextSibling : null;
    const type = node.nodeType;
    let next: Node | null = null;
    if (type === NodeType.element) {
      const elem = node as Element;
      for (const key of elem.getAttributeNames()) {
        // Set functions
        const val = elem.getAttribute(key)!;
        if (eventFunctions && key.startsWith("on")) {
          if (!(eventFunctions instanceof Map)) {
            eventFunctions = new Map(Object.entries(eventFunctions));
          }
          const event = eventFunctions.get(val);
          if (event) {
            bindEvent(elem, key, event);
            continue;
          }
        }
        if (
          key === Placeholder.twoWay &&
          elem instanceof window.HTMLSelectElement
        ) {
          (selectBindings ??= []).push([elem, val]);
        } else {
          setReactivitySingle(elem, key, val);
        }
      }
      next = elem.firstChild;
    } else if (isTextType(type)) {
      if (containsReactiveMarker(node.nodeValue!))
        setReactivitySingle(node as Text);
    } else if (type === NodeType.fragment) {
      next = node.firstChild;
    }

    if (parent && node.parentNode !== parent) {
      node = parent;
      next = following;
    }
    while (!next && node && node !== DOM) {
      next = node.nextSibling;
      node = node.parentNode;
    }
    node = next;
  }
  wireSelectBindings(selectBindings);
}
function setReactivitySingle(node: Text): void; // TS function overload
function setReactivitySingle(
  node: Element,
  key: string,
  val: string,
  compiledAttribute?: boolean,
): void;
function setReactivitySingle(
  node: Element | Text,
  key?: string,
  val?: string,
  compiledAttribute?: boolean,
): void {
  let attr_OR_text: string, match: RegExpMatchArray | null;
  let twoWay = false;

  if (!key) {
    attr_OR_text = node.nodeValue!; // nodeValue is (always) defined on Text Nodes
  } else {
    attr_OR_text = val!;
    if (attr_OR_text === "") {
      // e.g. checked attribute or two-way attribute
      attr_OR_text = key;

      if (startsWithReactiveMarker(attr_OR_text)) {
        (node as Element).removeAttribute(attr_OR_text);
      }
    }
  }

  if (!containsReactiveMarker(attr_OR_text)) {
    return;
  }
  const previous = allNodeChanges.get(node);
  if (previous) releaseParsedText(node, key, previous);

  while ((match = attr_OR_text.match(reactivityRegex))) {
    // attr_OR_text will be altered in every iteration

    const [hydroMatch, hydroCurlyPath, hydroPath] = match;
    const properties = (hydroCurlyPath ?? hydroPath)
      .trim()
      .replace(newLineRegex, "")
      .split(propChainRegex)
      .filter(Boolean);
    const [resolved, resolvedObj] = resolveObject(properties);
    const resolvedValue =
      compiledAttribute && (isObject(resolved) || isFunction(resolved))
        ? null
        : resolved;
    const start = match.index!;
    let end = start;

    if (isNode(resolvedValue)) {
      const parent = node.parentNode;
      node.nodeValue = attr_OR_text.replace(hydroMatch, "");
      node.after(resolvedValue);
      if (parent) notifyTreeChange(parent);
      setTraces(
        resolvedValue as Element | Text,
        properties,
        resolvedObj,
        undefined,
        NODE_SLOT,
        key,
      );
      return;
    }

    // Set Text or set Attribute
    if (isTextNode(node)) {
      const text = textOf(resolvedValue);
      attr_OR_text =
        attr_OR_text.slice(0, start) +
        text +
        attr_OR_text.slice(start + hydroMatch.length);
      node.nodeValue = attr_OR_text;
      end += text.length;
    } else {
      if (key === "bind") {
        attr_OR_text = attr_OR_text.replace(hydroMatch, "");
        node.removeAttribute(key);

        trackBoundElement(proxyOr(resolvedValue, resolvedObj), node);
        continue;
      } else if (key === Placeholder.twoWay) {
        if (isFormField(node)) {
          writeTwoWayValue(node, resolvedValue, true);
          twoWay = true; // Wired after setTraces below: the handler writes through the trace.
        }

        attr_OR_text = attr_OR_text.replace(hydroMatch, "");
        node.removeAttribute(Placeholder.twoWay);
      } else if (isEvent(resolvedValue)) {
        attr_OR_text = attr_OR_text.replace(hydroMatch, "");
        bindEvent(node, key!, resolvedValue);
      } else if (isObject(resolvedValue)) {
        // Case: setting attrs on Element - <p ${props}>

        attr_OR_text = attr_OR_text.replace(hydroMatch, "");
        for (const [subKey, subVal] of Object.entries(resolvedValue)) {
          const event = isEvent(subVal);
          if (event) {
            bindEvent(node, subKey, subVal, undefined, false);
            // Whole-object replacements may add keys not present at setup.
            setTraces(
              node,
              [...properties, properties[properties.length - 1]],
              resolvedValue as hydroObject,
              start,
              start,
              subKey,
            );
            end = start;
          } else if (
            setAttribute(node, subKey, subVal) &&
            !isBoolAttr(subKey, subVal)
          ) {
            end = start + String(subVal).length;
          } else end = start;
          setTraces(
            node,
            [...properties, subKey],
            resolvedValue as hydroObject,
            start,
            end,
            subKey,
          );
        }

        continue; // As we set all Mappings via subKeys
      } else {
        const value = String(resolvedValue);
        const prefix = attr_OR_text.slice(0, start);
        const suffix = attr_OR_text.slice(start + hydroMatch.length);
        attr_OR_text = prefix + value + suffix;
        const written = prefix || suffix ? attr_OR_text : resolvedValue;
        if (setAttribute(node, key!, written)) {
          if (!isBoolAttr(key!, written)) end += value.length;
        } else {
          attr_OR_text = prefix + suffix;
        }
      }
    }

    const change = setTraces(
      node,
      properties,
      resolvedObj,
      start,
      end,
      key,
      compiledAttribute,
    );
    if (twoWay) {
      changeAttrVal(node as HTMLInputElement, change);
      twoWay = false;
    }
  }
}
// Parsing a text or attribute again rewrites what its old bindings index into.
function releaseParsedText(
  node: Element | Text,
  attr: string | undefined,
  changes: nodeChanges,
) {
  let stale: nodeChange[] | undefined;
  if (!Array.isArray(changes)) {
    if (changes.attr === attr && changes.end !== NODE_SLOT) stale = [changes];
  } else {
    for (const change of changes) {
      if (change.attr === attr && change.end !== NODE_SLOT)
        (stale ??= []).push(change);
    }
  }
  if (!stale) return;
  untrackNodeChanges(node, stale);
  for (const change of stale) {
    const { owner, key } = change;
    const head = reactivityMap.get(owner);
    for (let group = head; group; group = group[nextGroup]) {
      const entry = group[key];
      if (entry instanceof Map) {
        const bound = entry.get(node);
        if (!bound || !listOf(bound).includes(change)) continue;
        const rest = listOf(bound).filter((other) => other !== change);
        if (rest.length) entry.set(node, rest.length === 1 ? rest[0] : rest);
        else entry.delete(node);
        if (entry.size) break;
      } else if (entry !== change) continue;
      if (group[traceCount] === 1) {
        group[key] = undefined;
        unlinkGroup(owner, group, head);
      } else deleteTrace(group, key);
      break;
    }
  }
}
function isFormField(
  node: Node,
): node is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  return (
    node instanceof window.HTMLInputElement ||
    node instanceof window.HTMLSelectElement ||
    node instanceof window.HTMLTextAreaElement
  );
}
// Same behavior as v-model in https://v3.vuejs.org/guide/forms.html#basic-usage
function writeTwoWayValue(
  node: HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement,
  value: any,
  initial: boolean,
) {
  if (
    node instanceof window.HTMLInputElement &&
    node.type === Placeholder.radio
  ) {
    node.checked = initial
      ? node.value === value
      : Array.isArray(value)
        ? value.includes(node.name)
        : String(value) === node.value;
  } else if (
    node instanceof window.HTMLInputElement &&
    node.type === Placeholder.checkbox
  ) {
    node.checked = value;
  } else if (node instanceof window.HTMLSelectElement && node.multiple) {
    const values = new Set(
      Array.isArray(value)
        ? value.map(String)
        : value == null
          ? []
          : [String(value)],
    );
    for (const option of node.options) {
      const selected = values.has(option.value);
      if (option.selected !== selected) option.selected = selected;
    }
  } else {
    node.value = value;
  }
}
function changeAttrVal(
  node: HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement,
  change: nodeChange,
) {
  const isInput = node instanceof window.HTMLInputElement;
  const isChecked = isInput && node.type === Placeholder.checkbox;
  const eventName =
    node instanceof window.HTMLTextAreaElement ||
    (isInput && !isChecked && node.type !== Placeholder.radio)
      ? "input"
      : Placeholder.change;
  const binding: twoWayBinding = {
    node,
    eventName,
    handleEvent: changeHandler,
  };
  const bindings = (twoWayBindings ??= new WeakMap());
  bindings.set(node, addToOneOrMany(bindings.get(node), binding));
  node.addEventListener(eventName, binding);
  onCleanup(() => {
    binding.node.removeEventListener(eventName, binding);
    bindings.delete(binding.node);
  }, node);

  // Writes to the trace's current Proxy: adoptBindings retargets it when the
  // bound object is replaced, so input keeps reaching the live object.
  function changeHandler() {
    const node = binding.node;
    const changes = allNodeChanges.get(node);
    if (Array.isArray(changes) ? !changes.includes(change) : changes !== change)
      return;

    let value: string | boolean | string[];
    if (node instanceof window.HTMLSelectElement && node.multiple) {
      value = [];
      for (const option of node.options) {
        if (option.selected) value.push(option.value);
      }
    } else {
      value = isChecked ? (node as HTMLInputElement).checked : node.value;
    }
    Reflect.set(change.owner, change.key, value);
  }
}
type attributeBinding = {
  readonly attribute: string | undefined;
  readonly source: hydroObject | undefined;
};
/** Returns a read-only snapshot of the attribute bindings on one element. */
function getAttributeBindings(element: Element): readonly attributeBinding[] {
  const changes = allNodeChanges.get(element);
  if (!changes) return [];
  return listOf(changes).map(({ attr, owner, source }) => ({
    attribute: attr,
    source:
      (source !== undefined && reactiveAliases?.get(owner)?.get(source)) ||
      hydroToReactive.get(owner),
  }));
}
function trackNodeChange(change: nodeChange) {
  const { node } = change;
  allNodeChanges.set(node, addToOneOrMany(allNodeChanges.get(node), change));
}
function setTraces(
  node: Text | Element,
  path: PropertyKey[],
  resolvedObj: hydroObject,
  start?: number,
  end?: number,
  key?: string,
  compiledAttribute?: boolean,
): nodeChange {
  const hydroKey = String(path[path.length - 1]);
  const change: nodeChange =
    end === undefined
      ? { owner: resolvedObj, key: hydroKey, node }
      : { owner: resolvedObj, key: hydroKey, node, start, end, attr: key };
  if (reactiveAliases && path.length > 1 && reactiveAliases.has(hydro[path[0]]))
    change.source = path[0];
  if (compiledAttribute) change.compiled = true;

  trackNodeChange(change);

  const index = traceIndex(path[path.length - 2]);
  const first = reactivityMap.get(resolvedObj);
  let traces = groupAt(first, index);
  if (!traces) {
    traces = createGroup(resolvedObj, index, first);
    // The common data[index].field path needs only the signal key.
    if (typeof index === "number" && path.length > 2)
      traces[traceList] = path.length === 3 ? path[0] : path.slice(0, -2);
  }
  const before = traces[hydroKey];
  // Looked up first: a second binding moves the queue to a new Map.
  const queue = before && domQueues.get(before);
  addTrace(traces, change);
  if (queue) {
    const added =
      before instanceof Map
        ? before.get(node) === change
        : before.node !== node;
    if (added) (queue.added ??= new WeakMap()).set(node, queue.last);
  }
  return change;
}
function createGroup(
  owner: hydroObject,
  index: PropertyKey | undefined,
  first?: TraceGroup,
) {
  const traces = Object.create(emptyTraces) as TraceGroup;
  traces[tracePosition] = index;
  traces[traceCount] = 0;
  // Rare, and one more property would exceed the inline ones.
  if (first) traces[nextGroup] = first;
  reactivityMap.set(owner, traces);
  return traces;
}
function addTrace(traces: TraceGroup, change: nodeChange) {
  const { key, node } = change;
  const entry = traces[key];
  if (entry === undefined) {
    traces[key] = change;
    traces[traceCount]++;
    return;
  }
  let nodes = entry;
  if (!(nodes instanceof Map)) {
    traces[key] = nodes = new Map([[nodes.node, nodes]]);
    const queue = domQueues.get(entry);
    if (queue) {
      domQueues.delete(entry);
      domQueues.set((queue.entry = nodes), queue);
    }
  }
  nodes.set(node, addToOneOrMany(nodes.get(node), change));
}
function traceIndex(position?: PropertyKey) {
  if (typeof position === "string") {
    const index = Number(position) >>> 0;
    if (String(index) === position) return index;
  }
  return position;
}
function tracesAt(
  owner: hydroObject,
  position: PropertyKey,
  parent?: hydroObject,
) {
  const index = traceIndex(position);
  const head = reactivityMap.get(owner);
  let match = groupAt(head, index);
  // Two parents can hold the object at the same position.
  for (let group = match; group; group = groupAt(group[nextGroup], index)) {
    if (parent && group[traceParent] === parent) {
      match = group;
      break;
    }
    if (match![traceParent] && !group[traceParent]) match = group;
  }
  if (!parent || !head || (match && !head[nextGroup])) return match;

  // Array methods and new arrays move an object without telling its groups.
  for (let group: TraceGroup | undefined = head, next; group; group = next) {
    next = group[nextGroup];
    const path = group === match ? undefined : group[traceList];
    if (path === undefined) continue;
    let list = rawOf(hydro);
    if (Array.isArray(path)) {
      for (const key of path) list = rawOf(list)?.[key];
    } else list = list[path];
    const values = rawOf(list);
    if (!Array.isArray(values)) continue;
    if (
      values[Number(group[tracePosition])] === owner ||
      ((match || list !== parent) && values.includes(owner))
    )
      continue;
    if (match) takeTraces(owner, group, match);
    else {
      match = group;
      group[tracePosition] = index;
      if (list !== parent) {
        const source = hydroToReactive.get(parent);
        group[traceList] = source && keysOf(source)[0];
      }
    }
  }
  return match;
}
function groupAt(group: TraceGroup | undefined, index?: PropertyKey) {
  while (group && group[tracePosition] !== index) group = group[nextGroup];
  return group;
}
// With an entry, only if the key still holds it.
function deleteTrace(group: TraceGroup, key: string, entry = group[key]) {
  if (entry && group[key] === entry) {
    delete group[key];
    group[traceCount]--;
  }
}
function unlinkGroup(
  owner: hydroObject,
  group: TraceGroup,
  head = reactivityMap.get(owner),
) {
  if (head === group) {
    if (group[nextGroup]) reactivityMap.set(owner, group[nextGroup]);
    else reactivityMap.delete(owner);
  } else {
    while (head && head[nextGroup] !== group) head = head[nextGroup];
    if (head) head[nextGroup] = group[nextGroup];
  }
}
// Takes over the changes of one signal, or all of them without a source.
function takeTraces(
  owner: hydroObject,
  from: TraceGroup,
  to: TraceGroup,
  source?: PropertyKey,
) {
  for (const hydroKey in from) {
    const entry = from[hydroKey];
    if (!entry) continue;
    const nodes: Array<[Element | Text, nodeChanges]> =
      entry instanceof Map ? [...entry] : [[entry.node, entry]];
    let left = nodes.length;
    for (const [node, changes] of nodes) {
      const kept: nodeChange[] = [];
      for (const change of listOf(changes)) {
        if (source === undefined || change.source === source)
          addTrace(to, change);
        else kept.push(change);
      }
      if (!kept.length) {
        left--;
        if (entry instanceof Map) entry.delete(node);
      } else if (entry instanceof Map) entry.set(node, kept);
    }
    if (!left) deleteTrace(from, hydroKey);
  }
  if (!from[traceCount]) unlinkGroup(owner, from);
}
// The views of the other aliases follow the primary signal to its new object.
function followPrimary(
  owner: hydroObject,
  key: PropertyKey,
  aliases: Map<PropertyKey, unknown>,
) {
  let traces = tracesAt(owner, key);
  for (const alias of aliases.keys()) {
    const group = alias === key ? undefined : tracesAt(owner, alias);
    if (!group) continue;
    if (traces) takeTraces(owner, group, traces);
    else {
      traces = group;
      traces[tracePosition] = traceIndex(key);
    }
  }
}
function moveTraces(
  previous: hydroObject,
  next: hydroObject,
  group: TraceGroup,
  parent: hydroObject,
) {
  unlinkGroup(previous, group);
  const first = reactivityMap.get(next);
  if (groupAt(first, group[tracePosition])) group[traceParent] = parent;
  else if (group[traceParent]) group[traceParent] = undefined;
  group[nextGroup] = first;
  reactivityMap.set(next, group);
  const retarget = (changes: nodeChanges) => {
    for (const change of listOf(changes)) change.owner = next;
  };
  for (const key in group) {
    const entry = group[key];
    if (entry instanceof Map) entry.forEach(retarget);
    else if (entry) entry.owner = next;
  }
}

type listenerUpdates = Array<() => void>;
function sameBindings(first: Element | Text, second: Element | Text) {
  const left = (first as ownedElement)[boundOwners];
  const right = (second as ownedElement)[boundOwners];
  if (
    left !== right &&
    (!Array.isArray(left) ||
      !Array.isArray(right) ||
      left.length !== right.length ||
      left.some((owner, index) => owner !== right[index]))
  )
    return false;
  const a = allNodeChanges.get(first);
  const b = allNodeChanges.get(second);
  if (a === b) return true;
  if (!a || !b) return false;
  const incoming = listOf(a);
  const current = listOf(b);
  return (
    incoming.length === current.length &&
    incoming.every((next, index) => {
      const previous = current[index];
      return (
        next.owner === previous.owner &&
        next.key === previous.key &&
        next.attr === previous.attr &&
        next.source === previous.source &&
        next.start === previous.start &&
        next.end === previous.end &&
        next.compiled === previous.compiled
      );
    })
  );
}
function compareEvents(
  elem: Element | Text,
  where: Element | Text,
  onlyTextChildren?: boolean,
  updates?: listenerUpdates,
): boolean {
  if (!sameBindings(elem, where)) return false;
  if (
    usesKeyedClass &&
    (elem as ownedElement)[keyedBinding] !==
      (where as ownedElement)[keyedBinding]
  )
    return false;
  if (
    !isTextNode(elem) &&
    (!sameTrackedEvents(elem, where as Element, updates) ||
      !sameNativeEvents(elem, where as Element, updates))
  )
    return false;

  if (
    (calledOnRender && !sameLifecycle(onRenderMap, elem, where)) ||
    (calledOnCleanup && !sameLifecycle(onCleanupMap, elem, where)) ||
    (elementMounts && !sameMountSetups(elem, where))
  )
    return false;

  let whereChild = where.firstChild;
  for (
    let elemChild = elem.firstChild;
    elemChild;
    elemChild = elemChild.nextSibling, whereChild = whereChild!.nextSibling
  ) {
    if (
      (!onlyTextChildren || isTextNode(elemChild)) &&
      !compareEvents(
        elemChild as Element | Text,
        whereChild as Element | Text,
        onlyTextChildren,
        updates,
      )
    )
      return false;
  }

  return true;
}
function sameTrackedEvents(
  elem: Element,
  where: Element,
  updates?: listenerUpdates,
) {
  if (!elemEventFunctions) return true;
  const first = elemEventFunctions.get(elem);
  const second = elemEventFunctions.get(where);
  if (first === second) return true;
  if (!first || !second) return false;

  let incoming = listOf(first);
  let current = listOf(second);
  if (incoming.length !== current.length) return false;
  for (let index = 0; index < incoming.length; index++) {
    if (incoming[index].name === current[index].name) continue;
    // Attribute order may differ, so only listeners of one name must line up.
    incoming = incoming.toSorted(byEventName);
    current = current.toSorted(byEventName);
    break;
  }

  for (let index = 0; index < incoming.length; index++) {
    const next = incoming[index];
    const previous = current[index];
    if (next.name !== previous.name || !sameRegistration(next, previous))
      return false;
    const { event } = next;
    if (event === previous.event) continue;
    if (allNodeChanges.has(elem) || allNodeChanges.has(where)) return false;
    updates?.push(() => {
      previous.event = event;
    });
  }
  return true;
}
function byEventName(first: trackedListener, second: trackedListener) {
  return first.name.localeCompare(second.name);
}
function sameNativeEvents(
  elem: jsxEventElement,
  where: jsxEventElement,
  updates?: listenerUpdates,
) {
  const first = elem[nativeEventNames];
  const second = where[nativeEventNames];
  if (!first || !second) return first === second;

  const matches = (name: string) => {
    const handler = Reflect.get(elem, name);
    const previous = Reflect.get(where, name);
    if (handler === previous) return true;
    if (
      !isFunction(handler) ||
      !isFunction(previous) ||
      !sameCallback(handler, previous)
    )
      return false;
    updates?.push(() => Reflect.set(where, name, handler));
    return true;
  };
  return typeof first === "string"
    ? first === second && matches(first)
    : Array.isArray(second) &&
        first.length === second.length &&
        first.every((name) => second.includes(name) && matches(name));
}
function sameLifecycle(
  lifecycleMap: typeof onRenderMap | typeof onCleanupMap,
  elem: Element | Text,
  where: Element | Text,
) {
  const first = lifecycleMap.get(elem);
  const second = lifecycleMap.get(where);
  return (
    first === second ||
    (!!first &&
      !!second &&
      (Array.isArray(first) ? first.length : 1) ===
        (Array.isArray(second) ? second.length : 1) &&
      String(first) === String(second))
  );
}

// `reuse` is internal: it moves equal listeners onto `where` when it is kept.
function compare(
  elem: Element | DocumentFragment,
  where: Element | DocumentFragment | Text,
  onlyTextChildren?: boolean,
  reuse?: boolean,
): boolean {
  if (
    isDocumentFragment(elem) ||
    isDocumentFragment(where) ||
    !elem.isEqualNode(where)
  )
    return false;
  const updates: listenerUpdates | undefined = reuse ? [] : undefined;
  if (!compareEvents(elem, where, onlyTextChildren, updates)) return false;
  if (updates) for (const update of updates) update();
  return true;
}

const pendingRenders = new Set<{ elem: HTMLRoot | reactiveObject<any> }>();

function awaitingMount(node: Node) {
  for (const { elem } of pendingRenders) {
    let root: unknown = elem;
    if (reactiveSymbol in elem) {
      // Resolve the current candidate without subscribing the writer to it.
      root = hydro;
      for (const key of keysOf(elem)) root = rawOf(root)?.[key];
    }
    if (root === node || (isNode(root) && root.contains(node))) return true;
  }
  return false;
}

function replacePendingRoot(node: Element | Text, next: HTMLRoot) {
  if (!pendingRenders.size || !canDiscard(node)) return false;
  let replaced = false;
  for (const pending of pendingRenders) {
    if (pending.elem !== node) continue;
    pending.elem = next;
    replaced = true;
  }
  return replaced;
}

/**
 * Mounts a node and returns its unmount function.
 *
 * - `where` (selector or node) is replaced, not filled. Without `where`, the node
 *   is appended to `<body>`. To fill a container, append a placeholder to it and
 *   render over that.
 * - Rendering is scheduled by default. Pass `false` as the third argument to
 *   mount synchronously, or call `setGlobalSchedule(false)`.
 * - The unmount function follows signal-driven root replacements, including
 *   fragment children. Call it even after native removal to release bindings,
 *   listeners, and cleanup hooks.
 *
 * @example
 * const unmount = render(html`<main id="app">${count}</main>`, "#app");
 */
function render(
  elem: ReturnType<typeof html> | reactiveObject<any>,
  where: ReturnType<typeof html> | string = "",
  shouldSchedule = globalSchedule,
): ChildNode["remove"] {
  /* c8 ignore next 4 */
  if (shouldSchedule) {
    let remove: ChildNode["remove"] | undefined = noop;
    const pending = { elem };
    schedule(() => {
      pendingRenders.delete(pending);
      const candidate = pending.elem;
      const target = where;
      // The returned handle shares this scope and would keep both trees alive.
      pending.elem = where = undefined!;
      if (!remove) {
        if (!(reactiveSymbol in candidate)) discardRenderCandidate(candidate);
        return;
      }
      const errors: unknown[] = [];
      const committed = commitRender(candidate, target, errors);
      if (remove) remove = committed;
      else attempt(errors, committed);
      reportErrors(errors);
    });
    pendingRenders.add(pending);
    return () => {
      pendingRenders.delete(pending);
      const committed = remove;
      remove = undefined;
      committed?.();
    };
  }

  const errors: unknown[] = [];
  const remove = commitRender(elem, where, errors);
  reportErrors(errors);
  return remove;
}
function commitRender(
  elem: ReturnType<typeof html> | reactiveObject<any>,
  where: ReturnType<typeof html> | string,
  errors: unknown[],
): ChildNode["remove"] {
  // Get elem value if elem is reactiveObject
  if (reactiveSymbol in elem) {
    elem = getValue(elem);
  }

  if (typeof where === "string" && where) {
    const target = $(where);
    if (!target) {
      discardRenderCandidate(elem);
      return noop;
    }
    where = target;
  }

  let elemChildren: ChildNode[] = [];
  if (
    typeof where === "string" ||
    !reuseElements ||
    isTextNode(elem) ||
    isDocumentFragment(where)
  ) {
    if (isDocumentFragment(elem)) elemChildren = Array.from(elem.childNodes);
    if (typeof where === "string") {
      document.body.append(elem);
      notifyTreeChange(document.body, errors);
    } else {
      replaceElement(elem, where, errors);
      purgeDetached(where);
    }
  } else if (!compare(elem, where, false, true)) {
    elemChildren = treeDiff(elem, where, errors);
  } else if (elem !== where) {
    attempt(errors, discardRenderCandidate, elem);
    return noop;
  }

  const remove = unmount(elem, elemChildren);
  if (isServerSideCached) serverRenderUnmounts.add(remove);
  runLifecyle(elem, onRenderMap, errors);
  for (const subElem of elemChildren) {
    runLifecyle(subElem as Element | Text, onRenderMap, errors);
  }
  return remove;
}
function canDiscard(elem: ReturnType<typeof html>) {
  if (elem.isConnected) return false;
  const parent = elem.parentNode as parsedNode | null;
  const id = parent?.[parsedRootId];
  return (
    !parent || (id !== undefined && (elem as parsedNode)[parsedRootId] === id)
  );
}
/** Releases a detached tree that will never be mounted. For mounted trees, call the function `render()` returned. */
function discardRenderCandidate(elem: ReturnType<typeof html>) {
  if (!canDiscard(elem)) return;

  const errors: unknown[] = [];
  runLifecyle(elem, onCleanupMap, errors);
  if (isDocumentFragment(elem)) {
    for (const child of Array.from(elem.childNodes)) {
      if (isTextNode(child)) executeLifecycle(child, onCleanupMap, errors);
    }
  }
  if (!ignoreIsConnected && canDiscard(elem)) purgeSubtree(elem);
  reportErrors(errors);
}
function noop() {}

function executeLifecycle(
  node: ReturnType<typeof html>,
  lifecyleMap: typeof onRenderMap | typeof onCleanupMap,
  errors: unknown[],
) {
  const mount = elementMounts?.get(node as Element);
  if (mount)
    runElementMount(
      node as Element,
      mount,
      lifecyleMap === onRenderMap,
      errors,
    );
  const handlers = lifecyleMap.get(node);
  if (handlers) {
    lifecyleMap.delete(node as Element);
    runHandlers(handlers, errors);
  }
}
function runHandlers(handlers: lifecycleFn, errors: unknown[]) {
  if (globalSchedule) schedule(runOneOrMany, handlers);
  else attempt(errors, runOneOrMany, handlers);
}
function runLifecyle(
  node: ReturnType<typeof html>,
  lifecyleMap: typeof onRenderMap | typeof onCleanupMap,
  errors: unknown[],
) {
  // Skip the walk until a handler of that kind has ever been registered.
  if (
    !elementMounts &&
    !(lifecyleMap === onRenderMap ? calledOnRender : calledOnCleanup)
  )
    return;

  executeLifecycle(node, lifecyleMap, errors);
  if (isTextNode(node)) return;

  // A static element list, not a NodeIterator: the document keeps every live
  // NodeIterator registered and updates each one on every node removal, so
  // one iterator per rendered row made later removals quadratic. The list is
  // fixed up front, so synchronous handlers that move nodes cannot redirect it.
  if (node.nodeType === NodeType.element) {
    runTextLifecycles(node, lifecyleMap, errors);
  }
  for (const subElem of node.querySelectorAll("*")) {
    executeLifecycle(subElem, lifecyleMap, errors);
    runTextLifecycles(subElem, lifecyleMap, errors);
  }
}
function runTextLifecycles(
  parent: Node,
  lifecyleMap: typeof onRenderMap | typeof onCleanupMap,
  errors: unknown[],
) {
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    if (isTextNode(child)) executeLifecycle(child, lifecyleMap, errors);
  }
}

function diffKey(elem: Element) {
  const id = elem.getAttribute("id");
  return id ? elem.localName + "\0" + id : elem.localName;
}
const DIFF_INDEX_MIN = 32;
const DIFF_HASH_PRIME = 16777619;
type diffMatches = { nodes: Element[]; start: number };
type diffIndex = {
  byHash: Map<number, diffMatches>;
  dirty?: Map<Element, number>;
  order?: Map<Element, number>;
};

function hashDiffString(hash: number, value: string) {
  for (let index = 0; index < value.length; index++) {
    hash = Math.imul(hash ^ value.charCodeAt(index), DIFF_HASH_PRIME);
  }
  return hash;
}
// Subtree fingerprint: nodes equal under isEqualNode get equal fingerprints
// (attribute order does not count). Computed on demand and memoized, so a
// diff hashes only the subtrees it indexes or looks up, never whole trees.
function diffFingerprint(root: Element, hashes: Map<Element, number>) {
  const known = hashes.get(root);
  if (known !== undefined) return known;
  // The subtree's unhashed elements in document order. Hashing them in reverse
  // visits children before their parents, without recursion.
  const pending: Element[] = [];
  const stack = [root];
  for (let element; (element = stack.pop()); ) {
    if (hashes.has(element)) continue;
    pending.push(element);
    for (
      let child = element.lastElementChild;
      child;
      child = child.previousElementSibling
    )
      stack.push(child);
  }
  for (let index = pending.length - 1; index >= 0; index--) {
    const element = pending[index];
    let attributes = 0;
    if (element.hasAttributes()) {
      for (const attr of element.attributes) {
        attributes =
          (attributes +
            hashDiffString(hashDiffString(0, attr.localName), attr.value)) |
          0;
      }
    }
    let hash = hashDiffString(attributes, element.localName);
    for (let child = element.firstChild; child; child = child.nextSibling) {
      hash = Math.imul(hash ^ child.nodeType, DIFF_HASH_PRIME);
      hash =
        child.nodeType === NodeType.element
          ? Math.imul(
              hash ^ (hashes.get(child as Element) ?? 0),
              DIFF_HASH_PRIME,
            )
          : hashDiffString(hash, child.nodeValue ?? "");
    }
    hashes.set(element, hash);
  }
  return hashes.get(root)!;
}
function refreshDiffIndex(
  index: diffIndex,
  candidates: Element[],
  hashes: Map<Element, number>,
) {
  if (!index.dirty?.size) return;
  for (const [candidate, before] of index.dirty) {
    const after = diffFingerprint(candidate, hashes);
    if (after === before) continue;
    const previous = index.byHash.get(before);
    const offset = previous?.nodes.indexOf(candidate) ?? -1;
    if (!previous || offset < 0) continue;
    previous.nodes.splice(offset, 1);
    if (offset < previous.start) previous.start--;
    if (!previous.nodes.length) index.byHash.delete(before);

    const match = index.byHash.get(after);
    if (!match) {
      index.byHash.set(after, { nodes: [candidate], start: 0 });
      continue;
    }
    const order = (index.order ??= new Map(
      candidates.map((node, position) => [node, position]),
    ));
    const position = order.get(candidate)!;
    let low = 0;
    let high = match.nodes.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (order.get(match.nodes[middle])! < position) low = middle + 1;
      else high = middle;
    }
    match.nodes.splice(low, 0, candidate);
    match.start = Math.min(match.start, low);
  }
  index.dirty.clear();
}
function skipTaken(matches: diffMatches, taken: Set<Element>) {
  while (taken.has(matches.nodes[matches.start])) matches.start++;
}
function moveConnected(node: ChildNode, before: ChildNode) {
  const parent = before.parentNode;
  if (
    parent?.moveBefore &&
    before.isConnected &&
    node.isConnected &&
    before.ownerDocument === node.ownerDocument
  ) {
    parent.moveBefore(node, before);
    return true;
  }
  return false;
}
function treeDiff(
  elem: Element | DocumentFragment,
  where: Element | Text,
  errors: unknown[],
) {
  const insert = insertBeforeDiffing;
  const elemElements = [...elem.querySelectorAll("*")];
  if (!isDocumentFragment(elem)) elemElements.unshift(elem);

  let whereElements: typeof elemElements = [];
  if (!isTextNode(where)) {
    whereElements = [...where.querySelectorAll("*")];
    whereElements.unshift(where);
  }

  let template: HTMLTemplateElement | HTMLDivElement;
  let canMove = false;
  let moved = false;
  if (insert) {
    template = document.createElement(isServerSideCached ? "div" : "template");
    /* c8 ignore next 3 */
    if (where === document.documentElement) {
      where.append(template);
    } else {
      where.before(template);
    }
    template.append(elem);
    canMove =
      !isServerSideCached &&
      where.isConnected &&
      where.parentNode?.nodeType !== NodeType.document &&
      typeof where.parentNode?.moveBefore === "function";
  }

  // Create Mapping for easier diffing, eg: "div" -> [...Element]
  const tag2Elements = new Map<string, diffMatches>();
  for (const wElem of whereElements) {
    if (wElem === where) continue;

    const key = diffKey(wElem);
    const sameTag = tag2Elements.get(key);
    if (sameTag) {
      sameTag.nodes.push(wElem);
    } else {
      tag2Elements.set(key, { nodes: [wElem], start: 0 });
    }
  }

  // Re-use any where Element if possible, then remove elem Element.
  // elemElements is in document order, so the descendants of a reused Element
  // follow it directly: they were replaced along with it and need no match.
  // A reused old Element takes its subtree along; marking that subtree once
  // (linear overall) replaces rescanning every candidate list per match.
  const taken = new Set<Element>();
  let hashes: Map<Element, number> | undefined;
  let indexed: Map<diffMatches, diffIndex> | undefined;
  let reused: Element | undefined;
  let inOrder = true;
  for (const subElem of elemElements) {
    if (subElem === elem) continue;
    if (reused?.contains(subElem)) continue;
    const sameElements = tag2Elements.get(diffKey(subElem));
    if (!sameElements) continue;
    skipTaken(sameElements, taken);
    const { nodes, start } = sameElements;
    const large =
      nodes.length >= DIFF_INDEX_MIN && elemElements.length >= DIFF_INDEX_MIN;
    let whereElem: Element | undefined;
    let matches: diffMatches | undefined = sameElements;
    // Until the first change, equal trees match in order without fingerprints.
    if (large && inOrder && start < nodes.length) {
      inOrder = compare(subElem, nodes[start], false, true);
      if (inOrder) whereElem = nodes[start];
    }
    if (large && !whereElem) {
      indexed ??= new Map();
      hashes ??= new Map();
      let index = indexed.get(sameElements);
      if (!index) {
        const byHash = new Map<number, diffMatches>();
        // Reused candidates can never match again, so they are not hashed:
        // after a mostly unchanged re-render, few candidates are left.
        for (const candidate of nodes) {
          if (taken.has(candidate)) continue;
          const hash = diffFingerprint(candidate, hashes);
          const existing = byHash.get(hash);
          if (existing) existing.nodes.push(candidate);
          else byHash.set(hash, { nodes: [candidate], start: 0 });
        }
        index = { byHash };
        indexed.set(sameElements, index);
      } else {
        refreshDiffIndex(index, nodes, hashes);
      }
      matches = index.byHash.get(diffFingerprint(subElem, hashes));
      if (!matches) continue;
      skipTaken(matches, taken);
    }
    for (
      let index = matches.start;
      !whereElem && index < matches.nodes.length;
      index++
    ) {
      const candidate = matches.nodes[index];
      if (!taken.has(candidate) && compare(subElem, candidate, false, true))
        whereElem = candidate;
    }
    if (!whereElem) continue;

    taken.add(whereElem);
    for (const inner of whereElem.querySelectorAll("*")) taken.add(inner);
    reused = subElem;
    // `elem` can be a part of `where`; replacing a node by itself would drop it.
    if (whereElem === subElem) continue;

    if (hashes && indexed) {
      for (
        let parent = whereElem.parentElement;
        parent;
        parent = parent.parentElement
      ) {
        const hash = hashes.get(parent);
        if (hash === undefined) break;
        hashes.delete(parent);
        const group = tag2Elements.get(diffKey(parent));
        const affected = group && indexed.get(group);
        if (affected) {
          const dirty = (affected.dirty ??= new Map());
          if (!dirty.has(parent)) dirty.set(parent, hash);
        }
      }
    }
    if (canMove && moveConnected(whereElem, subElem)) {
      subElem.remove();
      moved = true;
    } else {
      subElem.replaceWith(whereElem);
    }
    runLifecyle(subElem, onCleanupMap, errors);
  }

  // Diffing can replace a top-level child before the fragment is consumed.
  const roots = isDocumentFragment(elem)
    ? Array.from((insert ? template! : elem).childNodes)
    : [];
  if (insert) {
    const newElems = isDocumentFragment(elem) ? roots : [elem];
    if (where instanceof window.HTMLHtmlElement) {
      replaceElement(elem, where, errors);
    } else {
      const parent = where.parentNode;
      if (moved) {
        for (const next of newElems) {
          if (!moveConnected(next, where)) where.before(next);
        }
        where.remove();
      } else {
        where.replaceWith(...newElems);
      }
      if (parent) notifyTreeChange(parent, errors);
    }
    template!.remove();
    runLifecyle(where, onCleanupMap, errors);
  } else {
    replaceElement(elem, where, errors);
  }
  if (!ignoreIsConnected) {
    if (isTextNode(where)) purgeDetached(where);
    for (const elements of [elemElements, whereElements]) {
      let purged: Element | undefined;
      for (const element of elements) {
        if (element.isConnected || purged?.contains(element)) continue;
        purgeSubtree(element);
        purged = element;
      }
    }
  }
  return roots;
}

function replaceElement(
  elem: ReturnType<typeof html>,
  where: ReturnType<typeof html>,
  errors: unknown[],
  owner?: WeakRef<renderTargets>,
) {
  if (isDocumentFragment(where)) {
    const previous = fragmentToElements.get(where);
    const anchor = previous?.nodes.find((child) => child.parentNode);
    if (!previous || !anchor) throw new Error("Expected a mounted fragment");
    anchor.before(elem);
    releaseTargets(previous, errors, true);
    /* c8 ignore start */
  } else if (
    isServerSideCached &&
    elem instanceof window.HTMLHtmlElement &&
    where instanceof window.HTMLHtmlElement
  ) {
    for (const key of elem.getAttributeNames()) {
      setAttribute(where, key, elem.getAttribute(key));
    }
    where.replaceChildren(...elem.childNodes);
    notifyTreeChange(where, errors);
    /* c8 ignore end */
  } else {
    const parent = where.parentNode;
    const replacements =
      owner &&
      (isDocumentFragment(elem) ? Array.from(elem.childNodes) : [elem]);
    where.replaceWith(elem);
    if (owner && replacements) moveRenderRoot(owner, where, replacements);
    if (parent) notifyTreeChange(parent, errors);
  }
  runLifecyle(where, onCleanupMap, errors);
}

function moveRenderRoot(
  owner: WeakRef<renderTargets>,
  previous: ChildNode,
  replacements: ChildNode[],
) {
  mountedRoots.delete(previous);
  const targets = owner.deref();
  if (!targets) return;
  const { nodes, connected } = targets;
  const index = nodes.indexOf(previous);
  if (index < 0) return;
  if (replacements.length === 1) {
    nodes[index] = replacements[0];
    connected[index] ||= nodes[index].isConnected;
  } else {
    targets.nodes = nodes
      .slice(0, index)
      .concat(replacements, nodes.slice(index + 1));
    targets.connected = connected.slice(0, index).concat(
      replacements.map((node) => connected[index] || node.isConnected),
      connected.slice(index + 1),
    );
  }
  for (const node of replacements) mountedRoots.set(node, owner);
}

function trackRoots(nodes: ChildNode[]): renderTargets {
  const targets: renderTargets = {
    nodes,
    connected: nodes.map((node) => node.isConnected),
  };
  for (const node of nodes) {
    if (allNodeChanges.has(node as Element | Text))
      mountedRoots.set(node, (targets.owner ??= new WeakRef(targets)));
  }
  return targets;
}

function releaseTargets(
  current: renderTargets,
  errors: unknown[],
  remove?: boolean,
) {
  // A cleanup hook can replace a later root with an entire fragment.
  for (let index = 0; index < current.nodes.length; index++) {
    const node = current.nodes[index] as Text | Element;
    if (current.owner && mountedRoots.get(node) === current.owner)
      mountedRoots.delete(node);
    if (remove === undefined)
      removeRenderTarget(node, current.connected[index], errors);
    else releaseRoot(node, remove, errors);
  }
  current.nodes.length = current.connected.length = 0;
  const cleanup = current.cleanup;
  current.cleanup = undefined;
  if (cleanup) runHandlers(cleanup, errors);
}

function unmount(elem: HTMLRoot, children: ChildNode[]) {
  let targets: renderTargets | undefined = trackRoots(
    isDocumentFragment(elem) ? children : [elem],
  );
  if (isDocumentFragment(elem)) {
    fragmentToElements.set(elem, targets);
    targets.cleanup = onCleanupMap.get(elem);
    onCleanupMap.delete(elem);
  }
  const remove = () => {
    if (!targets) return;
    const current = targets;
    targets = undefined;
    serverRenderUnmounts.delete(remove);
    const errors: unknown[] = [];
    releaseTargets(current, errors);
    reportErrors(errors);
  };
  return remove;
}

/** Runs the cleanup of every server render of this module instance. Call it after serializing. */
function disposeServerRenders() {
  const errors: unknown[] = [];
  for (const remove of [...serverRenderUnmounts]) attempt(errors, remove);
  reportErrors(errors);
}

function removeRenderTarget(
  elem: Text | Element,
  wasConnected: boolean,
  errors: unknown[],
) {
  if (ignoreIsConnected) return;
  const connected = elem.isConnected;
  if (connected || wasConnected) releaseRoot(elem, connected, errors);
}

function purgeReactivity(target: Node, nativeEvents?: boolean) {
  const type = target.nodeType;
  if (type === 11) return; // DocumentFragment
  const node = target as Element | Text;

  if (type === 1) {
    const elem = node as jsxEventElement & ownedElement;
    const binding = usesKeyedClass && elem[keyedBinding];
    if (binding) {
      elem[keyedBinding] = undefined;
      binding.detach(binding.key, elem);
    }
    // Failed compiled setup and released roots clear native handlers; view
    // row disposal skips the per-handler DOM write and expando delete.
    const names = nativeEvents && elem[nativeEventNames];
    if (names) {
      for (const name of listOf(names)) Reflect.set(elem, name, null);
      delete elem[nativeEventNames];
    }
    purgeTrackedEventListeners(elem);
    const owners = elem[boundOwners];
    if (owners) {
      for (const proxy of listOf(owners)) untrackElement(bindMap, proxy, elem);
      elem[boundOwners] = undefined;
    }
  }

  const changes = allNodeChanges.get(node);
  if (!changes) return;

  for (const { owner: proxy, key: hydroKey } of listOf(changes)) {
    let head = reactivityMap.get(proxy);
    for (let group = head; group; group = group[nextGroup]) {
      const entry = group[hydroKey];
      if (entry instanceof Map) {
        if (!entry.delete(node) || entry.size) continue;
      } else if (entry?.node !== node) continue;
      if (group[traceCount] === 1) {
        group[hydroKey] = undefined;
        unlinkGroup(proxy, group, head);
        if (head === group) head = group[nextGroup];
      } else deleteTrace(group, hydroKey);
    }
  }
  allNodeChanges.delete(node);
}

// Pre-order walk over every Node of a subtree. With `errors`, it runs onCleanup
// handlers first. The next sibling is read before a child is visited, so a
// synchronous handler that moves that child cannot pull the walk along.
function purgeSubtree(
  node: Node,
  errors?: unknown[],
  pending?: Node[],
  nativeEvents?: boolean,
) {
  let next: Node | null = null;
  while (true) {
    if (errors) executeLifecycle(node as Element, onCleanupMap, errors);
    purgeReactivity(node, nativeEvents);
    const child = node.firstChild;
    if (child && next) (pending ??= []).push(next);
    const following: Node | undefined = child ?? next ?? pending?.pop();
    if (!following) return;
    next = following.nextSibling;
    node = following;
  }
}

function purgeDetached(node: ReturnType<typeof html>) {
  if (ignoreIsConnected) return;

  if (isDocumentFragment(node)) {
    const children = fragmentToElements.get(node)?.nodes;
    if (children) {
      for (const child of children) {
        if (!child.isConnected) {
          purgeSubtree(child as Text | Element | DocumentFragment);
        }
      }
    }
  } else if (!node.isConnected) {
    purgeSubtree(node);
  }
}

const taskScheduler = (
  window as Window & {
    scheduler?: {
      postTask(callback: () => void, options: { priority: string }): unknown;
    };
  }
).scheduler;
const urgentTask = { priority: "user-blocking" };
const backgroundTask = { priority: "background" };
let taskOrder = 0;
function queueTask(callback: () => void, options = urgentTask) {
  taskOrder++;
  if (typeof taskScheduler?.postTask === "function") {
    taskScheduler.postTask(callback, options);
  } else {
    window.setTimeout(callback, 0);
  }
}
function schedule(fn: Function, ...args: any): void {
  queueTask(() => fn(...args));
}

function formatReactiveMarker(keys: PropertyKey[]) {
  return isServerSideCached
    ? `${Placeholder.reactiveKey}${keys.join(".")}:`
    : `{{${keys.join(".")}}}`;
}
/**
 * Dispatches a bubbling `CustomEvent` from `who` with `data` as `event.detail`.
 * Listen with `html`: `<div onsave=${(event) => event.detail}>`.
 */
function emit(
  eventName: string,
  data: any,
  who: EventTarget,
  options: object = { bubbles: true },
) {
  who.dispatchEvent(
    new window.CustomEvent(eventName, { ...options, detail: data }),
  );
}
function addLifecycle(
  lifecycleMap: typeof onRenderMap | typeof onCleanupMap,
  elem: ReturnType<typeof html>,
  fn: Function,
) {
  lifecycleMap.set(elem, addToOneOrMany(lifecycleMap.get(elem), fn));
}
/** Calls `fn(...args)` after `render()` inserts `elem`. Register it before rendering. */
function onRender(
  fn: Function,
  elem: ReturnType<typeof html>,
  ...args: Array<any>
) {
  calledOnRender = true;
  addLifecycle(onRenderMap, elem, args.length ? fn.bind(fn, ...args) : fn);
}
/**
 * Calls `fn(...args)` when Hydro removes `elem` or discards it unmounted.
 *
 * @example
 * onCleanup(unset, element, signal);
 */
function onCleanup(
  fn: Function,
  elem: ReturnType<typeof html>,
  ...args: Array<any>
) {
  calledOnCleanup = true;
  addLifecycle(onCleanupMap, elem, args.length ? fn.bind(fn, ...args) : fn);
}

type mountSetup = (element: Element) => void | (() => void);
type elementMount = {
  setups: mountSetup[];
  started?: true;
  cleanup?: Function | Function[];
};
/**
 * Runs `setup(element)` once the element is in the browser DOM. The returned
 * function runs on unmount. Register it before rendering. It does not run on the
 * server, which includes jsdom and happy-dom, so test it in a real browser.
 *
 * @example
 * onMount((input) => {
 *   input.focus();
 *   return effect(() => console.log(getValue(query)));
 * }, input);
 */
function onMount<ElementType extends Element>(
  setup: (element: ElementType) => void | (() => void),
  element: ElementType,
) {
  const mounts = (elementMounts ??= new WeakMap());
  const mount = mounts.get(element);
  if (!mount) mounts.set(element, { setups: [setup as mountSetup] });
  else if (!mount.started) mount.setups.push(setup as mountSetup);
  else throw new Error("Register onMount before rendering the element");
}
function sameMountSetups(elem: Element | Text, where: Element | Text) {
  const first = elementMounts!.get(elem as Element)?.setups;
  const second = elementMounts!.get(where as Element)?.setups;
  return (
    first === second ||
    (!!first &&
      !!second &&
      first.length === second.length &&
      first.every((setup, index) => setup === second[index]))
  );
}
function runElementMount(
  node: Element,
  mount: elementMount,
  rendering: boolean,
  errors: unknown[],
) {
  const mounts = elementMounts!;
  if (!rendering) {
    mounts.delete(node);
    if (mount.cleanup) attempt(errors, runOneOrMany, mount.cleanup);
    return;
  }
  if (isServerSideCached || mount.started || !node.isConnected) return;
  mount.started = true;
  for (const setup of mount.setups) {
    if (mounts.get(node) !== mount) break;
    const cleanup = attempt(errors, setup, node);
    if (typeof cleanup !== "function") continue;
    if (mounts.get(node) === mount) {
      mount.cleanup = addToOneOrMany(mount.cleanup, cleanup);
    } else {
      attempt(errors, cleanup);
    }
  }
}

/** Calls `fn(parent)` after Hydro inserts, replaces, or removes a node below `root`. Returns a stop function. */
function onTreeChange(fn: treeChangeHandler, root: Node) {
  return subscribe((treeChangeHandlers ??= new WeakMap()), root, fn);
}

/** Calls `fn(name)` after Hydro writes an attribute of exactly `element`. Returns a stop function. */
function onAttributeChange(fn: attributeChangeHandler, element: Element) {
  return subscribe((attributeChangeHandlers ??= new WeakMap()), element, fn);
}

function notifyAttributeChange(element: Element, name: string) {
  const handlers = attributeChangeHandlers?.get(element);
  if (handlers) {
    for (const handler of handlers) handler(name);
  }
}

function notifyTreeChange(parent: Node, errors?: unknown[]) {
  let current: Node | null = parent;
  while (treeChangeHandlers && current) {
    const handlers = treeChangeHandlers.get(current);
    if (handlers) {
      for (const handler of handlers) {
        if (errors) attempt(errors, handler, parent);
        else handler(parent);
      }
    }
    current = current.parentNode;
  }
}

function clearNodeTrace(owner: hydroObject, key?: PropertyKey) {
  if (key === undefined) {
    reactivityMap.delete(owner);
    return;
  }
  for (let group = reactivityMap.get(owner); group; group = group[nextGroup]) {
    deleteTrace(group, String(key));
    if (!group[traceCount]) unlinkGroup(owner, group);
  }
}

function swapBoundNodes(
  owner: hydroObject,
  key: PropertyKey,
  value: any,
  previous: any,
) {
  if (!Array.isArray(owner)) return false;
  const elem = firstBoundElement(value);
  const oldElem = firstBoundElement(previous);
  if (!elem || !oldElem) return false;
  const swapIndex = owner.indexOf(value);
  if (swapIndex === -1) return false;

  owner[Number(key)] = value;
  owner[swapIndex] = previous;

  const elemParent = elem.parentNode;
  const oldParent = oldElem.parentNode;
  if (elemParent && oldParent && elem !== oldElem) {
    const next = elem.nextSibling;
    if (next === oldElem) {
      elemParent.insertBefore(oldElem, elem);
    } else {
      const adjacent = oldElem.nextSibling === elem;
      oldParent.insertBefore(elem, oldElem);
      if (!adjacent) elemParent.insertBefore(oldElem, next);
    }
    notifyTreeChange(elemParent);
    if (oldParent !== elemParent) notifyTreeChange(oldParent);
  }
  return true;
}

function updateBoundNodes(
  target: hydroObject,
  owner: hydroObject,
  key: PropertyKey,
  value: any,
  previous: any,
  input: unknown,
  followers?: Map<PropertyKey, unknown>,
) {
  if (followers) followPrimary(previous, key, followers);
  const name = String(key);
  const next = proxyValue(target, value);
  const group =
    previous && typeof previous === "object" && tracesAt(previous, key, owner);
  if (group) {
    checkReactivityMap(previous, group, name, next, previous);
    if (value === input && isObject(input) && isProxy(input))
      moveTraces(previous, input, group, owner);
  }
  for (let own = reactivityMap.get(owner); own; own = own[nextGroup])
    if (own !== group)
      queueDOMUpdate(isAsync(owner, key), own, name, next, previous);
}

function transferBoundNodes(
  previous: hydroObject,
  next: hydroObject,
  key: PropertyKey,
  parent: hydroObject,
) {
  const traces = tracesAt(previous, key, parent);
  if (traces) moveTraces(previous, next, traces, parent);

  const elements = bindMap.get(previous);
  if (elements) {
    bindMap.delete(previous);
    bindMap.set(next, elements);
    for (const elem of listOf(elements)) {
      const owners = (elem as ownedElement)[boundOwners];
      if (Array.isArray(owners)) owners[owners.indexOf(previous)] = next;
      else (elem as ownedElement)[boundOwners] = next;
    }
  }
}

function checkReactivityMap(
  obj: hydroObject,
  keyToNodeMap: TraceGroup,
  key: string,
  val: any,
  oldVal: any,
) {
  const deferred = isAsync(obj);
  queueDOMUpdate(deferred, keyToNodeMap, key, val, oldVal);

  if (isObject(val)) {
    // Walk tracked keys, including fields omitted by the replacement.
    for (const subKey of Object.keys(keyToNodeMap)) {
      const present = Object.hasOwn(val, subKey);
      if (present || (subKey !== key && Object.hasOwn(oldVal, subKey)))
        queueDOMUpdate(
          deferred,
          keyToNodeMap,
          subKey,
          present ? val[subKey] : undefined,
          subOldValue(oldVal, subKey),
        );
    }
  }
}

function subOldValue(oldVal: any, subKey: string) {
  return (isObject(oldVal) && oldVal[subKey]) || oldVal;
}
function queueDOMUpdate(
  deferred: boolean,
  keyToNodeMap: TraceGroup,
  key: string,
  val: any,
  oldVal: any,
) {
  const entry = keyToNodeMap[key];
  if (!entry) return;
  if (deferPublication) {
    deferPublication(keyToNodeMap, key, oldVal, (previous) => {
      const current = keyToNodeMap[key];
      // Another Node bound during the batch turns the entry into a Map.
      if (
        current !== entry &&
        (!(current instanceof Map) ||
          entry instanceof Map ||
          !current.has(entry.node))
      )
        return;
      publishDOMUpdate(deferred, keyToNodeMap, key, current, val, previous);
    });
    return;
  }
  publishDOMUpdate(deferred, keyToNodeMap, key, entry, val, oldVal);
}

function publishDOMUpdate(
  deferred: boolean,
  group: TraceGroup,
  key: string,
  entry: nodeChangeEntry,
  value: unknown,
  previous: unknown,
) {
  let queue = domQueues.size ? domQueues.get(entry) : undefined;
  if (!deferred) {
    if (queue) {
      // Cancels the older tasks, so replace what is mounted now.
      domQueues.delete(entry);
      previous = queue.previous;
    }
    updateDOM(group, key, entry, value, previous, queue?.added);
    return;
  }

  // Whole-text writes share a task, unless one queued since could observe it.
  if (
    queue?.last.order === taskOrder &&
    !(entry instanceof Map) &&
    entry.end === undefined &&
    isPrimitive(queue.last.value) &&
    isPrimitive(value)
  ) {
    queue.last.value = value;
    return;
  }

  const task = { value, order: taskOrder + 1 };
  if (queue) queue.last = task;
  else domQueues.set(entry, (queue = { entry, previous, last: task }));
  queueTask(runDOMTask.bind(undefined, group, key, queue, task));
}

function runDOMTask(
  group: TraceGroup,
  key: string,
  queue: domQueue,
  task: domTask,
) {
  const { entry, previous, added } = queue;
  if (domQueues.get(entry) !== queue) return;
  if (queue.last === task) domQueues.delete(entry);
  else queue.previous = task.value;
  if (!(entry instanceof Map) && !stillTracked(entry)) return;
  updateDOM(group, key, entry, task.value, previous, added, task.order);
}

// unset() removes the forward index, but only disposal drops the node's binding.
function stillTracked(changes: nodeChanges) {
  const change = Array.isArray(changes) ? changes[0] : changes;
  const all = allNodeChanges.get(change.node);
  return all === change || (Array.isArray(all) && all.includes(change));
}

function updateDOM(
  keyToNodeMap: TraceGroup,
  hydroKey: string,
  entry: nodeChangeEntry,
  val: any,
  oldVal: any,
  added?: domQueue["added"],
  order = Infinity,
) {
  const incomingNode = isNode(val);
  if (
    !incomingNode &&
    !(entry instanceof Map) &&
    entry.end === undefined &&
    (ignoreIsConnected || entry.node.isConnected)
  ) {
    entry.node.nodeValue = textOf(val);
    return;
  }

  const errors: unknown[] = [];
  if (entry instanceof Map) {
    // Collect first: re-keying inside forEach would make the iteration visit
    // the replacement Node again.
    const rekeyed: Array<
      [Element | Text, Element | Text | null | undefined, nodeChanges]
    > = [];
    entry.forEach((changes, node) => {
      if (order !== Infinity && !stillTracked(changes)) return;
      const initial = added?.get(node);
      if (initial) {
        if (order <= initial.order) return;
        added!.delete(node);
      }
      const mapped = applyNodeChanges(
        node,
        changes,
        val,
        initial ? initial.value : oldVal,
        incomingNode,
        errors,
      );
      if (mapped !== node) rekeyed.push([node, mapped, changes]);
    });

    for (const [node, mapped, changes] of rekeyed) {
      entry.delete(node);
      if (mapped) {
        // Previously separate slots can now share a single DOM node.
        const existing = entry.get(mapped);
        entry.set(
          mapped,
          existing ? listOf(existing).concat(changes) : changes,
        );
      }
    }
    if (entry.size === 0) deleteTrace(keyToNodeMap, hydroKey, entry);
    // Purging before re-keying would delete the replacement's trace.
    for (const [node, mapped] of rekeyed)
      if (mapped !== undefined) purgeDetached(node);
  } else {
    const node = entry.node;
    const mapped = applyNodeChanges(
      node,
      entry,
      val,
      oldVal,
      incomingNode,
      errors,
    );
    if (!mapped) deleteTrace(keyToNodeMap, hydroKey, entry);
    if (mapped !== node && mapped !== undefined) purgeDetached(node);
  }

  if (errors.length) reportErrors(errors);
}

function untrackNodeChanges(node: Element | Text, changes: nodeChanges) {
  const all = allNodeChanges.get(node);
  if (!all) return;
  if (all !== changes) {
    const dropped = listOf(changes);
    const rest = listOf(all).filter((change) => !dropped.includes(change));
    if (rest.length) {
      allNodeChanges.set(node, rest);
      return;
    }
  }
  allNodeChanges.delete(node);
}

// Returns the current binding target, null for a consumed or disposed slot, or
// undefined for a detached node whose other bindings must stay intact.
function applyNodeChanges(
  node: Element | Text,
  changes: nodeChanges,
  val: any,
  oldVal: any,
  incomingNode: boolean,
  errors: unknown[],
): Element | Text | null | undefined {
  if (!ignoreIsConnected && !node.isConnected && !awaitingMount(node)) {
    untrackNodeChanges(node, changes);
    return;
  }

  const bindings = listOf(changes);
  // Hydration and pending promises can make oldVal differ from the mounted node.
  if (
    bindings[0].end === NODE_SLOT ||
    (incomingNode && !bindings[0].compiled)
  ) {
    const next = incomingNode ? val : document.createTextNode(textOf(val));
    if (next === node) return node;
    let owner: WeakRef<renderTargets> | undefined;
    // Replacing in the parser's fragment would consume an incoming fragment.
    if (replacePendingRoot(node, next)) runLifecyle(node, onCleanupMap, errors);
    else {
      if (node.parentNode) owner = mountedRoots.get(node);
      replaceElement(next, node, errors, owner);
    }
    untrackNodeChanges(node, changes);
    // A cleanup callback may already have unmounted the replacement.
    if (owner?.deref() && mountedRoots.get(next) !== owner) return null;
    if (isDocumentFragment(next)) return null;
    for (const change of bindings) {
      change.node = next;
      change.start = undefined;
      change.end = incomingNode ? NODE_SLOT : undefined;
      trackNodeChange(change);
    }
    return next;
  }

  let valString: string | undefined;
  // For each change of the node update either attribute or textContent
  for (const change of bindings) {
    const { start = 0, end, attr: key } = change;
    let length: number | undefined;

    if (change.compiled && (isObject(val) || isFunction(val))) {
      setAttribute(node as Element, key!, null);
      length = 0;
    } else if (isTextNode(node)) {
      valString ??= textOf(val);
      if (end === undefined) {
        node.nodeValue = valString;
      } else {
        const text = node.nodeValue!;
        node.nodeValue =
          text.substring(0, start) + valString + text.substring(end);
        length = valString.length;
      }
    } else {
      if (key === Placeholder.twoWay) {
        if (isFormField(node)) {
          writeTwoWayValue(node, val, false);
        }
      } else if (isEvent(val)) {
        bindEvent(node, key!, val, oldVal);
      } else if (isObject(val)) {
        const entries = Object.entries(val);
        for (const [subKey, subVal] of entries) {
          if (isEvent(subVal)) {
            bindEvent(node, subKey, subVal, oldVal?.[subKey], false);
          } else {
            setAttribute(node, subKey, subVal);
          }
        }
      } else {
        const handler = getEventHandler(oldVal);
        if (handler)
          removeTrackedEventListener(
            node,
            key!.replace(onEventRegex, ""),
            handler,
          );
        const attr = node.getAttribute(key!);
        valString ??= String(val);
        const next = attr
          ? attr.substring(0, start) + valString + attr.substring(end ?? 0)
          : valString;
        const written = next === valString ? val : next;
        const applied = setAttribute(node, key!, written);
        length = applied && !isBoolAttr(key!, written) ? valString.length : 0;
      }
    }

    if (length === undefined || end === undefined) continue;
    const delta = start + length - end;
    if (!delta) continue;
    change.end = end + delta;

    // Only later markers in the same text or attribute need to shift.
    const siblings = allNodeChanges.get(node);
    if (!Array.isArray(siblings)) continue;
    let passed = false;
    for (const next of siblings) {
      if (next === change) passed = true;
      else if (
        passed &&
        next.start !== undefined &&
        next.end !== undefined &&
        (isTextNode(node) || key === next.attr)
      ) {
        next.start += delta;
        next.end += delta;
      }
    }
  }

  return node;
}

const pendingCleanupRows: Array<Array<ChildNode>> = [];
let pendingCleanupCount = 0;
let cleanupFlushScheduled = false;
const PENDING_CLEANUP_LIMIT = 2000;

function resetViewRows(rootElem: Element, errors: unknown[]) {
  const rows = Array.from(rootElem.childNodes);
  rootElem.textContent = "";
  if (rows.length === 0) return;
  notifyTreeChange(rootElem, errors);

  pendingCleanupRows.push(rows);
  pendingCleanupCount += rows.length;
  if (pendingCleanupCount >= PENDING_CLEANUP_LIMIT) {
    flushCleanupQueue(errors);
  } else if (!cleanupFlushScheduled) {
    cleanupFlushScheduled = true;
    queueTask(() => {
      const errors: unknown[] = [];
      flushCleanupQueue(errors);
      reportErrors(errors);
    }, backgroundTask);
  }
}

function flushCleanupQueue(errors: unknown[]) {
  cleanupFlushScheduled = false;
  const batches = pendingCleanupRows.splice(0, pendingCleanupRows.length);
  pendingCleanupCount = 0;
  for (const rows of batches) cleanupDetachedRows(rows, errors);
}

function cleanupDetachedRows(rows: Array<ChildNode>, errors: unknown[]) {
  const pending: Node[] = [];
  const cleanup = calledOnCleanup || elementMounts ? errors : undefined;
  for (const row of rows) purgeSubtree(row, cleanup, pending);
}

// One DOM insert without spreading 10k arguments onto the stack.
function appendAll(root: Element, nodes: Array<Node>, errors: unknown[]) {
  if (nodes.length === 0) return;
  const parent = canDetach(root) ? root.parentNode! : null;
  if (parent) {
    // Fill an empty root while it is detached: the browser then inserts the
    // whole subtree once instead of each row into the live document.
    const next = root.nextSibling;
    parent.removeChild(root);
    for (const node of nodes) root.appendChild(node);
    parent.insertBefore(root, next);
  } else {
    const fragment = document.createDocumentFragment();
    for (const node of nodes) fragment.appendChild(node);
    root.appendChild(fragment);
  }
  notifyTreeChange(root, errors);
}
// Plain containers lose no state when briefly detached, unless they are
// focused, an open popover, or customized built-ins with connection callbacks.
const detachableRoots = new Set([
  "div",
  "ol",
  "section",
  "table",
  "tbody",
  "ul",
]);
function canDetach(root: Element) {
  return (
    root.firstChild === null &&
    root.isConnected &&
    detachableRoots.has(root.localName) &&
    root !== (root.getRootNode() as Document | ShadowRoot).activeElement &&
    !root.hasAttribute("is") &&
    !root.hasAttribute("popover")
  );
}
function mountViewRows(
  root: Element,
  items: any[],
  render: (value: any, index: number) => Node,
  errors: unknown[],
  offset = 0,
) {
  const elements: Node[] = [];
  try {
    const rows = rawOf(items);
    for (let index = offset, length = rows.length; index < length; index++)
      elements.push(render(rows[index], index));
  } catch (error) {
    discardRows(elements, error);
  }
  const wired = !viewEvents!.size && elements.every(isViewPrewired);
  if (wired && !elementMounts && !calledOnRender)
    return appendAll(root, elements, errors);

  // Inserting empties a fragment row, so list its children up front.
  const rows = elements.some(isDocumentFragment)
    ? elements.flatMap((elem) =>
        isDocumentFragment(elem) ? [elem, ...elem.childNodes] : elem,
      )
    : elements;
  appendAll(root, elements, errors);
  for (const row of rows) runLifecyle(row as Element, onRenderMap, errors);
  if (!wired) for (const row of rows) setReactivity(row as Element, viewEvents);
}
function discardRows(rows: Iterable<Node>, error: unknown): never {
  const errors = [error];
  for (const row of rows) attempt(errors, discardRenderCandidate, row);
  throw lifecycleError(errors);
}
function rowsToKeep(oldIndices: number[]) {
  const tails: number[] = [];
  const predecessors = new Int32Array(oldIndices.length);
  for (let index = 0; index < oldIndices.length; index++) {
    const oldIndex = oldIndices[index];
    if (oldIndex < 0) continue;
    let low = 0;
    let high = tails.length;
    if (high && oldIndices[tails[high - 1]] < oldIndex) low = high;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (oldIndices[tails[middle]] < oldIndex) low = middle + 1;
      else high = middle;
    }
    predecessors[index] = low === 0 ? -1 : tails[low - 1];
    tails[low] = index;
  }
  const keep = new Uint8Array(oldIndices.length);
  for (
    let index = tails.at(-1) ?? -1;
    index >= 0;
    index = predecessors[index]
  ) {
    keep[index] = 1;
  }
  return keep;
}
function keyedView(
  root: Element,
  data: ReadableSignal<any[]>,
  renderRow: (item: any, index: number) => Node,
  keyOf: (item: any) => PropertyKey,
) {
  if (!root.isConnected) {
    onRender(() => {
      if (root.isConnected) keyedView(root, data, renderRow, keyOf);
    }, root);
    return;
  }

  type row = { node: Element; value: unknown; index: number };
  let rows = new Map<PropertyKey, row>();
  let pending: unknown[] | null | undefined;
  let updating = false;

  function reconcile(items: unknown[]) {
    const keys = items.map(keyOf);
    const next = new Map<PropertyKey, row>();
    const oldIndices: number[] = [];
    const created = new Set<Element>();
    try {
      for (let index = 0; index < items.length; index++) {
        const key = keys[index];
        if (next.has(key))
          throw new Error("Keyed view requires a unique key for each row");
        const value = items[index];
        const previous = rows.get(key);
        if (
          previous?.node.parentNode === root &&
          Object.is(previous.value, value)
        ) {
          oldIndices.push(previous.index);
          next.set(key, previous);
        } else {
          const node = renderRow(value, index) as Element;
          if (
            node?.nodeType !== NodeType.element ||
            node.isConnected ||
            created.has(node)
          ) {
            throw new Error("Each keyed view row must render a fresh Element");
          }
          created.add(node);
          next.set(key, { node, value, index });
          oldIndices.push(-1);
        }
      }
    } catch (error) {
      discardRows(created, error);
    }

    const errors: unknown[] = [];
    const removed: Element[] = [];
    let changed = false;
    for (const [key, previous] of rows) {
      if (next.get(key) === previous) continue;
      const { node } = previous;
      const parent = node.parentNode;
      if (parent === root) {
        node.remove();
        changed = true;
      } else if (parent) continue;
      removed.push(node);
    }

    const hadRows = rows.size > 0;
    rows = next;
    if (hadRows) {
      const keep = rowsToKeep(oldIndices);
      let anchor: Element | null = null;
      for (let index = keys.length - 1; index >= 0; index--) {
        const row = next.get(keys[index])!;
        row.index = index;
        const node = row.node;
        if (!keep[index]) {
          if (oldIndices[index] >= 0 && root.moveBefore)
            root.moveBefore(node, anchor);
          else root.insertBefore(node, anchor);
          changed = true;
        }
        anchor = node;
      }
      if (changed) notifyTreeChange(root, errors);
    } else {
      appendAll(root, [...created], errors);
    }
    if (removed.length) cleanupDetachedRows(removed, errors);
    for (const node of created) runLifecyle(node, onRenderMap, errors);
    reportErrors(errors);
  }

  function update(items: unknown[] | null | undefined) {
    if (!root.isConnected) return;
    pending = items ?? null;
    if (updating) return;
    updating = true;
    try {
      while (pending !== undefined && root.isConnected) {
        const current = pending;
        pending = undefined;
        reconcile(rawOf(current) ?? []);
      }
    } finally {
      updating = false;
      pending = undefined;
    }
  }

  const stop = observe(data, update)!;
  function dispose() {
    stop();
    const errors: unknown[] = [];
    for (const { node } of rows.values()) {
      if (!node.parentNode) purgeSubtree(node, errors);
    }
    rows.clear();
    reportErrors(errors);
  }
  try {
    update(getValue(data));
  } catch (error) {
    stop();
    throw error;
  }
  if (root.isConnected) onCleanup(dispose, root);
  else dispose();
}
// Merging into rows that also moved would overwrite data that is still to be read.
function hasMovedRows(previous: unknown[], items: unknown[]) {
  if (previous.every((row, index) => row === items[index])) return false;
  const rows = new Set(previous);
  return items.some(
    (item, index) => item !== previous[index] && rows.has(item),
  );
}
// Object.assign can neither change a primitive nor shorten an array.
function canReuseRow(row: unknown, replacement: unknown) {
  if (!isObject(row) || !isObject(replacement)) return false;
  return Array.isArray(row)
    ? Array.isArray(replacement) && row.length === replacement.length
    : isPlainObject(row) && isPlainObject(replacement);
}
// Object.assign cannot reach private fields or the data of Dates, Maps and Nodes.
function isPlainObject(value: object) {
  const prototype = Object.getPrototypeOf(value);
  return !prototype || !Object.getPrototypeOf(prototype);
}
// Writes undefined first, so that observers and bindings see the removal.
function dropFields(row: Record<PropertyKey, any>, replacement: object) {
  let dropped = false;
  const target = rawOf(row);
  for (const key in target) {
    if (Object.hasOwn(replacement, key) || !Object.hasOwn(target, key))
      continue;
    row[key] = undefined;
    dropped = Reflect.deleteProperty(row, key);
  }
  return dropped;
}
/**
 * Renders a live list into `root`. Prefer the keyed form: a row is kept while
 * its key and item reference are unchanged.
 *
 * - Write a new array (`list((items) => [...items, item])`) and a new object for
 *   a changed item. Mutating in place does not update a keyed list.
 * - `data` is a signal, a nested path (`state.items`), or a `computed()` array,
 *   for example a filtered list. Do not pass a plain array or `getValue(data)`.
 * - Return one fresh element per item, built from `item`.
 * - `html` parses item strings as markup. Use `h()` for untrusted text.
 * - Without `{ key }`, rows are positional and unmounting `root` also unsets
 *   `data`.
 *
 * @example
 * const list = html<HTMLUListElement>`<ul></ul>`;
 * view(list, todos, (todo) => h("li", null, todo.text), { key: (todo) => todo.id });
 * render(list, "#todos");
 */
function view<Item>(
  root: string | Element,
  data: ReadableSignal<Item[]>,
  renderFunction: (value: Item) => Node,
  options: { key: (value: Item) => PropertyKey },
): void;
function view(
  root: string | Element,
  data: reactiveObject<Array<any>>,
  renderFunction: (value: any, index: number) => Node,
): void;
function view(
  root: string | Element,
  data: ReadableSignal<any[]>,
  renderFunction: (value: any, index: number) => Node,
  options?: { key: (value: any) => PropertyKey },
) {
  const rootElem = typeof root === "string" ? $(root) : root;
  if (!rootElem) throw new Error(`View root not found: ${root}`);
  (initializedViews ??= new WeakSet()).add(rootElem);
  if (options) {
    keyedView(rootElem, data, renderFunction, options.key);
    return;
  }
  const update = (items: any[] | null | undefined, previous?: any[]) => {
    const outer = viewEvents;
    const errors: unknown[] = [];
    viewEvents = new Map();
    try {
      const length = previous?.length ?? 0;
      if (!items?.length) {
        if (previous) resetViewRows(rootElem, errors);
        return;
      }
      if (previous && length) {
        const before: any[] = rawOf(previous);
        const after: any[] = rawOf(items);
        let reused =
          reuseElements &&
          items.length >= length &&
          !hasMovedRows(before, after);
        let dropped = false;
        for (let index = 0; reused && index < length; index++) {
          const row = before[index];
          const replacement = after[index];
          if (row === replacement) continue;
          reused = canReuseRow(row, replacement);
          if (reused) {
            if (dropFields(row, replacement)) dropped = true;
            Object.assign(row, rawOf(replacement));
            items[index] = row;
          }
        }
        if (reused && !dropped && items.length === length) return;
        // Reused rows were written back above, so only other rows can differ.
        // Handlers and conditional rows need a new render after a dropped field.
        if (
          !dropped &&
          items.length > length &&
          (reused || before.every((item, index) => item === after[index]))
        ) {
          mountViewRows(rootElem, items, renderFunction, errors, length);
          return;
        }
        resetViewRows(rootElem, errors);
      }
      mountViewRows(rootElem, items, renderFunction, errors);
    } catch (error) {
      errors.push(error);
    } finally {
      viewEvents = outer;
      reportErrors(errors);
    }
  };
  update(getValue(data));
  onCleanup(unset, rootElem, data);
  onCleanup(observe(data, update)!, rootElem);
}

registerNodeBindings({
  formatMarker: formatReactiveMarker,
  isNode,
  owns(owner) {
    return reactivityMap.has(owner) || bindMap.has(owner);
  },
  clearTrace: clearNodeTrace,
  releaseNodes: removeBoundElements,
  swapNodes: swapBoundNodes,
  updateNodes: updateBoundNodes,
  transferNodes: transferBoundNodes,
  updateChild(owner, key, value, parent, source) {
    let traces = tracesAt(owner, key, parent);
    if (traces && source !== undefined) {
      // The other signals still hold this child, so only move our own views.
      const shared = traces;
      traces = createGroup(owner, traceIndex(key), reactivityMap.get(owner));
      traces[traceParent] = parent;
      takeTraces(owner, shared, traces, source);
    }
    if (traces) checkReactivityMap(owner, traces, String(key), value, owner);
  },
});
const $ = document.querySelector.bind(document) as <T extends string>(
  query: T,
) => QueryResult<T>;
const $$ = document.querySelectorAll.bind(document) as unknown as <
  T extends string,
>(
  query: T,
) => Array<NonNullable<QueryResult<T>>> | [];

// Credit to https://twitter.com/MikeRyanDev/status/1308472279010025477
type Split<
  S extends string,
  D extends string,
> = S extends `${infer T}${D}${infer U}` ? [T, ...Split<U, D>] : [S];
type TakeLast<V> = V extends []
  ? never
  : V extends [string]
    ? V[0]
    : V extends [string, ...infer R]
      ? TakeLast<R>
      : never;
type TrimLeft<V extends string> = V extends ` ${infer R}` ? TrimLeft<R> : V;
type TrimRight<V extends string> = V extends `${infer R} ` ? TrimRight<R> : V;
type Trim<V extends string> = TrimLeft<TrimRight<V>>;
type StripModifier<
  V extends string,
  M extends string,
> = V extends `${infer L}${M}${infer A}` ? L : V;
type StripModifiers<V extends string> = StripModifier<
  StripModifier<StripModifier<StripModifier<V, ".">, "#">, "[">,
  ":"
>;
type TakeLastAfterToken<V extends string, T extends string> = StripModifiers<
  TakeLast<Split<Trim<V>, T>>
>;
type GetLastElementName<V extends string> = TakeLastAfterToken<
  TakeLastAfterToken<V, " ">,
  ">"
>;
type GetEachElementName<V, L extends string[] = []> = V extends []
  ? L
  : V extends [string]
    ? [...L, GetLastElementName<V[0]>]
    : V extends [string, ...infer R]
      ? GetEachElementName<R, [...L, GetLastElementName<V[0]>]>
      : [];
type GetElementNames<V extends string> = GetEachElementName<Split<V, ",">>;
type ElementByName<V extends string> = V extends keyof HTMLElementTagNameMap
  ? HTMLElementTagNameMap[V]
  : V extends keyof SVGElementTagNameMap
    ? SVGElementTagNameMap[V]
    : Element;
type MatchEachElement<V, L extends Element | null = null> = V extends []
  ? L
  : V extends [string]
    ? L | ElementByName<V[0]>
    : V extends [string, ...infer R]
      ? MatchEachElement<R, L | ElementByName<V[0]>>
      : L;
type QueryResult<T extends string> = MatchEachElement<GetElementNames<T>>;

function moveOwnership<Key extends object, Value>(
  map: WeakMap<Key, Value> | undefined,
  from: Key,
  to: Key,
) {
  const value = map?.get(from);
  if (value === undefined) return;
  map!.set(to, value);
  map!.delete(from);
}

function adoptNode(from: Element | Text, to: Element | Text) {
  const changes = allNodeChanges.get(from);
  if (changes) {
    for (const change of listOf(changes)) {
      change.node = to;
      for (
        let group = reactivityMap.get(change.owner);
        group;
        group = group[nextGroup]
      ) {
        const entry = group[change.key];
        const owned = entry instanceof Map && entry.get(from);
        if (owned) {
          entry.delete(from);
          entry.set(to, owned);
        }
      }
    }
    moveOwnership(allNodeChanges, from, to);
  }
  moveOwnership(onRenderMap, from, to);
  moveOwnership(onCleanupMap, from, to);
  if (isTextNode(from) || isTextNode(to)) return;
  const binding = usesKeyedClass && (from as ownedElement)[keyedBinding];
  if (binding) {
    binding.detach(binding.key, from);
    binding.attach(binding.key, to);
    (from as ownedElement)[keyedBinding] = undefined;
    (to as ownedElement)[keyedBinding] = binding;
  }
  moveOwnership(elementMounts, from, to);
  moveOwnership(treeChangeHandlers, from, to);
  moveOwnership(attributeChangeHandlers, from, to);
  const owners = (from as ownedElement)[boundOwners];
  if (owners) {
    for (const owner of listOf(owners)) {
      untrackElement(bindMap, owner, from);
      trackBoundElement(owner, to);
    }
    (from as ownedElement)[boundOwners] = undefined;
  }
  const events = elemEventFunctions?.get(from);
  if (events) {
    removeRegistrations(from, events);
    for (const entry of listOf(events))
      to.addEventListener(entry.name, entry, entry.options);
    moveOwnership(elemEventFunctions, from, to);
  }
  const twoWay = twoWayBindings?.get(from);
  if (twoWay) {
    if (!isFormField(to))
      throw new TypeError("Cannot adopt a form binding onto this node");
    for (const binding of listOf(twoWay)) {
      from.removeEventListener(binding.eventName, binding);
      binding.node = to;
      to.addEventListener(binding.eventName, binding);
    }
    moveOwnership(twoWayBindings, from, to);
  }
  const names = (from as jsxEventElement)[nativeEventNames];
  if (names) {
    (to as jsxEventElement)[nativeEventNames] = names;
    for (const name of listOf(names)) {
      if (!Reflect.set(to, name, Reflect.get(from, name)))
        throw new TypeError(`Cannot adopt native event property ${name}`);
      Reflect.set(from, name, null);
    }
    delete (from as jsxEventElement)[nativeEventNames];
  }
}

function lifecycleError(errors: unknown[]) {
  return combineErrors(errors, "Lifecycle callbacks failed");
}
function reportErrors(errors: unknown[]) {
  if (errors.length) throw lifecycleError(errors);
}

function releaseRoot(root: Element | Text, remove: boolean, errors: unknown[]) {
  if (remove) {
    const parent = root.parentNode;
    root.remove();
    if (parent) notifyTreeChange(parent, errors);
  }
  purgeSubtree(
    root,
    calledOnCleanup || elementMounts ? errors : undefined,
    undefined,
    true,
  );
}

function releaseAdopted(
  roots: renderTargets,
  fragment: DocumentFragment | undefined,
  remove: boolean,
) {
  const errors: unknown[] = [];
  releaseTargets(roots, errors, remove);
  if (fragment) executeLifecycle(fragment, onCleanupMap, errors);
  reportErrors(errors);
}

function activateAdopted(
  roots: renderTargets,
  fragment?: DocumentFragment,
  releaseIsland?: () => void,
) {
  let active = true;
  const dispose = () => {
    if (!active) return;
    active = false;
    releaseIsland?.();
    releaseIsland = undefined;
    serverRenderUnmounts.delete(dispose);
    releaseAdopted(roots, undefined, true);
  };
  const errors: unknown[] = [];
  if (fragment) executeLifecycle(fragment, onRenderMap, errors);
  for (const root of roots.nodes)
    runLifecyle(root as Element | Text, onRenderMap, errors);
  reportErrors(errors);
  if (fragment) {
    roots.cleanup = onCleanupMap.get(fragment);
    onCleanupMap.delete(fragment);
  }
  if (isServerSideCached) serverRenderUnmounts.add(dispose);
  return dispose;
}

const internals = {
  compare,
  allNodeChanges,
  hydroToReactive,
  hydration: {
    canWriteReactiveValue,
    bindings(node: Element | Text) {
      const changes = allNodeChanges.get(node);
      return changes ? listOf(changes) : [];
    },
    canAdopt(node: Element | Text) {
      return (
        !initializedViews?.has(node as Element) &&
        !elementMounts?.get(node as Element)?.started
      );
    },
    hasOwnership(node: Element | Text) {
      return (
        allNodeChanges.has(node) ||
        onRenderMap.has(node) ||
        onCleanupMap.has(node) ||
        (node as ownedElement)[keyedBinding] !== undefined ||
        elementMounts?.has(node as Element) ||
        !!elemEventFunctions?.has(node as Element) ||
        twoWayBindings?.has(node as Element) ||
        (node as ownedElement)[boundOwners] !== undefined ||
        treeChangeHandlers?.has(node) ||
        attributeChangeHandlers?.has(node as Element) ||
        (node as jsxEventElement)[nativeEventNames] !== undefined
      );
    },
    adoptNode,
    trackRoots,
    activateAdopted,
    releaseAdopted,
    notifyTreeChange,
  },
  // Built on first access instead of at module evaluation; only debug code
  // reads it, never the render path.
  get boolAttrList(): string[] {
    return [...boolAttrSet];
  },
};
export {
  render,
  discardRenderCandidate,
  html,
  createHTMLTag,
  createCompiledTemplate,
  bindCompiledValue,
  h,
  hydro,
  setGlobalSchedule,
  setReuseElements,
  setInsertDiffing,
  setShouldSetReactivity,
  setIgnoreIsConnected,
  setTrackNativeEvents,
  reactive,
  unset,
  setAsyncUpdate,
  unobserve,
  observe,
  ternary,
  keyedClass,
  emit,
  watchEffect,
  internals,
  getValue,
  getAttributeBindings,
  onRender,
  onCleanup,
  onMount,
  onAttributeChange,
  onTreeChange,
  disposeServerRenders,
  setReactivity,
  $,
  $$,
  view,
  isServerSide,
};
