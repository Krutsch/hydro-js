import {
  getValue,
  deferPublication,
  canWriteReactiveValue,
  globalSchedule,
  hydro,
  hydroToReactive,
  isFunction,
  isObject,
  isProxy,
  keysOf,
  observe,
  proxyValue,
  rawTarget,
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

export type { hydroObject } from "./reactivity.js";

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

type nodeChange = [
  number,
  number,
  string | undefined,
  hydroObject,
  string,
  PropertyKey?,
  true?,
];
// Keep one change inline for the common case; upgrade to an array only when a
// Node carries multiple reactive markers.
type nodeChanges = nodeChange | nodeChange[];

type nodeToChangeMap = Map<Element | Text, nodeChanges>;
// A tracked key usually maps to exactly one Node (one row, one cell). Only the
// rare multi-Node key upgrades to a Map.
type singleNodeChanges = { node: Element | Text; changes: nodeChanges };
type nodeChangeEntry = singleNodeChanges | nodeToChangeMap;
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
const elemEventFunctions = new WeakMap<Element, trackedHandlers>(); // Stores event functions in order to compare Elements against each other.
function addToOneOrMany<T>(current: T | T[] | undefined, value: T): T | T[] {
  if (current === undefined) return value;
  if (Array.isArray(current)) {
    current.push(value);
    return current;
  }
  return [current, value];
}
function attempt(
  errors: unknown[],
  action: Function,
  ...args: unknown[]
): unknown {
  try {
    return action(...args);
  } catch (error) {
    errors.push(error);
  }
}
function runOneOrMany(value: Function | Function[]) {
  if (Array.isArray(value)) {
    const errors: unknown[] = [];
    for (const fn of value) attempt(errors, fn);
    reportErrors(errors);
  } else {
    value();
  }
}
const reactivityMap = new WeakMap<hydroObject, TraceGroup>();
const bindMap = new WeakMap<hydroObject, Element | Element[]>(); // Bind an Element to data. If the data is being unset, the DOM Element disappears too.
const boundElemProxies = new WeakMap<Element, hydroObject[]>(); // Reverse of bindMap: which Proxies an Element is bound to. Always a list, because the Proxy itself may be an array.
const onRenderMap = new WeakMap<ReturnType<typeof html>, lifecycleFn>(); // Lifecycle Hook that is being called after rendering
const onCleanupMap = new WeakMap<ReturnType<typeof html>, lifecycleFn>(); // Lifecycle Hook that is being called when unmount function is being called
type treeChangeHandler = (parent: Node) => void;
const treeChangeHandlers = new WeakMap<Node, Set<treeChangeHandler>>();
type attributeChangeHandler = (name: string) => void;
const attributeChangeHandlers = new WeakMap<
  Element,
  Set<attributeChangeHandler>
>();
const fragmentToElements = new WeakMap<DocumentFragment, Array<ChildNode>>(); // Used to retreive Elements from DocumentFragment after it has been rendered â€“ for diffing
// Assigned by render() the first time it records a fragment, so replaceElement does not statically pull render and the diffing code into bundles that never call it.
let renderFragmentChild: typeof render | undefined;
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
const VERSION = "2.4.0";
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
function rawOf(value: any): any {
  return value?.[rawTarget] ?? value;
}
function proxyOr(value: unknown, fallback: hydroObject): hydroObject {
  return isObject(value) && isProxy(value) ? value : fallback;
}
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

function setInsertDiffing(willInsert: boolean): void {
  insertBeforeDiffing = willInsert;
}
function setShouldSetReactivity(willSet: boolean): void {
  shouldSetReactivity = willSet;
}
function setIgnoreIsConnected(ignore: boolean): void {
  ignoreIsConnected = ignore;
}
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
let keyedClasses: WeakMap<Node, KeyedClassBinding> | undefined;

function keyedClass(
  selected: ReadableSignal<PropertyKey | null | undefined>,
  active: string,
  inactive = "",
): (key: PropertyKey) => KeyedClassBinding {
  const signal = rendererSignalKey(selected);
  const nodes = new Map<unknown, Element | Element[]>();
  let current: unknown;
  let stop: (() => void) | undefined;
  keyedClasses ??= new WeakMap();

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
    const targets = nodes.get(key);
    if (Array.isArray(targets)) {
      const index = targets.indexOf(node);
      if (index !== -1) targets.splice(index, 1);
      if (targets.length === 1) nodes.set(key, targets[0]);
    } else if (targets === node) nodes.delete(key);
    if (!nodes.size) {
      stop?.();
      stop = undefined;
    }
  }
  return (key) => new KeyedClassBinding(key, attach, detach);
}

