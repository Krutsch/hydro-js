//! An executable ownership model of hydro-js, using an in-memory DOM.

mod composition;
mod dom;
mod hydrate;
mod keyed_class;
mod promise;
mod reactive;
mod renderer;
mod template;
mod view;
#[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
mod web_dom_audit;

pub use composition::{AbortSignal, Computation, Resource};
use composition::{Composition, ComputationRecord, ResourceRecord};
pub use hydrate::HydrationMismatch;
use keyed_class::KeyedClassRecord;
pub use keyed_class::{KeyedClass, KeyedClassBinding};
pub use promise::Promise;
pub use reactive::{AttributeBinding, ObserverMapId, Subscription};
use reactive::{Changes, DomQueue, Traces, Tracker};
pub use renderer::{Child, HostNode, Mount, Renderer, RendererHost};
use std::any::Any;
use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::rc::{Rc, Weak};
pub use template::{CompiledTemplate, HtmlTagOptions, Slot, Template};
use template::{CompiledTemplateRecord, TemplateRecord};

const RENDERER_SUBSCRIBERS: ObserverMapId = ObserverMapId(0);

type Errors = Vec<Box<dyn Any + Send>>;

/// Panic payload that stands in for a JavaScript `AggregateError`.
pub struct AggregateError(pub Vec<Box<dyn Any + Send>>);

