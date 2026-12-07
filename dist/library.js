class InlineTraceOwner {
    keyOrMap;
    entry;
    constructor(key, entry) {
        this.keyOrMap = key;
        this.entry = entry;
    }
    get size() {
        const current = this.keyOrMap;
        return typeof current === "object"
            ? current.size
            : current === undefined
                ? 0
                : 1;
    }
    get(key) {
        const current = this.keyOrMap;
        return typeof current === "object"
            ? current.get(key)
            : current === key
                ? this.entry
                : undefined;
    }
    has(key) {
        return this.get(key) !== undefined;
    }
    set(key, entry) {
        const current = this.keyOrMap;
        if (typeof current === "object") {
            current.set(key, entry);
        }
        else if (current === undefined || current === key) {
            this.keyOrMap = key;
            this.entry = entry;
        }
        else {
            this.keyOrMap = new Map([
                [current, this.entry],
                [key, entry],
            ]);
            this.entry = undefined;
        }
    }
    delete(key) {
        const current = this.keyOrMap;
        if (typeof current === "object")
            return current.delete(key);
        if (current !== key)
            return false;
        this.keyOrMap = undefined;
        this.entry = undefined;
        return true;
    }
    keys() {
        const current = this.keyOrMap;
        return typeof current === "object"
            ? current.keys()
            : current === undefined
                ? []
                : [current];
    }
    forEach(visit) {
        const current = this.keyOrMap;
        if (typeof current === "object")
            current.forEach(visit);
        else if (this.entry !== undefined)
            visit(this.entry);
    }
}
// Hoisted out of the hot paths: every `window.X` is a global object lookup.
const NodeConstructor = window.Node;
const SHOW_ELEMENT = 0x1; // NodeFilter.SHOW_ELEMENT; LinkeDOM has no NodeFilter
// The Range and its template-context setup are only needed to parse HTML
// strings, so they are created on the first html() parse instead of at module
// evaluation. Apps that only use h() never pay for them, which shortens script
// bootup before first paint.
let fragmentRange;
function defaultParser(DOMString) {
    if (!fragmentRange) {
        fragmentRange = document.createRange();
        fragmentRange.selectNodeContents(typeof fragmentRange.setStart === "function"
            ? document.createElement("template")
            : document);
    }
    const fragment = fragmentRange.createContextualFragment(DOMString);
    // Firefox 159 leaves template-context nodes without a custom element registry.
    if (fragment.ownerDocument === document)
        window.customElements.initialize?.(fragment);
    return fragment;
}
const allNodeChanges = new WeakMap(); // Each Node starts with one inline change and upgrades only when needed.
const elemEventFunctions = new WeakMap(); // Stores event functions in order to compare Elements against each other.
function addToOneOrMany(current, value, unique = false) {
    if (current === undefined)
        return value;
    if (Array.isArray(current)) {
        if (!unique || !current.includes(value))
            current.push(value);
        return current;
    }
    if (unique && current === value)
        return current;
    return [current, value];
}
function runOneOrMany(value) {
    if (Array.isArray(value)) {
        for (const fn of value)
            fn();
    }
    else {
        value();
    }
}
const reactivityMap = new WeakMap();
const bindMap = new WeakMap(); // Bind an Element to data. If the data is being unset, the DOM Element disappears too.
const boundElemProxies = new WeakMap(); // Reverse of bindMap: which Proxies an Element is bound to.
const tmpSwap = new WeakMap(); // Take over keyToNodeMap if the new value is a hydro Proxy. Save old reactivityMap entry here, in case for a swap operation.
const onRenderMap = new WeakMap(); // Lifecycle Hook that is being called after rendering
const onCleanupMap = new WeakMap(); // Lifecycle Hook that is being called when unmount function is being called
const treeChangeHandlers = new WeakMap();
const attributeChangeHandlers = new WeakMap();
const fragmentToElements = new WeakMap(); // Used to retreive Elements from DocumentFragment after it has been rendered â€“ for diffing
const hydroToReactive = new WeakMap(); // Used for internal mapping from hydroKeys to the the Proxy created by the reactive function
let reactiveAliases;
const ternaryDisposers = new WeakMap();
const reactiveSymbol = Symbol("reactive");
// Before parsing: false = never cacheable, true = plain values only, null = normal.
const htmlCache = new WeakMap();
const prewiredSymbol = Symbol("prewired");
const viewElementsEventFunctions = new Map();
const isServerSideCached = isServerSide();
const serverRenderUnmounts = new Set();
// Every map and flag above lives in module scope, so two copies of hydro-js in
// one page each get their own reactivity registry: elements rendered by one
// instance are invisible to the other's updates. That failure is silent, so
// leave a marker on globalThis and warn when a second instance boots.
// Skipped on the server: SSR toolchains (Vite's ssr/client graphs, Vitest)
// legitimately evaluate the module more than once per realm.
// Keep VERSION in sync with package.json — the build is a plain `tsc`, so
// there is no define step to inject it.
const VERSION = "2.2.0";
/* c8 ignore start */
if (!isServerSideCached) {
    const instanceKey = Symbol.for("hydro-js.instance");
    const registry = globalThis;
    const previousVersion = registry[instanceKey];
    if (previousVersion === undefined) {
        registry[instanceKey] = VERSION;
    }
    else {
        console.warn(`[hydro-js] Duplicate instances (${previousVersion}, ${VERSION}); ` +
            `separate reactivity state. Deduplicate with \`npm ls hydro-js\`, ` +
            `aligned ranges, or an "overrides" entry.`);
    }
}
/* c8 ignore stop */
let globalSchedule = true; // Decides whether to schedule rendering and updating (async)
let reuseElements = true; // Reuses Elements when rendering
let insertBeforeDiffing = false; // Makes sense in Chrome only
let shouldSetReactivity = true;
let viewElements = false;
let ignoreIsConnected = false;
/* c8 ignore start */
const reactivityRegex = new RegExp(isServerSideCached
    ? `\\{\\{([^]*?)\\}\\}|${"hydro-reactive-" /* Placeholder.reactiveKey */}([a-zA-Z0-9_.-]+):`
    : `\\{\\{([^]*?)\\}\\}`);