function bindKeyedClass(node: Element, binding: KeyedClassBinding) {
  const previous = keyedClasses!.get(node);
  if (previous) previous.detach(previous.key, node);
  const value = binding.attach(binding.key, node);
  keyedClasses!.set(node, binding);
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

  const current = elemEventFunctions.get(node);
  const isSame = (entry: trackedListener) =>
    entry.name === eventName && sameListener(entry, event, options);
  const existing = Array.isArray(current)
    ? current.find(isSame)
    : current && isSame(current)
      ? current
      : undefined;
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
function listenersOf(handlers: trackedHandlers) {
  return Array.isArray(handlers) ? handlers : [handlers];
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
  const handlers = elemEventFunctions.get(node);
  if (!handlers) return;

  const remaining: trackedListener[] = [];
  for (const entry of listenersOf(handlers)) {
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
  for (const entry of listenersOf(handlers))
    node.removeEventListener(entry.name, entry, entry.options?.capture);
}

function purgeTrackedEventListeners(node: Element) {
  const handlers = elemEventFunctions.get(node);
  if (!handlers) return;
  removeRegistrations(node, handlers);
  elemEventFunctions.delete(node);
}

function trackBoundElement(proxy: hydroObject, elem: Element) {
  const proxies = boundElemProxies.get(elem);
  if (proxies?.includes(proxy)) return;
  if (proxies) proxies.push(proxy);
  else boundElemProxies.set(elem, [proxy]);
  bindMap.set(proxy, addToOneOrMany(bindMap.get(proxy), elem));
}

function untrackBoundElement(proxy: hydroObject, elem: Element) {
  const elements = bindMap.get(proxy);
  if (!elements) return;
  if (!Array.isArray(elements)) {
    if (elements === elem) bindMap.delete(proxy);
    return;
  }

  const index = elements.indexOf(elem);
  if (index !== -1) elements.splice(index, 1);
  if (elements.length === 0) bindMap.delete(proxy);
}

function firstBoundElement(proxy: hydroObject) {
  const elements = bindMap.get(proxy)!;
  return Array.isArray(elements) ? elements[0] : elements;
}

function removeBoundElements(proxy: hydroObject) {
  const elements = bindMap.get(proxy);
  if (!elements) return;
  bindMap.delete(proxy);
  if (Array.isArray(elements)) elements.forEach(removeElement);
  else removeElement(elements);
}

function html(
  htmlArray: TemplateStringsArray,
  ...variables: Array<any>
): Element | DocumentFragment | Text {
  return (
    createCachedHTML(htmlArray, variables) ?? buildHTML(htmlArray, variables)
  );
}

type htmlPolicy = { createHTML(markup: string): object | string };
type htmlTagOptions = { policy?: htmlPolicy; reactivity?: boolean };

function createHTMLTag(
  policyOrOptions: htmlPolicy | htmlTagOptions,
): typeof html {
  const { policy, reactivity }: htmlTagOptions =
    "createHTML" in policyOrOptions
      ? { policy: policyOrOptions }
      : policyOrOptions;
  return (htmlArray, ...variables) =>
    buildHTML(htmlArray, variables, policy, reactivity);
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
    } else if (isFunction(variable) || isEventObject(variable)) {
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
        if (isFunction(value) || isEventObject(value)) {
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
  if (!deferred) {
    if (reactivity === true) wireNewRows([DOM], eventFunctions);
    else if (reactivity ?? shouldSetReactivity)
      setReactivity(DOM, eventFunctions);
  }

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
const emptyCompiledSelectBindings: selectBinding[] = [];
let compiledSelectBindings: selectBinding[] | undefined;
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
      let selectBindings: selectBinding[];
      try {
        setup(root, values);
        selectBindings = compiledSelectBindings;
      } finally {
        compiledSelectBindings = previousSelectBindings;
      }
      if (selectBindings !== emptyCompiledSelectBindings) {
        wireSelectBindings(selectBindings);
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
function bindCompiledValue(
  node: Element | Text,
  value: unknown,
  attribute?: string,
): void {
  if (
    keyedClasses &&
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
    if (value != null && trackNativeEvents) {
      const element = node as jsxEventElement;
      element[nativeEventNames] = addToOneOrMany(
        element[nativeEventNames],
        attribute,
      );
    }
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
      compiledSelectBindings.push([node, String(value)]);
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
    ) {
      continue;
    }
    if (
      markers.length === 1 &&
      attr?.startsWith("on") &&
      !isReactiveValue(variable) &&
      (isFunction(variable) || isEventObject(variable))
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
  if (isNode(resolvedValue)) return false;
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
    setTraces(0, -1, node, keys, resolvedObj);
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
    isFunction(resolvedValue) ||
    isEventObject(resolvedValue)
  ) {
    return false;
  }

  const applied = setAttribute(elem, key, resolvedValue);
  const length =
    applied && !isBoolAttr(key, resolvedValue)
      ? String(resolvedValue).length
      : 0;
  setTraces(0, length, elem, keys, resolvedObj, key, compiledAttribute);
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
  setTraces(0, -1, textNode, keys, resolvedObj);
  return true;
}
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
      keyedClasses &&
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
      if (
        trackNativeEvents &&
        !isFragment &&
        i.startsWith("on") &&
        isFunction(value)
      ) {
        const element = elem as jsxEventElement;
        element[nativeEventNames] = addToOneOrMany(
          element[nativeEventNames],
          i,
        );
      }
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
function wireNewRows(
  elements: Node[],
  eventFunctions?: eventFunctions | Record<string, eventType>,
) {
  for (const element of elements) {
    if (isDocumentFragment(element)) {
      let child = element.firstChild;
      while (child) {
        setReactivity(child as ReturnType<typeof html>, eventFunctions);
        child = child.nextSibling;
      }
    } else {
      setReactivity(element as ReturnType<typeof html>, eventFunctions);
    }
  }
}
type selectBinding = [HTMLSelectElement, string];
function wireSelectBindings(bindings: selectBinding[] | undefined) {
  if (!bindings) return;
  for (const [select, value] of bindings) {
    setReactivitySingle(select, Placeholder.twoWay, value);
  }
}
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
        start,
        start + String(resolvedValue).length,
        resolvedValue as Element | Text,
        properties,
        resolvedObj,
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
      } else if (isFunction(resolvedValue) || isEventObject(resolvedValue)) {
        attr_OR_text = attr_OR_text.replace(hydroMatch, "");
        bindEvent(node, key!, resolvedValue);
      } else if (isObject(resolvedValue)) {
        // Case: setting attrs on Element - <p ${props}>

        attr_OR_text = attr_OR_text.replace(hydroMatch, "");
        for (const [subKey, subVal] of Object.entries(resolvedValue)) {
          const event = isFunction(subVal) || isEventObject(subVal);
          if (event) {
            bindEvent(node, subKey, subVal, undefined, false);
            // Whole-object replacements may add keys not present at setup.
            setTraces(
              start,
              start,
              node,
              [...properties, properties[properties.length - 1]],
              resolvedValue as hydroObject,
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
            start,
            end,
            node,
            [...properties, subKey],
            resolvedValue as hydroObject,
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
      start,
      end,
      node,
      properties,
      resolvedObj,
      key,
      compiledAttribute,
    );
    if (twoWay) {
      changeAttrVal(node as HTMLInputElement, change);
      twoWay = false;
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
    if (
      changes !== change &&
      !(changes && isNodeChangeList(changes) && changes.includes(change))
    ) {
      return;
    }

    let value: string | boolean | string[];
    if (node instanceof window.HTMLSelectElement && node.multiple) {
      value = [];
      for (const option of node.options) {
        if (option.selected) value.push(option.value);
      }
    } else {
      value = isChecked ? (node as HTMLInputElement).checked : node.value;
    }
    Reflect.set(change[3], change[4], value);
  }
}
function isNodeChangeList(changes: nodeChanges): changes is nodeChange[] {
  return Array.isArray(changes[0]);
}
function changeList(changes: nodeChanges): nodeChange[] {
  return isNodeChangeList(changes) ? changes : [changes];
}
type attributeBinding = {
  readonly attribute: string | undefined;
  readonly source: hydroObject | undefined;
};
function getAttributeBindings(element: Element): readonly attributeBinding[] {
  const changes = allNodeChanges.get(element);
  if (!changes) return [];
  return changeList(changes).map(([, , attribute, owner, , root]) => ({
    attribute,
    source:
      (root !== undefined && reactiveAliases?.get(owner)?.get(root)) ||
      hydroToReactive.get(owner),
  }));
}
function addNodeChange(changes: nodeChanges, change: nodeChange): nodeChanges {
  return isNodeChangeList(changes)
    ? (changes.push(change), changes)
    : [changes, change];
}
function setTraces(
  start: number,
  end: number,
  node: Text | Element,
  path: PropertyKey[],
  resolvedObj: hydroObject,
  key?: string,
  compiledAttribute?: boolean,
): nodeChange {
  // Set WeakMaps, that will be used to track a change for a Node but also to check if a Node has any other changes.
  const hydroKey = String(path[path.length - 1]);
  const source =
    reactiveAliases && path.length > 1 && reactiveAliases.has(hydro[path[0]])
      ? path[0]
      : undefined;
  const change: nodeChange = compiledAttribute
    ? [start, end, key, resolvedObj, hydroKey, source, true]
    : source !== undefined
      ? [start, end, key, resolvedObj, hydroKey, source]
      : [start, end, key, resolvedObj, hydroKey];

  const changesForNode = allNodeChanges.get(node);
  allNodeChanges.set(
    node,
    changesForNode ? addNodeChange(changesForNode, change) : change,
  );

  const index = traceIndex(path[path.length - 2]);
  const first = reactivityMap.get(resolvedObj);
  let traces = groupAt(first, index);
  if (!traces) {
    traces = createGroup(resolvedObj, index, first);
    // The common data[index].field path needs only the signal key.
    if (typeof index === "number" && path.length > 2)
      traces[traceList] = path.length === 3 ? path[0] : path.slice(0, -2);
  }
  addTrace(traces, hydroKey, node, change);
  return change;
}
function createGroup(
  owner: hydroObject,
  index: PropertyKey | undefined,
  first?: TraceGroup,
) {
  const traces = Object.create(emptyTraces) as TraceGroup;
  traces[tracePosition] = index;
  traces[nextGroup] = first;
  traces[traceCount] = 0;
  reactivityMap.set(owner, traces);
  return traces;
}
function addTrace(
  traces: TraceGroup,
  hydroKey: string,
  node: Text | Element,
  change: nodeChange,
) {
  const entry = traces[hydroKey];
  if (entry === undefined) {
    traces[hydroKey] = { node, changes: change };
    traces[traceCount]++;
  } else if (entry instanceof Map) {
    const keyChanges = entry.get(node);
    entry.set(node, keyChanges ? addNodeChange(keyChanges, change) : change);
  } else if (entry.node === node) {
    entry.changes = addNodeChange(entry.changes, change);
  } else {
    traces[hydroKey] = new Map([
      [entry.node, entry.changes],
      [node, change],
    ]);
  }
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
    const nodes =
      entry instanceof Map
        ? [...entry]
        : [[entry.node, entry.changes] as const];
    let left = nodes.length;
    for (const [node, changes] of nodes) {
      const kept: nodeChange[] = [];
      for (const change of changeList(changes)) {
        if (source === undefined || change[5] === source)
          addTrace(to, hydroKey, node, change);
        else kept.push(change);
      }
      if (!kept.length) {
        left--;
        if (entry instanceof Map) entry.delete(node);
      } else if (entry instanceof Map) entry.set(node, kept);
      else entry.changes = kept;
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
    if (isNodeChangeList(changes)) {
      for (const change of changes) change[3] = next;
    } else changes[3] = next;
  };
  for (const key in group) {
    const entry = group[key];
    if (entry instanceof Map) entry.forEach(retarget);
    else if (entry) retarget(entry.changes);
  }
}

type listenerUpdates = Array<() => void>;
function compareEvents(
  elem: Element | Text,
  where: Element | Text,
  onlyTextChildren?: boolean,
  updates?: listenerUpdates,
): boolean {
  if (keyedClasses && keyedClasses.get(elem) !== keyedClasses.get(where))
    return false;
  if (
    !isTextNode(elem) &&
    (!sameTrackedEvents(elem, where as Element, updates) ||
      !sameNativeEvents(elem, where as Element, updates))
  )
    return false;

  if (
    !sameLifecycle(onRenderMap, elem, where) ||
    !sameLifecycle(onCleanupMap, elem, where) ||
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
  const first = elemEventFunctions.get(elem);
  const second = elemEventFunctions.get(where);
  if (first === second) return true;
  if (!first || !second) return false;

  let incoming = listenersOf(first);
  let current = listenersOf(second);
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

function render(
  elem: ReturnType<typeof html> | reactiveObject<any>,
  where: ReturnType<typeof html> | string = "",
  shouldSchedule = globalSchedule,
): ChildNode["remove"] {
  /* c8 ignore next 4 */
  if (shouldSchedule) {
    let remove: ChildNode["remove"] | undefined = noop;
    schedule(() => {
      const candidate = elem;
      const target = where;
      // The returned handle shares this scope and would keep both trees alive.
      elem = where = undefined!;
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
    return () => {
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

  if (where && typeof where === Placeholder.string) {
    const target = $(where as string);
    if (!target) {
      discardRenderCandidate(elem);
      return noop;
    }
    where = target;
  }

  // Store elements of documentFragment for later unmount
  let elemChildren: Array<ChildNode> = [];
  if (isDocumentFragment(elem)) {
    elemChildren = Array.from(elem.childNodes);
    renderFragmentChild ??= render;
    fragmentToElements.set(elem, elemChildren); // For diffing later
  }

  if (!where) {
    document.body.append(elem);
    notifyTreeChange(document.body, errors);
  } else if (!reuseElements || isTextNode(elem)) {
    const previous = where as ReturnType<typeof html>;
    replaceElement(elem, previous, errors);
    purgeDetached(previous);
  } else if (
    !compare(elem, where as Element | DocumentFragment | Text, false, true)
  ) {
    treeDiff(elem, where as Element | DocumentFragment | Text, errors);
  } else if (elem !== where) {
    attempt(errors, discardRenderCandidate, elem);
    return noop;
  }

  const remove = unmount(isDocumentFragment(elem) ? elemChildren : elem);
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
    if (globalSchedule) {
      schedule(runOneOrMany, handlers);
    } else {
      attempt(errors, runOneOrMany, handlers);
    }
  }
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
  return elem.localName + "\0" + (elem.getAttribute("id") ?? "");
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
  where: Element | DocumentFragment | Text,
  errors: unknown[],
) {
  const elemElements = [...elem.querySelectorAll("*")];
  if (!isDocumentFragment(elem)) elemElements.unshift(elem);

  let whereElements: typeof elemElements = [];
  if (!isTextNode(where)) {
    whereElements = [...where.querySelectorAll("*")];
    if (!isDocumentFragment(where)) whereElements.unshift(where);
  }

  let template: HTMLTemplateElement | HTMLDivElement;
  let canMove = false;
  let moved = false;
  if (insertBeforeDiffing) {
    template = document.createElement(isServerSideCached ? "div" : "template");
    /* c8 ignore next 3 */
    if (where === document.documentElement) {
      where.append(template);
    } else {
      if (isDocumentFragment(where)) {
        fragmentToElements.get(where)![0].before(template);
      } else {
        where.before(template);
      }
    }
    template.append(elem);
    canMove =
      !isServerSideCached &&
      where.isConnected &&
      where.parentNode?.nodeType !== NodeType.document &&
      typeof where.parentNode?.moveBefore === "function";
  }

  // Create Mapping for easier diffing, eg: "div" -> [...Element]
  const tag2Elements = new Map<string, Array<Element>>();
  for (const wElem of whereElements) {
    /* c8 ignore next 2 */
    if (insertBeforeDiffing && wElem === template!) return;
    if (wElem === where) continue;

    const key = diffKey(wElem);
    const sameTag = tag2Elements.get(key);
    if (sameTag) {
      sameTag.push(wElem);
    } else {
      tag2Elements.set(key, [wElem]);
    }
  }

  // Re-use any where Element if possible, then remove elem Element.
  // elemElements is in document order, so the descendants of a reused Element
  // follow it directly: they were replaced along with it and need no match.
  // A reused old Element takes its subtree along; marking that subtree once
  // (linear overall) replaces rescanning every candidate list per match.
  const taken = new Set<Element>();
  let hashes: Map<Element, number> | undefined;
  let indexed: Map<Element[], diffIndex> | undefined;
  let reused: Element | undefined;
  for (const subElem of elemElements) {
    if (subElem === elem) continue;
    if (reused?.contains(subElem)) continue;
    const sameElements = tag2Elements.get(diffKey(subElem));
    if (!sameElements) continue;

    let matches: diffMatches | undefined;
    if (
      sameElements.length >= DIFF_INDEX_MIN &&
      elemElements.length >= DIFF_INDEX_MIN
    ) {
      indexed ??= new Map();
      hashes ??= new Map();
      let index = indexed.get(sameElements);
      if (!index) {
        const byHash = new Map<number, diffMatches>();
        // Reused candidates can never match again, so they are not hashed:
        // after a mostly unchanged re-render, few candidates are left.
        for (const candidate of sameElements) {
          if (taken.size !== 0 && taken.has(candidate)) continue;
          const hash = diffFingerprint(candidate, hashes);
          const existing = byHash.get(hash);
          if (existing) existing.nodes.push(candidate);
          else byHash.set(hash, { nodes: [candidate], start: 0 });
        }
        index = { byHash };
        indexed.set(sameElements, index);
      } else {
        refreshDiffIndex(index, sameElements, hashes);
      }
      matches = index.byHash.get(diffFingerprint(subElem, hashes));
      if (!matches) continue;
      while (taken.has(matches.nodes[matches.start])) matches.start++;
    }

    const candidates = matches?.nodes ?? sameElements;
    for (let index = matches?.start ?? 0; index < candidates.length; index++) {
      const whereElem = candidates[index];
      if (taken.size !== 0 && taken.has(whereElem)) continue;
      if (compare(subElem, whereElem, false, true)) {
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
        taken.add(whereElem);
        for (const inner of whereElem.querySelectorAll("*")) taken.add(inner);
        reused = subElem;
        break;
      }
    }
  }

  if (insertBeforeDiffing) {
    const newElems = isDocumentFragment(elem)
      ? Array.from(template!.childNodes)
      : [elem];
    if (isDocumentFragment(where)) {
      const oldElems = fragmentToElements.get(where)!;
      const parent = oldElems[0]?.parentNode;
      for (const e of newElems) oldElems[0].before(e);
      for (const e of oldElems) e.remove();
      if (parent) notifyTreeChange(parent, errors);
    } else {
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
    }
    template!.remove();
    runLifecyle(where, onCleanupMap, errors);
  } else {
    replaceElement(elem, where, errors);
  }
  if (!ignoreIsConnected) {
    if (isTextNode(where) || isDocumentFragment(where)) purgeDetached(where);
    for (const elements of [elemElements, whereElements]) {
      let purged: Element | undefined;
      for (const element of elements) {
        if (element.isConnected || purged?.contains(element)) continue;
        purgeSubtree(element);
        purged = element;
      }
    }
  }
}

function replaceElement(
  elem: ReturnType<typeof html>,
  where: ReturnType<typeof html>,
  errors: unknown[],
) {
  if (isDocumentFragment(where)) {
    const changedParents = new Set<Node>();
    const fragmentChildren = fragmentToElements.get(where)!;
    const replacements = isDocumentFragment(elem)
      ? Array.from(elem.childNodes)
      : [elem];
    for (let index = 0; index < fragmentChildren.length; index++) {
      const child = fragmentChildren[index];
      if (child.parentNode) changedParents.add(child.parentNode);
      if (replacements[index])
        attempt(errors, renderFragmentChild!, replacements[index], child);
      else child.remove();
    }
    for (const parent of changedParents) notifyTreeChange(parent, errors);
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
    where.replaceWith(elem);
    if (parent) notifyTreeChange(parent, errors);
  }
  runLifecyle(where, onCleanupMap, errors);
}

function unmount(elem: ReturnType<typeof html> | ChildNode[]) {
  let targets: typeof elem | undefined = elem;
  const connected = Array.isArray(elem)
    ? elem.map((node) => node.isConnected)
    : elem.isConnected;
  const remove = () => {
    if (!targets) return;
    const nodes = targets;
    targets = undefined;
    serverRenderUnmounts.delete(remove);
    const errors: unknown[] = [];
    if (Array.isArray(nodes)) {
      const connections = connected as boolean[];
      for (let index = 0; index < nodes.length; index++) {
        removeRenderTarget(
          nodes[index] as Text | Element,
          connections[index],
          errors,
        );
      }
      nodes.length = connections.length = 0;
    } else {
      removeRenderTarget(nodes as Text | Element, connected as boolean, errors);
    }
    reportErrors(errors);
  };
  return remove;
}

function disposeServerRenders() {
  const errors: unknown[] = [];
  for (const remove of [...serverRenderUnmounts]) attempt(errors, remove);
  reportErrors(errors);
}

function removeElement(elem: Text | Element) {
  const errors: unknown[] = [];
  removeRenderTarget(elem, false, errors);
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
    const elem = node as jsxEventElement;
    const binding = keyedClasses?.get(elem);
    if (binding) {
      keyedClasses!.delete(elem);
      binding.detach(binding.key, elem);
    }
    // Failed compiled setup and released roots clear native handlers; view
    // row disposal skips the per-handler DOM write and expando delete.
    const names = nativeEvents && elem[nativeEventNames];
    if (names) {
      for (const name of Array.isArray(names) ? names : [names])
        Reflect.set(elem, name, null);
      delete elem[nativeEventNames];
    }
    purgeTrackedEventListeners(elem);
    const proxies = boundElemProxies.get(elem);
    if (proxies) {
      for (const proxy of proxies) untrackBoundElement(proxy, elem);
      boundElemProxies.delete(elem);
    }
  }

  const changes = allNodeChanges.get(node);
  if (!changes) return;

  const many = isNodeChangeList(changes);
  const count = many ? changes.length : 1;
  for (let i = 0; i < count; i++) {
    const change = many
      ? (changes as nodeChange[])[i]
      : (changes as nodeChange);
    const proxy = change[3];
    const hydroKey = change[4];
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
    const children = fragmentToElements.get(node);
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
function queueTask(callback: () => void, options = urgentTask) {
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
function onRender(
  fn: Function,
  elem: ReturnType<typeof html>,
  ...args: Array<any>
) {
  calledOnRender = true;
  addLifecycle(onRenderMap, elem, args.length ? fn.bind(fn, ...args) : fn);
}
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

function onTreeChange(fn: treeChangeHandler, root: Node) {
  return subscribe(treeChangeHandlers, root, fn);
}

function onAttributeChange(fn: attributeChangeHandler, element: Element) {
  return subscribe(attributeChangeHandlers, element, fn);
}

function notifyAttributeChange(element: Element, name: string) {
  const handlers = attributeChangeHandlers.get(element);
  if (handlers) {
    for (const handler of handlers) handler(name);
  }
}

function notifyTreeChange(parent: Node, errors?: unknown[]) {
  let current: Node | null = parent;
  while (current) {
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
  if (!Array.isArray(owner) || !bindMap.has(value) || !bindMap.has(previous)) {
    return false;
  }
  const swapIndex = owner.indexOf(value);
  if (swapIndex === -1) return false;
  const elem = firstBoundElement(value);
  const oldElem = firstBoundElement(previous);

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
      queueDOMUpdate(target.asyncUpdate, own, name, next, previous);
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
    for (const elem of Array.isArray(elements) ? elements : [elements]) {
      const proxies = boundElemProxies.get(elem)!;
      proxies[proxies.indexOf(previous)] = next;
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
  // Read once: every read is a trip through the Proxy get trap.
  const deferred = obj.asyncUpdate;
  queueDOMUpdate(deferred, keyToNodeMap, key, val, oldVal);

  if (isObject(val)) {
    // Walk whichever side is smaller - a handful of tracked keys against a 10k
    // row array should not cost O(rows) string keys.
    const size = keyToNodeMap[traceCount];
    const fewTraces = size <= 4 || (Array.isArray(val) && size < val.length);
    for (const subKey of Object.keys(fewTraces ? keyToNodeMap : val)) {
      // Untracked keys are skipped before their value is read.
      if (
        fewTraces
          ? Object.prototype.propertyIsEnumerable.call(val, subKey)
          : subKey in keyToNodeMap
      )
        queueDOMUpdate(
          deferred,
          keyToNodeMap,
          subKey,
          val[subKey],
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
      if (deferred)
        schedule(updateDOM, keyToNodeMap, key, current, val, previous);
      else updateDOM(keyToNodeMap, key, current, val, previous);
    });
    return;
  }
  /* c8 ignore next 2 */
  if (deferred) schedule(updateDOM, keyToNodeMap, key, entry, val, oldVal);
  else updateDOM(keyToNodeMap, key, entry, val, oldVal);
}

function updateDOM(
  keyToNodeMap: TraceGroup,
  hydroKey: string,
  entry: nodeChangeEntry,
  val: any,
  oldVal: any,
) {
  // Nodes that a Node value pushed out of the DOM. They are purged only after
  // the key is re-mapped: purging earlier would still see them as this key's
  // mapping and drop the replacement's trace. Without the purge, any long-lived
  // key bound inside a replaced subtree keeps it alive until that key updates.
  const replaced: Array<Element | Text> | undefined = isNode(val)
    ? []
    : undefined;
  const errors: unknown[] | undefined = replaced && [];

  if (entry instanceof Map) {
    // Collect first: re-keying inside forEach would make the iteration visit
    // the replacement Node again.
    const rekeyed: Array<[Element | Text, Element | Text | null, nodeChanges]> =
      [];
    entry.forEach((changes, node) => {
      const mapped = applyNodeChanges(
        node,
        changes,
        val,
        oldVal,
        errors,
        replaced,
      );
      if (mapped !== node) rekeyed.push([node, mapped, changes]);
    });

    for (const [node, mapped, changes] of rekeyed) {
      entry.delete(node);
      if (mapped) entry.set(mapped, changes);
    }
    if (entry.size === 0) deleteTrace(keyToNodeMap, hydroKey, entry);
  } else {
    const mapped = applyNodeChanges(
      entry.node,
      entry.changes,
      val,
      oldVal,
      errors,
      replaced,
    );
    if (mapped !== entry.node) {
      if (mapped) entry.node = mapped;
      else deleteTrace(keyToNodeMap, hydroKey, entry);
    }
  }

  if (replaced) for (const node of replaced) purgeDetached(node);
  if (errors) reportErrors(errors);
}

// Applies every tracked change of one Node. Returns the Node the changes belong
// to afterwards: the same Node, a replacement Node, or null when the mapping is
// gone (detached Node or replaced by a DocumentFragment). `replaced` is only
// passed for a Node value and collects the Nodes it replaced.
function applyNodeChanges(
  node: Element | Text,
  changes: nodeChanges,
  val: any,
  oldVal: any,
  errors?: unknown[],
  replaced?: Array<Element | Text>,
): Element | Text | null {
  /* c8 ignore next 10 */
  if (!ignoreIsConnected && !node.isConnected) {
    // Changes of other keys stay: purgeReactivity finds their traces by them.
    const dropped = changeList(changes);
    const rest = changeList(allNodeChanges.get(node) ?? changes).filter(
      (change) => !dropped.includes(change),
    );
    if (rest.length) allNodeChanges.set(node, rest);
    else allNodeChanges.delete(node);
    return null;
  }

  if (!replaced && changes[1] === -1) {
    node.nodeValue = textOf(val);
    return node;
  }

  let mapped: Element | Text | null = node;
  let valString: string | undefined;

  // For each change of the node update either attribute or textContent
  for (const change of changeList(changes)) {
    const [start, end, key] = change;
    let length: number | undefined;
    node = (mapped ?? node) as Element | Text;

    if (change[6] && (isObject(val) || isFunction(val))) {
      setAttribute(node as Element, key!, null);
      length = 0;
    } else if (replaced && (!isServerSideCached || val !== node)) {
      replaceElement(val as Element, node, errors!);
      // Given the guard above, this is the original "server || val !== node".
      if (val !== node) {
        replaced.push(node);
        mapped = isDocumentFragment(val) ? null : (val as Element);
      }
    } else if (isTextNode(node)) {
      valString ??= textOf(val);
      if (end === -1) {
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
      } else if (isFunction(val) || isEventObject(val)) {
        bindEvent(node, key!, val, oldVal);
      } else if (isObject(val)) {
        const entries = Object.entries(val);
        for (const [subKey, subVal] of entries) {
          if (isFunction(subVal) || isEventObject(subVal)) {
            bindEvent(node, subKey, subVal, oldVal?.[subKey], false);
          } else {
            setAttribute(node, subKey, subVal);
          }
        }
      } else {
        const attr = node.getAttribute(key!);
        valString ??= String(val);
        const next = attr
          ? attr.substring(0, start) + valString + attr.substring(end)
          : valString;
        const written = next === valString ? val : next;
        const applied = setAttribute(node, key!, written);
        length = applied && !isBoolAttr(key!, written) ? valString.length : 0;
      }
    }

    if (length !== undefined) {
      // Update end
      const nextEnd = start + length;
      change[1] = nextEnd;

      // Because we updated the end, we also have to update the start and end for every other reactive change in the node, for the same key
      const changesForNode = allNodeChanges.get(node);
      if (changesForNode) {
        let passedNode: boolean = false;
        const difference = end - nextEnd;
        for (const nodeChange of changeList(changesForNode)) {
          if (nodeChange === change) {
            passedNode = true;
            continue;
          }

          if (passedNode && (isTextNode(node) || key === nodeChange[2])) {
            nodeChange[0] -= difference;
            nodeChange[1] -= difference;
          }
        }
      }
    }
  }

  return mapped;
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
  if (!wired) wireNewRows(rows, viewEvents);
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
  data: reactiveObject<any[]>,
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
    if (new Set(keys).size !== items.length) {
      throw new Error("Keyed view requires a unique key for each row");
    }

    const next = new Map<PropertyKey, row>();
    const oldIndices: number[] = [];
    const created = new Set<Element>();
    try {
      for (let index = 0; index < items.length; index++) {
        const key = keys[index];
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

  function update(items: unknown[] | null) {
    if (!root.isConnected) return;
    pending = items;
    if (updating) return;
    updating = true;
    try {
      while (pending !== undefined && root.isConnected) {
        const current = pending;
        pending = undefined;
        reconcile(current ?? []);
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
function view<Item>(
  root: string | Element,
  data: reactiveObject<Item[]>,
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
  data: reactiveObject<Array<any>>,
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
  const update = (items: any[] | null, previous?: any[]) => {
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
            Object.assign(row, replacement);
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
    for (const change of changeList(changes)) {
      for (
        let group = reactivityMap.get(change[3]);
        group;
        group = group[nextGroup]
      ) {
        const entry = group[change[4]];
        if (entry instanceof Map) {
          const owned = entry.get(from);
          if (owned) {
            entry.delete(from);
            entry.set(to, owned);
          }
        } else if (entry?.node === from) entry.node = to;
      }
    }
    moveOwnership(allNodeChanges, from, to);
  }
  moveOwnership(onRenderMap, from, to);
  moveOwnership(onCleanupMap, from, to);
  if (isTextNode(from) || isTextNode(to)) return;
  const binding = keyedClasses?.get(from);
  if (binding) {
    binding.detach(binding.key, from);
    binding.attach(binding.key, to);
    moveOwnership(keyedClasses, from, to);
  }
  moveOwnership(elementMounts, from, to);
  moveOwnership(treeChangeHandlers, from, to);
  moveOwnership(attributeChangeHandlers, from, to);
  const owners = boundElemProxies.get(from);
  if (owners) {
    for (const owner of owners) {
      untrackBoundElement(owner, from);
      trackBoundElement(owner, to);
    }
    boundElemProxies.delete(from);
  }
  const events = elemEventFunctions.get(from);
  if (events) {
    removeRegistrations(from, events);
    for (const entry of listenersOf(events))
      to.addEventListener(entry.name, entry, entry.options);
    moveOwnership(elemEventFunctions, from, to);
  }
  const twoWay = twoWayBindings?.get(from);
  if (twoWay) {
    if (!isFormField(to))
      throw new TypeError("Cannot adopt a form binding onto this node");
    for (const binding of Array.isArray(twoWay) ? twoWay : [twoWay]) {
      from.removeEventListener(binding.eventName, binding);
      binding.node = to;
      to.addEventListener(binding.eventName, binding);
    }
    moveOwnership(twoWayBindings, from, to);
  }
  const names = (from as jsxEventElement)[nativeEventNames];
  if (names) {
    (to as jsxEventElement)[nativeEventNames] = names;
    for (const name of Array.isArray(names) ? names : [names]) {
      if (!Reflect.set(to, name, Reflect.get(from, name)))
        throw new TypeError(`Cannot adopt native event property ${name}`);
      Reflect.set(from, name, null);
    }
    delete (from as jsxEventElement)[nativeEventNames];
  }
}

function lifecycleError(errors: unknown[]) {
  return errors.length === 1
    ? errors[0]
    : new AggregateError(errors, "Lifecycle callbacks failed");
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
  roots: (Element | Text)[],
  fragment: DocumentFragment | undefined,
  remove: boolean,
  fragmentCleanup?: lifecycleFn,
) {
  const errors: unknown[] = [];
  for (const root of roots) releaseRoot(root, remove, errors);
  if (fragment) executeLifecycle(fragment, onCleanupMap, errors);
  if (fragmentCleanup) {
    if (globalSchedule) schedule(runOneOrMany, fragmentCleanup);
    else attempt(errors, runOneOrMany, fragmentCleanup);
  }
  reportErrors(errors);
}

function activateAdopted(
  roots: (Element | Text)[],
  fragment?: DocumentFragment,
) {
  let active = true;
  let fragmentCleanup: lifecycleFn | undefined;
  const dispose = () => {
    if (!active) return;
    active = false;
    serverRenderUnmounts.delete(dispose);
    try {
      releaseAdopted(roots, undefined, true, fragmentCleanup);
    } finally {
      roots.length = 0;
      fragmentCleanup = undefined;
    }
  };
  const errors: unknown[] = [];
  if (fragment) executeLifecycle(fragment, onRenderMap, errors);
  for (const root of roots) runLifecyle(root, onRenderMap, errors);
  reportErrors(errors);
  if (fragment) {
    fragmentCleanup = onCleanupMap.get(fragment);
    onCleanupMap.delete(fragment);
  }
  if (isServerSideCached) serverRenderUnmounts.add(dispose);
  return dispose;
}

let boolAttrListCache: string[] | undefined;
const internals = {
  compare,
  allNodeChanges,
  hydroToReactive,
  hydration: {
    canWriteReactiveValue,
    bindings(node: Element | Text) {
      const changes = allNodeChanges.get(node);
      return changes ? changeList(changes) : [];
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
        keyedClasses?.has(node) ||
        elementMounts?.has(node as Element) ||
        elemEventFunctions.has(node as Element) ||
        twoWayBindings?.has(node as Element) ||
        boundElemProxies.has(node as Element) ||
        treeChangeHandlers.has(node) ||
        attributeChangeHandlers.has(node as Element) ||
        (node as jsxEventElement)[nativeEventNames] !== undefined
      );
    },
    adoptNode,
    activateAdopted,
    releaseAdopted,
    notifyTreeChange,
  },
  // Built on first access instead of at module evaluation; only debug code
  // reads it, never the render path.
  get boolAttrList(): string[] {
    return (boolAttrListCache ??= Array.from(boolAttrSet));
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