fn report(mut errors: Errors) {
    match errors.len() {
        0 => {}
        1 => resume_unwind(errors.pop().unwrap()),
        _ => resume_unwind(Box::new(AggregateError(errors))),
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Node(usize);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Proxy(usize);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Handler(usize);

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Unmount(usize);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Listener {
    pub handler: Handler,
    pub capture: bool,
    pub once: bool,
}

impl From<Handler> for Listener {
    fn from(handler: Handler) -> Self {
        Self {
            handler,
            capture: false,
            once: false,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Value {
    #[default]
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Node(Node),
    Object(Proxy),
    Function(Handler),
    Event(Listener),
    Promise(Promise),
}

impl From<&str> for Value {
    fn from(value: &str) -> Self {
        Self::String(value.into())
    }
}

impl From<String> for Value {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

impl From<i32> for Value {
    fn from(value: i32) -> Self {
        Self::Number(value.into())
    }
}

impl From<bool> for Value {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<Node> for Value {
    fn from(value: Node) -> Self {
        Self::Node(value)
    }
}

impl From<Proxy> for Value {
    fn from(value: Proxy) -> Self {
        Self::Object(value)
    }
}

impl From<Handler> for Value {
    fn from(value: Handler) -> Self {
        Self::Function(value)
    }
}

impl Value {
    fn root(&self) -> Option<Root> {
        match self {
            Self::Node(node) => Some(Root::Node(*node)),
            Self::Object(proxy) => Some(Root::Proxy(*proxy)),
            Self::Function(handler) => Some(Root::Handler(*handler)),
            Self::Event(listener) => Some(Root::Handler(listener.handler)),
            Self::Promise(promise) => Some(Root::Promise(*promise)),
            _ => None,
        }
    }

    fn listener(&self) -> Option<Listener> {
        match self {
            Self::Function(handler) => Some((*handler).into()),
            Self::Event(listener) => Some(*listener),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Root {
    Node(Node),
    Proxy(Proxy),
    Handler(Handler),
    Unmount(Unmount),
    Template(Template),
    Promise(Promise),
    Reactive(ReactiveId),
    ObserverMap(ObserverMapId),
    Subscription(Subscription),
    Computation(Computation),
    Resource(Resource),
    KeyedClass(KeyedClass),
    CompiledTemplate(CompiledTemplate),
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ReactiveId(usize);

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
pub struct Reactive(Vec<String>, Option<ReactiveId>, bool);

struct ReactiveRecord {
    base: ReactiveId,
    cached: Option<(String, ReactiveId)>,
    disposer: Option<(Subscription, bool)>,
    readonly: bool,
    owner: Option<Root>,
}

impl ReactiveRecord {
    fn new(base: ReactiveId, owner: Option<Root>) -> Self {
        Self {
            base,
            cached: None,
            disposer: None,
            readonly: false,
            owner,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Call {
    Lifecycle,
    /// The signal behind a renderer subscription was unset.
    Released,
    Change {
        new: Value,
        old: Value,
    },
    Tree {
        parent: Node,
    },
    Attribute {
        node: Node,
        name: String,
    },
    Event {
        target: Node,
        current: Node,
        name: String,
        detail: Value,
    },
}

type CallbackAction = Rc<dyn Fn(&mut Hydro, Call)>;
type MountAction = Rc<dyn Fn(&mut Hydro, Node) -> Option<Handler>>;
type GetterAction = Rc<dyn Fn(&mut Hydro, Value, &AbortSignal) -> Value>;
type CompiledBinding = Box<dyn FnOnce(&mut Hydro)>;

enum Action {
    Callback(CallbackAction),
    Mount(MountAction),
    Getter(GetterAction),
}

struct HandlerRecord {
    source: String,
    captures: Vec<Root>,
    trace_capture: Option<reactive::Trace>,
    state_captures: Option<Box<dyn Fn() -> Vec<Root>>>,
    invalidator: Option<Computation>,
    action: Action,
}

struct Job {
    captures: Box<dyn Fn() -> Vec<Root>>,
    run: Box<dyn FnOnce(&mut Hydro)>,
}

enum RenderCandidate {
    Node(Node),
    Signal(Reactive),
}

enum UnmountRecord {
    Pending,
    Committed(Unmount),
    /// The node list is shared with `fragmentToElements` for fragments.
    Targets(RenderedNodes),
    Hydrated {
        container: Node,
        roots: RenderedNodes,
    },
}

#[derive(Default)]
struct RenderTargets {
    nodes: Vec<Node>,
    connected: Vec<bool>,
    cleanup: Vec<Handler>,
}
type RenderedNodes = Rc<RefCell<RenderTargets>>;

struct TwoWayBinding {
    listener: Handler,
    node: Rc<Cell<Node>>,
}

#[derive(Clone)]
struct EventRecord {
    name: String,
    listener: Listener,
    active: bool,
    tracked: bool,
    property: bool,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
enum NodeKind {
    Text(String),
    Comment(String),
    Element(String),
    Fragment,
}

struct ElementMount {
    id: usize,
    setups: Vec<Handler>,
    started: bool,
    cleanups: Vec<Handler>,
}

type DomHandlers = Option<Rc<RefCell<Vec<Handler>>>>;

struct NodeRecord {
    kind: NodeKind,
    #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
    web_node: Option<web_sys::Node>,
    parent: Option<Node>,
    parsed_root_id: Option<usize>,
    children: Vec<Node>,
    rendered: RenderedNodes,
    render_owner: Weak<RefCell<RenderTargets>>,
    attrs: BTreeMap<String, String>,
    traces: Option<Changes>,
    bound: Vec<Proxy>,
    events: Vec<EventRecord>,
    native_events: Vec<String>,
    two_way: Vec<TwoWayBinding>,
    keyed_class: Option<KeyedClassBinding>,
    on_render: Vec<Handler>,
    on_cleanup: Vec<Handler>,
    mount: Option<Box<ElementMount>>,
    tree_change: DomHandlers,
    attribute_change: DomHandlers,
    form_value: Option<String>,
    checked: Option<bool>,
    selected: Option<bool>,
    prewired: bool,
    is_view: bool,
    hydrated: bool,
    island: Option<Unmount>,
}

#[derive(Default)]
struct ProxyRecord {
    values: BTreeMap<String, Value>,
    traces: Vec<Traces>,
    bound: Vec<Node>,
    observers: Option<ObserverMapId>,
    array_len: Option<usize>,
    bound_functions: HashMap<Handler, Handler>,
}

pub struct Hydro {
    pub body: Node,
    pub reuse_elements: bool,
    pub insert_before_diffing: bool,
    pub ignore_is_connected: bool,
    pub should_set_reactivity: bool,
    pub track_native_events: bool,
    global_schedule: bool,
    async_updates: HashMap<Proxy, bool>,
    signal_schedules: HashMap<String, bool>,
    task_order: usize,
    dom_queues: Vec<Rc<RefCell<DomQueue>>>,
    server_side: bool,
    root: Proxy,
    next_id: usize,
    next_slot: usize,
    nodes: HashMap<Node, NodeRecord>,
    #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
    web_document: Option<web_sys::Document>,
    proxies: HashMap<Proxy, ProxyRecord>,
    handlers: HashMap<Handler, HandlerRecord>,
    unmounts: HashMap<Unmount, UnmountRecord>,
    pending_renders: HashMap<Unmount, RenderCandidate>,
    server_unmounts: BTreeSet<Unmount>,
    jobs: VecDeque<Job>,
    background_jobs: VecDeque<Job>,
    microtasks: VecDeque<Job>,
    promises: HashMap<Promise, promise::PromiseRecord>,
    tracker: Option<Tracker>,
    reactive_handles: HashMap<ReactiveId, ReactiveRecord>,
    hydro_to_reactive: HashMap<Root, Reactive>,
    reactive_aliases: HashMap<Root, Vec<(String, Reactive)>>,
    readonly_keys: HashMap<String, Root>,
    composition: Composition,
    computations: HashMap<Computation, ComputationRecord>,
    resources: HashMap<Resource, ResourceRecord>,
    keyed_classes: HashMap<KeyedClass, KeyedClassRecord>,
    observer_maps: HashMap<ObserverMapId, reactive::ObserverMap>,
    subscriptions: HashMap<Subscription, reactive::Stop>,
    pending_rows: Vec<Vec<Node>>,
    pending_row_count: usize,
    cleanup_scheduled: bool,
    has_render_hooks: bool,
    has_cleanup_hooks: bool,
    has_mount_setups: bool,
    has_tracked_listeners: bool,
    templates: HashMap<Template, TemplateRecord>,
    compiled_templates: HashMap<CompiledTemplate, CompiledTemplateRecord>,
    compiled_selects: Option<Vec<CompiledBinding>>,
    /// Set while a positional view builds its rows.
    view_events: Option<HashMap<String, Listener>>,
    next_event: usize,
    #[cfg(test)]
    diff_comparisons: usize,
    #[cfg(test)]
    text_writes: usize,
}

#[derive(Debug, Eq, PartialEq)]
pub struct MemoryStats {
    pub nodes: usize,
    pub detached_nodes: usize,
    pub proxies: usize,
    pub hydro_slots: usize,
    pub node_traces: usize,
    pub observers: usize,
    pub callbacks: usize,
    pub template_sites: usize,
    pub scheduled_jobs: usize,
    pub pending_cleanup_rows: usize,
    pub server_unmounts: usize,
}

impl Default for Hydro {
    fn default() -> Self {
        Self::new(false)
    }
}

impl Hydro {
    pub fn new(server_side: bool) -> Self {
        let mut hydro = Self {
            body: Node(0),
            reuse_elements: true,
            insert_before_diffing: false,
            ignore_is_connected: false,
            should_set_reactivity: true,
            track_native_events: true,
            global_schedule: true,
            async_updates: HashMap::new(),
            signal_schedules: HashMap::new(),
            task_order: 0,
            dom_queues: Vec::new(),
            server_side,
            root: Proxy(0),
            next_id: 1,
            next_slot: 0,
            nodes: HashMap::new(),
            #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
            web_document: None,
            proxies: HashMap::from([(Proxy(0), ProxyRecord::default())]),
            handlers: HashMap::new(),
            unmounts: HashMap::new(),
            pending_renders: HashMap::new(),
            server_unmounts: BTreeSet::new(),
            jobs: VecDeque::new(),
            background_jobs: VecDeque::new(),
            microtasks: VecDeque::new(),
            promises: HashMap::new(),
            tracker: None,
            reactive_handles: HashMap::new(),
            hydro_to_reactive: HashMap::new(),
            reactive_aliases: HashMap::new(),
            readonly_keys: HashMap::new(),
            composition: Composition::default(),
            computations: HashMap::new(),
            resources: HashMap::new(),
            keyed_classes: HashMap::new(),
            observer_maps: HashMap::from([(RENDERER_SUBSCRIBERS, BTreeMap::new())]),
            subscriptions: HashMap::new(),
            pending_rows: Vec::new(),
            pending_row_count: 0,
            cleanup_scheduled: false,
            has_render_hooks: false,
            has_cleanup_hooks: false,
            has_mount_setups: false,
            has_tracked_listeners: false,
            templates: HashMap::new(),
            compiled_templates: HashMap::new(),
            compiled_selects: None,
            view_events: None,
            next_event: 0,
            #[cfg(test)]
            diff_comparisons: 0,
            #[cfg(test)]
            text_writes: 0,
        };
        hydro.body = hydro.element("body");
        hydro
    }
    fn id(&mut self) -> usize {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    fn new_node(&mut self, kind: NodeKind) -> Node {
        let node = Node(self.id());
        self.nodes.insert(
            node,
            NodeRecord {
                #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
                web_node: self
                    .web_document
                    .as_ref()
                    .map(|document| web_dom_audit::create_node(document, &kind)),
                kind,
                parent: None,
                parsed_root_id: None,
                children: Vec::new(),
                rendered: RenderedNodes::default(),
                render_owner: Weak::new(),
                attrs: BTreeMap::new(),
                traces: None,
                bound: Vec::new(),
                events: Vec::new(),
                native_events: Vec::new(),
                two_way: Vec::new(),
                keyed_class: None,
                on_render: Vec::new(),
                on_cleanup: Vec::new(),
                mount: None,
                tree_change: None,
                attribute_change: None,
                form_value: None,
                checked: None,
                selected: None,
                prewired: false,
                is_view: false,
                hydrated: false,
                island: None,
            },
        );
        node
    }

    pub fn element(&mut self, tag: &str) -> Node {
        self.new_node(NodeKind::Element(tag.into()))
    }

    pub fn text(&mut self, text: &str) -> Node {
        self.new_node(NodeKind::Text(text.into()))
    }

    pub fn comment(&mut self, text: &str) -> Node {
        self.new_node(NodeKind::Comment(text.into()))
    }

    pub fn fragment(&mut self) -> Node {
        self.new_node(NodeKind::Fragment)
    }

    pub fn handler(
        &mut self,
        source: &str,
        captures: impl Into<Vec<Root>>,
        action: impl Fn(&mut Hydro, Call) + 'static,
    ) -> Handler {
        self.add_handler(source, captures.into(), Action::Callback(Rc::new(action)))
    }

    fn add_handler(&mut self, source: &str, captures: Vec<Root>, action: Action) -> Handler {
        let handler = Handler(self.id());
        self.handlers.insert(
            handler,
            HandlerRecord {
                source: source.into(),
                captures,
                trace_capture: None,
                state_captures: None,
                invalidator: None,
                action,
            },
        );
        handler
    }

    /// A callback that returns a value: a computed getter, or a resource source or loader.
    pub fn getter(
        &mut self,
        captures: impl Into<Vec<Root>>,
        action: impl Fn(&mut Hydro, Value, &AbortSignal) -> Value + 'static,
    ) -> Handler {
        self.add_handler("getter", captures.into(), Action::Getter(Rc::new(action)))
    }

    fn evaluate(&mut self, getter: Handler, input: Value, signal: &AbortSignal) -> Value {
        let Action::Getter(action) = &self.handlers[&getter].action else {
            panic!("expected a getter");
        };
        let action = action.clone();
        action(self, input, signal)
    }

    fn invoke(&mut self, handler: Handler, call: Call) {
        let Action::Callback(action) = &self.handlers[&handler].action else {
            panic!("expected a callback handler");
        };
        let action = action.clone();
        action(self, call);
    }

    fn catch<T>(&mut self, run: impl FnOnce(&mut Self) -> T) -> Result<T, Box<dyn Any + Send>> {
        catch_unwind(AssertUnwindSafe(|| run(self)))
    }

    fn attempt(&mut self, errors: &mut Errors, run: impl FnOnce(&mut Self)) {
        if let Err(payload) = self.catch(run) {
            errors.push(payload);
        }
    }

    /// Runs every handler even if an earlier one fails.
    fn invoke_all(&mut self, handlers: impl IntoIterator<Item = Handler>) {
        let mut errors = Vec::new();
        for handler in handlers {
            self.attempt(&mut errors, |hydro| hydro.invoke(handler, Call::Lifecycle));
        }
        report(errors);
    }

    fn schedule(&mut self, captures: Vec<Root>, run: impl FnOnce(&mut Hydro) + 'static) {
        self.schedule_with(move || captures.clone(), run);
    }

    fn schedule_with(
        &mut self,
        captures: impl Fn() -> Vec<Root> + 'static,
        run: impl FnOnce(&mut Hydro) + 'static,
    ) {
        self.task_order += 1;
        self.jobs.push_back(Job {
            captures: Box::new(captures),
            run: Box::new(run),
        });
    }

    fn schedule_background(&mut self, run: impl FnOnce(&mut Hydro) + 'static) {
        self.task_order += 1;
        self.background_jobs.push_back(Job {
            captures: Box::new(Vec::new),
            run: Box::new(run),
        });
    }

    pub fn step(&mut self) -> bool {
        if let Some(job) = self
            .microtasks
            .pop_front()
            .or_else(|| self.jobs.pop_front())
            .or_else(|| self.background_jobs.pop_front())
        {
            (job.run)(self);
            true
        } else {
            false
        }
    }

    pub fn flush(&mut self) {
        while self.step() {}
    }

    pub fn is_alive(&self, node: Node) -> bool {
        self.nodes.contains_key(&node)
    }

    pub fn is_server_side(&self) -> bool {
        self.server_side
    }

    pub fn memory_stats(&self) -> MemoryStats {
        MemoryStats {
            nodes: self.nodes.len(),
            detached_nodes: self
                .nodes
                .keys()
                .filter(|&&node| !self.is_connected(node))
                .count(),
            proxies: self.proxies.len(),
            hydro_slots: self.proxies[&self.root].values.len(),
            node_traces: self
                .nodes
                .values()
                .filter_map(|record| record.traces.as_ref())
                .map(Vec::len)
                .sum(),
            observers: self
                .observer_maps
                .values()
                .flat_map(|map| map.values())
                .map(|bucket| bucket.borrow().len())
                .sum(),
            callbacks: self.handlers.len(),
            template_sites: self.templates.len(),
            scheduled_jobs: self.jobs.len() + self.background_jobs.len() + self.microtasks.len(),
            pending_cleanup_rows: self.pending_row_count,
            server_unmounts: self.server_unmounts.len(),
        }
    }

    fn roots(&self, external: &[Root]) -> Vec<(&'static str, Root)> {
        let mut roots = vec![
            ("hydro", Root::Proxy(self.root)),
            ("document", Root::Node(self.body)),
        ];
        roots.extend(external.iter().map(|root| ("external", *root)));
        roots.extend(
            self.server_unmounts
                .iter()
                .map(|unmount| ("serverRenderUnmounts", Root::Unmount(*unmount))),
        );
        roots.extend(
            self.jobs
                .iter()
                .chain(&self.background_jobs)
                .flat_map(|job| (job.captures)())
                .map(|root| ("scheduled task", root)),
        );
        roots.extend(
            self.pending_renders
                .values()
                .filter_map(|candidate| match candidate {
                    RenderCandidate::Node(node) => Some(Root::Node(*node)),
                    RenderCandidate::Signal(signal) => signal.root(),
                })
                .map(|root| ("scheduled task", root)),
        );
        roots.extend(
            self.pending_rows
                .iter()
                .flatten()
                .map(|node| ("pendingCleanupRows", Root::Node(*node))),
        );
        roots.extend(
            self.microtasks
                .iter()
                .flat_map(|job| (job.captures)())
                .map(|root| ("promise reaction", root)),
        );
        roots.extend(
            self.view_events
                .iter()
                .flat_map(HashMap::values)
                .map(|listener| ("viewEvents", Root::Handler(listener.handler))),
        );
        roots.push((
            "rendererSubscribers",
            Root::ObserverMap(RENDERER_SUBSCRIBERS),
        ));
        roots.extend(self.composition.roots());
        roots
    }

    fn edges(&self, root: Root) -> Vec<(&'static str, Root)> {
        let mut edges = Vec::new();
        match root {
            Root::Node(node) => {
                if let Some(record) = self.nodes.get(&node) {
                    edges.extend(
                        record
                            .parent
                            .map(|parent| ("parentNode", Root::Node(parent))),
                    );
                    edges.extend(
                        record
                            .children
                            .iter()
                            .map(|child| ("childNodes", Root::Node(*child))),
                    );
                    edges.extend(
                        record
                            .rendered
                            .borrow()
                            .nodes
                            .iter()
                            .map(|child| ("fragmentToElements", Root::Node(*child))),
                    );
                    edges.extend(
                        record
                            .rendered
                            .borrow()
                            .cleanup
                            .iter()
                            .map(|&handler| ("fragment cleanup", Root::Handler(handler))),
                    );
                    if let Some(traces) = &record.traces {
                        edges.extend(
                            traces
                                .as_slice()
                                .iter()
                                .flat_map(|trace| trace.borrow().roots())
                                .map(|root| ("allNodeChanges", root)),
                        );
                    }
                    edges.extend(
                        record
                            .bound
                            .iter()
                            .map(|owner| ("boundOwners", Root::Proxy(*owner))),
                    );
                    edges.extend(record.events.iter().map(|event| {
                        (
                            if event.active {
                                "event listener"
                            } else {
                                "elemEventFunctions"
                            },
                            Root::Handler(event.listener.handler),
                        )
                    }));
                    edges.extend(
                        record
                            .two_way
                            .iter()
                            .map(|binding| ("twoWayBindings", Root::Handler(binding.listener))),
                    );
                    edges.extend(
                        record
                            .keyed_class
                            .as_ref()
                            .map(|binding| ("keyedBinding", Root::KeyedClass(binding.class))),
                    );
                    edges.extend(
                        record
                            .island
                            .map(|dispose| ("activeIslands", Root::Unmount(dispose))),
                    );
                    for (name, handlers) in [
                        ("onRenderMap", &record.on_render),
                        ("onCleanupMap", &record.on_cleanup),
                    ] {
                        edges.extend(
                            handlers
                                .iter()
                                .map(|handler| (name, Root::Handler(*handler))),
                        );
                    }
                    for (name, handlers) in [
                        ("treeChangeHandlers", &record.tree_change),
                        ("attributeChangeHandlers", &record.attribute_change),
                    ] {
                        if let Some(handlers) = handlers {
                            edges.extend(
                                handlers
                                    .borrow()
                                    .iter()
                                    .map(|&handler| (name, Root::Handler(handler))),
                            );
                        }
                    }
                    if let Some(mount) = &record.mount {
                        for (name, handlers) in [
                            ("elementMount setups", &mount.setups),
                            ("elementMount disposers", &mount.cleanups),
                        ] {
                            edges.extend(
                                handlers
                                    .iter()
                                    .map(|&handler| (name, Root::Handler(handler))),
                            );
                        }
                    }
                }
            }
            Root::Proxy(proxy) => {
                if let Some(record) = self.proxies.get(&proxy) {
                    edges.extend(
                        record
                            .values
                            .values()
                            .filter_map(Value::root)
                            .map(|root| ("property", root)),
                    );
                    edges.extend(
                        record
                            .traces
                            .iter()
                            .flat_map(|group| group.roots())
                            .map(|root| ("reactivityMap", root)),
                    );
                    edges.extend(
                        record
                            .bound
                            .iter()
                            .map(|node| ("bindMap", Root::Node(*node))),
                    );
                    edges.extend(
                        record
                            .observers
                            .map(|map| ("sharedHandlers", Root::ObserverMap(map))),
                    );
                }
            }
            Root::Handler(handler) => {
                if let Some(record) = self.handlers.get(&handler) {
                    edges.extend(
                        record
                            .captures
                            .iter()
                            .map(|root| ("callback capture", *root)),
                    );
                    if let Some(trace) = &record.trace_capture {
                        edges.extend(trace.borrow().roots().map(|root| ("callback trace", root)));
                    }
                    if let Some(captures) = &record.state_captures {
                        edges.extend(captures().into_iter().map(|root| ("callback state", root)));
                    }
                }
            }
            Root::Unmount(handle) => match self.unmounts.get(&handle) {
                Some(UnmountRecord::Targets(nodes)) => {
                    edges.extend(
                        nodes
                            .borrow()
                            .cleanup
                            .iter()
                            .map(|&handler| ("fragment cleanup", Root::Handler(handler))),
                    );
                    edges.extend(
                        nodes
                            .borrow()
                            .nodes
                            .iter()
                            .map(|&node| ("unmount closure", Root::Node(node))),
                    );
                }
                Some(UnmountRecord::Hydrated { container, roots }) => {
                    let roots = roots.borrow();
                    edges.extend(
                        std::iter::once(container)
                            .chain(&roots.nodes)
                            .map(|&node| ("hydration disposer", Root::Node(node))),
                    );
                    edges.extend(
                        roots
                            .cleanup
                            .iter()
                            .map(|&handler| ("hydration cleanup", Root::Handler(handler))),
                    );
                }
                Some(UnmountRecord::Committed(handle)) => {
                    edges.push(("scheduled unmount", Root::Unmount(*handle)));
                }
                Some(UnmountRecord::Pending) | None => {}
            },
            Root::Template(site) => {
                if let Some(record) = self.templates.get(&site) {
                    edges.extend(
                        record
                            .prototype()
                            .map(|prototype| ("htmlCache", Root::Node(prototype))),
                    );
                }
            }
            Root::Promise(promise) => {
                if let Some(record) = self.promises.get(&promise) {
                    edges.extend(record.edges());
                }
            }
            Root::Reactive(signal) => {
                if let Some(record) = self.reactive_handles.get(&signal) {
                    edges.push(("reactive setter", Root::Reactive(record.base)));
                    edges.extend(
                        record
                            .cached
                            .as_ref()
                            .map(|(_, cached)| ("chainKeys cache", Root::Reactive(*cached))),
                    );
                    edges.extend(record.owner.map(|owner| ("derived signal", owner)));
                    if let Some((subscription, _)) = record.disposer {
                        edges.push(("ternaryDisposers", Root::Subscription(subscription)));
                    }
                }
            }
            Root::ObserverMap(map) => {
                if let Some(map) = self.observer_maps.get(&map) {
                    edges.extend(map.values().flat_map(|bucket| {
                        bucket
                            .borrow()
                            .iter()
                            .map(|(_, handler)| ("observe", Root::Handler(*handler)))
                            .collect::<Vec<_>>()
                    }));
                }
            }
            Root::Subscription(subscription) => {
                if let Some(stop) = self.subscriptions.get(&subscription) {
                    match stop {
                        reactive::Stop::Observer {
                            map,
                            bucket,
                            handler,
                            ..
                        } => {
                            edges.push(("observer stop map", Root::ObserverMap(*map)));
                            edges.push(("observer stop callback", Root::Handler(*handler)));
                            edges.extend(bucket.borrow().iter().map(|&(_, handler)| {
                                ("observer stop set", Root::Handler(handler))
                            }));
                        }
                        reactive::Stop::Dom {
                            node,
                            handlers,
                            handler,
                        } => {
                            edges.push(("DOM stop key", Root::Node(*node)));
                            edges.push(("DOM stop callback", Root::Handler(*handler)));
                            edges.extend(
                                handlers
                                    .borrow()
                                    .iter()
                                    .map(|&handler| ("DOM stop set", Root::Handler(handler))),
                            );
                        }
                        reactive::Stop::Effect(stops) => {
                            edges.extend(
                                stops
                                    .iter()
                                    .map(|stop| ("watchEffect stop", Root::Subscription(*stop))),
                            );
                        }
                    }
                }
            }
            Root::Computation(id) => {
                edges.extend(self.computations.get(&id).iter().flat_map(|it| it.edges()));
            }
            Root::Resource(id) => {
                edges.extend(self.resources.get(&id).iter().flat_map(|it| it.edges()));
            }
            Root::KeyedClass(id) => {
                edges.extend(self.keyed_classes.get(&id).iter().flat_map(|it| it.edges()));
            }
            Root::CompiledTemplate(id) => {
                edges.extend(
                    self.compiled_templates
                        .get(&id)
                        .iter()
                        .flat_map(|it| it.edges()),
                );
            }
        }
        if let Some(source) = self.hydro_to_reactive.get(&root).and_then(Reactive::root) {
            edges.push(("hydroToReactive", source));
        }
        edges.extend(
            self.reactive_aliases
                .get(&root)
                .into_iter()
                .flatten()
                .filter_map(|(_, signal)| signal.root())
                .map(|source| ("reactiveAliases", source)),
        );
        edges
    }

    fn reachable(&self, external: &[Root]) -> HashMap<Root, (&'static str, Option<Root>)> {
        let mut reached = HashMap::new();
        let mut queue: VecDeque<_> = self
            .roots(external)
            .into_iter()
            .map(|(label, root)| (label, root, None))
            .collect();
        loop {
            while let Some((label, root, from)) = queue.pop_front() {
                if let std::collections::hash_map::Entry::Vacant(slot) = reached.entry(root) {
                    slot.insert((label, from));
                    queue.extend(
                        self.edges(root)
                            .into_iter()
                            .map(|(label, next)| (label, next, Some(root))),
                    );
                }
            }
            for (&proxy, record) in &self.proxies {
                if reached.contains_key(&Root::Proxy(proxy)) {
                    for (&function, &bound) in &record.bound_functions {
                        if reached.contains_key(&Root::Handler(function))
                            && !reached.contains_key(&Root::Handler(bound))
                        {
                            queue.push_back((
                                "proxyBoundFunctions",
                                Root::Handler(bound),
                                Some(Root::Proxy(proxy)),
                            ));
                        }
                    }
                }
            }
            if queue.is_empty() {
                break;
            }
        }
        reached
    }

    /// Mark once for a batch of weak probes, without making the probes roots.
    pub fn count_reachable(&self, probes: &[Root], external: &[Root]) -> usize {
        let reached = self.reachable(external);
        probes
            .iter()
            .filter(|probe| reached.contains_key(probe))
            .count()
    }

    pub fn retainer_path(
        &self,
        target: Root,
        external: &[Root],
    ) -> Option<Vec<(&'static str, Root)>> {
        let reached = self.reachable(external);
        let mut current = target;
        let mut path = Vec::new();
        loop {
            let &(label, from) = reached.get(&current)?;
            path.push((label, current));
            if let Some(previous) = from {
                current = previous;
            } else {
                path.reverse();
                return Some(path);
            }
        }
    }

    /// Collect at a workload boundary. Pass live caller handles, not weak probes.
    pub fn collect(&mut self, external: &[Root]) {
        let reached = self.reachable(external);
        self.nodes
            .retain(|node, _| reached.contains_key(&Root::Node(*node)));
        self.proxies
            .retain(|proxy, _| reached.contains_key(&Root::Proxy(*proxy)));
        self.async_updates
            .retain(|proxy, _| self.proxies.contains_key(proxy));
        for record in self.proxies.values_mut() {
            record
                .bound_functions
                .retain(|function, _| reached.contains_key(&Root::Handler(*function)));
        }
        self.handlers
            .retain(|handler, _| reached.contains_key(&Root::Handler(*handler)));
        self.reactive_handles
            .retain(|signal, _| reached.contains_key(&Root::Reactive(*signal)));
        self.hydro_to_reactive
            .retain(|root, _| reached.contains_key(root));
        self.reactive_aliases
            .retain(|root, _| reached.contains_key(root));
        self.computations
            .retain(|id, _| reached.contains_key(&Root::Computation(*id)));
        self.resources
            .retain(|id, _| reached.contains_key(&Root::Resource(*id)));
        self.keyed_classes
            .retain(|id, _| reached.contains_key(&Root::KeyedClass(*id)));
        self.compiled_templates
            .retain(|id, _| reached.contains_key(&Root::CompiledTemplate(*id)));
        self.observer_maps
            .retain(|map, _| reached.contains_key(&Root::ObserverMap(*map)));
        self.subscriptions
            .retain(|subscription, _| reached.contains_key(&Root::Subscription(*subscription)));
        self.unmounts
            .retain(|handle, _| reached.contains_key(&Root::Unmount(*handle)));
        self.templates
            .retain(|site, _| reached.contains_key(&Root::Template(*site)));
        self.promises
            .retain(|promise, _| reached.contains_key(&Root::Promise(*promise)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deferred_lifecycle_queues_direct_text_before_nested_elements() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(true);
        let root = hydro.element("p");
        let leading = hydro.text("leading");
        let nested = hydro.element("b");
        let nested_text = hydro.text("nested");
        let trailing = hydro.text("trailing");
        hydro.append(nested, nested_text);
        hydro.append(root, leading);
        hydro.append(root, nested);
        hydro.append(root, trailing);

        let calls = Rc::new(std::cell::RefCell::new(Vec::new()));
        let order = [
            (root, "root"),
            (leading, "leading"),
            (trailing, "trailing"),
            (nested, "nested"),
            (nested_text, "nested text"),
        ];
        for cleanup in [false, true] {
            for (node, name) in order {
                let calls = calls.clone();
                let handler = hydro.handler(name, [], move |_, _| {
                    calls.borrow_mut().push((cleanup, name));
                });
                if cleanup {
                    hydro.on_cleanup(node, handler);
                } else {
                    hydro.on_render(node, handler);
                }
            }
        }

        let unmount = hydro.render_now(root, None);
        hydro.unmount(unmount);
        assert!(calls.borrow().is_empty());
        hydro.flush();
        // Unmount purges each node right after its hook, in document order.
        let cleanup = ["root", "leading", "nested", "nested text", "trailing"];
        let expected = order
            .map(|(_, name)| (false, name))
            .into_iter()
            .chain(cleanup.map(|name| (true, name)))
            .collect::<Vec<_>>();
        assert_eq!(*calls.borrow(), expected);
    }

    #[test]
    fn synchronous_lifecycle_snapshots_elements_after_direct_text_hooks() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let root = hydro.element("p");
        let nested = hydro.element("b");
        let added = hydro.element("em");
        let trailing = hydro.text("trailing");
        hydro.append(root, nested);
        hydro.append(root, trailing);
        let calls = Rc::new(std::cell::RefCell::new(Vec::new()));
        for (node, label) in [(root, "root"), (nested, "nested"), (added, "added")] {
            let calls = calls.clone();
            let handler = hydro.handler(label, [], move |_, _| calls.borrow_mut().push(label));
            hydro.on_render(node, handler);
        }
        let hook = hydro.handler(
            "append after text",
            [Root::Node(root), Root::Node(added)],
            {
                let calls = calls.clone();
                move |hydro, _| {
                    calls.borrow_mut().push("text");
                    hydro.append(root, added);
                }
            },
        );
        hydro.on_render(trailing, hook);
        hydro.render(root, None);
        assert_eq!(*calls.borrow(), ["root", "text", "nested", "added"]);
    }

    #[test]
    fn unmount_releases_root_and_nested_bindings_in_a_detached_subtree() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("tracked");
        let clicks = Rc::new(std::cell::Cell::new(0));
        let counted = clicks.clone();
        let click = hydro.handler("nested click", [], move |_, _| {
            counted.set(counted.get() + 1);
        });
        let site = hydro.template(&[
            "<section title=\"",
            "\">",
            "<div><button title=\"",
            "\" onclick=\"",
            "\">",
            "</button></div>",
            "</section>",
        ]);
        let value = Slot::from(&signal);
        let root = hydro.html(
            site,
            &[
                value.clone(),
                value.clone(),
                value.clone(),
                click.into(),
                value.clone(),
                value,
            ],
        );
        let [leading, wrapper, trailing] = hydro.children(root) else {
            panic!("expected text before and after the nested element");
        };
        let button = hydro.children(*wrapper)[0];
        let traced = [root, *leading, button, hydro.children(button)[0], *trailing];
        let unmount = hydro.render(root, None);
        assert!(traced.iter().all(|node| hydro.nodes[node].traces.is_some()));
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(clicks.get(), 1);

        hydro.unmount(unmount);
        assert!(!hydro.is_connected(root));
        assert!(traced.iter().all(|node| hydro.nodes[node].traces.is_none()));
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(clicks.get(), 1);
        let roots = [Root::Template(site), signal.root().unwrap()];
        hydro.collect(&roots);
        assert!(traced.iter().all(|&node| !hydro.is_alive(node)));
        assert_eq!(hydro.get_value(&signal), Value::from("tracked"));
    }

    #[test]
    fn unmount_tracks_reactive_root_replacements() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let slot = hydro.reactive("initial");
        let root = hydro.bound_text(&slot);
        let handle = hydro.render(root, None);
        let next = hydro.element("strong");
        hydro.set(&slot, next);
        hydro.set(&slot, "updated");
        let text = hydro.children(hydro.body)[0];
        assert_eq!(hydro.text_content(text), "updated");
        hydro.collect(&[Root::Unmount(handle)]);
        assert!(!hydro.is_alive(root) && !hydro.is_alive(next));
        let fragment = hydro.fragment();
        let label = hydro.reactive("label");
        let child = hydro.bound_text(&label);
        let sibling = hydro.element("br");
        hydro.append(fragment, child);
        hydro.append(fragment, sibling);
        hydro.set(&slot, fragment);
        assert_eq!(hydro.children(hydro.body), &[child, sibling]);
        hydro.detach(child);
        hydro.unmount(handle);
        assert!(hydro.children(hydro.body).is_empty());
        assert!(hydro.nodes[&child].traces.is_none());
        hydro.collect(&[Root::Unmount(handle)]);
        assert!(!hydro.is_alive(text) && !hydro.is_alive(child) && !hydro.is_alive(sibling));
    }

    #[test]
    fn retained_fragment_tracks_changes_without_an_unmount_handle() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let slot = hydro.reactive("start");
        let text = hydro.bound_text(&slot);
        let fragment = hydro.fragment();
        hydro.append(fragment, text);
        hydro.render(fragment, None);
        hydro.collect(&[Root::Node(fragment), slot.root().unwrap()]);
        let next = hydro.element("strong");
        hydro.set(&slot, next);
        let last = hydro.text("final");
        hydro.render(last, Some(fragment));
        assert_eq!(hydro.children(hydro.body), &[last]);
    }

    #[test]
    fn cleanup_can_replace_a_later_root_with_a_fragment() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let slot = hydro.reactive("start");
        let text = hydro.bound_text(&slot);
        let root = hydro.fragment();
        let first = hydro.element("i");
        hydro.append(root, first);
        hydro.append(root, text);
        let replacement = hydro.fragment();
        for _ in 0..2 {
            let child = hydro.element("b");
            hydro.append(replacement, child);
        }
        let cleanup = hydro.handler(
            "replace",
            [slot.root().unwrap(), Root::Node(replacement)],
            move |hydro, _| {
                hydro.set(&slot, replacement);
            },
        );
        hydro.on_cleanup(first, cleanup);
        let handle = hydro.render(root, None);
        hydro.unmount(handle);
        assert!(hydro.children(replacement).is_empty());
        assert!(hydro.children(hydro.body).is_empty());
    }

    #[test]
    fn old_root_cleanup_can_unmount_the_replacement() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let slot = hydro.reactive("start");
        let root = hydro.bound_text(&slot);
        let handle = hydro.render(root, None);
        let stop = hydro.handler("stop", [Root::Unmount(handle)], move |hydro, _| {
            hydro.unmount(handle);
        });
        hydro.on_cleanup(root, stop);
        let next = hydro.element("strong");
        hydro.set(&slot, next);
        assert!(!hydro.is_connected(next));
        assert!(hydro.nodes[&next].traces.is_none());
        hydro.append(hydro.body, next);
        hydro.set(&slot, "late");
        assert_eq!(hydro.children(hydro.body), &[next]);
    }

    #[test]
    fn unmount_cleans_up_a_mounted_fragment_after_native_removal() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("tracked");
        let clicks = Rc::new(std::cell::Cell::new(0));
        let counted = clicks.clone();
        let click = hydro.handler("click", [], move |_, _| counted.set(counted.get() + 1));
        let cleanups = Rc::new(std::cell::Cell::new(0));
        let counted = cleanups.clone();
        let cleanup = hydro.handler("cleanup", [], move |_, _| counted.set(counted.get() + 1));
        let site = hydro.template(&["<button onclick=", ">", "</button>"]);
        let button = hydro.html(site, &[click.into(), (&signal).into()]);
        let button_text = hydro.children(button)[0];
        let text = hydro.bound_text(&signal);
        let fragment = hydro.fragment();
        hydro.append(fragment, text);
        hydro.append(fragment, button);
        hydro.on_cleanup(text, cleanup);
        hydro.on_cleanup(button, cleanup);
        let unmount = hydro.render(fragment, None);
        let unmount_button = hydro.render(button, Some(button));
        let reentrant = hydro.handler(
            "unmount button",
            [Root::Unmount(unmount_button)],
            move |hydro, _| hydro.unmount(unmount_button),
        );
        hydro.on_cleanup(button, reentrant);
        assert!(hydro.is_connected(text) && hydro.is_connected(button));

        hydro.detach(text);
        hydro.detach(button);
        hydro.emit(button, "click", Value::Undefined, false);
        let traced = [text, button_text];
        assert!(traced.iter().all(|node| hydro.nodes[node].traces.is_some()));
        assert_eq!(cleanups.get(), 0);

        hydro.unmount(unmount);
        hydro.unmount(unmount);
        hydro.emit(button, "click", Value::Undefined, false);
        assert!(traced.iter().all(|node| hydro.nodes[node].traces.is_none()));
        assert_eq!(cleanups.get(), 2);
        assert_eq!(clicks.get(), 1);
        hydro.collect(&[Root::Unmount(unmount), signal.root().unwrap()]);
        assert!(traced.iter().all(|&node| !hydro.is_alive(node)));
        assert_eq!(hydro.get_value(&signal), Value::from("tracked"));
    }

    #[test]
    fn unmount_does_not_clean_up_a_render_that_never_connected() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("tracked");
        let text = hydro.bound_text(&signal);
        let target = hydro.element("p");
        let cleanups = Rc::new(std::cell::Cell::new(0));
        let counted = cleanups.clone();
        let cleanup = hydro.handler("cleanup", [], move |_, _| counted.set(counted.get() + 1));
        hydro.on_cleanup(text, cleanup);

        let unmount = hydro.render(text, Some(target));
        hydro.unmount(unmount);
        assert!(!hydro.is_connected(text));
        assert!(hydro.nodes[&text].traces.is_some());
        assert_eq!(cleanups.get(), 0);

        let unmount = hydro.render(text, None);
        hydro.unmount(unmount);
        assert!(hydro.nodes[&text].traces.is_none());
        assert_eq!(cleanups.get(), 1);
    }

    #[test]
    fn text_replacement_releases_the_binding_without_unset() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("held by the forward index");
        let old_text = hydro.bound_text(&signal);
        hydro.render(old_text, None);

        let replacement = hydro.element("p");
        hydro.render(replacement, Some(old_text));
        hydro.collect(&[]);
        assert!(!hydro.is_alive(old_text));
        assert!(hydro.is_alive(replacement));
    }

    #[test]
    fn fragment_replacement_cleans_every_root_and_unmounts_reused_children() {
        for insert in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            hydro.insert_before_diffing = insert;
            let value = hydro.reactive("same");
            let child = hydro.element("i");
            let previous = hydro.h("div", &[], &[child.into()]);
            let old = hydro.render(previous, None);
            let incoming = hydro.element("i");
            let fragment = hydro.h_fragment(&[incoming.into(), (&value).into()]);
            let count = Rc::new(Cell::new(0));
            let cleanup = hydro.handler("cleanup", [], {
                let count = count.clone();
                move |_, _| count.set(count.get() + 1)
            });
            hydro.on_cleanup(fragment, cleanup);
            hydro.on_cleanup(hydro.children(fragment)[1], cleanup);
            let first = hydro.render(fragment, Some(previous));
            assert!(hydro.is_connected(child));
            let next = hydro.h_fragment(&["a".into(), "b".into(), "c".into()]);
            hydro.on_cleanup(next, cleanup);
            let stop = hydro.render(next, Some(fragment));
            hydro.unmount(first);
            hydro.unmount(old);
            assert_eq!(hydro.text_content(hydro.body), "abc");
            assert_eq!(count.get(), 2);
            hydro.unmount(stop);
            assert_eq!(count.get(), 3);
            assert!(hydro.children(hydro.body).is_empty());
        }
    }

    #[test]
    fn equal_text_with_a_different_source_is_not_reused() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let first = hydro.reactive("same");
        let second = hydro.reactive("same");
        let old = hydro.h("p", &[], &[(&first).into()]);
        hydro.render(old, None);
        let next = hydro.h("p", &[], &[(&second).into()]);
        hydro.render(next, Some(old));
        hydro.set(&first, "stale");
        hydro.set(&second, "current");
        assert_eq!(hydro.text_content(hydro.body), "current");
    }

    #[test]
    fn removing_a_field_clears_the_text_without_dropping_its_binding() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let item = hydro.object([("text", "old".into())]);
        let signal = hydro.reactive(item);
        let text = hydro.bound_text(&signal.at("text"));
        hydro.render(text, None);
        hydro.set_object(&signal, [("other", 1.into())]);
        assert_eq!(hydro.text_content(text), "");
        hydro.set(&signal.at("text"), "new");
        assert_eq!(hydro.text_content(text), "new");
    }

    #[test]
    fn removing_a_bound_object_continues_after_a_cleanup_failure() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let object = hydro.object([("name", "item".into())]);
        let signal = hydro.reactive(object);
        let first = hydro.element("p");
        let last = hydro.element("p");
        let cleanup = hydro.handler("fail", [], |_, _| panic!("cleanup"));
        hydro.on_cleanup(first, cleanup);
        for node in [first, last] {
            hydro.bind(node, object);
            hydro.render(node, None);
        }
        assert!(hydro.catch(|hydro| hydro.unset(&signal)).is_err());
        assert!(hydro.children(hydro.body).is_empty());
        assert_eq!(hydro.get_value(&signal), Value::Undefined);
    }

    #[test]
    fn a_throwing_final_observer_cannot_prevent_disposal() {
        let mut hydro = Hydro::default();
        let source = hydro.reactive(true);
        let fail = hydro.handler("fail", [], |_, _| panic!("final notification"));
        hydro.observe(&source, fail);
        let derived = hydro.ternary(&source, "yes", "no");
        assert!(hydro.catch(|hydro| hydro.unset(&source)).is_err());
        assert_eq!(hydro.get_value(&source), Value::Undefined);
        assert_eq!(hydro.get_value(&derived), Value::Undefined);
        assert_eq!(hydro.memory_stats().observers, 0);
    }

    #[test]
    fn replacing_a_consumed_fragment_releases_its_discarded_sibling() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("live");
        let text = hydro.bound_text(&signal);
        let discarded = hydro.element("p");
        hydro.append(discarded, text);
        let first = hydro.element("aside");
        let fragment = hydro.fragment();
        hydro.append(fragment, first);
        hydro.append(fragment, discarded);
        hydro.render(fragment, None);
        assert!(hydro.children(fragment).is_empty());

        let replacement = hydro.element("article");
        hydro.render(replacement, Some(fragment));
        assert!(!hydro.is_connected(discarded));
        hydro.collect(&[]);
        assert!(!hydro.is_alive(text));
        assert!(hydro.is_connected(replacement));
        assert_eq!(hydro.get_value(&signal), Value::from("live"));
    }

    #[test]
    fn replacing_a_reactive_node_rekeys_before_purging_its_subtree() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let label = hydro.reactive("tracked");
        let mut previous = hydro.h("section", &[], &[(&label).into()]);
        let slot = hydro.reactive(previous);
        let main = hydro.h("main", &[], &[(&slot).into()]);
        hydro.render(main, None);

        for _ in 0..3 {
            let old_text = hydro.children(previous)[0];
            let next = hydro.h("section", &[], &[(&label).into()]);
            hydro.set(&slot, next);
            assert_eq!(hydro.elements(main), [main, next]);
            hydro.collect(&[]);
            assert!(!hydro.is_alive(previous));
            assert!(!hydro.is_alive(old_text));
            previous = next;
        }
    }

    #[test]
    fn shared_text_is_written_per_binding_after_distinct_slots_merge() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let slot = hydro.reactive("initial");
        let site = hydro.template(&["<div><i>", "</i><u>", "</u></div>"]);
        let root = hydro.html(site, &[(&slot).into(), (&slot).into()]);
        let unmount = hydro.render(root, None);
        let node = hydro.element("b");
        hydro.set(&slot, node);
        hydro.set(&slot, "before");
        let before = hydro.text_writes;
        hydro.set(&slot, "after");
        assert_eq!(hydro.text_content(root), "after");
        assert_eq!(hydro.text_writes - before, 2);
        assert_eq!(hydro.memory_stats().node_traces, 2);
        hydro.unmount(unmount);
        assert_eq!(hydro.memory_stats().node_traces, 0);
    }

    #[test]
    fn native_detach_without_purge_exposes_the_retainer_path() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("live");
        let text = hydro.bound_text(&signal);
        hydro.append(hydro.body, text);
        hydro.detach(text);

        assert_eq!(
            hydro.retainer_path(Root::Node(text), &[]).unwrap(),
            [
                ("hydro", Root::Proxy(hydro.root)),
                ("reactivityMap", Root::Node(text)),
            ]
        );
        hydro.collect(&[]);
        assert!(hydro.is_alive(text));
        hydro.unset(&signal);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(text));
    }

    #[test]
    fn global_schedule_resets_overrides_even_for_temporarily_detached_objects() {
        let mut hydro = Hydro::default();
        let owner = hydro.object([("count", 1.into())]);
        let state = hydro.reactive(owner);
        let count = state.at("count");
        hydro.set_async_update(&count, true);
        hydro.unset(&state);
        hydro.set_global_schedule(false);
        hydro.set(&state, owner);
        let text = hydro.bound_text(&count);
        let unmount = hydro.render(text, None);
        hydro.set(&count, 2);
        assert_eq!(hydro.text_content(text), "2");
        hydro.set_async_update(&count, true);
        hydro.set(&count, 3);
        assert_eq!(hydro.text_content(text), "2");
        hydro.flush();
        assert_eq!(hydro.text_content(text), "3");
        hydro.unmount(unmount);
        hydro.unset(&state);
        hydro.collect(&[]);
        assert!(hydro.async_updates.is_empty());
    }

    #[test]
    fn scheduled_text_writes_are_isolated_and_can_be_superseded() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let count = hydro.reactive(0);
        let other = hydro.reactive(0);
        let text = hydro.bound_text(&count);
        let sibling = hydro.bound_text(&other);
        hydro.render_now(text, None);
        hydro.render_now(sibling, None);
        hydro.set_async_update(&count, true);
        hydro.set(&count, 1);
        hydro.set(&other, 1);
        assert_eq!(hydro.text_content(text), "0");
        assert_eq!(hydro.text_content(sibling), "1");
        hydro.set_async_update(&count, false);
        hydro.set(&count, 2);
        hydro.flush();
        assert_eq!(hydro.text_content(text), "2");
        hydro.set_async_update(&count, true);
        let before = hydro.text_writes;
        for value in 3..=102 {
            hydro.set(&count, value);
        }
        hydro.flush();
        assert_eq!(hydro.text_writes - before, 1);
        assert_eq!(hydro.text_content(text), "102");
        hydro.set(&count, "last");
        hydro.unset(&count);
        assert!(hydro.signal_schedules.is_empty());
        hydro.flush();
        assert_eq!(hydro.text_content(text), "last");
        assert!(hydro.dom_queues.is_empty());
    }

    #[test]
    fn scheduled_writes_skip_disposed_bindings_on_reused_nodes() {
        let mut hydro = Hydro::default();
        for shared in [false, true] {
            let signal = hydro.reactive("before");
            let text = hydro.bound_text(&signal);
            let mounted = hydro.render_now(text, None);
            let sibling = shared.then(|| hydro.bound_text(&signal));
            if let Some(node) = sibling {
                hydro.render_now(node, None);
            }
            hydro.set(&signal, "after");
            if shared {
                hydro.unset(&signal);
            }
            hydro.unmount(mounted);
            hydro.append(hydro.body, text);
            hydro.flush();
            assert_eq!(hydro.text_content(text), "before");
            if let Some(node) = sibling {
                assert_eq!(hydro.text_content(node), "after");
            }
        }
    }

    #[test]
    fn scheduled_update_keeps_its_old_entry_until_the_job_runs() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("before");
        let text = hydro.bound_text(&signal);
        let mounted = hydro.render_now(text, None);
        hydro.set(&signal, "after");
        assert_eq!(hydro.text_content(text), "before");
        hydro.unmount(mounted);
        assert_eq!(
            hydro.retainer_path(Root::Node(text), &[]).unwrap()[0].0,
            "scheduled task"
        );
        hydro.collect(&[]);
        assert!(hydro.is_alive(text));
        hydro.flush();
        hydro.collect(&[]);
        assert!(!hydro.is_alive(text));
        assert_eq!(hydro.get_value(&signal), Value::from("after"));
    }

    #[test]
    fn observers_and_derived_values_release_captured_state() {
        let mut hydro = Hydro::default();
        let condition = hydro.reactive(false);
        let payload = hydro.object([("large", Value::from("data"))]);
        let derived = hydro.ternary(&condition, payload, false);
        assert!(hydro.retainer_path(Root::Proxy(payload), &[]).is_some());
        hydro.set(&condition, true);
        assert_eq!(hydro.get_value(&derived), Value::Object(payload));
        hydro.unset(&derived);
        hydro.collect(&[]);
        assert!(hydro.retainer_path(Root::Proxy(payload), &[]).is_none());
        assert_eq!(hydro.get_value(&condition), Value::Bool(true));
    }

    #[test]
    fn weak_indexes_do_not_root_an_unreachable_cycle() {
        let mut hydro = Hydro::default();
        let node = hydro.element("p");
        let proxy = hydro.object([("node", node.into())]);
        hydro.bind(node, proxy);
        hydro.collect(&[Root::Node(node)]);
        assert_eq!(hydro.memory_stats().proxies, 2);
        hydro.collect(&[]);
        assert_eq!(hydro.memory_stats().proxies, 1);
        assert!(!hydro.is_alive(node));
    }

    #[test]
    fn mount_setup_runs_on_commit_and_its_disposer_releases_captures() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(true);
        let element = hydro.element("article");
        let calls = Rc::new(std::cell::Cell::new(0));
        let payload = Rc::new(std::cell::Cell::new(None));
        let setup = hydro.mount_setup([], {
            let calls = calls.clone();
            let payload = payload.clone();
            move |hydro, node| {
                assert!(hydro.is_connected(node));
                assert_eq!(calls.replace(1), 0);
                let capture = hydro.object([("resource", true.into())]);
                payload.set(Some(capture));
                let disposed = calls.clone();
                Some(
                    hydro.handler("dispose mount", [Root::Proxy(capture)], move |_, _| {
                        assert_eq!(disposed.replace(2), 1);
                    }),
                )
            }
        });
        hydro.on_mount(element, setup);
        let unmount = hydro.render(element, None);
        assert_eq!(calls.get(), 0);
        hydro.collect(&[Root::Unmount(unmount)]);
        hydro.flush();
        let capture = payload.get().unwrap();
        let equal = hydro.element("article");
        hydro.on_mount(equal, setup);
        assert_eq!(hydro.render_now(equal, Some(element)), Unmount(0));
        assert_eq!(calls.get(), 1);
        hydro.collect(&[Root::Unmount(unmount)]);
        assert!(!hydro.is_alive(equal));
        assert!(hydro.proxies.contains_key(&capture));

        hydro.detach(element);
        hydro.unmount(unmount);
        hydro.unmount(unmount);
        assert_eq!(calls.get(), 2);
        hydro.collect(&[Root::Node(element), Root::Unmount(unmount)]);
        assert!(!hydro.proxies.contains_key(&capture));
    }

    #[test]
    fn mount_setup_does_not_run_on_cancel_or_on_the_server() {
        for server_side in [false, true] {
            let mut hydro = Hydro::new(server_side);
            hydro.set_global_schedule(!server_side);
            let element = hydro.element("article");
            let payload = hydro.object([("resource", true.into())]);
            let setup = hydro.mount_setup([Root::Proxy(payload)], |_, _| {
                panic!("a cancelled or server-side mount must not start setup")
            });
            hydro.on_mount(element, setup);
            let unmount = hydro.render(element, None);
            hydro.unmount(unmount);
            hydro.flush();
            hydro.collect(&[Root::Node(element), Root::Unmount(unmount)]);
            assert!(!hydro.is_connected(element));
            assert!(!hydro.proxies.contains_key(&payload));
        }
    }

    #[test]
    fn an_unmount_handle_roots_its_node_only_until_invoked() {
        let mut hydro = Hydro::default();
        let node = hydro.element("p");
        let handle = hydro.render_now(node, None);
        let roots = [Root::Unmount(handle)];
        hydro.detach(node);
        hydro.collect(&roots);
        assert_eq!(
            hydro.retainer_path(Root::Node(node), &roots).unwrap()[1].0,
            "unmount closure"
        );
        hydro.unmount(handle);
        hydro.collect(&roots);
        assert!(!hydro.is_alive(node));
    }

    #[test]
    fn synchronous_writes_keep_pending_render_bindings() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("before");
        let root = hydro.fragment();
        let text = hydro.bound_text(&signal);
        hydro.append(root, text);
        let detached = hydro.bound_text(&signal);
        let candidate = hydro.reactive(root);
        let handle = hydro.render_reactive(&candidate, None);
        hydro.set(&signal, "queued");
        hydro.set_async_update(&signal, false);
        hydro.set(&signal, "pending");
        assert!(!hydro.is_connected(text));
        assert_eq!(hydro.text_content(text), "pending");
        assert!(hydro.nodes[&detached].traces.is_none());
        hydro.flush();
        assert!(hydro.is_connected(text));
        assert_eq!(hydro.text_content(text), "pending");
        hydro.set(&signal, "mounted");
        assert_eq!(hydro.text_content(text), "mounted");
        hydro.unmount(handle);
        assert!(hydro.nodes[&text].traces.is_none());
    }

    #[test]
    fn scheduled_text_root_can_become_a_fragment_before_mount() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("before");
        hydro.set_async_update(&signal, false);
        let slot = hydro.bound_text(&signal);
        let handle = hydro.render(slot, None);
        let fragment = hydro.fragment();
        let first = hydro.text("first");
        let last = hydro.text("last");
        hydro.append(fragment, first);
        hydro.append(fragment, last);
        hydro.set(&signal, fragment);
        hydro.collect(&[]);
        hydro.flush();
        assert_eq!(hydro.children(hydro.body), &[first, last]);
        hydro.unmount(handle);
        assert!(hydro.children(hydro.body).is_empty());
    }

    #[test]
    fn scheduled_render_cancellation_purges_without_mounting() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(true);
        let signal = hydro.reactive("tracked");
        let site = hydro.template(&["<p>", "</p><aside></aside>"]);
        let candidate = hydro.html(site, &[(&signal).into()]);
        let root = hydro.children(candidate)[0];
        let never = hydro.handler("on render", [], |_, _| panic!("cancelled render mounted"));
        hydro.on_render(root, never);
        let cleanups = Rc::new(std::cell::Cell::new(0));
        let cleanup = hydro.handler("on cleanup", [], {
            let cleanups = cleanups.clone();
            move |_, _| cleanups.set(cleanups.get() + 1)
        });
        hydro.on_cleanup(root, cleanup);

        let handle = hydro.render(candidate, None);
        hydro.unmount(handle);
        hydro.collect(&[Root::Template(site)]);
        assert!(hydro.is_alive(root));
        hydro.flush();
        assert_eq!(cleanups.get(), 1);
        assert!(hydro.children(hydro.body).is_empty());
        hydro.collect(&[Root::Template(site), Root::Unmount(handle)]);
        assert!(!hydro.is_alive(root));

        let next = hydro.html(site, &[(&signal).into()]);
        let next_root = hydro.children(next)[0];
        hydro.render(next, None);
        hydro.collect(&[Root::Template(site)]);
        hydro.flush();
        assert!(hydro.is_connected(next_root));
    }

    #[test]
    fn scheduled_fragment_unmounts_and_server_disposal_have_separate_roots() {
        let mut hydro = Hydro::new(true);
        let fragment = hydro.fragment();
        let text = hydro.text("server");
        hydro.append(fragment, text);
        let handle = hydro.render(fragment, None);
        let signal = hydro.reactive("tracked");
        let late_text = hydro.bound_text(&signal);
        hydro.append(fragment, late_text);
        let roots = [Root::Unmount(handle), signal.root().unwrap()];
        hydro.collect(&roots);
        assert!(!hydro.is_connected(text));
        hydro.flush();
        assert!(hydro.is_connected(text) && hydro.is_connected(late_text));
        hydro.detach(text);
        hydro.detach(late_text);
        assert_eq!(
            hydro.retainer_path(Root::Node(text), &[]).unwrap()[0].0,
            "serverRenderUnmounts"
        );
        hydro.unmount(handle);
        assert!(hydro.nodes[&late_text].traces.is_none());
        hydro.collect(&roots);
        assert!(!hydro.is_alive(text));
        assert!(!hydro.is_alive(late_text));

        let text = hydro.text("dispose");
        hydro.render(text, None);
        hydro.flush();
        assert!(hydro.is_connected(text));
        hydro.dispose_server_renders();
        hydro.collect(&[]);
        assert!(!hydro.is_alive(text));
    }

    #[test]
    fn tracked_once_listener_releases_its_capture_on_unmount() {
        let mut hydro = Hydro::default();
        let calls = hydro.reactive(0);
        let observed = calls.clone();
        let payload = hydro.object([("count", 1.into())]);
        let handler = hydro.handler("increment", [Root::Proxy(payload)], move |hydro, _| {
            hydro.set(&observed, 1);
        });
        let site = hydro.template(&["<button onclick=", ">click</button>"]);
        let button = hydro.html(
            site,
            &[Value::Event(Listener {
                handler,
                capture: true,
                once: true,
            })
            .into()],
        );
        let unmount = hydro.render_now(button, None);
        hydro.emit(button, "click", Value::Undefined, true);
        assert_eq!(hydro.get_value(&calls), 1.into());
        hydro.set(&calls, 0);
        hydro.emit(button, "click", Value::Undefined, true);
        assert_eq!(hydro.get_value(&calls), 0.into());
        assert_eq!(
            hydro.retainer_path(Root::Proxy(payload), &[]).unwrap()[2].0,
            "elemEventFunctions"
        );
        hydro.unmount(unmount);
        hydro.collect(&[Root::Node(button)]);
        assert!(
            hydro
                .retainer_path(Root::Proxy(payload), &[Root::Node(button)])
                .is_none()
        );
    }

    #[test]
    fn diffing_preserves_the_reused_subtree_and_releases_the_discarded_clone() {
        for stage in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            hydro.insert_before_diffing = stage;
            let label = hydro.reactive("same");
            let reused = hydro.h("strong", &[], &[(&label).into()]);
            let original = hydro.h("main", &[], &[reused.into()]);
            let discarded = hydro.h("strong", &[], &[(&label).into()]);
            let replacement = hydro.h("article", &[], &[discarded.into()]);
            let unmount_original = hydro.render(original, None);
            let unmount = hydro.render(replacement, Some(original));
            hydro.unmount(unmount_original);
            hydro.collect(&[Root::Unmount(unmount)]);
            assert!(!hydro.is_alive(discarded));
            assert_eq!(hydro.children(replacement), &[reused]);
            hydro.set(&label, "updated");
            assert_eq!(hydro.text_content(reused), "updated");
        }
    }

    #[test]
    fn diffing_reuses_an_equal_sibling_after_a_reused_subtree() {
        for stage in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            hydro.insert_before_diffing = stage;
            let label = hydro.reactive("same");
            let slots = [(&label).into(), (&label).into()];
            let original_site =
                hydro.template(&["<div><article><p>", "</p></article><p>", "</p></div>"]);
            let original = hydro.html(original_site, &slots);
            let article = hydro.children(original)[0];
            let standalone = hydro.children(original)[1];
            hydro.render(original, None);

            let next_site = hydro.template(&[
                "<div><article><p>",
                "</p></article><p>",
                "</p><span></span></div>",
            ]);
            let next = hydro.html(next_site, &slots);
            let discarded = hydro.children(next)[0];
            let unmount = hydro.render(next, Some(original));

            assert_eq!(hydro.children(next)[..2], [article, standalone]);
            hydro.collect(&[Root::Unmount(unmount)]);
            assert!(!hydro.is_alive(discarded));
            hydro.set(&label, "updated");
            assert_eq!(hydro.text_content(standalone), "updated");
        }
    }

    #[test]
    fn diffing_refreshes_nested_listeners_in_a_reused_subtree() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let payload = hydro.object([("name", "old capture".into())]);
        let stale = hydro.handler("on click", [Root::Proxy(payload)], |_, _| {
            panic!("the old handler must not run")
        });
        let calls = Rc::new(std::cell::Cell::new(0));
        let fresh = hydro.handler("on click", [], {
            let calls = calls.clone();
            move |_, _| calls.set(calls.get() + 1)
        });
        let button = hydro.h("button", &[("onclick", stale.into())], &[]);
        let kept = hydro.h("section", &[], &[button.into()]);
        let original = hydro.h("main", &[], &[kept.into()]);
        hydro.render(original, None);

        let button_clone = hydro.h("button", &[("onclick", fresh.into())], &[]);
        let section_clone = hydro.h("section", &[], &[button_clone.into()]);
        let replacement = hydro.h("article", &[], &[section_clone.into()]);
        hydro.render(replacement, Some(original));
        assert_eq!(hydro.children(replacement), &[kept]);
        hydro.collect(&[]);
        assert!(hydro.retainer_path(Root::Proxy(payload), &[]).is_none());
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(calls.get(), 1);
    }

    #[test]
    fn diffing_keeps_physical_roots_out_of_subtree_reuse() {
        for staged in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            hydro.insert_before_diffing = staged;
            let original = hydro.h("button", &[], &["target".into()]);
            let inner = hydro.h("button", &[], &["target".into()]);
            let wrapper = hydro.h("article", &[], &[inner.into()]);
            hydro.render(original, None);
            hydro.render(wrapper, Some(original));
            assert_eq!(hydro.children(hydro.body), &[wrapper]);
            assert_eq!(hydro.children(wrapper), &[inner]);
            assert!(!hydro.is_connected(original));

            let incoming = hydro.h("button", &[], &["target".into()]);
            hydro.render(incoming, Some(wrapper));
            assert_eq!(hydro.children(hydro.body), &[incoming]);
            assert!(!hydro.is_connected(inner));
        }
    }

    #[test]
    fn replacing_a_parent_with_its_child_does_not_dispose_the_childs_descendants() {
        for staged in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            hydro.insert_before_diffing = staged;
            let leaf = hydro.element("b");
            let released = Rc::new(Cell::new(0));
            let cleanup = hydro.handler("cleanup", [], {
                let released = released.clone();
                move |_, _| released.set(released.get() + 1)
            });
            hydro.on_cleanup(leaf, cleanup);
            let child = hydro.h("section", &[], &[leaf.into()]);
            let parent = hydro.h("div", &[], &[child.into()]);
            hydro.render(parent, None);
            let unmount = hydro.render(child, Some(parent));
            assert_eq!(hydro.children(child), &[leaf]);
            assert_eq!(released.get(), 0);
            hydro.unmount(unmount);
            assert_eq!(released.get(), 1);
        }
    }

    #[test]
    fn diffing_large_changed_lists_filters_candidates_before_exact_comparison() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let list = |hydro: &mut Hydro, tag, label| {
            let root = hydro.element(tag);
            for index in 0..96 {
                let content = hydro.h("span", &[], &[format!("{label} {index}").into()]);
                let row = hydro.h("p", &[], &[content.into()]);
                hydro.append(root, row);
            }
            root
        };
        let old = list(&mut hydro, "main", "old");
        let next = list(&mut hydro, "article", "new");
        let kept = hydro.children(old)[95];
        hydro.set_attribute(kept, "data-left", Some("left"));
        hydro.set_attribute(kept, "data-right", Some("right"));
        let matching = hydro.children(next)[0];
        hydro.set_attribute(matching, "data-right", Some("right"));
        hydro.set_attribute(matching, "data-left", Some("left"));
        let span = hydro.children(matching)[0];
        hydro.set_dom_property(span, "textContent", &"old 95".into());
        hydro.render(old, None);
        let unmount = hydro.render(next, Some(old));
        assert_eq!(hydro.children(next)[0], kept);
        assert!(
            hydro.diff_comparisons < 10,
            "{} comparisons",
            hydro.diff_comparisons
        );
        hydro.collect(&[Root::Unmount(unmount)]);
        assert!(!hydro.is_alive(old) && !hydro.is_alive(matching));
    }

    #[test]
    fn diffing_repairs_a_prebuilt_bucket_in_original_candidate_order() {
        for staged in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            hydro.insert_before_diffing = staged;
            let child = hydro.h("button", &[("id", "move".into())], &[]);
            let earlier = hydro.h("section", &[], &[child.into()]);
            let later = hydro.element("section");
            let previous = hydro.h("main", &[], &[earlier.into(), later.into()]);
            let probe = hydro.h("section", &[], &["build the bucket".into()]);
            let child_clone = hydro.h("button", &[("id", "move".into())], &[]);
            let empty = hydro.element("section");
            let next = hydro.h(
                "article",
                &[],
                &[probe.into(), child_clone.into(), empty.into()],
            );
            for index in 0..32 {
                let old = hydro.h("section", &[], &[format!("old {index}").into()]);
                hydro.append(previous, old);
                let new = hydro.h("section", &[], &[format!("new {index}").into()]);
                hydro.append(next, new);
            }
            hydro.render(previous, None);
            let unmount = hydro.render(next, Some(previous));

            assert_eq!(hydro.children(next)[..3], [probe, child, earlier]);
            assert!(hydro.children(earlier).is_empty());
            hydro.collect(&[Root::Unmount(unmount)]);
            for node in [previous, later, child_clone, empty] {
                assert!(!hydro.is_alive(node));
            }
        }
    }

    #[test]
    fn equal_render_releases_the_unused_candidate_only() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("same");
        let site = hydro.template(&["<p>", "</p>"]);
        let mounted = hydro.html(site, &[(&signal).into()]);
        let incoming = hydro.html(site, &[(&signal).into()]);
        let unmount = hydro.render(mounted, None);

        hydro.render(incoming, Some(mounted));
        hydro.collect(&[Root::Template(site), Root::Unmount(unmount)]);
        assert!(!hydro.is_alive(incoming));
        assert_eq!(hydro.children(hydro.body), &[mounted]);
        hydro.set(&signal, "updated");
        assert_eq!(hydro.text_content(mounted), "updated");
    }

    #[test]
    fn equal_render_refreshes_listener_in_place_and_releases_old_capture() {
        for html in [true, false] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            let site = hydro.template(&["<button onclick=", "></button>"]);
            let make_button = |hydro: &mut Hydro, handler: Handler| {
                if html {
                    hydro.html(site, &[handler.into()])
                } else {
                    hydro.h("button", &[("onclick", handler.into())], &[])
                }
            };
            let payload = hydro.object([("name", "old capture".into())]);
            let stale = hydro.handler("on click", vec![Root::Proxy(payload)], |_, _| {
                panic!("the old handler must not run")
            });
            let calls = Rc::new(std::cell::RefCell::new(Vec::new()));
            let updated = hydro.handler("on click", vec![], {
                let calls = calls.clone();
                move |_, _| calls.borrow_mut().push("new")
            });
            let later = hydro.handler("native", vec![], {
                let calls = calls.clone();
                move |_, _| calls.borrow_mut().push("later")
            });
            let mounted = make_button(&mut hydro, stale);
            let unmount = hydro.render(mounted, None);
            hydro.listen_direct(mounted, "click", later);

            let incoming = make_button(&mut hydro, updated);
            assert_eq!(hydro.render(incoming, Some(mounted)), Unmount(0));
            hydro.collect(&[Root::Template(site), Root::Unmount(unmount)]);
            assert_eq!(hydro.children(hydro.body), &[mounted]);
            assert!(!hydro.is_alive(incoming));
            assert!(hydro.retainer_path(Root::Proxy(payload), &[]).is_none());
            hydro.emit(mounted, "click", Value::Undefined, false);
            assert_eq!(*calls.borrow(), ["new", "later"]);
        }
    }

    #[test]
    fn native_and_managed_listener_registrations_are_independent() {
        let mut hydro = Hydro::default();
        let button = hydro.element("button");
        let calls = Rc::new(std::cell::Cell::new(0));
        let handler = hydro.handler("on click", [], {
            let calls = calls.clone();
            move |_, _| calls.set(calls.get() + 1)
        });
        hydro.listen(button, "click", handler);
        hydro.listen_direct(button, "click", handler);
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(calls.get(), 2);

        hydro.unlisten_direct(button, "click", handler);
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(calls.get(), 3);

        hydro.listen_direct(button, "click", handler);
        hydro.unlisten(button, "click", handler);
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(calls.get(), 4);
    }

    #[test]
    fn discard_render_candidate_releases_only_the_owned_detached_tree() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("before");
        let payload = hydro.object([("resource", true.into())]);
        let clicks = Rc::new(std::cell::Cell::new(0));
        let cleanups = Rc::new(std::cell::Cell::new(0));
        let click = hydro.handler("click", [Root::Proxy(payload)], {
            let clicks = clicks.clone();
            move |_, _| clicks.set(clicks.get() + 1)
        });
        let cleanup = hydro.handler("cleanup candidate", [], {
            let cleanups = cleanups.clone();
            move |_, _| cleanups.set(cleanups.get() + 1)
        });
        let site = hydro.template(&["<button onclick=", ">", "</button>"]);
        let button = hydro.html(site, &[click.into(), (&signal).into()]);
        let text = hydro.children(button)[0];
        let candidate = hydro.element("main");
        hydro.append(candidate, button);
        hydro.on_cleanup(button, cleanup);

        hydro.discard_render_candidate(button);
        assert!(hydro.nodes[&text].traces.is_some());
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(clicks.get(), 1);
        assert_eq!(cleanups.get(), 0);
        hydro.collect(&[Root::Node(candidate)]);
        assert!(hydro.proxies.contains_key(&payload));

        hydro.discard_render_candidate(candidate);
        hydro.discard_render_candidate(candidate);
        assert!(hydro.nodes[&text].traces.is_none());
        assert_eq!(cleanups.get(), 1);
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(clicks.get(), 1);
        hydro.collect(&[Root::Node(candidate)]);
        assert!(!hydro.proxies.contains_key(&payload));

        let mounted = hydro.h("span", &[], &[(&signal).into()]);
        let unmount = hydro.render(mounted, None);
        hydro.discard_render_candidate(mounted);
        hydro.set(&signal, "after");
        assert!(hydro.is_connected(mounted));
        assert_eq!(hydro.text_content(mounted), "after");
        hydro.collect(&[Root::Unmount(unmount)]);
        assert!(!hydro.is_alive(candidate));
        assert!(!hydro.is_alive(text));
    }

    #[test]
    fn a_missing_render_selector_releases_the_detached_candidate() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("tracked");
        let candidate = hydro.h("p", &[], &[(&signal).into()]);
        hydro.render_to(candidate, "#missing");
        hydro.flush();
        hydro.collect(&[]);
        assert!(!hydro.is_alive(candidate));
        assert_eq!(hydro.get_value(&signal), "tracked".into());
    }

    #[test]
    fn missing_render_preserves_caller_owned_candidate() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("tracked");
        let site = hydro.template(&["<p>", "</p>"]);
        let candidate = hydro.html(site, &[(&signal).into()]);
        let staging = hydro.nodes[&candidate].parent.unwrap();
        let caller_fragment = hydro.fragment();
        hydro.append(caller_fragment, candidate);

        assert_eq!(hydro.render_to(candidate, "#missing"), Unmount(0));
        assert_eq!(hydro.children(caller_fragment), &[candidate]);
        let unmount = hydro.render(caller_fragment, None);
        hydro.set(&signal, "updated");
        assert_eq!(hydro.text_content(candidate), "updated");
        hydro.unmount(unmount);
        hydro.collect(&[Root::Node(staging), Root::Template(site)]);
        assert!(!hydro.is_alive(candidate));
    }

    #[test]
    fn plain_object_replacement_moves_bindings_and_observers() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let old_child = hydro.object([("name", "first child".into())]);
        let old = hydro.object([("name", "first".into()), ("child", old_child.into())]);
        let state = hydro.reactive(old);
        let name = state.at("name");
        let child_name = state.at("child").at("name");
        let row = hydro.h("p", &[], &[(&name).into(), (&child_name).into()]);
        hydro.bind(row, old);
        hydro.render(row, None);

        let seen = Rc::new(std::cell::RefCell::new(Vec::new()));
        let effect = hydro.handler("watch state.name", [state.root().unwrap()], {
            let seen = seen.clone();
            let name = name.clone();
            move |hydro, _| seen.borrow_mut().push(hydro.get_value(&name))
        });
        let stop_effect = hydro.watch_effect(effect);
        let observed = Rc::new(std::cell::Cell::new(0));
        let observer = hydro.handler("observe state.name", [], {
            let observed = observed.clone();
            move |_, _| observed.set(observed.get() + 1)
        });
        let stop_observer = hydro.observe(&name, observer);
        let next_child = hydro.object([("name", "second child".into())]);

        hydro.set_object(
            &state,
            [("name", "second".into()), ("child", next_child.into())],
        );
        assert_eq!(hydro.text_content(row), "secondsecond child");
        assert_eq!(*seen.borrow(), ["first".into(), "second".into()]);
        assert_eq!(observed.get(), 1);
        hydro.collect(&[
            Root::Subscription(stop_effect),
            Root::Subscription(stop_observer),
        ]);
        assert!(!hydro.proxies.contains_key(&old));
        assert!(!hydro.proxies.contains_key(&old_child));

        hydro.set(&name, "third");
        hydro.set(&child_name, "third child");
        assert_eq!(hydro.text_content(row), "thirdthird child");
        assert_eq!(seen.borrow().len(), 3);
        assert_eq!(observed.get(), 2);
        hydro.stop_observing(&stop_effect);
        hydro.stop_observing(&stop_observer);
        hydro.set(&name, "fourth");
        assert_eq!(seen.borrow().len(), 3);
        assert_eq!(observed.get(), 2);
        hydro.unset(&state);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(row));
    }

    #[test]
    fn two_way_input_targets_the_replacement_proxy() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let original = hydro.object([("text", "initial".into())]);
        let state = hydro.reactive(original);
        let text = state.at("text");
        let input = hydro.h("input", &[("two-way", (&text).into())], &[]);
        let unmount = hydro.render(input, None);

        hydro.set_object(&state, [("text", "replacement".into())]);
        assert_eq!(hydro.input_value(input), "replacement");
        hydro.collect(&[Root::Unmount(unmount)]);
        assert!(!hydro.proxies.contains_key(&original));
        hydro.set_input_value(input, "typed");
        hydro.emit(input, "input", Value::Undefined, false);
        assert_eq!(hydro.get_value(&text), "typed".into());

        hydro.unmount(unmount);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(input));
    }

    #[test]
    fn plain_array_replacement_preserves_its_bindings() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let initial = hydro.array(["first".into()]);
        let signal = hydro.reactive(initial);
        let first = signal.at(0);
        let row = hydro.h("p", &[("bind", (&signal).into())], &[(&first).into()]);
        hydro.render(row, None);

        hydro.set_array(&signal, ["second".into()]);
        assert_eq!(hydro.text_content(row), "second");
        hydro.set_array(&signal, ["third".into()]);
        hydro.set(&first, "fourth");
        assert_eq!(hydro.text_content(row), "fourth");
        hydro.unset(&signal);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(row));
    }

    #[test]
    fn attribute_bindings_keep_their_source_after_object_or_array_replacement() {
        for array in [false, true] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            let initial = if array {
                hydro.array(["before".into()])
            } else {
                hydro.object([("label", "before".into())])
            };
            let state = hydro.reactive(initial);
            let label = state.at(if array { "0" } else { "label" });
            let scalar = hydro.reactive("scalar");
            let site = hydro.template(&["<p data-label=", " data-scalar=", "></p>"]);
            let host = hydro.html(site, &[(&label).into(), (&scalar).into()]);
            let unmount = hydro.render(host, None);

            let expected = vec![
                AttributeBinding {
                    attribute: Some("data-label".into()),
                    source: Some(state.clone()),
                },
                AttributeBinding {
                    attribute: Some("data-scalar".into()),
                    source: None,
                },
            ];
            let mut before = hydro.get_attribute_bindings(host);
            assert_eq!(before, expected);
            before.clear();
            assert_eq!(hydro.get_attribute_bindings(host), expected);

            if array {
                hydro.set_array(&state, ["after".into()]);
            } else {
                hydro.set_object(&state, [("label", "after".into())]);
            }
            hydro.collect(&[Root::Unmount(unmount)]);
            assert!(!hydro.proxies.contains_key(&initial));
            assert_eq!(hydro.get_attribute_bindings(host), expected);
            assert_eq!(hydro.attribute(host, "data-label"), Some("after"));
            hydro.unmount(unmount);
            assert!(hydro.get_attribute_bindings(host).is_empty());
        }
    }

    #[test]
    fn root_replacement_takes_its_own_association_and_leaves_the_alias() {
        let mut hydro = Hydro::default();
        let shared = hydro.object([("label", "before".into())]);
        let replaced = hydro.reactive(shared);
        let associated = hydro.reactive(shared);
        hydro.set_object(&replaced, [("label", "after".into())]);

        let replacement = hydro.get_value(&replaced).root().unwrap();
        assert_eq!(hydro.hydro_to_reactive.get(&replacement), Some(&replaced));
        assert_eq!(
            hydro.hydro_to_reactive.get(&Root::Proxy(shared)),
            Some(&associated)
        );
    }

    #[test]
    fn nested_reactive_calls_use_the_called_path_and_setter_alias() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let address = hydro.object([("city", "Old".into()), ("setter", "literal".into())]);
        let user = hydro.object([("name", "before".into()), ("address", address.into())]);
        let user = hydro.reactive(user);
        let name = hydro.chain(&user, "name");
        let address = hydro.chain(&user, "address");
        let city = hydro.chain(&address, "city");
        let city_setter = hydro.chain(&city, "setter");
        let address_setter = hydro.chain(&address, "setter");
        assert_eq!(hydro.get_value(&address_setter), "literal".into());
        let site = hydro.template(&["<p>", "/", "</p>"]);
        let node = hydro.html(site, &[(&name).into(), (&city).into()]);
        let unmount = hydro.render(node, None);

        hydro.set(&name, "method");
        hydro.update(&name, |value| {
            let Value::String(value) = value else {
                unreachable!()
            };
            format!("{value}!").into()
        });
        hydro.set(&city_setter, "New");
        assert_eq!(hydro.get_value(&city), "New".into());
        assert_eq!(hydro.text_content(node), "method!/New");
        hydro.set_object(&address_setter, [("city", "Replacement".into())]);
        assert_eq!(hydro.text_content(node), "method!/Replacement");
        hydro.unmount(unmount);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(node));
    }

    #[test]
    fn reactive_handles_follow_chain_memoization_and_weak_reverse_lookup() {
        let mut hydro = Hydro::default();
        let proxy = hydro.object([("name", "tracked".into())]);
        let signal = hydro.reactive(proxy);
        let first = hydro.chain(&signal, "name");
        assert_eq!(hydro.chain(&signal, "name"), first);
        let other = hydro.chain(&signal, "other");
        let renewed = hydro.chain(&signal, "name");
        assert_ne!(renewed, first);
        assert_eq!(hydro.get_value(&renewed), "tracked".into());

        hydro.collect(&[]);
        let root = renewed.root().unwrap();
        let path = hydro.retainer_path(root, &[]).unwrap();
        assert_eq!(
            path.iter().map(|(label, _)| *label).collect::<Vec<_>>(),
            ["hydro", "property", "hydroToReactive", "chainKeys cache"]
        );
        assert!(!hydro.reactive_handles.contains_key(&other.1.unwrap()));
        hydro.unset(&signal);
        hydro.collect(&[Root::Proxy(proxy)]);
        assert!(hydro.retainer_path(root, &[Root::Proxy(proxy)]).is_none());
    }

    #[test]
    fn reactive_function_swaps_release_the_previous_bound_listener() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let older_payload = hydro.object([("count", 1.into())]);
        let older = hydro.handler("older", [Root::Proxy(older_payload)], |_, _| {});
        let initial = hydro.handler("initial", [], |_, _| {});
        let signal = hydro.reactive(initial);
        let template = hydro.template(&["<button onclick=", "></button>"]);
        let button = hydro.html(template, &[(&signal).into()]);
        hydro.render(button, None);

        hydro.set(&signal, older);
        let older_bound = hydro.get_value(&signal);
        assert_ne!(older_bound, older.into());
        assert_eq!(hydro.get_value(&signal), older_bound);
        let hits = Rc::new(std::cell::Cell::new(0));
        let count = hits.clone();
        let latest = hydro.handler("latest", [], move |_, _| count.set(count.get() + 1));
        hydro.set(&signal, latest);
        hydro.collect(&[Root::Template(template)]);
        assert!(
            hydro
                .retainer_path(Root::Proxy(older_payload), &[])
                .is_none()
        );
        assert_eq!(hydro.nodes[&button].events.len(), 1);
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(hits.get(), 1);
        hydro.set(&signal, Value::Undefined);
        hydro.emit(button, "click", Value::Undefined, false);
        assert_eq!(hits.get(), 1);
        assert!(hydro.nodes[&button].events.is_empty());
    }

    #[test]
    fn stop_functions_retain_observer_maps_without_retaining_replaced_proxies() {
        let mut hydro = Hydro::default();
        let target = hydro.object([("label", "old".into())]);
        let signal = hydro.reactive(target);
        let path = hydro.chain(&signal, "label");
        let capture = hydro.object([("resource", true.into())]);
        let callback = hydro.handler("observe", [Root::Proxy(capture)], |_, _| {});
        let stop = hydro.observe(&path, callback);
        let effect_path = path.clone();
        let effect = hydro.handler("effect", [path.root().unwrap()], move |hydro, _| {
            hydro.get_value(&effect_path);
        });
        let stop_effect = hydro.watch_effect(effect);
        let map = hydro.proxies[&target].observers.unwrap();
        let replacement = hydro.object([("label", "new".into())]);
        hydro.set(&signal, replacement);

        let roots = [Root::Subscription(stop), Root::Subscription(stop_effect)];
        hydro.collect(&roots);
        assert!(!hydro.proxies.contains_key(&target));
        assert_eq!(hydro.observer_maps[&map]["label"].borrow().len(), 2);
        hydro.stop_observing(&stop_effect);
        hydro.collect(&roots);
        assert_eq!(hydro.observer_maps[&map]["label"].borrow().len(), 1);
        assert!(hydro.proxies.contains_key(&capture));
        hydro.stop_observing(&stop);
        hydro.collect(&[]);
        assert!(!hydro.proxies.contains_key(&capture));
    }

    #[test]
    fn watch_effect_stop_removes_subscriptions_and_callback_captures() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive(0);
        let calls = Rc::new(std::cell::Cell::new(0));
        let payload = hydro.object([("resource", true.into())]);
        let counter = calls.clone();
        let observed = signal.clone();
        let callback = hydro.handler("watch", [Root::Proxy(payload)], move |hydro, _| {
            hydro.get_value(&observed);
            counter.set(counter.get() + 1);
        });
        let stop = hydro.watch_effect(callback);
        hydro.set(&signal, 1);
        assert_eq!(calls.get(), 2);
        assert!(hydro.retainer_path(Root::Proxy(payload), &[]).is_some());
        hydro.stop_observing(&stop);
        hydro.set(&signal, 2);
        hydro.collect(&[]);
        assert_eq!(calls.get(), 2);
        assert_eq!(hydro.memory_stats().observers, 0);
        assert!(hydro.retainer_path(Root::Proxy(payload), &[]).is_none());
    }
}