/* c8 ignore end */
const HTML_FIND_INVALID = /<(\/?)(html|head|body)(>|\s.*?>)/g;
// A variable right after `<`/`</`, or in attribute-name position (`<p ${x}>`).
const HTML_UNCACHEABLE_POSITION = /<(?:\/?|[^>]*\s)$/;
const HTML_QUOTED_VALUE_POSITION = /<[a-zA-Z][\w:-]*(?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'`=<>]+))?)*\s+[^\s"'<>/=]+\s*=\s*(?:"[^"]*|'[^']*)$/;
const HTML_NONPLAIN_VALUE = /[\s"'&=<>`\0]|__hydro/;
const HTML_FIND_TABLE_ROW = /^<tr(>|\s)/i;
const HTML_FIND_TABLE_CELL = /^<t[dh](>|\s)/i;
const HTML_FIND_TABLE_COL = /^<col(>|\s|\/)/i;
const HTML_FIND_TABLE_SECTION = /^<(tbody|thead|tfoot|caption|colgroup)(>|\s)/i;
const newLineRegex = /\n/g;
const propChainRegex = /[\.\[\]]/;
const onEventRegex = /^on/;
// https://html.spec.whatwg.org/#attributes-3
// if value for bool attr is falsy, then remove attr
// INFO: hidden is not really a bool attr, but is making use of the empty string too - except for its distinct "until-found" state. Might consider to add 'translate' (yes and no as string)
const boolAttrSet = new Set([
    "allowfullscreen",
    "alpha",
    "async",
    "autofocus",
    "autoplay",
    "checked",
    "controls",
    "default",
    "defer",
    "disabled",
    "formnovalidate",
    "hidden",
    "inert",
    "ismap",
    "itemscope",
    "loop",
    "multiple",
    "muted",
    "nomodule",
    "novalidate",
    "open",
    "playsinline",
    "readonly",
    "required",
    "reversed",
    "selected",
    "shadowrootclonable",
    "shadowrootcustomelementregistry",
    "shadowrootdelegatesfocus",
    "shadowrootserializable",
]);
// Enumerated attributes take "true"/"false" as text, so h() must not assign
// their IDL properties: those coerce nullish to false and "false" to true.
const attributeOnlySet = new Set([...boolAttrSet, "draggable", "spellcheck"]);
let lastSwapElem = null;
let reactiveKeyCounter = 0;
const primitiveTypes = new Set([
    "number",
    "string",
    "symbol",
    "boolean",
    "bigint",
]);
function isObject(obj) {
    return obj != null && typeof obj === "object";
}
function isFunction(func) {
    return typeof func === "function" /* Placeholder.function */;
}
function isTextNode(node) {
    return isTextType(node.nodeType);
}
function isTextType(type) {
    return (type === NodeConstructor.TEXT_NODE ||
        type === NodeConstructor.CDATA_SECTION_NODE);
}
function isNode(node) {
    return isObject(node) && node instanceof NodeConstructor;
}
function isDocumentFragment(node) {
    return node.nodeType === 11;
}
function isEventObject(obj) {
    return (isObject(obj) && "event" /* Placeholder.event */ in obj && "options" /* Placeholder.options */ in obj);
}
function isProxy(hydroObject) {
    const previousTracker = currentTracker;
    if (previousTracker)
        currentTracker = undefined;
    try {
        return hydroObject["isProxy" /* Placeholder.isProxy */];
    }
    finally {
        currentTracker = previousTracker;
    }
}
function isPromise(obj) {
    return isObject(obj) && isFunction(obj.then);
}
function proxyOr(value, fallback) {
    return isObject(value) && isProxy(value) ? value : fallback;
}
function isServerSide() {
    return (
    // LinkeDOM reports a Chrome user agent but, unlike browsers, has no NodeFilter.
    !window.NodeFilter ||
        /Node\.js|Deno|Bun|HappyDOM|jsdom/.test(window.navigator.userAgent));
}
let eventFunctionCounter = 0;
function randomText() {
    return `hydro-event-${eventFunctionCounter++}`;
}
function setGlobalSchedule(willSchedule) {
    globalSchedule = willSchedule;
    setHydroRecursive(hydro);
}
function setReuseElements(willReuse) {
    reuseElements = willReuse;
}
function setInsertDiffing(willInsert) {
    insertBeforeDiffing = willInsert;
}
function setShouldSetReactivity(willSet) {
    shouldSetReactivity = willSet;
}
function setIgnoreIsConnected(ignore) {
    ignoreIsConnected = ignore;
}
function setHydroRecursive(obj) {
    Reflect.set(obj, "asyncUpdate" /* Placeholder.asyncUpdate */, globalSchedule);
    for (const value of Object.values(obj)) {
        if (isObject(value) && isProxy(value)) {
            setHydroRecursive(value);
        }
    }
}
function isBoolAttr(key, val) {
    return boolAttrSet.has(key) && !(key === "hidden" && val === "until-found");
}
function setAttribute(node, key, val) {
    const isBool = isBoolAttr(key, val);
    // Nullish means "no value" - stringifying it would write the literal
    // "null"/"undefined" as the attribute content.
    if (val == null || (isBool && !val)) {
        node.removeAttribute(key);
        notifyAttributeChange(node, key);
        return false;
    }
    node.setAttribute(key, isFunction(val) && reactiveSymbol in val ? val : isBool ? "" : val);
    notifyAttributeChange(node, key);
    return true;
}
function addEventListener(node, eventName, listener) {
    let event;
    let options;
    if (isFunction(listener)) {
        event = listener;
    }
    else {
        event = listener.event;
        const input = listener.options;
        options = {
            capture: input === true ||
                !!input?.capture,
            once: !!input?.once,
            passive: input?.passive,
            signal: input?.signal,
        };
    }
    const events = elemEventFunctions.get(node);
    const current = events?.get(eventName);
    const existing = Array.isArray(current)
        ? current.find((entry) => sameListener(entry, event, options))
        : current && sameListener(current, event, options)
            ? current
            : undefined;
    const registration = existing ?? {
        event,
        options,
        handleEvent: dispatchTrackedEvent,
    };
    node.addEventListener(eventName, registration, options);
    if (existing)
        return;
    if (events)
        events.set(eventName, addToOneOrMany(current, registration));
    else
        elemEventFunctions.set(node, new Map([[eventName, registration]]));
}
function dispatchTrackedEvent(event) {
    Function.prototype.call.call(this.event, event.currentTarget, event);
}
function sameListener(registration, event, options) {
    return (registration.event === event &&
        !!registration.options?.capture === !!options?.capture);
}
function sameCallback(first, second) {
    return (first === second ||
        Function.prototype.toString.call(first) ===
            Function.prototype.toString.call(second));
}
function sameRegistration(first, second) {
    const options = first.options;
    const previous = second.options;
    return (!options?.once &&
        !previous?.once &&
        !!options?.capture === !!previous?.capture &&
        options?.passive === previous?.passive &&
        options?.signal === previous?.signal &&
        sameCallback(first.event, second.event));
}
function getEventHandler(value) {
    return isFunction(value)
        ? value
        : isEventObject(value)
            ? value.event
            : undefined;
}
function bindEvent(node, attribute, value, previous, removeAttribute = true) {
    const eventName = attribute.replace(onEventRegex, "");
    const previousHandler = getEventHandler(previous);
    if (previousHandler)
        removeTrackedEventListener(node, eventName, previousHandler);
    if (removeAttribute)
        node.removeAttribute(attribute);
    addEventListener(node, eventName, value);
}
function removeTrackedEventListener(node, eventName, handler) {
    const map = elemEventFunctions.get(node);
    if (!map)
        return;
    const handlers = map.get(eventName);
    if (handlers === undefined)
        return;
    const remove = (entry) => {
        if (entry.event !== handler)
            return false;
        removeRegistration(node, eventName, entry);
        return true;
    };
    if (Array.isArray(handlers)) {
        const remaining = handlers.filter((entry) => !remove(entry));
        if (remaining.length === 0)
            map.delete(eventName);
        else
            map.set(eventName, remaining.length === 1 ? remaining[0] : remaining);
    }
    else if (remove(handlers)) {
        map.delete(eventName);
    }
    if (map.size === 0) {
        elemEventFunctions.delete(node);
    }
}
function removeRegistration(node, name, handlers) {
    if (Array.isArray(handlers)) {
        for (const handler of handlers)
            removeRegistration(node, name, handler);
        return;
    }
    node.removeEventListener(name, handlers, handlers.options?.capture);
}
function purgeTrackedEventListeners(node) {
    const events = elemEventFunctions.get(node);
    if (!events)
        return;
    events.forEach((handlers, name) => removeRegistration(node, name, handlers));
    elemEventFunctions.delete(node);
}
function trackBoundElement(proxy, elem) {
    const boundElements = bindMap.get(proxy);
    const updated = addToOneOrMany(boundElements, elem);
    if (updated !== boundElements)
        bindMap.set(proxy, updated);
    const current = boundElemProxies.get(elem);
    const next = addToOneOrMany(current, proxy, true);
    if (next !== current)
        boundElemProxies.set(elem, next);
}
function untrackBoundElement(proxy, elem) {
    const elements = bindMap.get(proxy);
    if (!elements)
        return;
    if (!Array.isArray(elements)) {
        if (elements === elem)
            bindMap.delete(proxy);
        return;
    }
    const index = elements.indexOf(elem);
    if (index !== -1)
        elements.splice(index, 1);
    if (elements.length === 0)
        bindMap.delete(proxy);
}
function firstBoundElement(proxy) {
    const elements = bindMap.get(proxy);
    return Array.isArray(elements) ? elements[0] : elements;
}
function removeBoundElements(proxy) {
    const elements = bindMap.get(proxy);
    if (!elements)
        return;
    bindMap.delete(proxy);
    if (Array.isArray(elements))
        elements.forEach(removeElement);
    else
        removeElement(elements);
}
function html(htmlArray, ...variables) {
    return (createCachedHTML(htmlArray, variables) ?? buildHTML(htmlArray, variables));
}
function createHTMLTag(policyOrOptions) {
    const { policy, reactivity } = "createHTML" in policyOrOptions
        ? { policy: policyOrOptions }
        : policyOrOptions;
    return (htmlArray, ...variables) => buildHTML(htmlArray, variables, policy, reactivity);
}
function buildHTML(htmlArray, variables, policy, reactivity) {
    const deferWiring = viewElements && reactivity !== true;
    const eventFunctions = new Map(); // Temporarily store a mapping for string -> function, because eventListener have to be registered after the Element's creation
    const insertNodes = []; // Nodes, that will be added after the parsing
    const template = `<${"template" /* Placeholder.template */} id="lbInsertNodes"></${"template" /* Placeholder.template */}>`;
    const resolvedVariables = new Array(variables.length);
    for (let i = 0; i < variables.length; i++) {
        const variable = variables[i];
        if (isNode(variable)) {
            insertNodes.push(variable);
            resolvedVariables[i] = template;
        }
        else if (primitiveTypes.has(typeof variable) ||
            reactiveSymbol in variable) {
            resolvedVariables[i] = String(variable);
        }
        else if (isFunction(variable) || isEventObject(variable)) {
            const funcName = randomText();
            eventFunctions.set(funcName, variable);
            if (deferWiring)
                viewElementsEventFunctions.set(funcName, variable);
            resolvedVariables[i] = funcName;
        }
        else if (Array.isArray(variable)) {
            for (let index = 0; index < variable.length; index++) {
                const item = variable[index];
                if (isNode(item)) {
                    insertNodes.push(item);
                    variable[index] = template;
                }
            }
            resolvedVariables[i] = variable.join("");
        }
        else if (isObject(variable)) {
            let result = "";
            for (const [key, value] of Object.entries(variable)) {
                if (isFunction(value) || isEventObject(value)) {
                    const funcName = randomText();
                    eventFunctions.set(funcName, value);
                    if (deferWiring)
                        viewElementsEventFunctions.set(funcName, value);
                    result += `${key}="${funcName}"`;
                }
                else {
                    result += `${key}="${value}"`;
                }
            }
            resolvedVariables[i] = result;
        }
    }
    // Find elements <html|head|body>, as they cannot be created by the parser. Replace them by fake Custom Elements and replace them afterwards.
    let DOMString = String.raw(htmlArray, ...resolvedVariables).trim();
    DOMString = DOMString.replace(HTML_FIND_INVALID, `<$1$2${"-dummy" /* Placeholder.dummy */}$3`);
    const DOM = parser(DOMString, policy);
    // Delay Element iteration and manipulation after the elements have been added to the DOM.
    if (!deferWiring) {
        fillDOM(DOM, insertNodes);
        if (reactivity === true)
            wireNewRows([DOM], eventFunctions);
        else if (reactivity ?? shouldSetReactivity)
            setReactivity(DOM, eventFunctions);
    }
    return parsedHTML(DOM, reactivity === true);
}
function parser(DOMString, policy) {
    const trimmed = DOMString.trimStart();
    const markup = policy ? policy.createHTML(DOMString) : DOMString;
    if (HTML_FIND_TABLE_ROW.test(trimmed)) {
        return parseTableFragment("tbody", markup);
    }
    if (HTML_FIND_TABLE_CELL.test(trimmed)) {
        return parseTableFragment("tr", markup);
    }
    if (HTML_FIND_TABLE_COL.test(trimmed)) {
        return parseTableFragment("colgroup", markup);
    }
    if (HTML_FIND_TABLE_SECTION.test(trimmed)) {
        return parseTableFragment("table", markup);
    }
    return defaultParser(markup);
}
function parseTableFragment(parentName, DOMString) {
    const parent = document.createElement(parentName);
    parent.innerHTML = DOMString;
    const fragment = document.createDocumentFragment();
    fragment.append(...parent.childNodes);
    return fragment;
}
function isReactiveValue(value) {
    return (isObject(value) || isFunction(value)) && reactiveSymbol in value;
}
function containsReactiveMarker(value) {
    return (value.includes("{{") ||
        /* c8 ignore next */
        (isServerSideCached && value.includes("hydro-reactive-" /* Placeholder.reactiveKey */)));
}
function startsWithReactiveMarker(value) {
    return (value.startsWith("{{") ||
        (isServerSideCached && value.startsWith("hydro-reactive-" /* Placeholder.reactiveKey */)));
}
function containsReactiveValue(value) {
    if (Array.isArray(value))
        return value.some(containsReactiveValue);
    if (isReactiveValue(value))
        return true;
    if (typeof value === "string" /* Placeholder.string */)
        return containsReactiveMarker(value);
    if (isObject(value) && !isNode(value)) {
        return Object.values(value).some(containsReactiveValue);
    }
    return false;
}
function containsParsedHTML(value) {
    return value.includes("<") || containsReactiveMarker(value);
}
// Decided by the static strings alone, so it runs once per template.
function templateCacheMode(htmlArray) {
    let before = "";
    let requiresPlainValues = false;
    for (let index = 0; index < htmlArray.length; index++) {
        const part = htmlArray[index];
        if (containsReactiveMarker(part))
            return false;
        before += part;
        if (index === htmlArray.length - 1)
            continue;
        if (/&[#a-z0-9]*$/i.test(part))
            return false;
        if (HTML_UNCACHEABLE_POSITION.test(before)) {
            if (!HTML_QUOTED_VALUE_POSITION.test(before))
                return false;
            requiresPlainValues = true;
        }
    }
    // <html|head|body> need the placeholder elements of the generic path. The
    // joined strings can only over-report a tag split by a variable, which
    // merely skips the cache.
    if (before.search(HTML_FIND_INVALID) !== -1 ||
        (requiresPlainValues && before.includes("__hydro")))
        return false;
    return requiresPlainValues ? true : null;
}
function canCacheHTMLVariables(variables, requiresPlainValues) {
    for (const variable of variables) {
        if (isNode(variable) || Array.isArray(variable))
            return false;
        if (isReactiveValue(variable))
            continue;
        if (containsReactiveValue(variable))
            return false;
        if (typeof variable === "string" /* Placeholder.string */ &&
            (containsParsedHTML(variable) ||
                (requiresPlainValues &&
                    (!variable || HTML_NONPLAIN_VALUE.test(variable))))) {
            return false;
        }
        if (primitiveTypes.has(typeof variable) ||
            isFunction(variable) ||
            isEventObject(variable)) {
            continue;
        }
        return false;
    }
    return true;
}
function createCachedHTML(htmlArray, variables) {
    if (!shouldSetReactivity)
        return undefined;
    let cached = htmlCache.get(htmlArray);
    if (cached === undefined) {
        cached = templateCacheMode(htmlArray);
        htmlCache.set(htmlArray, cached);
    }
    if (cached === false)
        return undefined;
    const requiresPlainValues = cached === true || (cached !== null && cached.requiresPlainValues);
    if (!canCacheHTMLVariables(variables, requiresPlainValues))
        return undefined;
    if (cached === null || cached === true) {
        const markers = variables.map((_, index) => `__hydro${index}__`);
        const dom = parser(String.raw(htmlArray, ...markers).trim());
        const parts = buildHTMLParts(dom);
        if (requiresPlainValues) {
            const found = new Set(parts.flatMap((part) => part.markers));
            if (markers.some((_, index) => !found.has(index))) {
                htmlCache.set(htmlArray, false);
                return undefined;
            }
        }
        cached = { dom, parts, prepared: false, requiresPlainValues };
        htmlCache.set(htmlArray, cached);
    }
    else if (!cached.prepared) {
        cached.prepared = true;
        for (const part of cached.parts) {
            part.template = compileMarkerSegments(part.template, part.markers);
        }
    }
    const DOM = cached.dom.cloneNode(true);
    applyCompiledParts(DOM, cached.parts, variables);
    return parsedHTML(DOM, true);
}
const parsedRootId = Symbol();
let parsedRootCounter = 0;
function parsedHTML(fragment, wired) {
    const first = fragment.firstChild;
    if (!first)
        return document.createTextNode("");
    const node = first.nextSibling ? fragment : first;
    if (node === first) {
        fragment[parsedRootId] = first[parsedRootId] = ++parsedRootCounter;
    }
    if (wired)
        markCachedHTMLWired(node);
    return node;
}
function markCachedHTMLWired(node) {
    node[prewiredSymbol] = true;
}
function isViewPrewired(node) {
    return node[prewiredSymbol] === true;
}
const emptyCompiledSelectBindings = [];
let compiledSelectBindings;
function createCompiledTemplate(markup, setup, policy) {
    let template;
    return (values) => {
        if (!template) {
            const fragment = parser(markup, policy);
            const root = fragment.firstChild;
            if (!root ||
                root.nextSibling ||
                root.nodeType !== NodeConstructor.ELEMENT_NODE) {
                throw new TypeError("A compiled template must have one element root");
            }
            template = root;
        }
        const root = template.cloneNode(true);
        try {
            const previousSelectBindings = compiledSelectBindings;
            compiledSelectBindings = emptyCompiledSelectBindings;
            let selectBindings;
            try {
                setup(root, values);
                selectBindings = compiledSelectBindings;
            }
            finally {
                compiledSelectBindings = previousSelectBindings;
            }
            if (selectBindings !== emptyCompiledSelectBindings) {
                wireSelectBindings(selectBindings);
            }
            markCachedHTMLWired(root);
            return root;
        }
        catch (error) {
            purgeCompiledEventProperties(root);
            purgeSubtree(root, true);
            throw error;
        }
    };
}
function purgeCompiledEventProperties(root) {
    for (const elem of [root, ...root.querySelectorAll("*")]) {
        const node = elem;
        const names = node[nativeEventNames];
        if (names === undefined)
            continue;
        if (Array.isArray(names)) {
            for (const name of names)
                Reflect.set(elem, name, null);
        }
        else {
            Reflect.set(elem, names, null);
        }
        delete node[nativeEventNames];
    }
}
function bindCompiledValue(node, value, attribute) {
    const isEvent = attribute !== undefined && /^on/i.test(attribute);
    const isReactive = isReactiveValue(value);
    if (isEvent && (isReactive || (value != null && !isFunction(value)))) {
        throw new TypeError("Compiled event props require non-reactive functions or nullish values");
    }
    if (isReactive) {
        if (attribute === "two-way" /* Placeholder.twoWay */ &&
            compiledSelectBindings !== undefined &&
            node instanceof window.HTMLSelectElement) {
            if (compiledSelectBindings === emptyCompiledSelectBindings) {
                compiledSelectBindings = [];
            }
            compiledSelectBindings.push([node, String(value)]);
            return;
        }
        const compiledAttribute = attribute !== undefined &&
            attribute !== "bind" &&
            attribute !== "two-way" /* Placeholder.twoWay */;
        if (wireReactiveValue(node, value, attribute, compiledAttribute))
            return;
        if (attribute === undefined) {
            node.nodeValue = String(value);
            setReactivitySingle(node);
        }
        else {
            setReactivitySingle(node, attribute, String(value), compiledAttribute);
        }
        return;
    }
    if (attribute === undefined) {
        if (value !== null &&
            (typeof value === "object" || typeof value === "function")) {
            throw new TypeError("Compiled text bindings require primitives or Hydro reactive values");
        }
        node.nodeValue = String(value);
        return;
    }
    if (attribute === "bind") {
        throw new TypeError("A compiled bind prop requires a Hydro reactive value");
    }
    const elem = node;
    if (isElementProperty(elem, attribute, false) &&
        !attributeOnlySet.has(attribute)) {
        if (!Reflect.set(elem, attribute, value)) {
            throw new TypeError(`Cannot set compiled property ${attribute}`);
        }
        if (isEvent && isFunction(value)) {
            const element = elem;
            element[nativeEventNames] = addToOneOrMany(element[nativeEventNames], attribute);
        }
    }
    else if (isEvent) {
        throw new TypeError(`Unknown compiled event property ${attribute}`);
    }
    else {
        setAttribute(elem, attribute, value);
    }
}
function buildHTMLParts(root) {
    const parts = [];
    walkHTMLParts(root, [], parts);
    return parts;
}
function walkHTMLParts(node, path, parts) {
    for (let index = 0; index < node.childNodes.length; index++) {
        const child = node.childNodes[index];
        if (isTextNode(child)) {
            const value = child.nodeValue ?? "";
            if (value.includes("__hydro"))
                parts.push(compileHTMLPart(value, [...path, index]));
        }
        else if (child.nodeType === NodeConstructor.ELEMENT_NODE) {
            const elem = child;
            const childPath = [...path, index];
            for (const attr of elem.getAttributeNames()) {
                const value = elem.getAttribute(attr) ?? "";
                if (value.includes("__hydro"))
                    parts.push(compileHTMLPart(value, childPath, attr));
            }
            walkHTMLParts(elem, childPath, parts);
        }
    }
}
function compileHTMLPart(value, path, attr) {
    const markers = findMarkerIndexes(value);
    return {
        path,
        attr,
        markers,
        template: value,
        whole: markers.length === 1 && value === `__hydro${markers[0]}__`,
    };
}
function findMarkerIndexes(value) {
    const indexes = [];
    const marker = /__hydro(\d+)__/g;
    let match;
    while ((match = marker.exec(value)))
        indexes.push(Number(match[1]));
    return indexes;
}
function compileMarkerSegments(template, markers) {
    if (markers.length < 12)
        return template;
    const segments = [template];
    let end = 0;
    for (const index of markers) {
        const marker = `__hydro${index}__`;
        const start = template.indexOf(marker);
        if (start < end || template.indexOf(marker, start + 1) !== -1)
            return template;
        segments.push(template.slice(end, start));
        end = start + marker.length;
    }
    segments.push(template.slice(end));
    return segments;
}
function replaceCompiledMarkers(template, markers, variables, values) {
    if (typeof template !== "string") {
        let result = template[1];
        for (let slot = 0; slot < markers.length; slot++) {
            const index = markers[slot];
            result +=
                (values[index] ??= String(variables[index])) + template[slot + 2];
        }
        if (!result.includes("__hydro"))
            return result;
        template = template[0];
    }
    let result = template;
    for (const index of markers) {
        const marker = `__hydro${index}__`;
        const value = (values[index] ??= String(variables[index]));
        // Single occurrence is the norm - splice it instead of split/join, which
        // allocates an intermediate array per marker per render.
        const at = result.indexOf(marker);
        if (at === -1)
            continue;
        if (result.indexOf(marker, at + marker.length) === -1) {
            result =
                at === 0 && marker.length === result.length
                    ? value
                    : result.slice(0, at) + value + result.slice(at + marker.length);
        }
        else {
            result = result.split(marker).join(value);
        }
    }
    return result;
}
function hasReactiveMarkerValue(markers, variables) {
    for (let index = 0; index < markers.length; index++) {
        if (isReactiveValue(variables[markers[index]]))
            return true;
    }
    return false;
}
function resolveCompiledPath(root, path) {
    let node = root;
    for (let level = 0; level < path.length; level++) {
        // firstChild/nextSibling beats childNodes[i]: no live NodeList round trip
        // per step, and template paths are short.
        let child = node.firstChild;
        for (let index = path[level]; index > 0; index--)
            child = child.nextSibling;
        node = child;
    }
    return node;
}
function applyCompiledParts(root, parts, variables) {
    const values = new Array(variables.length);
    let selectBindings;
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
        if (part.whole &&
            isReactiveValue(variables[markers[0]]) &&
            wireReactiveValue(node, variables[markers[0]], attr)) {
            continue;
        }
        const value = replaceCompiledMarkers(part.template, markers, variables, values);
        if (attr === undefined) {
            node.nodeValue = value;
            if (hasReactiveMarkerValue(markers, variables)) {
                setReactivitySingle(node);
            }
            continue;
        }
        const elem = node;
        if (markers.length === 1 && attr.startsWith("on")) {
            const variable = variables[markers[0]];
            if (!isReactiveValue(variable) &&
                (isFunction(variable) || isEventObject(variable))) {
                bindEvent(elem, attr, variable);
                continue;
            }
        }
        if (hasReactiveMarkerValue(markers, variables)) {
            if (attr === "two-way" /* Placeholder.twoWay */ &&
                elem instanceof window.HTMLSelectElement) {
                (selectBindings ??= []).push([elem, value]);
            }
            else {
                setReactivitySingle(elem, attr, value);
            }
        }
        else {
            setAttribute(elem, attr, value);
        }
    }
    wireSelectBindings(selectBindings);
}
// Fast path for a slot that is exactly one reactive value. Returns false when
// the value needs the generic (string parsing) path in setReactivitySingle.
function textOf(value) {
    return String(isObject(value) ? JSON.stringify(value) : (value ?? ""));
}
function wireReactiveValue(node, variable, key, compiledAttribute) {
    const keys = keysOf(variable);
    const [resolvedValue, resolvedObj] = resolveObject(keys);
    if (isNode(resolvedValue))
        return false;
    // A reactive value may itself hold further {{...}} markers, which only the
    // generic path resolves recursively.
    if (typeof resolvedValue === "string" /* Placeholder.string */ &&
        containsReactiveMarker(resolvedValue)) {
        return false;
    }
    const lastProp = String(keys[keys.length - 1]);
    if (key === undefined) {
        const text = textOf(resolvedValue);
        node.nodeValue = text;
        setTraces(0, -1, node, lastProp, resolvedObj);
        return true;
    }
    const elem = node;
    if (key === "bind") {
        elem.removeAttribute(key);
        trackBoundElement(proxyOr(resolvedValue, resolvedObj), elem);
        return true;
    }
    if (key === "two-way" /* Placeholder.twoWay */ ||
        resolvedValue == null ||
        isObject(resolvedValue) ||
        isFunction(resolvedValue) ||
        isEventObject(resolvedValue)) {
        return false;
    }
    const applied = setAttribute(elem, key, resolvedValue);
    const length = applied && !isBoolAttr(key, resolvedValue)
        ? String(resolvedValue).length
        : 0;
    setTraces(0, length, elem, lastProp, resolvedObj, key, keys[0], compiledAttribute);
    return true;
}
function fillDOM(elem, insertNodes) {
    const walker = document.createTreeWalker(elem, SHOW_ELEMENT);
    const nodes = [];
    let node;
    while ((node = walker.nextNode())) {
        if (node.localName.endsWith("-dummy" /* Placeholder.dummy */))
            nodes.push(node);
    }
    for (const node of nodes) {
        const tag = node.localName.replace("-dummy" /* Placeholder.dummy */, "");
        const replacement = document.createElement(tag);
        /* c8 ignore next 3 */
        for (const key of node.getAttributeNames()) {
            replacement.setAttribute(key, node.getAttribute(key));
        }
        replacement.append(...node.childNodes);
        node.replaceWith(replacement);
    }
    // Insert HTML Elements, which were stored in insertNodes
    for (const template of elem.querySelectorAll("template[id^=lbInsertNodes]"))
        template.replaceWith(insertNodes.shift());
}
function wireViewHProp(elem, key, value) {
    if (key === "bind") {
        if (!isReactiveValue(value))
            return false;
        const keys = keysOf(value);
        const [resolvedValue, resolvedObj] = resolveObject(keys);
        trackBoundElement(proxyOr(resolvedValue, resolvedObj), elem);
        return true;
    }
    if (key === "two-way" /* Placeholder.twoWay */ || key in elem || boolAttrSet.has(key)) {
        return false;
    }
    const keys = keysOf(value);
    const [resolvedValue, resolvedObj] = resolveObject(keys);
    if (resolvedValue == null ||
        isNode(resolvedValue) ||
        isFunction(resolvedValue) ||
        isEventObject(resolvedValue) ||
        isObject(resolvedValue)) {
        return false;
    }
    const applied = setAttribute(elem, key, resolvedValue);
    setTraces(0, applied ? String(resolvedValue).length : 0, elem, String(keys[keys.length - 1]), resolvedObj, key, keys[0]);
    return true;
}
function wireViewHChild(elem, child) {
    const keys = keysOf(child);
    const [resolvedValue, resolvedObj] = resolveObject(keys);
    if (isNode(resolvedValue))
        return false;
    const text = textOf(resolvedValue);
    const textNode = document.createTextNode(text);
    elem.appendChild(textNode);
    setTraces(0, -1, textNode, String(keys[keys.length - 1]), resolvedObj);
    return true;
}
function h(name, props, ...children) {
    if (isFunction(name))
        return name({ ...props, children });
    const isFragment = typeof name !== "string" /* Placeholder.string */;
    const elem = isFragment
        ? document.createDocumentFragment()
        : document.createElement(name, props?.["is"] !== undefined ? { is: props["is"] } : undefined);
    let viewPrewired = viewElements;
    let needsScan = false;
    for (const i in props) {
        const value = props[i];
        if (viewElements && (i === "bind" || isReactiveValue(value))) {
            if (wireViewHProp(elem, i, value))
                continue;
            viewPrewired = false;
        }
        else if (!viewElements &&
            !needsScan &&
            (i === "bind" || i === "two-way" /* Placeholder.twoWay */ || containsReactiveValue(value))) {
            needsScan = true;
        }
        if (isElementProperty(elem, i, isFragment) && !attributeOnlySet.has(i)) {
            elem[i] = value;
            if (!isFragment && i.startsWith("on") && isFunction(value)) {
                const element = elem;
                element[nativeEventNames] = addToOneOrMany(element[nativeEventNames], i);
            }
        }
        else {
            setAttribute(elem, i, value);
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
                if (!isViewPrewired(child))
                    viewPrewired = false;
            }
            else if (isReactiveValue(child)) {
                if (wireViewHChild(elem, child))
                    continue;
                viewPrewired = false;
            }
        }
        else if (!needsScan) {
            childIsNode = isNode(child);
            needsScan = childIsNode
                ? !isViewPrewired(child)
                : containsReactiveValue(child);
        }
        childIsNode ? elem.appendChild(child) : elem.append(child);
    }
    if (!viewElements) {
        if (needsScan)
            setReactivity(elem);
        markCachedHTMLWired(elem);
    }
    else if (viewPrewired) {
        markCachedHTMLWired(elem);
    }
    return elem;
}
// `prop in element` walks the whole prototype chain across the JS/DOM
// boundary. The answer only depends on the element interface, so cache it per
// constructor - a not yet defined custom element never shares an entry with
// the upgraded one, and customized built-ins keep their own entry.
const elementProperties = new WeakMap();
const nativeEventNames = Symbol();
function isElementProperty(elem, prop, isFragment) {
    if (isFragment)
        return prop in elem;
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
function wireNewRows(elements, eventFunctions) {
    for (const element of elements) {
        if (isDocumentFragment(element)) {
            let child = element.firstChild;
            while (child) {
                setReactivity(child, eventFunctions);
                child = child.nextSibling;
            }
        }
        else {
            setReactivity(element, eventFunctions);
        }
    }
}
function wireSelectBindings(bindings) {
    if (!bindings)
        return;
    for (const [select, value] of bindings) {
        setReactivitySingle(select, "two-way" /* Placeholder.twoWay */, value);
    }
}
function setReactivity(DOM, eventFunctions) {
    if (isTextNode(DOM)) {
        setReactivitySingle(DOM);
        return;
    }
    let selectBindings;
    // A depth-first walk instead of a NodeIterator: it sees nodes inserted while
    // wiring (LinkeDOM's iterator is not live), leaves no iterator registered on
    // the document, and only descends into elements and fragments.
    let node = DOM;
    while (node) {
        const parent = node === DOM ? null : node.parentNode;
        const following = parent ? node.nextSibling : null;
        const type = node.nodeType;
        let next = null;
        if (type === NodeConstructor.ELEMENT_NODE) {
            const elem = node;
            for (const key of elem.getAttributeNames()) {
                // Set functions
                const val = elem.getAttribute(key);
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
                if (key === "two-way" /* Placeholder.twoWay */ &&
                    elem instanceof window.HTMLSelectElement) {
                    (selectBindings ??= []).push([elem, val]);
                }
                else {
                    setReactivitySingle(elem, key, val);
                }
            }
            next = elem.firstChild;
        }
        else if (isTextType(type)) {
            if (containsReactiveMarker(node.nodeValue))
                setReactivitySingle(node);
        }
        else if (type === NodeConstructor.DOCUMENT_FRAGMENT_NODE) {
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
function setReactivitySingle(node, key, val, compiledAttribute) {
    let attr_OR_text, match;
    let twoWayEvent;
    let twoWayChecked = false;
    if (!key) {
        attr_OR_text = node.nodeValue; // nodeValue is (always) defined on Text Nodes
    }
    else {
        attr_OR_text = val;
        if (attr_OR_text === "") {
            // e.g. checked attribute or two-way attribute
            attr_OR_text = key;
            if (startsWithReactiveMarker(attr_OR_text)) {
                node.removeAttribute(attr_OR_text);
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
        const resolvedValue = compiledAttribute && (isObject(resolved) || isFunction(resolved))
            ? null
            : resolved;
        let lastProp = properties[properties.length - 1];
        const start = match.index;
        let end = start;
        if (isNode(resolvedValue)) {
            const parent = node.parentNode;
            node.nodeValue = attr_OR_text.replace(hydroMatch, "");
            node.after(resolvedValue);
            if (parent)
                notifyTreeChange(parent);
            setTraces(start, start + String(resolvedValue).length, resolvedValue, lastProp, resolvedObj, key, properties[0]);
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
        }
        else {
            if (key === "bind") {
                attr_OR_text = attr_OR_text.replace(hydroMatch, "");
                node.removeAttribute(key);
                trackBoundElement(proxyOr(resolvedValue, resolvedObj), node);
                continue;
            }
            else if (key === "two-way" /* Placeholder.twoWay */) {
                if (isFormField(node)) {
                    writeTwoWayValue(node, resolvedValue, true);
                    const isChecked = node instanceof window.HTMLInputElement &&
                        node.type === "checkbox" /* Placeholder.checkbox */;
                    const eventName = node instanceof window.HTMLTextAreaElement ||
                        (node instanceof window.HTMLInputElement &&
                            node.type !== "radio" /* Placeholder.radio */ &&
                            node.type !== "checkbox" /* Placeholder.checkbox */)
                        ? "input"
                        : "change" /* Placeholder.change */;
                    // Wired after setTraces below: the handler writes through the trace.
                    twoWayEvent = eventName;
                    twoWayChecked = isChecked;
                }
                attr_OR_text = attr_OR_text.replace(hydroMatch, "");
                node.removeAttribute("two-way" /* Placeholder.twoWay */);
            }
            else if (isFunction(resolvedValue) || isEventObject(resolvedValue)) {
                attr_OR_text = attr_OR_text.replace(hydroMatch, "");
                bindEvent(node, key, resolvedValue);
            }
            else if (isObject(resolvedValue)) {
                // Case: setting attrs on Element - <p ${props}>
                for (const [subKey, subVal] of Object.entries(resolvedValue)) {
                    attr_OR_text = attr_OR_text.replace(hydroMatch, "");
                    if (isFunction(subVal) || isEventObject(subVal)) {
                        bindEvent(node, subKey, subVal, undefined, false);
                    }
                    else {
                        lastProp = subKey;
                        if (setAttribute(node, subKey, subVal) &&
                            !isBoolAttr(subKey, subVal)) {
                            end = start + String(subVal).length;
                        }
                        else {
                            end = start;
                        }
                    }
                    setTraces(start, end, node, lastProp, resolvedValue, subKey, properties[0]);
                }
                continue; // As we set all Mappings via subKeys
            }
            else {
                const value = String(resolvedValue);
                const prefix = attr_OR_text.slice(0, start);
                const suffix = attr_OR_text.slice(start + hydroMatch.length);
                attr_OR_text = prefix + value + suffix;
                const written = prefix || suffix ? attr_OR_text : resolvedValue;
                if (setAttribute(node, key, written)) {
                    if (!isBoolAttr(key, written))
                        end += value.length;
                }
                else {
                    attr_OR_text = prefix + suffix;
                }
            }
        }
        const change = setTraces(start, end, node, lastProp, resolvedObj, key, properties[0], compiledAttribute);
        if (twoWayEvent) {
            changeAttrVal(twoWayEvent, node, change, twoWayChecked);
            twoWayEvent = undefined;
        }
    }
}
function isFormField(node) {
    return (node instanceof window.HTMLInputElement ||
        node instanceof window.HTMLSelectElement ||
        node instanceof window.HTMLTextAreaElement);
}
// Same behavior as v-model in https://v3.vuejs.org/guide/forms.html#basic-usage
function writeTwoWayValue(node, value, initial) {
    if (node instanceof window.HTMLInputElement &&
        node.type === "radio" /* Placeholder.radio */) {
        node.checked = initial
            ? node.value === value
            : Array.isArray(value)
                ? value.includes(node.name)
                : String(value) === node.value;
    }
    else if (node instanceof window.HTMLInputElement &&
        node.type === "checkbox" /* Placeholder.checkbox */) {
        node.checked = value;
    }
    else if (node instanceof window.HTMLSelectElement && node.multiple) {
        const values = new Set(Array.isArray(value)
            ? value.map(String)
            : value == null
                ? []
                : [String(value)]);
        for (const option of node.options) {
            const selected = values.has(option.value);
            if (option.selected !== selected)
                option.selected = selected;
        }
    }
    else {
        node.value = value;
    }
}
function changeAttrVal(eventName, node, change, isChecked = false) {
    node.addEventListener(eventName, changeHandler);
    onCleanup(() => node.removeEventListener(eventName, changeHandler), node);
    // Writes to the trace's current Proxy: adoptBindings retargets it when the
    // bound object is replaced, so input keeps reaching the live object.
    function changeHandler() {
        const changes = allNodeChanges.get(node);
        if (changes !== change &&
            !(changes && isNodeChangeList(changes) && changes.includes(change))) {
            return;
        }
        let value;
        if (node instanceof window.HTMLSelectElement && node.multiple) {
            value = [];
            for (const option of node.options) {
                if (option.selected)
                    value.push(option.value);
            }
        }
        else {
            value = isChecked ? node.checked : node.value;
        }
        Reflect.set(change[3], change[4], value);
    }
}
function isNodeChangeList(changes) {
    return Array.isArray(changes[0]);
}
function getAttributeBindings(element) {
    const changes = allNodeChanges.get(element);
    if (!changes)
        return [];
    return (isNodeChangeList(changes) ? changes : [changes]).map(([, , attribute, owner, , root]) => ({
        attribute,
        source: (root !== undefined && reactiveAliases?.get(owner)?.get(root)) ||
            hydroToReactive.get(owner),
    }));
}
function addNodeChange(changes, change) {
    return isNodeChangeList(changes)
        ? (changes.push(change), changes)
        : [changes, change];
}
function setTraces(start, end, node, hydroKey, resolvedObj, key, root, compiledAttribute) {
    // Set WeakMaps, that will be used to track a change for a Node but also to check if a Node has any other changes.
    const source = key !== undefined && root !== undefined && reactiveAliases?.has(resolvedObj)
        ? root
        : undefined;
    const change = compiledAttribute
        ? [start, end, key, resolvedObj, hydroKey, source, true]
        : source !== undefined
            ? [start, end, key, resolvedObj, hydroKey, source]
            : [start, end, key, resolvedObj, hydroKey];
    const changesForNode = allNodeChanges.get(node);
    allNodeChanges.set(node, changesForNode ? addNodeChange(changesForNode, change) : change);
    const keyToNodeMap = reactivityMap.get(resolvedObj);
    if (keyToNodeMap) {
        const entry = keyToNodeMap.get(hydroKey);
        if (entry === undefined) {
            keyToNodeMap.set(hydroKey, { node, changes: change });
        }
        else if (entry instanceof Map) {
            const keyChanges = entry.get(node);
            entry.set(node, keyChanges ? addNodeChange(keyChanges, change) : change);
        }
        else if (entry.node === node) {
            entry.changes = addNodeChange(entry.changes, change);
        }
        else {
            keyToNodeMap.set(hydroKey, new Map([
                [entry.node, entry.changes],
                [node, change],
            ]));
        }
    }
    else {
        const entry = { node, changes: change };
        reactivityMap.set(resolvedObj, resolvedObj === hydro
            ? new Map([[hydroKey, entry]])
            : new InlineTraceOwner(hydroKey, entry));
    }
    return change;
}
// Helper function to return a value and hydro obj from a chain of properties
function resolveObject(propertyArray) {
    let value, prev;
    value = prev = hydro;
    for (const prop of propertyArray) {
        prev = value;
        value = Reflect.get(prev, prop);
    }
    return [value, prev];
}
function compareEvents(elem, where, onlyTextChildren, updates) {
    if (!isTextNode(elem) &&
        (!sameTrackedEvents(elem, where, updates) ||
            !sameNativeEvents(elem, where, updates)))
        return false;
    if (!sameLifecycle(onRenderMap, elem, where) ||
        !sameLifecycle(onCleanupMap, elem, where) ||
        (elementMounts && !sameMountSetups(elem, where)))
        return false;
    let whereChild = where.firstChild;
    for (let elemChild = elem.firstChild; elemChild; elemChild = elemChild.nextSibling, whereChild = whereChild.nextSibling) {
        if ((!onlyTextChildren || isTextNode(elemChild)) &&
            !compareEvents(elemChild, whereChild, onlyTextChildren, updates))
            return false;
    }
    return true;
}
function sameTrackedEvents(elem, where, updates) {
    const first = elemEventFunctions.get(elem);
    const second = elemEventFunctions.get(where);
    if (first === second)
        return true;
    if (!first || !second || first.size !== second.size)
        return false;
    for (const [name, handlers] of first) {
        const other = second.get(name);
        const count = Array.isArray(handlers) ? handlers.length : 1;
        if (other === undefined ||
            count !== (Array.isArray(other) ? other.length : 1))
            return false;
        for (let index = 0; index < count; index++) {
            const next = Array.isArray(handlers) ? handlers[index] : handlers;
            const previous = Array.isArray(other) ? other[index] : other;
            if (!sameRegistration(next, previous))
                return false;
            const { event } = next;
            if (event === previous.event)
                continue;
            if (allNodeChanges.has(elem) || allNodeChanges.has(where))
                return false;
            updates?.push(() => {
                previous.event = event;
            });
        }
    }
    return true;
}
function sameNativeEvents(elem, where, updates) {
    const first = elem[nativeEventNames];
    const second = where[nativeEventNames];
    if (!first || !second)
        return first === second;
    const matches = (name) => {
        const handler = Reflect.get(elem, name);
        const previous = Reflect.get(where, name);
        if (handler === previous)
            return true;
        if (!isFunction(handler) ||
            !isFunction(previous) ||
            !sameCallback(handler, previous))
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
function sameLifecycle(lifecycleMap, elem, where) {
    const first = lifecycleMap.get(elem);
    const second = lifecycleMap.get(where);
    return (first === second ||
        (!!first &&
            !!second &&
            (Array.isArray(first) ? first.length : 1) ===
                (Array.isArray(second) ? second.length : 1) &&
            String(first) === String(second)));
}
// `reuse` is internal: it moves equal listeners onto `where` when it is kept.
function compare(elem, where, onlyTextChildren, reuse) {
    if (isDocumentFragment(elem) ||
        isDocumentFragment(where) ||
        !elem.isEqualNode(where))
        return false;
    const updates = reuse ? [] : undefined;
    if (!compareEvents(elem, where, onlyTextChildren, updates))
        return false;
    if (updates)
        for (const update of updates)
            update();
    return true;
}
function render(elem, where = "", shouldSchedule = globalSchedule) {
    /* c8 ignore next 4 */
    if (shouldSchedule) {
        let remove = noop;
        schedule(() => {
            if (!remove) {
                if (!(reactiveSymbol in elem))
                    discardRenderCandidate(elem);
                return;
            }
            const committed = render(elem, where, false);
            if (remove)
                remove = committed;
            else
                committed();
        });
        return () => {
            const committed = remove;
            remove = undefined;
            committed?.();
        };
    }
    // Get elem value if elem is reactiveObject
    if (reactiveSymbol in elem) {
        elem = getValue(elem);
    }
    if (where && typeof where === "string" /* Placeholder.string */) {
        const target = $(where);
        if (!target) {
            discardRenderCandidate(elem);
            return noop;
        }
        where = target;
    }
    // Store elements of documentFragment for later unmount
    let elemChildren = [];
    if (isDocumentFragment(elem)) {
        elemChildren = Array.from(elem.childNodes);
        fragmentToElements.set(elem, elemChildren); // For diffing later
    }
    if (!where) {
        document.body.append(elem);
        notifyTreeChange(document.body);
    }
    else if (!reuseElements || isTextNode(elem)) {
        const previous = where;
        replaceElement(elem, previous);
        purgeDetached(previous);
    }
    else if (!compare(elem, where, false, true)) {
        treeDiff(elem, where);
    }
    else if (elem !== where) {
        discardRenderCandidate(elem);
        return noop;
    }
    const remove = unmount(isDocumentFragment(elem) ? elemChildren : elem);
    runLifecyle(elem, onRenderMap);
    for (const subElem of elemChildren) {
        runLifecyle(subElem, onRenderMap);
    }
    if (isServerSideCached)
        serverRenderUnmounts.add(remove);
    return remove;
}
function canDiscard(elem) {
    if (elem.isConnected)
        return false;
    const parent = elem.parentNode;
    const id = parent?.[parsedRootId];
    return (!parent || (id !== undefined && elem[parsedRootId] === id));
}
function discardRenderCandidate(elem) {
    if (!canDiscard(elem))
        return;
    runLifecyle(elem, onCleanupMap);
    if (isDocumentFragment(elem)) {
        for (const child of Array.from(elem.childNodes)) {
            if (isTextNode(child))
                executeLifecycle(child, onCleanupMap);
        }
    }
    if (!ignoreIsConnected && canDiscard(elem))
        purgeSubtree(elem);
}
function noop() { }
function executeLifecycle(node, lifecyleMap) {
    const mount = elementMounts?.get(node);
    if (mount)
        runElementMount(node, mount, lifecyleMap === onRenderMap);
    const handlers = lifecyleMap.get(node);
    if (handlers) {
        lifecyleMap.delete(node);
        if (globalSchedule) {
            schedule(runOneOrMany, handlers);
        }
        else {
            runOneOrMany(handlers);
        }
    }
}
function runLifecyle(node, lifecyleMap) {
    // Skip the walk until a handler of that kind has ever been registered.
    if (!elementMounts &&
        !(lifecyleMap === onRenderMap ? calledOnRender : calledOnCleanup))
        return;
    executeLifecycle(node, lifecyleMap);
    if (isTextNode(node))
        return;
    // A static element list, not a NodeIterator: the document keeps every live
    // NodeIterator registered and updates each one on every node removal, so
    // one iterator per rendered row made later removals quadratic. The list is
    // fixed up front, so synchronous handlers that move nodes cannot redirect it.
    if (node.nodeType === NodeConstructor.ELEMENT_NODE) {
        runTextLifecycles(node, lifecyleMap);
    }
    for (const subElem of node.querySelectorAll("*")) {
        executeLifecycle(subElem, lifecyleMap);
        runTextLifecycles(subElem, lifecyleMap);
    }
}
function runTextLifecycles(parent, lifecyleMap) {
    for (let child = parent.firstChild; child; child = child.nextSibling) {
        if (isTextNode(child))
            executeLifecycle(child, lifecyleMap);
    }
}
function diffKey(elem) {
    return elem.localName + "\0" + (elem.getAttribute("id") ?? "");
}
const DIFF_INDEX_MIN = 32;
const DIFF_HASH_PRIME = 16777619;
function hashDiffString(hash, value) {
    for (let index = 0; index < value.length; index++) {
        hash = Math.imul(hash ^ value.charCodeAt(index), DIFF_HASH_PRIME);
    }
    return hash;
}
// Subtree fingerprint: nodes equal under isEqualNode get equal fingerprints
// (attribute order does not count). Computed on demand and memoized, so a
// diff hashes only the subtrees it indexes or looks up, never whole trees.
function diffFingerprint(root, hashes) {
    const known = hashes.get(root);
    if (known !== undefined)
        return known;
    // The subtree's unhashed elements in document order. Hashing them in reverse
    // visits children before their parents, without recursion.
    const pending = [];
    const stack = [root];
    for (let element; (element = stack.pop());) {
        if (hashes.has(element))
            continue;
        pending.push(element);
        for (let child = element.lastElementChild; child; child = child.previousElementSibling)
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
                child.nodeType === NodeConstructor.ELEMENT_NODE
                    ? Math.imul(hash ^ (hashes.get(child) ?? 0), DIFF_HASH_PRIME)
                    : hashDiffString(hash, child.nodeValue ?? "");
        }
        hashes.set(element, hash);
    }
    return hashes.get(root);
}
function refreshDiffIndex(index, candidates, hashes) {
    if (!index.dirty?.size)
        return;
    for (const [candidate, before] of index.dirty) {
        const after = diffFingerprint(candidate, hashes);
        if (after === before)
            continue;
        const previous = index.byHash.get(before);
        const offset = previous?.nodes.indexOf(candidate) ?? -1;
        if (!previous || offset < 0)
            continue;
        previous.nodes.splice(offset, 1);
        if (offset < previous.start)
            previous.start--;
        if (!previous.nodes.length)
            index.byHash.delete(before);
        const match = index.byHash.get(after);
        if (!match) {
            index.byHash.set(after, { nodes: [candidate], start: 0 });
            continue;
        }
        const order = (index.order ??= new Map(candidates.map((node, position) => [node, position])));
        const position = order.get(candidate);
        let low = 0;
        let high = match.nodes.length;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (order.get(match.nodes[middle]) < position)
                low = middle + 1;
            else
                high = middle;
        }
        match.nodes.splice(low, 0, candidate);
        match.start = Math.min(match.start, low);
    }
    index.dirty.clear();
}
function moveConnected(node, before) {
    const parent = before.parentNode;
    if (parent?.moveBefore &&
        before.isConnected &&
        node.isConnected &&
        before.ownerDocument === node.ownerDocument) {
        parent.moveBefore(node, before);
        return true;
    }
    return false;
}
function treeDiff(elem, where) {
    const elemElements = [...elem.querySelectorAll("*")];
    if (!isDocumentFragment(elem))
        elemElements.unshift(elem);
    let whereElements = [];
    if (!isTextNode(where)) {
        whereElements = [...where.querySelectorAll("*")];
        if (!isDocumentFragment(where))
            whereElements.unshift(where);
    }
    let template;
    let canMove = false;
    let moved = false;
    if (insertBeforeDiffing) {
        template = document.createElement(isServerSideCached ? "div" : "template");
        /* c8 ignore next 3 */
        if (where === document.documentElement) {
            where.append(template);
        }
        else {
            if (isDocumentFragment(where)) {
                fragmentToElements.get(where)[0].before(template);
            }
            else {
                where.before(template);
            }
        }
        template.append(elem);
        canMove =
            !isServerSideCached &&
                where.isConnected &&
                where.parentNode?.nodeType !== NodeConstructor.DOCUMENT_NODE &&
                typeof where.parentNode?.moveBefore === "function";
    }
    // Create Mapping for easier diffing, eg: "div" -> [...Element]
    const tag2Elements = new Map();
    for (const wElem of whereElements) {
        /* c8 ignore next 2 */
        if (insertBeforeDiffing && wElem === template)
            return;
        if (wElem === where)
            continue;
        const key = diffKey(wElem);
        const sameTag = tag2Elements.get(key);
        if (sameTag) {
            sameTag.push(wElem);
        }
        else {
            tag2Elements.set(key, [wElem]);
        }
    }
    // Re-use any where Element if possible, then remove elem Element.
    // elemElements is in document order, so the descendants of a reused Element
    // follow it directly: they were replaced along with it and need no match.
    // A reused old Element takes its subtree along; marking that subtree once
    // (linear overall) replaces rescanning every candidate list per match.
    const taken = new Set();
    let hashes;
    let indexed;
    let reused;
    for (const subElem of elemElements) {
        if (subElem === elem)
            continue;
        if (reused?.contains(subElem))
            continue;
        const sameElements = tag2Elements.get(diffKey(subElem));
        if (!sameElements)
            continue;
        let matches;
        if (sameElements.length >= DIFF_INDEX_MIN &&
            elemElements.length >= DIFF_INDEX_MIN) {
            indexed ??= new Map();
            hashes ??= new Map();
            let index = indexed.get(sameElements);
            if (!index) {
                const byHash = new Map();
                // Reused candidates can never match again, so they are not hashed:
                // after a mostly unchanged re-render, few candidates are left.
                for (const candidate of sameElements) {
                    if (taken.size !== 0 && taken.has(candidate))
                        continue;
                    const hash = diffFingerprint(candidate, hashes);
                    const existing = byHash.get(hash);
                    if (existing)
                        existing.nodes.push(candidate);
                    else
                        byHash.set(hash, { nodes: [candidate], start: 0 });
                }
                index = { byHash };
                indexed.set(sameElements, index);
            }
            else {
                refreshDiffIndex(index, sameElements, hashes);
            }
            matches = index.byHash.get(diffFingerprint(subElem, hashes));
            if (!matches)
                continue;
            while (taken.has(matches.nodes[matches.start]))
                matches.start++;
        }
        const candidates = matches?.nodes ?? sameElements;
        for (let index = matches?.start ?? 0; index < candidates.length; index++) {
            const whereElem = candidates[index];
            if (taken.size !== 0 && taken.has(whereElem))
                continue;
            if (compare(subElem, whereElem, false, true)) {
                if (hashes && indexed) {
                    for (let parent = whereElem.parentElement; parent; parent = parent.parentElement) {
                        const hash = hashes.get(parent);
                        if (hash === undefined)
                            break;
                        hashes.delete(parent);
                        const group = tag2Elements.get(diffKey(parent));
                        const affected = group && indexed.get(group);
                        if (affected) {
                            const dirty = (affected.dirty ??= new Map());
                            if (!dirty.has(parent))
                                dirty.set(parent, hash);
                        }
                    }
                }
                if (canMove && moveConnected(whereElem, subElem)) {
                    subElem.remove();
                    moved = true;
                }
                else {
                    subElem.replaceWith(whereElem);
                }
                runLifecyle(subElem, onCleanupMap);
                taken.add(whereElem);
                for (const inner of whereElem.querySelectorAll("*"))
                    taken.add(inner);
                reused = subElem;
                break;
            }
        }
    }
    if (insertBeforeDiffing) {
        const newElems = isDocumentFragment(elem)
            ? Array.from(template.childNodes)
            : [elem];
        if (isDocumentFragment(where)) {
            const oldElems = fragmentToElements.get(where);
            const parent = oldElems[0]?.parentNode;
            for (const e of newElems)
                oldElems[0].before(e);
            for (const e of oldElems)
                e.remove();
            if (parent)
                notifyTreeChange(parent);
        }
        else {
            if (where instanceof window.HTMLHtmlElement) {
                replaceElement(elem, where);
            }
            else {
                const parent = where.parentNode;
                if (moved) {
                    for (const next of newElems) {
                        if (!moveConnected(next, where))
                            where.before(next);
                    }
                    where.remove();
                }
                else {
                    where.replaceWith(...newElems);
                }
                if (parent)
                    notifyTreeChange(parent);
            }
        }
        template.remove();
        runLifecyle(where, onCleanupMap);
    }
    else {
        replaceElement(elem, where);
    }
    if (!ignoreIsConnected) {
        if (isTextNode(where) || isDocumentFragment(where))
            purgeDetached(where);
        for (const subElem of elemElements) {
            if (!subElem.isConnected)
                purgeSubtree(subElem);
        }
        for (const subElem of whereElements) {
            if (!subElem.isConnected)
                purgeSubtree(subElem);
        }
    }
    tag2Elements.clear();
}
function replaceElement(elem, where) {
    const changedParents = new Set();
    if (isDocumentFragment(where)) {
        const fragmentChildren = fragmentToElements.get(where);
        if (isDocumentFragment(elem)) {
            const fragmentElements = Array.from(elem.childNodes);
            for (let index = 0; index < fragmentChildren.length; index++) {
                const fragWhere = fragmentChildren[index];
                if (fragWhere.parentNode)
                    changedParents.add(fragWhere.parentNode);
                if (index < fragmentElements.length) {
                    render(fragmentElements[index], fragWhere);
                }
                else {
                    fragWhere.remove();
                }
            }
        }
        else {
            for (let index = 0; index < fragmentChildren.length; index++) {
                const fragWhere = fragmentChildren[index];
                if (fragWhere.parentNode)
                    changedParents.add(fragWhere.parentNode);
                if (index === 0) {
                    render(elem, fragWhere);
                }
                else {
                    fragWhere.remove();
                }
            }
        }
        /* c8 ignore start */
    }
    else if (isServerSideCached) {
        if (elem instanceof window.HTMLHtmlElement &&
            where instanceof window.HTMLHtmlElement) {
            for (const key of elem.getAttributeNames()) {
                setAttribute(where, key, elem.getAttribute(key));
            }
            where.replaceChildren(...elem.childNodes);
            changedParents.add(where);
        }
        else {
            if (where.parentNode)
                changedParents.add(where.parentNode);
            where.replaceWith(elem);
        }
        /* c8 ignore end */
    }
    else {
        if (where.parentNode)
            changedParents.add(where.parentNode);
        where.replaceWith(elem);
    }
    for (const parent of changedParents)
        notifyTreeChange(parent);
    runLifecyle(where, onCleanupMap);
}
function unmount(elem) {
    let targets = elem;
    const connected = Array.isArray(elem)
        ? elem.map((node) => node.isConnected)
        : elem.isConnected;
    const remove = () => {
        if (!targets)
            return;
        const nodes = targets;
        targets = undefined;
        serverRenderUnmounts.delete(remove);
        if (Array.isArray(nodes)) {
            const connections = connected;
            for (let index = 0; index < nodes.length; index++) {
                removeRenderTarget(nodes[index], connections[index]);
            }
        }
        else {
            removeRenderTarget(nodes, connected);
        }
    };
    return remove;
}
function disposeServerRenders() {
    for (const remove of [...serverRenderUnmounts])
        remove();
}
function removeElement(elem) {
    removeRenderTarget(elem, false);
}
function removeRenderTarget(elem, wasConnected) {
    if (ignoreIsConnected)
        return;
    if (elem.isConnected) {
        const parent = elem.parentNode;
        elem.remove();
        if (parent)
            notifyTreeChange(parent);
    }
    else if (!wasConnected) {
        return;
    }
    runLifecyle(elem, onCleanupMap);
    purgeSubtree(elem);
}
function purgeReactivity(target) {
    const type = target.nodeType;
    if (type === 11)
        return; // DocumentFragment
    const node = target;
    if (type === 1) {
        const elem = node;
        purgeTrackedEventListeners(elem);
        const proxies = boundElemProxies.get(elem);
        if (proxies) {
            if (Array.isArray(proxies)) {
                for (const proxy of proxies)
                    untrackBoundElement(proxy, elem);
            }
            else {
                untrackBoundElement(proxies, elem);
            }
            boundElemProxies.delete(elem);
        }
    }
    const changes = allNodeChanges.get(node);
    if (!changes)
        return;
    const many = isNodeChangeList(changes);
    const count = many ? changes.length : 1;
    for (let i = 0; i < count; i++) {
        const change = many
            ? changes[i]
            : changes;
        const proxy = change[3];
        const hydroKey = change[4];
        const keyToNodeMap = reactivityMap.get(proxy);
        if (!keyToNodeMap)
            continue;
        const entry = keyToNodeMap.get(hydroKey);
        if (entry instanceof Map) {
            if (entry.delete(node) && entry.size === 0) {
                keyToNodeMap.delete(hydroKey);
            }
        }
        else if (entry !== undefined && entry.node === node) {
            keyToNodeMap.delete(hydroKey);
        }
        if (keyToNodeMap.size === 0)
            reactivityMap.delete(proxy);
    }
    allNodeChanges.delete(node);
}
// Pre-order walk over every Node of a subtree, optionally running onCleanup
// handlers first. The next sibling is read before a child is visited, so a
// synchronous handler that moves that child cannot pull the walk along.
function purgeSubtree(node, runCleanup, pending) {
    let next = null;
    while (true) {
        if (runCleanup)
            executeLifecycle(node, onCleanupMap);
        purgeReactivity(node);
        const child = node.firstChild;
        if (child && next)
            (pending ??= []).push(next);
        const following = child ?? next ?? pending?.pop();
        if (!following)
            return;
        next = following.nextSibling;
        node = following;
    }
}
function purgeDetached(node) {
    if (ignoreIsConnected)
        return;
    if (isDocumentFragment(node)) {
        const children = fragmentToElements.get(node);
        if (children) {
            for (const child of children) {
                if (!child.isConnected) {
                    purgeSubtree(child);
                }
            }
        }
    }
    else if (!node.isConnected) {
        purgeSubtree(node);
    }
}
const taskScheduler = window.scheduler;
const urgentTask = { priority: "user-blocking" };
const backgroundTask = { priority: "background" };
function queueTask(callback, options = urgentTask) {
    if (typeof taskScheduler?.postTask === "function") {
        taskScheduler.postTask(callback, options);
    }
    else {
        window.setTimeout(callback, 0);
    }
}
function schedule(fn, ...args) {
    queueTask(() => fn(...args));
}
function reactive(initial) {
    let key;
    do
        key = `hydror${reactiveKeyCounter++}`;
    while (key in hydroTarget);
    // New primitive signal keys have no observers or DOM traces to notify, so
    // bypass the general Proxy set path unless dependency tracking is active.
    if (!currentTracker && initial != null && !isObject(initial)) {
        Reflect.set(hydroTarget, key, initial);
    }
    else {
        Reflect.set(hydro, key, initial);
    }
    Reflect.set(setter, reactiveSymbol, true);
    const chainKeysProxy = chainKeys(setter, [key]);
    if (isObject(initial)) {
        const owner = hydro[key];
        const previous = hydroToReactive.get(owner);
        if (previous) {
            const byOwner = (reactiveAliases ??= new WeakMap());
            let aliases = byOwner.get(owner);
            if (!aliases) {
                aliases = new Map([[keysOf(previous)[0], previous]]);
                byOwner.set(owner, aliases);
            }
            aliases.set(key, chainKeysProxy);
        }
        else {
            hydroToReactive.set(owner, chainKeysProxy);
        }
    }
    return chainKeysProxy;
    function setter(keys, val) {
        const [resolvedValue, resolvedObj] = resolveObject(keys);
        const lastProp = keys[keys.length - 1];
        if (isFunction(val)) {
            const returnVal = val(resolvedValue);
            const sameObject = resolvedValue === returnVal;
            if (sameObject)
                return;
            Reflect.set(resolvedObj, lastProp, returnVal ?? resolvedValue);
        }
        else {
            Reflect.set(resolvedObj, lastProp, val);
        }
    }
}
function chainKeys(initial, keys, setterKeys = keys) {
    // One-slot memo per chain node: a row builder touches the same path
    // (e.g. data[index]) several times, so re-allocating a Proxy plus a copied
    // key array on every property read is pure garbage.
    let cachedKey;
    let cachedProxy;
    let toPrimitive;
    return new Proxy(initial, {
        apply(target, _receiver, args) {
            target(setterKeys, args[0]);
        },
        get(target, subKey, _receiver) {
            if (subKey === "reactive")
                return true; // reactiveSymbol.description
            if (subKey === "keys") {
                return keys;
            }
            if (subKey === Symbol.toPrimitive) {
                return (toPrimitive ??= () => isServerSideCached
                    ? `${"hydro-reactive-" /* Placeholder.reactiveKey */}${keys.join(".")}:`
                    : `{{${keys.join(".")}}}`);
            }
            if (subKey === cachedKey)
                return cachedProxy;
            const childKeys = [...keys, subKey];
            const chained = chainKeys(target, childKeys, subKey === "setter" ? keys : childKeys);
            cachedKey = subKey;
            cachedProxy = chained;
            return chained;
        },
    });
}
function keysOf(value) {
    return value.keys;
}
function reactiveParent(reactiveHydro) {
    const keys = keysOf(reactiveHydro);
    const lastProp = keys[keys.length - 1];
    const parent = keys.length === 1 ? hydro : resolveObject(keys)[1];
    return [lastProp, parent];
}
function unset(reactiveHydro) {
    // A ternary's disposer is swapped for noop once it ran: unset is a no-op then.
    const stopTernary = ternaryDisposers.get(reactiveHydro);
    if (stopTernary) {
        if (stopTernary === noop)
            return;
        stopTernary();
        ternaryDisposers.set(reactiveHydro, noop);
    }
    const [lastProp, parent] = reactiveParent(reactiveHydro);
    Reflect.set(parent, lastProp, null);
}
function setAsyncUpdate(reactiveHydro, asyncUpdate) {
    const [, parent] = reactiveParent(reactiveHydro);
    parent.asyncUpdate = asyncUpdate;
}
function observe(reactiveHydro, fn) {
    if (reactiveHydro === undefined)
        return reactiveHydro;
    const [lastProp, parent] = reactiveParent(reactiveHydro);
    return parent.observe(lastProp, fn);
}
function unobserve(reactiveHydro) {
    const [lastProp, parent] = reactiveParent(reactiveHydro);
    parent.unobserve(lastProp);
}
function ternary(condition, trueVal, falseVal, reactiveHydro = condition) {
    // Resolve the shape of the inputs once instead of on every notification: a
    // list where every row observes the same signal calls this per row per change.
    const conditionIsFunction = !(reactiveSymbol in condition) && isFunction(condition);
    const trueValIsFunction = isFunction(trueVal);
    const falseValIsFunction = isFunction(falseVal);
    const checkCondition = (cond) => (conditionIsFunction
        ? condition(cond)
        : isPromise(cond)
            ? false
            : cond)
        ? trueValIsFunction
            ? trueVal()
            : trueVal
        : falseValIsFunction
            ? falseVal()
            : falseVal;
    const ternaryValue = reactive(checkCondition(getValue(reactiveHydro)));
    const outputKey = keysOf(ternaryValue)[0];
    const stopObserving = observe(reactiveHydro, (newVal) => {
        if (newVal === null) {
            unset(ternaryValue);
            return;
        }
        const nextValue = checkCondition(newVal);
        // Setting the identical value is a no-op inside the Proxy anyway - skip the
        // setter round trip for every row whose derived value did not change.
        if (nextValue === Reflect.get(hydro, outputKey))
            return;
        ternaryValue(nextValue);
    });
    if (stopObserving)
        ternaryDisposers.set(ternaryValue, stopObserving);
    return ternaryValue;
}
function emit(eventName, data, who, options = { bubbles: true }) {
    who.dispatchEvent(new window.CustomEvent(eventName, { ...options, detail: data }));
}
let currentTracker;
function trackDependency(receiver, key) {
    const tracker = currentTracker;
    if (!tracker)
        return;
    const keys = tracker.get(receiver);
    if (keys) {
        keys.add(key);
    }
    else {
        tracker.set(receiver, new Set([key]));
    }
}
function watchEffect(fn) {
    const tracker = new Map();
    const previousTracker = currentTracker;
    currentTracker = tracker;
    try {
        // Async effects track their synchronous reads only. A module-global
        // collector cannot safely remain active across await while unrelated code
        // runs, and the prior tracker is restored even if the callback throws.
        fn();
    }
    finally {
        currentTracker = previousTracker;
    }
    const reRun = (newVal) => {
        if (newVal !== null)
            fn();
    };
    // Keep the unsubscribe functions, not the Proxies: a replaced object hands
    // its handler Map on to its successor, and these functions hold that Map.
    const stops = [];
    for (const [proxy, trackedKeys] of tracker) {
        for (const key of trackedKeys)
            stops.push(proxy.observe(key, reRun));
    }
    return () => {
        for (const stop of stops)
            stop();
        stops.length = 0;
    };
}
function getValue(reactiveHydro) {
    if (reactiveHydro === undefined)
        return reactiveHydro;
    const [resolvedValue] = resolveObject(keysOf(reactiveHydro));
    return resolvedValue;
}
let calledOnRender = false;
function addLifecycle(lifecycleMap, elem, fn) {
    lifecycleMap.set(elem, addToOneOrMany(lifecycleMap.get(elem), fn));
}
function onRender(fn, elem, ...args) {
    calledOnRender = true;
    addLifecycle(onRenderMap, elem, args.length ? fn.bind(fn, ...args) : fn);
}
let calledOnCleanup = false;
function onCleanup(fn, elem, ...args) {
    calledOnCleanup = true;
    addLifecycle(onCleanupMap, elem, args.length ? fn.bind(fn, ...args) : fn);
}
let elementMounts;
function onMount(setup, element) {
    const mounts = (elementMounts ??= new WeakMap());
    const mount = mounts.get(element);
    if (!mount)
        mounts.set(element, { setups: [setup] });
    else if (!mount.started)
        mount.setups.push(setup);
    else
        throw new Error("Register onMount before rendering the element");
}
function sameMountSetups(elem, where) {
    const first = elementMounts.get(elem)?.setups;
    const second = elementMounts.get(where)?.setups;
    return (first === second ||
        (!!first &&
            !!second &&
            first.length === second.length &&
            first.every((setup, index) => setup === second[index])));
}
function runElementMount(node, mount, rendering) {
    const mounts = elementMounts;
    if (!rendering) {
        mounts.delete(node);
        if (mount.cleanup)
            runOneOrMany(mount.cleanup);
        return;
    }
    if (isServerSideCached || mount.started || !node.isConnected)
        return;
    mount.started = true;
    for (const setup of mount.setups) {
        if (mounts.get(node) !== mount)
            break;
        const cleanup = setup(node);
        if (typeof cleanup !== "function")
            continue;
        if (mounts.get(node) === mount) {
            mount.cleanup = addToOneOrMany(mount.cleanup, cleanup);
        }
        else {
            cleanup();
        }
    }
}
function subscribe(registry, key, handler) {
    const handlers = registry.get(key);
    if (handlers)
        handlers.add(handler);
    else
        registry.set(key, new Set([handler]));
    return () => {
        const current = registry.get(key);
        if (!current)
            return;
        current.delete(handler);
        if (current.size === 0)
            registry.delete(key);
    };
}
function onTreeChange(fn, root) {
    return subscribe(treeChangeHandlers, root, fn);
}
function onAttributeChange(fn, element) {
    return subscribe(attributeChangeHandlers, element, fn);
}
function notifyAttributeChange(element, name) {
    const handlers = attributeChangeHandlers.get(element);
    if (handlers) {
        for (const handler of handlers)
            handler(name);
    }
}
function notifyTreeChange(parent) {
    let current = parent;
    while (current) {
        const handlers = treeChangeHandlers.get(current);
        if (handlers) {
            for (const handler of handlers)
                handler(parent);
        }
        current = current.parentNode;
    }
}
// Core of the library
const sharedHandlers = Symbol("handlers");
// The handler Map is created lazily: most Proxies (e.g. every row object of a
// list) are never observed, so allocating a Map per Proxy is wasted memory.
function getHandlers(obj) {
    return obj[sharedHandlers];
}
function ensureHandlers(obj) {
    let map = getHandlers(obj);
    if (!map) {
        map = new Map();
        // Configurable so adoptBindings can move the Map to a replacing object.
        Reflect.defineProperty(obj, sharedHandlers, {
            value: map,
            configurable: true,
        });
    }
    return map;
}
function observeMethod(key, handler) {
    return subscribe(ensureHandlers(this), key, handler);
}
function getObserversMethod() {
    return ensureHandlers(this);
}
function unobserveMethod(key, handler) {
    const map = getHandlers(this);
    if (!map)
        return;
    if (key) {
        const handlersForKey = map.get(key);
        if (!handlersForKey)
            return;
        if (handler == null) {
            map.delete(key);
        }
        else if (handlersForKey.has(handler)) {
            handlersForKey.delete(handler);
            if (handlersForKey.size === 0)
                map.delete(key);
        }
    }
    else {
        map.clear();
    }
}
// The identity marker and mutable scheduling flag remain own properties for
// compatibility. Observer methods are supplied by the shared handler instead
// of consuming three hidden slots on every reactive object.
const proxyDescriptors = {
    ["isProxy" /* Placeholder.isProxy */]: { value: true },
    ["asyncUpdate" /* Placeholder.asyncUpdate */]: { value: true, writable: true },
};
function generateProxy(obj) {
    const target = obj ?? {};
    proxyDescriptors["asyncUpdate" /* Placeholder.asyncUpdate */].value = globalSchedule;
    Object.defineProperties(target, proxyDescriptors);
    return new Proxy(target, proxyHandler);
}
// One shared handler object for every Proxy: a per-call object literal with two
// closures would allocate three objects per reactive object (10k rows = 30k).
const proxyBoundFunctions = new WeakMap();
function bindToTarget(target, value) {
    let boundFunctions = proxyBoundFunctions.get(target);
    const cachedFunction = boundFunctions?.get(value);
    if (cachedFunction)
        return cachedFunction;
    const boundFunction = value.bind(target);
    if (!boundFunctions) {
        boundFunctions = new WeakMap();
        proxyBoundFunctions.set(target, boundFunctions);
    }
    boundFunctions.set(value, boundFunction);
    return boundFunction;
}
function proxyValue(target, value) {
    return isFunction(value) && !(reactiveSymbol in value)
        ? bindToTarget(target, value)
        : value;
}
function takeReactiveSource(owner, key) {
    const primary = hydroToReactive.get(owner);
    if (!primary)
        return;
    const aliases = reactiveAliases?.get(owner);
    const source = aliases
        ? aliases.get(key)
        : keysOf(primary)[0] === key
            ? primary
            : undefined;
    if (!source)
        return;
    if (aliases) {
        aliases.delete(key);
        if (aliases.size === 1)
            reactiveAliases?.delete(owner);
        if (source === primary) {
            hydroToReactive.set(owner, aliases.values().next().value);
        }
    }
    else {
        hydroToReactive.delete(owner);
    }
    return source;
}
const proxyHandler = {
    // If receiver is a getter, then it is the object on which the search first started for the property|key -> Proxy
    set(target, key, val, receiver) {
        if (currentTracker)
            trackDependency(receiver, key);
        let returnSet = true;
        let freshObject = false; // val is a plain object that gets a new Proxy
        let changedObservers;
        let oldVal = Reflect.get(receiver, key);
        if (oldVal === val)
            return returnSet;
        // Reset Path - mostly GC
        if (val === null) {
            // Remove entry from reactitivyMap underlying Map
            const key2NodeMap = reactivityMap.get(receiver);
            if (key2NodeMap) {
                key2NodeMap.delete(String(key));
                if (key2NodeMap.size === 0) {
                    reactivityMap.delete(receiver);
                }
            }
            // Inform the Observers about null change and unobserve
            const observer = Reflect.get(target, sharedHandlers, receiver);
            const handlersForKey = observer?.get(key);
            if (handlersForKey) {
                for (const handler of handlersForKey) {
                    handler(null, oldVal);
                }
                handlersForKey.clear();
                receiver.unobserve(key);
            }
            // If oldVal is a Proxy - clean it
            const boundTo = proxyOr(oldVal, receiver);
            if (boundTo === oldVal) {
                oldVal.unobserve();
                reactivityMap.delete(oldVal);
            }
            removeBoundElements(boundTo);
            // Remove item from array
            /* c8 ignore next 4 */
            if (Array.isArray(receiver)) {
                receiver.splice(Number(key), 1);
                return returnSet;
            }
            returnSet = Reflect.deleteProperty(receiver, key);
            if (returnSet && target === hydroTarget)
                takeReactiveSource(oldVal, key);
            return returnSet;
        }
        // Set the value
        if (isPromise(val)) {
            returnSet = Reflect.set(target, key, val, receiver);
            const isCurrent = () => returnSet && Reflect.get(target, key, receiver) === val;
            if (target === hydroTarget && isObject(oldVal) && isCurrent()) {
                takeReactiveSource(oldVal, key);
            }
            Promise.resolve(val)
                .then((value) => {
                if (isCurrent())
                    receiver[key] = value;
            }, (error) => {
                if (!isCurrent())
                    return;
                console.error(error);
                receiver[key] = null;
            })
                .catch((error) => console.error(error));
            return returnSet;
        }
        else if (isNode(val)) {
            returnSet = Reflect.set(target, key, val, receiver);
        }
        else if (isObject(val) && !isProxy(val)) {
            freshObject = true;
            returnSet = Reflect.set(target, key, generateProxy(val), receiver);
            // Recursively set properties to Proxys too
            const subKeys = Object.keys(val);
            for (let index = 0; index < subKeys.length; index++) {
                const subKey = subKeys[index];
                const subVal = val[subKey];
                if (isObject(subVal) && !isProxy(subVal)) {
                    Reflect.set(val, subKey, generateProxy(subVal));
                }
            }
        }
        else {
            // A swap: the incoming value already sits somewhere else in the same
            // array. One indexOf answers both "is it a member" and "where" -
            // includes + includes + findIndex walked the array three times. Array
            // methods are bound to the raw target by the get trap, so this does not
            // re-enter the Proxy per element.
            const swapIndex = !reuseElements &&
                Array.isArray(receiver) &&
                bindMap.has(val) &&
                bindMap.has(oldVal)
                ? receiver.indexOf(val)
                : -1;
            if (swapIndex !== -1) {
                const elem = firstBoundElement(val);
                if (lastSwapElem !== elem) {
                    const oldElem = firstBoundElement(oldVal);
                    lastSwapElem = oldElem;
                    // Move it in the array too without triggering the proxy set
                    receiver.splice(Number(key), 1, val);
                    receiver.splice(swapIndex, 1, oldVal);
                    const elemParent = elem.parentNode;
                    const oldParent = oldElem.parentNode;
                    if (elemParent && oldParent && elem !== oldElem) {
                        const next = elem.nextSibling;
                        if (next === oldElem) {
                            elemParent.insertBefore(oldElem, elem);
                        }
                        else {
                            const adjacent = oldElem.nextSibling === elem;
                            oldParent.insertBefore(elem, oldElem);
                            if (!adjacent)
                                elemParent.insertBefore(oldElem, next);
                        }
                        notifyTreeChange(elemParent);
                        if (oldParent !== elemParent)
                            notifyTreeChange(oldParent);
                    }
                    lastSwapElem = null;
                }
                return true;
            }
            else {
                returnSet = Reflect.set(target, key, val, receiver);
            }
        }
        const newVal = Reflect.get(target, key, receiver);
        // Check if DOM needs to be updated
        // oldVal can be Proxy value too
        const oldValReactivity = reactivityMap.get(oldVal);
        if (oldValReactivity || reactivityMap.has(receiver)) {
            checkReactivityMap(oldValReactivity ? oldVal : receiver, key, proxyValue(target, newVal), oldVal);
        }
        const source = target === hydroTarget &&
            returnSet &&
            newVal !== oldVal &&
            isObject(oldVal)
            ? takeReactiveSource(oldVal, key)
            : undefined;
        // A plain object replaced a reactive one: move its bindings over. It must
        // not reach the take-over below - generateProxy marked the raw `val` as a
        // Proxy, so that branch would swap in the raw object's (absent) map.
        if (freshObject &&
            reuseElements &&
            newVal !== oldVal &&
            isAdoptable(oldVal, val)) {
            if (source)
                hydroToReactive.set(newVal, source);
            changedObservers = [];
            adoptBindings(oldVal, newVal, changedObservers, Array.isArray(val) ? undefined : val);
        }
        else if (oldValReactivity && isObject(val) && isProxy(val)) {
            // current val (before setting) is a proxy - take over its keyToNodeMap
            // Store old reactivityMap if it is a swap operation
            if (reuseElements)
                tmpSwap.set(oldVal, oldValReactivity);
            const swapped = tmpSwap.get(val);
            if (swapped) {
                reactivityMap.set(oldVal, swapped);
                tmpSwap.delete(val);
            }
            else {
                reactivityMap.set(oldVal, reactivityMap.get(val));
            }
        }
        // Inform the Observers
        if (returnSet) {
            const handlers = getHandlers(target)?.get(key);
            if (handlers) {
                for (const handler of handlers)
                    handler(newVal, oldVal);
            }
            if (changedObservers?.length)
                notifyChanged(changedObservers, handlers);
        }
        // If oldVal is a Proxy - clean it
        !reuseElements && oldVal && cleanProxy(oldVal);
        return returnSet;
    },
    has(target, prop) {
        if (prop === "observe" /* Placeholder.observe */ ||
            prop === "getObservers" /* Placeholder.getObservers */ ||
            prop === "unobserve" /* Placeholder.unobserve */) {
            return true;
        }
        return prop in target;
    },
    getOwnPropertyDescriptor(target, prop) {
        const method = prop === "observe" /* Placeholder.observe */
            ? observeMethod
            : prop === "getObservers" /* Placeholder.getObservers */
                ? getObserversMethod
                : prop === "unobserve" /* Placeholder.unobserve */
                    ? unobserveMethod
                    : undefined;
        return method
            ? { value: method, configurable: true }
            : Reflect.getOwnPropertyDescriptor(target, prop);
    },
    // fix proxy bugs, e.g Map
    get(target, prop, receiver) {
        if (currentTracker)
            trackDependency(receiver, prop);
        if (prop === "observe" /* Placeholder.observe */)
            return bindToTarget(target, observeMethod);
        if (prop === "getObservers" /* Placeholder.getObservers */)
            return bindToTarget(target, getObserversMethod);
        if (prop === "unobserve" /* Placeholder.unobserve */)
            return bindToTarget(target, unobserveMethod);
        return proxyValue(target, Reflect.get(target, prop, receiver));
    },
};
// An object replaces an object, an array an array. For arrays only their own
// bindings move, never their rows': view() re-links its rows to the previous
// row Proxies itself and relies on those.
function isAdoptable(previous, next) {
    return (isObject(previous) &&
        isProxy(previous) &&
        Array.isArray(previous) === Array.isArray(next));
}
// `next` (a new Proxy) replaced the reactive object `previous`, whose mapping
// already brought the DOM up to date. Its DOM traces, bound Elements and those
// of its direct child objects move to `next`, so later sets on the new value
// keep reaching the DOM. `raw` is `next`'s target, read without the get trap.
// Observers stay: their unsubscribe functions hold the previous handler Map.
function adoptBindings(previous, next, changed, raw) {
    if (reactivityMap.has(next) || bindMap.has(next))
        return; // never merge
    const keyToNodeMap = reactivityMap.get(previous);
    if (keyToNodeMap) {
        reactivityMap.delete(previous);
        reactivityMap.set(next, keyToNodeMap);
        // Traces store their Proxy: purgeReactivity and two-way input use it.
        keyToNodeMap.forEach((entry) => (entry instanceof Map ? entry : [entry.changes]).forEach((changes) => {
            for (const change of isNodeChangeList(changes) ? changes : [changes])
                change[3] = next;
        }));
    }
    const elements = bindMap.get(previous);
    if (elements) {
        bindMap.delete(previous);
        bindMap.set(next, elements);
        for (const elem of Array.isArray(elements) ? elements : [elements]) {
            const proxies = boundElemProxies.get(elem);
            boundElemProxies.set(elem, Array.isArray(proxies)
                ? proxies.map((proxy) => (proxy === previous ? next : proxy))
                : next);
        }
    }
    // Observers follow as well. The Map instance itself moves, because the
    // unsubscribe functions observe() returned hold it. Raw values (no get
    // trap: no binding, no dependency tracking) decide which keys changed.
    const handlers = ownValue(previous, sharedHandlers);
    if (handlers?.size && !ownValue(next, sharedHandlers)) {
        Reflect.deleteProperty(previous, sharedHandlers);
        Reflect.defineProperty(next, sharedHandlers, {
            value: handlers,
            configurable: true,
        });
        handlers.forEach((keyHandlers, key) => {
            const before = ownValue(previous, key);
            const after = ownValue(next, key);
            if (before !== after)
                changed.push([keyHandlers, after, before]);
        });
    }
    // One level deep: a set only creates Proxies for the object and its direct
    // children, so deeper values of the new object are never Proxies. Without
    // `raw` (arrays, nested objects) only `previous`'s own bindings move.
    if (raw) {
        for (const subKey of Object.keys(raw)) {
            const nextSub = raw[subKey];
            const previousSub = previous[subKey];
            if (isObject(nextSub) &&
                isProxy(nextSub) &&
                previousSub !== nextSub &&
                isAdoptable(previousSub, nextSub)) {
                if (reactivityMap.has(previousSub)) {
                    checkReactivityMap(previousSub, subKey, nextSub, previousSub);
                }
                adoptBindings(previousSub, nextSub, changed);
            }
        }
    }
}
function ownValue(obj, key) {
    return Reflect.getOwnPropertyDescriptor(obj, key)?.value;
}
// Observers that followed a replaced object hear about the keys it changed:
// once per handler, and not again if the replaced key already notified them
// (watchEffect subscribes to both the key and the properties it read).
function notifyChanged(changes, notified) {
    const called = new Set(notified);
    for (const [handlers, value, previous] of changes) {
        for (const handler of handlers) {
            if (called.has(handler))
                continue;
            called.add(handler);
            handler(value, previous);
        }
    }
}
function cleanProxy(proxy) {
    if (isObject(proxy) && isProxy(proxy)) {
        proxy.unobserve();
        reactivityMap.delete(proxy);
        removeBoundElements(proxy);
    }
}
function checkReactivityMap(obj, key, val, oldVal) {
    const keyToNodeMap = reactivityMap.get(obj);
    // Read once: every read is a trip through the Proxy get trap.
    const deferred = obj["asyncUpdate" /* Placeholder.asyncUpdate */];
    queueDOMUpdate(deferred, keyToNodeMap, String(key), val, oldVal);
    if (isObject(val)) {
        const source = val;
        // Walk whichever side is smaller - a handful of tracked keys against a 10k
        // row array should not cost O(rows) string keys.
        if (Array.isArray(val) && keyToNodeMap.size < val.length) {
            for (const subKey of keyToNodeMap.keys()) {
                if (!Object.prototype.propertyIsEnumerable.call(val, subKey))
                    continue;
                queueDOMUpdate(deferred, keyToNodeMap, subKey, source[subKey], subOldValue(oldVal, subKey));
            }
        }
        else {
            // Untracked keys are skipped before their value is read.
            const subKeys = Object.keys(source);
            for (let index = 0; index < subKeys.length; index++) {
                const subKey = subKeys[index];
                if (keyToNodeMap.has(subKey)) {
                    queueDOMUpdate(deferred, keyToNodeMap, subKey, source[subKey], subOldValue(oldVal, subKey));
                }
            }
        }
    }
}
function subOldValue(oldVal, subKey) {
    return (isObject(oldVal) && oldVal[subKey]) || oldVal;
}
function queueDOMUpdate(deferred, keyToNodeMap, key, val, oldVal) {
    const entry = keyToNodeMap.get(key);
    if (!entry)
        return;
    /* c8 ignore next 2 */
    if (deferred)
        schedule(updateDOM, keyToNodeMap, key, entry, val, oldVal);
    else
        updateDOM(keyToNodeMap, key, entry, val, oldVal);
}
function updateDOM(keyToNodeMap, hydroKey, entry, val, oldVal) {
    // Nodes that a Node value pushed out of the DOM. They are purged only after
    // the key is re-mapped: purging earlier would still see them as this key's
    // mapping and drop the replacement's trace. Without the purge, any long-lived
    // key bound inside a replaced subtree keeps it alive until that key updates.
    const replaced = isNode(val)
        ? []
        : undefined;
    if (entry instanceof Map) {
        // Collect first: re-keying inside forEach would make the iteration visit
        // the replacement Node again.
        const rekeyed = [];
        entry.forEach((changes, node) => {
            const mapped = applyNodeChanges(node, changes, val, oldVal, replaced);
            if (mapped !== node)
                rekeyed.push([node, mapped, changes]);
        });
        for (const [node, mapped, changes] of rekeyed) {
            entry.delete(node);
            if (mapped)
                entry.set(mapped, changes);
        }
        if (entry.size === 0)
            keyToNodeMap.delete(hydroKey);
    }
    else {
        const mapped = applyNodeChanges(entry.node, entry.changes, val, oldVal, replaced);
        if (mapped !== entry.node) {
            if (mapped)
                entry.node = mapped;
            else
                keyToNodeMap.delete(hydroKey);
        }
    }
    if (replaced)
        for (const node of replaced)
            purgeDetached(node);
}
// Applies every tracked change of one Node. Returns the Node the changes belong
// to afterwards: the same Node, a replacement Node, or null when the mapping is
// gone (detached Node or replaced by a DocumentFragment). `replaced` is only
// passed for a Node value and collects the Nodes it replaced.
function applyNodeChanges(node, changes, val, oldVal, replaced) {
    /* c8 ignore next 5 */
    if (!ignoreIsConnected && !node.isConnected) {
        allNodeChanges.delete(node);
        return null;
    }
    let mapped = node;
    let valString;
    // For each change of the node update either attribute or textContent
    const many = isNodeChangeList(changes);
    const count = many ? changes.length : 1;
    for (let i = 0; i < count; i++) {
        const change = many
            ? changes[i]
            : changes;
        const [start, end, key] = change;
        let length;
        node = (mapped ?? node);
        if (change[6] && (isObject(val) || isFunction(val))) {
            setAttribute(node, key, null);
            length = 0;
        }
        else if (replaced && (!isServerSideCached || val !== node)) {
            replaceElement(val, node);
            // Given the guard above, this is the original "server || val !== node".
            if (val !== node) {
                replaced.push(node);
                mapped = isDocumentFragment(val) ? null : val;
            }
        }
        else if (isTextNode(node)) {
            valString ??= textOf(val);
            if (end === -1) {
                node.nodeValue = valString;
            }
            else {
                const text = node.nodeValue;
                node.nodeValue =
                    text.substring(0, start) + valString + text.substring(end);
                length = valString.length;
            }
        }
        else {
            if (key === "two-way" /* Placeholder.twoWay */) {
                if (isFormField(node)) {
                    writeTwoWayValue(node, val, false);
                }
            }
            else if (isFunction(val) || isEventObject(val)) {
                bindEvent(node, key, val, oldVal);
            }
            else if (isObject(val)) {
                const entries = Object.entries(val);
                for (const [subKey, subVal] of entries) {
                    if (isFunction(subVal) || isEventObject(subVal)) {
                        bindEvent(node, subKey, subVal, oldVal?.[subKey], false);
                    }
                    else {
                        setAttribute(node, subKey, subVal);
                    }
                }
            }
            else {
                const attr = node.getAttribute(key);
                valString ??= String(val);
                const next = attr
                    ? attr.substring(0, start) + valString + attr.substring(end)
                    : valString;
                const written = next === valString ? val : next;
                const applied = setAttribute(node, key, written);
                length = applied && !isBoolAttr(key, written) ? valString.length : 0;
            }
        }
        if (length !== undefined) {
            // Update end
            const nextEnd = start + length;
            change[1] = nextEnd;
            // Because we updated the end, we also have to update the start and end for every other reactive change in the node, for the same key
            const changesForNode = allNodeChanges.get(node);
            if (changesForNode) {
                let passedNode = false;
                const difference = end - nextEnd;
                const many = isNodeChangeList(changesForNode);
                const count = many ? changesForNode.length : 1;
                for (let i = 0; i < count; i++) {
                    const nodeChange = many
                        ? changesForNode[i]
                        : changesForNode;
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
const pendingCleanupRows = [];
let pendingCleanupCount = 0;
let cleanupFlushScheduled = false;
const PENDING_CLEANUP_LIMIT = 2000;
function resetViewRows(rootElem) {
    const rows = Array.from(rootElem.childNodes);
    rootElem.textContent = "";
    if (rows.length === 0)
        return;
    notifyTreeChange(rootElem);
    pendingCleanupRows.push(rows);
    pendingCleanupCount += rows.length;
    if (pendingCleanupCount >= PENDING_CLEANUP_LIMIT) {
        flushCleanupQueue();
    }
    else if (!cleanupFlushScheduled) {
        cleanupFlushScheduled = true;
        queueTask(flushCleanupQueue, backgroundTask);
    }
}
function flushCleanupQueue() {
    cleanupFlushScheduled = false;
    const batches = pendingCleanupRows.splice(0, pendingCleanupRows.length);
    pendingCleanupCount = 0;
    for (const rows of batches)
        cleanupDetachedRows(rows);
}
function cleanupDetachedRows(rows) {
    const pending = [];
    const runCleanup = calledOnCleanup || elementMounts !== undefined;
    for (const row of rows)
        purgeSubtree(row, runCleanup, pending);
}
// One DOM insert without spreading 10k arguments onto the stack.
function appendAll(root, nodes) {
    const length = nodes.length;
    if (length === 0)
        return;
    if (length === 1) {
        root.appendChild(nodes[0]);
        notifyTreeChange(root);
        return;
    }
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < length; index++)
        fragment.appendChild(nodes[index]);
    root.appendChild(fragment);
    notifyTreeChange(root);
}
function rowsToKeep(oldIndices) {
    const tails = [];
    const predecessors = new Int32Array(oldIndices.length);
    for (let index = 0; index < oldIndices.length; index++) {
        const oldIndex = oldIndices[index];
        if (oldIndex < 0)
            continue;
        let low = 0;
        let high = tails.length;
        if (high && oldIndices[tails[high - 1]] < oldIndex)
            low = high;
        while (low < high) {
            const middle = (low + high) >>> 1;
            if (oldIndices[tails[middle]] < oldIndex)
                low = middle + 1;
            else
                high = middle;
        }
        predecessors[index] = low === 0 ? -1 : tails[low - 1];
        tails[low] = index;
    }
    const keep = new Uint8Array(oldIndices.length);
    for (let index = tails.at(-1) ?? -1; index >= 0; index = predecessors[index]) {
        keep[index] = 1;
    }
    return keep;
}
function keyedView(root, data, renderRow, keyOf) {
    if (!root.isConnected) {
        onRender(() => {
            if (root.isConnected)
                keyedView(root, data, renderRow, keyOf);
        }, root);
        return;
    }
    let rows = new Map();
    let pending;
    let updating = false;
    function reconcile(items) {
        const keys = items.map(keyOf);
        if (new Set(keys).size !== items.length) {
            throw new Error("Keyed view requires a unique key for each row");
        }
        const next = new Map();
        const oldIndices = [];
        const created = new Set();
        try {
            for (let index = 0; index < items.length; index++) {
                const key = keys[index];
                const value = items[index];
                const previous = rows.get(key);
                if (previous?.node.parentNode === root &&
                    Object.is(previous.value, value)) {
                    oldIndices.push(previous.index);
                    next.set(key, previous);
                }
                else {
                    const node = renderRow(value, index);
                    if (node?.nodeType !== NodeConstructor.ELEMENT_NODE ||
                        node.isConnected ||
                        created.has(node)) {
                        throw new Error("Each keyed view row must render a fresh Element");
                    }
                    created.add(node);
                    next.set(key, { node, value, index });
                    oldIndices.push(-1);
                }
            }
        }
        catch (error) {
            for (const node of created)
                discardRenderCandidate(node);
            throw error;
        }
        const removed = [];
        let changed = false;
        for (const [key, previous] of rows) {
            if (next.get(key) === previous)
                continue;
            const { node } = previous;
            const parent = node.parentNode;
            if (parent === root) {
                node.remove();
                changed = true;
            }
            else if (parent)
                continue;
            removed.push(node);
        }
        const hadRows = rows.size > 0;
        rows = next;
        if (hadRows) {
            const keep = rowsToKeep(oldIndices);
            let anchor = null;
            for (let index = keys.length - 1; index >= 0; index--) {
                const row = next.get(keys[index]);
                row.index = index;
                const node = row.node;
                if (!keep[index]) {
                    if (oldIndices[index] >= 0 && root.moveBefore)
                        root.moveBefore(node, anchor);
                    else
                        root.insertBefore(node, anchor);
                    changed = true;
                }
                anchor = node;
            }
            if (changed)
                notifyTreeChange(root);
        }
        else {
            appendAll(root, [...created]);
        }
        if (removed.length)
            cleanupDetachedRows(removed);
        for (const node of created)
            runLifecyle(node, onRenderMap);
    }
    function update(items) {
        if (!root.isConnected)
            return;
        pending = items;
        if (updating)
            return;
        updating = true;
        try {
            while (pending !== undefined && root.isConnected) {
                const current = pending;
                pending = undefined;
                reconcile(current ?? []);
            }
        }
        finally {
            updating = false;
            pending = undefined;
        }
    }
    const stop = observe(data, update);
    function dispose() {
        stop();
        for (const { node } of rows.values()) {
            if (!node.parentNode)
                purgeSubtree(node, true);
        }
        rows.clear();
    }
    try {
        update(getValue(data));
    }
    catch (error) {
        stop();
        throw error;
    }
    if (root.isConnected)
        onCleanup(dispose, root);
    else
        dispose();
}
function view(root, data, renderFunction, options) {
    const rootElem = typeof root === "string" ? $(root) : root;
    if (!rootElem)
        throw new Error(`View root not found: ${root}`);
    if (options) {
        keyedView(rootElem, data, renderFunction, options.key);
        return;
    }
    viewElements = true;
    try {
        const elements = getValue(data).map(renderFunction);
        const initialRowsAreWired = viewElementsEventFunctions.size === 0 && elements.every(isViewPrewired);
        appendAll(rootElem, elements);
        for (const elem of elements)
            runLifecyle(elem, onRenderMap);
        if (rootElem.hasChildNodes() && !initialRowsAreWired) {
            setReactivity(rootElem, viewElementsEventFunctions);
            viewElementsEventFunctions.clear();
        }
        onCleanup(unset, rootElem, data);
    }
    finally {
        viewElements = false;
        viewElementsEventFunctions.clear();
    }
    const stopViewObserver = observe(data, (newData, oldData) => {
        /* c8 ignore start */
        viewElements = true;
        try {
            /* c8 ignore start */
            let newRowsAreWired = false;
            let newElements = [];
            // Reset or re-use
            if (!newData?.length ||
                (!reuseElements && newData?.length === oldData?.length)) {
                resetViewRows(rootElem);
                if (newData === null)
                    return;
            }
            else if (reuseElements) {
                for (let i = 0; i < oldData?.length && newData?.length; i++) {
                    Object.assign(oldData[i], newData[i]);
                    newData[i] = oldData[i];
                }
            }
            // Add to existing
            if (oldData?.length &&
                newData?.length > oldData?.length &&
                newData[0] === oldData[0]) {
                const length = oldData.length;
                const slicedData = newData.slice(length);
                newElements = slicedData.map((item, i) => renderFunction(item, i + length));
                newRowsAreWired =
                    viewElementsEventFunctions.size === 0 &&
                        newElements.every(isViewPrewired);
            }
            // Add new
            else if (oldData?.length === 0 || (!reuseElements && newData?.length)) {
                if (!reuseElements && oldData?.length && rootElem.hasChildNodes()) {
                    resetViewRows(rootElem);
                }
                newElements = newData.map(renderFunction);
                newRowsAreWired =
                    viewElementsEventFunctions.size === 0 &&
                        newElements.every(isViewPrewired);
            }
            if (newElements.length) {
                appendAll(rootElem, newElements);
                for (const elem of newElements)
                    runLifecyle(elem, onRenderMap);
                if (!newRowsAreWired) {
                    wireNewRows(newElements, viewElementsEventFunctions);
                    viewElementsEventFunctions.clear();
                }
            }
            /* c8 ignore end */
        }
        finally {
            viewElements = false;
            viewElementsEventFunctions.clear();
        }
    });
    onCleanup(stopViewObserver, rootElem);
}
const hydroTarget = {};
const hydro = generateProxy(hydroTarget);
const $ = document.querySelector.bind(document);
const $$ = document.querySelectorAll.bind(document);
let boolAttrListCache;
const internals = {
    compare,
    allNodeChanges,
    hydroToReactive,
    // Built on first access instead of at module evaluation; only debug code
    // reads it, never the render path.
    get boolAttrList() {
        return (boolAttrListCache ??= Array.from(boolAttrSet));
    },
};
export { render, discardRenderCandidate, html, createHTMLTag, createCompiledTemplate, bindCompiledValue, h, hydro, setGlobalSchedule, setReuseElements, setInsertDiffing, setShouldSetReactivity, setIgnoreIsConnected, reactive, unset, setAsyncUpdate, unobserve, observe, ternary, emit, watchEffect, internals, getValue, getAttributeBindings, onRender, onCleanup, onMount, onAttributeChange, onTreeChange, disposeServerRenders, setReactivity, $, $$, view, isServerSide, };
