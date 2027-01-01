use super::{dom::is_boolean, promise::Replaced, *};
use std::ops::Range;

pub(super) type Tracker = HashMap<Proxy, BTreeSet<String>>;
pub(super) type Trace = Rc<RefCell<Change>>;
pub(super) type Traces = Rc<TraceGroup>;
pub(super) type Changes = Vec<Trace>;
type ByNode = BTreeMap<Node, Changes>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttributeBinding {
    pub attribute: Option<String>,
    pub source: Option<Reactive>,
}

/// The flat record of one binding.
pub(super) struct Change {
    pub owner: Proxy,
    pub key: String,
    pub node: Node,
    /// A caller-supplied node is replaced, not edited as text.
    node_slot: bool,
    range: Option<Range<usize>>,
    pub attribute: Option<String>,
    source: Option<String>,
    compiled: bool,
}

impl Change {
    pub(super) fn same_binding(&self, other: &Self) -> bool {
        self.owner == other.owner
            && self.key == other.key
            && self.source == other.source
            && self.attribute == other.attribute
            && self.range == other.range
            && self.node_slot == other.node_slot
            && self.compiled == other.compiled
    }

    pub(super) fn roots(&self) -> [Root; 2] {
        [Root::Node(self.node), Root::Proxy(self.owner)]
    }
}

/// A second binding, even on the same node, replaces a single change with a map.
#[derive(Clone)]
pub(super) enum Entry {
    One(Trace),
    Many(Rc<RefCell<ByNode>>),
}

impl Entry {
    pub(super) fn is(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::One(left), Self::One(right)) => Rc::ptr_eq(left, right),
            (Self::Many(left), Self::Many(right)) => Rc::ptr_eq(left, right),
            _ => false,
        }
    }

    /// Another binding added during a batch turns a single change into a map.
    pub(super) fn grew_into(&self, current: &Self) -> bool {
        match (self, current) {
            (Self::One(trace), Self::Many(nodes)) => {
                nodes.borrow().contains_key(&trace.borrow().node)
            }
            _ => false,
        }
    }

    fn is_whole_text(&self) -> bool {
        matches!(self, Self::One(trace) if {
            let change = trace.borrow();
            !change.node_slot && change.range.is_none()
        })
    }

    fn traces(&self) -> Changes {
        match self {
            Self::One(trace) => vec![trace.clone()],
            Self::Many(nodes) => nodes.borrow().values().flatten().cloned().collect(),
        }
    }

    pub(super) fn roots(&self) -> Vec<Root> {
        let mut roots: Vec<_> = self
            .traces()
            .iter()
            .flat_map(|trace| trace.borrow().roots())
            .collect();
        if let Self::Many(nodes) = self {
            roots.extend(nodes.borrow().keys().copied().map(Root::Node));
        }
        roots
    }

    /// A single change follows its own `node`.
    pub(super) fn move_node(&self, from: Node, to: Node) {
        if let Self::Many(nodes) = self {
            let mut nodes = nodes.borrow_mut();
            if let Some(changes) = nodes.remove(&from) {
                nodes.insert(to, changes);
            }
        }
    }
}

/// The traces of one proxy as seen from one position in its parent.
#[derive(Default)]
pub(super) struct TraceGroup {
    position: RefCell<Option<String>>,
    parent: Cell<Option<Proxy>>,
    /// Path of the array that a numeric position belongs to.
    list: RefCell<Option<Vec<String>>>,
    entries: RefCell<BTreeMap<String, Entry>>,
}

impl TraceGroup {
    fn new(position: Option<&str>) -> Traces {
        Rc::new(Self {
            position: RefCell::new(position.map(str::to_owned)),
            ..Self::default()
        })
    }

    fn is_at(&self, position: Option<&str>) -> bool {
        self.position.borrow().as_deref() == position
    }

    fn is_empty(&self) -> bool {
        self.entries.borrow().is_empty()
    }

    pub(super) fn entry(&self, key: &str) -> Option<Entry> {
        self.entries.borrow().get(key).cloned()
    }

    fn add(&self, trace: Trace) {
        let (key, node) = {
            let change = trace.borrow();
            (change.key.clone(), change.node)
        };
        let mut entries = self.entries.borrow_mut();
        let Some(entry) = entries.get_mut(&key) else {
            entries.insert(key, Entry::One(trace));
            return;
        };
        let nodes = match entry {
            Entry::One(first) => {
                let nodes = BTreeMap::from([(first.borrow().node, vec![first.clone()])]);
                Rc::new(RefCell::new(nodes))
            }
            Entry::Many(nodes) => nodes.clone(),
        };
        nodes.borrow_mut().entry(node).or_default().push(trace);
        *entry = Entry::Many(nodes);
    }

    fn remove_node(&self, key: &str, node: Node) {
        let mut entries = self.entries.borrow_mut();
        let emptied = entries.get(key).is_some_and(|entry| match entry {
            Entry::One(trace) => trace.borrow().node == node,
            Entry::Many(nodes) => {
                let mut nodes = nodes.borrow_mut();
                nodes.remove(&node).is_some() && nodes.is_empty()
            }
        });
        if emptied {
            entries.remove(key);
        }
    }

    fn remove_change(&self, trace: &Trace) {
        let (key, node) = {
            let change = trace.borrow();
            (change.key.clone(), change.node)
        };
        let mut entries = self.entries.borrow_mut();
        let emptied = entries.get(&key).is_some_and(|entry| match entry {
            Entry::One(one) => Rc::ptr_eq(one, trace),
            Entry::Many(nodes) => {
                let mut nodes = nodes.borrow_mut();
                let Some(changes) = nodes.get_mut(&node) else {
                    return false;
                };
                changes.retain(|other| !Rc::ptr_eq(other, trace));
                if changes.is_empty() {
                    nodes.remove(&node);
                }
                nodes.is_empty()
            }
        });
        if emptied {
            entries.remove(&key);
        }
    }

    fn retarget(&self, owner: Proxy) {
        for trace in self.entries.borrow().values().flat_map(Entry::traces) {
            trace.borrow_mut().owner = owner;
        }
    }

    pub(super) fn roots(&self) -> Vec<Root> {
        self.entries
            .borrow()
            .values()
            .flat_map(Entry::roots)
            .chain(self.parent.get().map(Root::Proxy))
            .collect()
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Subscription(usize);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ObserverMapId(pub(super) usize);

pub(super) type ObserverBucket = Rc<RefCell<Vec<(usize, Handler)>>>;
type ObserverChange = (ObserverBucket, Value, Value);
pub(super) type ObserverMap = BTreeMap<String, ObserverBucket>;

pub(super) enum Stop {
    Observer {
        map: ObserverMapId,
        bucket: ObserverBucket,
        key: String,
        handler: Handler,
    },
    Dom {
        node: Node,
        handlers: Rc<RefCell<Vec<Handler>>>,
        handler: Handler,
    },
    Effect(Vec<Subscription>),
}

impl Reactive {
    pub fn path(path: impl IntoIterator<Item = impl ToString>) -> Self {
        Self(
            path.into_iter().map(|part| part.to_string()).collect(),
            None,
            false,
        )
    }

    pub fn at(&self, key: impl ToString) -> Self {
        let mut next = self.clone();
        next.0.push(key.to_string());
        next.1 = None;
        next.2 = false;
        next
    }

    pub fn root(&self) -> Option<Root> {
        self.1.map(Root::Reactive)
    }
}

impl Value {
    pub fn truthy(&self) -> bool {
        match self {
            Self::Undefined | Self::Null => false,
            Self::Bool(value) => *value,
            Self::Number(value) => *value != 0.0 && !value.is_nan(),
            Self::String(value) => !value.is_empty(),
            _ => true,
        }
    }

    fn is_primitive(&self) -> bool {
        matches!(self, Self::Bool(_) | Self::Number(_) | Self::String(_))
    }

    pub(super) fn is_nullish(&self) -> bool {
        matches!(self, Self::Undefined | Self::Null)
    }

    pub(super) fn is_object(&self) -> bool {
        matches!(
            self,
            Self::Object(_) | Self::Node(_) | Self::Promise(_) | Self::Event(_)
        )
    }

    /// `Object.is()`.
    pub(super) fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Number(left), Self::Number(right)) => {
                left.to_bits() == right.to_bits() || left.is_nan() && right.is_nan()
            }
            _ => self == other,
        }
    }
}

impl Hydro {
    pub fn root_proxy(&self) -> Proxy {
        self.root
    }

    pub fn object(
        &mut self,
        values: impl IntoIterator<Item = (impl Into<String>, Value)>,
    ) -> Proxy {
        self.new_proxy(
            values
                .into_iter()
                .map(|(key, value)| (key.into(), value))
                .collect(),
            None,
        )
    }

    pub fn array(&mut self, values: impl IntoIterator<Item = Value>) -> Proxy {
        let values: BTreeMap<_, _> = values
            .into_iter()
            .enumerate()
            .map(|(index, value)| (index.to_string(), value))
            .collect();
        let length = values.len();
        self.new_proxy(values, Some(length))
    }

    fn new_proxy(&mut self, values: BTreeMap<String, Value>, array_len: Option<usize>) -> Proxy {
        let proxy = Proxy(self.id());
        self.proxies.insert(
            proxy,
            ProxyRecord {
                values,
                array_len,
                ..ProxyRecord::default()
            },
        );
        proxy
    }

    pub fn reactive(&mut self, value: impl Into<Value>) -> Reactive {
        let value = value.into();
        let key = loop {
            let key = format!("hydror{}", self.next_slot);
            self.next_slot += 1;
            if !self.proxies[&self.root].values.contains_key(&key) {
                break key;
            }
        };
        let object = value.is_object();
        if self.tracker.is_none() && !object && !value.is_nullish() {
            self.write_key(self.root, &key, value.clone());
        } else {
            self.set_key(self.root, &key, value.clone());
        }
        let id = ReactiveId(self.id());
        self.reactive_handles
            .insert(id, ReactiveRecord::new(id, None));
        let signal = Reactive(vec![key.clone()], Some(id), false);
        if object && let Some(owner) = value.root() {
            self.link_source(owner, &key, signal.clone(), false);
        }
        signal
    }

    fn link_source(&mut self, owner: Root, key: &str, source: Reactive, primary: bool) {
        let previous = self.hydro_to_reactive.get(&owner).cloned();
        if let Some(previous) = &previous {
            self.reactive_aliases
                .entry(owner)
                .or_insert_with(|| vec![(previous.0[0].clone(), previous.clone())])
                .push((key.into(), source.clone()));
        }
        if previous.is_none() || primary {
            self.hydro_to_reactive.insert(owner, source);
        }
    }

    pub(super) fn readonly_signal(&mut self, value: Value, owner: Root) -> Reactive {
        let signal = self.reactive(Value::Undefined);
        self.write_key(self.root, &signal.0[0], value);
        self.readonly_keys.insert(signal.0[0].clone(), owner);
        let record = self.reactive_handles.get_mut(&signal.1.unwrap()).unwrap();
        record.readonly = true;
        record.owner = Some(owner);
        signal
    }

    pub(super) fn publish_readonly(&mut self, signal: &Reactive, value: Value) {
        let key = signal.0[0].clone();
        assert!(
            self.readonly_keys.contains_key(&key),
            "cannot publish a disposed derived signal"
        );
        self.reactive_write(|hydro| {
            let previous = hydro.peek(hydro.root, &key);
            if previous.same(&value) {
                return;
            }
            hydro.write_key(hydro.root, &key, value.clone());
            hydro.notify_renderer(hydro.root, &key);
            hydro.update_bound_nodes(hydro.root, &key, &value, &previous, false, None);
            hydro.notify_observers(hydro.root, &key, &value, &previous);
        });
    }

    fn dispose_readonly(&mut self, signal: &Reactive) {
        let Some(owner) = self.readonly_keys.remove(&signal.0[0]) else {
            return;
        };
        if let Some(record) = signal.1.and_then(|id| self.reactive_handles.get_mut(&id)) {
            record.owner = None;
        }
        let mut errors = Vec::new();
        self.attempt(&mut errors, |hydro| match owner {
            Root::Computation(id) => {
                hydro.composition.computed.remove(&signal.0[0]);
                hydro.stop_computation(id);
            }
            Root::Resource(id) => hydro.dispose_resource(id),
            _ => unreachable!("derived signals belong to a computation or resource"),
        });
        self.attempt(&mut errors, |hydro| {
            hydro.release_renderer(hydro.root, &signal.0[0]);
            hydro.set_key(hydro.root, &signal.0[0], Value::Null)
        });
        report(errors);
    }

    pub fn chain(&mut self, signal: &Reactive, key: impl ToString) -> Reactive {
        let key = key.to_string();
        let mut next = signal.at(&key);
        next.2 = key == "setter";
        if let Some(id) = signal.1 {
            let record = &self.reactive_handles[&id];
            if let Some((cached_key, cached)) = &record.cached
                && *cached_key == key
            {
                next.1 = Some(*cached);
            } else {
                let base = record.base;
                let child = ReactiveId(self.id());
                self.reactive_handles
                    .insert(child, ReactiveRecord::new(base, None));
                self.reactive_handles.get_mut(&id).unwrap().cached = Some((key, child));
                next.1 = Some(child);
            }
        }
        next
    }

    pub fn get_key(&mut self, owner: Proxy, key: &str) -> Value {
        self.track_computation(owner, key);
        self.track(owner, key);
        self.read(owner, key)
    }

    /// Reads without tracking. Functions stay bound to their owner.
    pub(super) fn read(&mut self, owner: Proxy, key: &str) -> Value {
        self.proxy_value(owner, self.peek(owner, key))
    }

    fn proxy_value(&mut self, owner: Proxy, value: Value) -> Value {
        let Value::Function(function) = value else {
            return value;
        };
        if let Some(&bound) = self.proxies[&owner].bound_functions.get(&function) {
            return bound.into();
        }
        let bound = self.handler(
            "function () { [native code] }",
            [Root::Proxy(owner), Root::Handler(function)],
            move |hydro, call| {
                hydro.invoke(function, call);
            },
        );
        self.proxies
            .get_mut(&owner)
            .unwrap()
            .bound_functions
            .insert(function, bound);
        bound.into()
    }

    pub(super) fn peek(&self, owner: Proxy, key: &str) -> Value {
        let record = &self.proxies[&owner];
        if key == "length"
            && let Some(length) = record.array_len
        {
            return Value::Number(length as f64);
        }
        record.values.get(key).cloned().unwrap_or(Value::Undefined)
    }

    fn track(&mut self, owner: Proxy, key: &str) {
        if let Some(tracker) = &mut self.tracker {
            tracker.entry(owner).or_default().insert(key.into());
        }
    }

    pub(super) fn reactive_parent(&mut self, signal: &Reactive) -> (Proxy, String) {
        self.resolve_parent(&signal.0)
    }

    fn setter_parent(&mut self, signal: &Reactive) -> (Proxy, String) {
        let end = signal.0.len() - usize::from(signal.2);
        self.resolve_parent(&signal.0[..end])
    }

    fn resolve_parent(&mut self, keys: &[String]) -> (Proxy, String) {
        let (key, path) = keys.split_last().expect("reactive path must not be empty");
        let mut owner = self.root;
        for segment in path {
            let Value::Object(proxy) = self.get_key(owner, segment) else {
                panic!("expected a proxy at {segment}");
            };
            owner = proxy;
        }
        (owner, key.clone())
    }

    pub fn get_value(&mut self, signal: &Reactive) -> Value {
        let (owner, key) = self.reactive_parent(signal);
        self.get_key(owner, &key)
    }

    pub fn set(&mut self, signal: &Reactive, value: impl Into<Value>) {
        let value = value.into();
        self.reactive_write(|hydro| {
            let (owner, key) = hydro.setter_parent(signal);
            hydro.assign_key(owner, &key, value, false);
        });
    }

    pub fn set_object(
        &mut self,
        signal: &Reactive,
        values: impl IntoIterator<Item = (impl Into<String>, Value)>,
    ) {
        let value = self.object(values);
        self.set_fresh(signal, value);
    }

    pub fn set_array(&mut self, signal: &Reactive, values: impl IntoIterator<Item = Value>) {
        let value = self.array(values);
        self.set_fresh(signal, value);
    }

    fn set_fresh(&mut self, signal: &Reactive, value: Proxy) {
        self.reactive_write(|hydro| {
            let (owner, key) = hydro.setter_parent(signal);
            hydro.assign_key(owner, &key, value.into(), true);
        });
    }

    pub(super) fn set_array_key(
        &mut self,
        owner: Proxy,
        key: &str,
        values: impl IntoIterator<Item = Value>,
    ) {
        let value = self.array(values);
        self.reactive_write(|hydro| hydro.assign_key(owner, key, value.into(), true));
    }

    pub fn update(&mut self, signal: &Reactive, f: impl FnOnce(Value) -> Value) {
        self.reactive_write(|hydro| {
            let (owner, key) = hydro.setter_parent(signal);
            let previous = hydro.get_key(owner, &key);
            let next = f(previous.clone());
            if next != previous && !next.is_nullish() {
                hydro.assign_key(owner, &key, next, false);
            }
        });
    }

    pub fn unset(&mut self, signal: &Reactive) {
        if let Some(record) = signal.1.and_then(|id| self.reactive_handles.get_mut(&id)) {
            if record.readonly {
                self.dispose_readonly(signal);
                return;
            }
            if let Some((subscription, done)) = &mut record.disposer {
                if *done {
                    return;
                }
                let subscription = *subscription;
                *done = true;
                self.stop_observing(&subscription);
            }
        }
        let (owner, key) = self.reactive_parent(signal);
        self.release_renderer(owner, &key);
        self.set_key(owner, &key, Value::Null);
    }

    pub fn set_async_update(&mut self, signal: &Reactive, enabled: bool) {
        let (owner, key) = self.reactive_parent(signal);
        if owner == self.root {
            self.signal_schedules.insert(key, enabled);
        } else {
            self.async_updates.insert(owner, enabled);
        }
    }

    fn is_async(&self, owner: Proxy) -> bool {
        self.async_updates
            .get(&owner)
            .copied()
            .unwrap_or(self.global_schedule)
    }

    pub fn set_global_schedule(&mut self, enabled: bool) {
        self.global_schedule = enabled;
        self.async_updates = HashMap::new();
        self.signal_schedules.clear();
    }

    pub fn set_key(&mut self, owner: Proxy, key: &str, value: impl Into<Value>) {
        let value = value.into();
        self.reactive_write(|hydro| hydro.assign_key(owner, key, value, false));
    }

    pub(super) fn assign_key(&mut self, owner: Proxy, key: &str, value: Value, fresh: bool) {
        let is_root = owner == self.root;
        assert!(
            !is_root || !self.readonly_keys.contains_key(key),
            "derived signals are read-only"
        );
        self.track(owner, key);
        let mut old = self.read(owner, key);
        if old == value && (value != Value::Null || !is_root) {
            return;
        }
        if let Value::Promise(promise) = old
            && let Some(replaced) = self.take_replaced(promise, owner, key)
        {
            if let Some(source) = replaced.source {
                let object = Root::Proxy(replaced.object);
                self.link_source(object, key, source, replaced.primary);
            }
            old = replaced.object.into();
        }
        if value == Value::Null {
            self.delete_key(owner, key, old);
            return;
        }
        if let Value::Promise(promise) = value {
            self.write_key(owner, key, value);
            let primary = old
                .root()
                .and_then(|object| self.hydro_to_reactive.get(&object))
                .cloned();
            let source = is_root
                .then(|| self.take_reactive_source(&old, key))
                .flatten();
            if let Value::Object(object) = old {
                let replaced = Replaced {
                    owner,
                    key: key.into(),
                    object,
                    primary: source == primary,
                    source,
                };
                self.record_replaced(promise, replaced);
            }
            self.notify_renderer(owner, key);
            self.follow_promise(owner, key, promise);
            return;
        }
        if !fresh && !self.reuse_elements && self.swap_bound_rows(owner, key, &old, &value) {
            return;
        }
        self.write_key(owner, key, value.clone());
        self.notify_renderer(owner, key);

        let old_proxy = match old {
            Value::Object(proxy) => Some(proxy),
            _ => None,
        };
        let adopted = match (old_proxy, &value) {
            (Some(previous), Value::Object(next))
                if fresh && self.reuse_elements && self.is_adoptable(previous, *next) =>
            {
                Some((previous, *next))
            }
            _ => None,
        };
        let aliases = adopted.filter(|_| is_root).and_then(|(previous, _)| {
            let aliases = self.reactive_aliases.get(&Root::Proxy(previous))?;
            Some(
                aliases
                    .iter()
                    .map(|(key, _)| key.clone())
                    .collect::<Vec<_>>(),
            )
        });
        let is_primary = aliases.is_some()
            && self.hydro_to_reactive[&Root::Proxy(old_proxy.unwrap())].0[0] == key;
        let alias = (!is_primary
            && aliases
                .as_ref()
                .is_some_and(|aliases| aliases.iter().any(|alias| alias == key)))
        .then_some(key);
        self.update_bound_nodes(
            owner,
            key,
            &value,
            &old,
            fresh,
            aliases.as_deref().filter(|_| is_primary),
        );
        // A promise can resolve to the object it replaced.
        let replaced = old != value;
        let source = (is_root && replaced)
            .then(|| self.take_reactive_source(&old, key))
            .flatten();

        let mut changed = Vec::new();
        if let Some((previous, next)) = adopted {
            if let Some(source) = source {
                self.hydro_to_reactive.insert(Root::Proxy(next), source);
            }
            self.adopt_bindings(previous, next, key, owner, &mut changed, true, alias);
        }
        self.notify_observers(owner, key, &value, &old);
        if !changed.is_empty() {
            let mut called = self
                .observer_bucket(owner, key)
                .map_or_else(HashSet::new, |bucket| {
                    bucket
                        .borrow()
                        .iter()
                        .map(|(_, handler)| *handler)
                        .collect()
                });
            for (bucket, after, before) in changed {
                self.notify_bucket(&bucket, &after, &before, Some(&mut called));
            }
        }
        if !self.reuse_elements
            && replaced
            && let Some(proxy) = old_proxy
        {
            self.release_proxy(proxy, owner, key);
        }
    }

    fn take_reactive_source(&mut self, owner: &Value, key: &str) -> Option<Reactive> {
        let owner = owner.root()?;
        let primary = self.hydro_to_reactive.get(&owner)?.clone();
        let Some(aliases) = self.reactive_aliases.get_mut(&owner) else {
            return (primary.0[0] == key)
                .then(|| self.hydro_to_reactive.remove(&owner))
                .flatten();
        };
        let index = aliases.iter().position(|(alias, _)| alias == key)?;
        let (_, source) = aliases.remove(index);
        let next = aliases[0].1.clone();
        if aliases.len() == 1 {
            self.reactive_aliases.remove(&owner);
        }
        if source == primary {
            self.hydro_to_reactive.insert(owner, next);
        }
        Some(source)
    }

    fn is_adoptable(&self, previous: Proxy, next: Proxy) -> bool {
        previous != next
            && self.proxies[&previous].array_len.is_some()
                == self.proxies[&next].array_len.is_some()
    }

    #[allow(clippy::too_many_arguments)]
    fn adopt_bindings(
        &mut self,
        previous: Proxy,
        next: Proxy,
        key: &str,
        parent: Proxy,
        changed: &mut Vec<ObserverChange>,
        include_children: bool,
        source: Option<&str>,
    ) {
        let target = &self.proxies[&next];
        if !target.traces.is_empty() || !target.bound.is_empty() {
            return;
        }
        if let Some(group) = self.traces_at(previous, key, Some(parent)) {
            self.move_traces(previous, next, &group, parent);
        }
        let bound = std::mem::take(&mut self.proxies.get_mut(&previous).unwrap().bound);
        for node in &bound {
            for proxy in &mut self.nodes.get_mut(node).unwrap().bound {
                if *proxy == previous {
                    *proxy = next;
                }
            }
        }
        self.proxies.get_mut(&next).unwrap().bound = bound;

        if self.proxies[&next].observers.is_none()
            && let Some(map) = self.proxies[&previous].observers
            && !self.observer_maps[&map].is_empty()
        {
            self.proxies.get_mut(&previous).unwrap().observers = None;
            self.proxies.get_mut(&next).unwrap().observers = Some(map);
            for (key, bucket) in &self.observer_maps[&map] {
                let before = self.peek(previous, key);
                let after = self.peek(next, key);
                if before != after {
                    changed.push((bucket.clone(), after, before));
                }
            }
        }

        if include_children && self.proxies[&next].array_len.is_none() {
            for (key, next_child) in self.proxies[&next].values.clone() {
                let previous_child = self.peek(previous, &key);
                if let (Value::Object(before), Value::Object(after)) =
                    (&previous_child, &next_child)
                    && self.is_adoptable(*before, *after)
                {
                    self.update_child(*before, &key, &next_child, previous, source);
                    self.adopt_bindings(*before, *after, &key, previous, changed, false, None);
                }
            }
        }
    }

    fn update_child(
        &mut self,
        owner: Proxy,
        key: &str,
        value: &Value,
        parent: Proxy,
        source: Option<&str>,
    ) {
        let Some(mut group) = self.traces_at(owner, key, Some(parent)) else {
            return;
        };
        if source.is_some() {
            // The other signals still hold this child.
            let own = self.create_group(owner, Some(key));
            own.parent.set(Some(parent));
            self.take_traces(owner, &group, &own, source);
            group = own;
        }
        self.check_reactivity_map(owner, &group, key, value, &owner.into());
    }

    fn create_group(&mut self, owner: Proxy, position: Option<&str>) -> Traces {
        let group = TraceGroup::new(position);
        self.proxies
            .get_mut(&owner)
            .unwrap()
            .traces
            .insert(0, group.clone());
        group
    }

    fn unlink_group(&mut self, owner: Proxy, group: &Traces) {
        self.proxies
            .get_mut(&owner)
            .unwrap()
            .traces
            .retain(|current| !Rc::ptr_eq(current, group));
    }

    fn traces_at(&mut self, owner: Proxy, position: &str, parent: Option<Proxy>) -> Option<Traces> {
        let groups = self.proxies[&owner].traces.clone();
        let mut matched: Option<Traces> = None;
        for group in &groups {
            if !group.is_at(Some(position)) {
                continue;
            }
            if parent.is_some() && group.parent.get() == parent {
                matched = Some(group.clone());
                break;
            }
            if matched.as_ref().is_none_or(|matched| {
                matched.parent.get().is_some() && group.parent.get().is_none()
            }) {
                matched = Some(group.clone());
            }
        }
        let Some(parent) = parent else {
            return matched;
        };

        // Array methods and new arrays move an object without telling its groups.
        for group in &groups {
            let Some(path) = group.list.borrow().clone() else {
                continue;
            };
            let Some(list) = self
                .peek_proxy(&path)
                .filter(|list| self.proxies[list].array_len.is_some())
            else {
                continue;
            };
            let index = group.position.borrow().clone().unwrap();
            if matched
                .as_ref()
                .is_some_and(|matched| Rc::ptr_eq(matched, group))
                || self.peek(list, &index) == owner.into()
                || (matched.is_some() || list != parent)
                    && self
                        .array_values(list)
                        .is_some_and(|values| values.contains(&owner.into()))
            {
                continue;
            }
            if let Some(matched) = &matched {
                self.take_traces(owner, group, matched, None);
            } else {
                *group.position.borrow_mut() = Some(position.into());
                if list != parent {
                    *group.list.borrow_mut() = self
                        .hydro_to_reactive
                        .get(&Root::Proxy(parent))
                        .map(|source| source.0.clone());
                }
                matched = Some(group.clone());
            }
        }
        matched
    }

    fn peek_proxy(&self, path: &[String]) -> Option<Proxy> {
        path.iter().try_fold(self.root, |owner, key| {
            match self.proxies.get(&owner)?.values.get(key) {
                Some(Value::Object(proxy)) => Some(*proxy),
                _ => None,
            }
        })
    }

    fn take_traces(&mut self, owner: Proxy, from: &Traces, to: &Traces, source: Option<&str>) {
        let keep = |trace: &Trace| {
            let taken = source.is_none() || trace.borrow().source.as_deref() == source;
            if taken {
                self.add_trace(to, trace.clone());
            }
            !taken
        };
        from.entries.borrow_mut().retain(|_, entry| match entry {
            Entry::One(trace) => keep(trace),
            Entry::Many(nodes) => {
                let mut nodes = nodes.borrow_mut();
                nodes.retain(|_, changes| {
                    changes.retain(keep);
                    !changes.is_empty()
                });
                !nodes.is_empty()
            }
        });
        if from.is_empty() {
            self.unlink_group(owner, from);
        }
    }

    fn follow_primary(&mut self, owner: Proxy, key: &str, aliases: &[String]) {
        let mut traces = self.traces_at(owner, key, None);
        for alias in aliases.iter().filter(|alias| *alias != key) {
            let Some(group) = self.traces_at(owner, alias, None) else {
                continue;
            };
            if let Some(traces) = &traces {
                self.take_traces(owner, &group, traces, None);
            } else {
                *group.position.borrow_mut() = Some(key.into());
                traces = Some(group);
            }
        }
    }

    fn move_traces(&mut self, previous: Proxy, next: Proxy, group: &Traces, parent: Proxy) {
        self.unlink_group(previous, group);
        let position = group.position.borrow().clone();
        let groups = &mut self.proxies.get_mut(&next).unwrap().traces;
        let shared = groups
            .iter()
            .any(|current| current.is_at(position.as_deref()));
        group.parent.set(shared.then_some(parent));
        groups.insert(0, group.clone());
        group.retarget(next);
    }

    fn update_bound_nodes(
        &mut self,
        owner: Proxy,
        key: &str,
        value: &Value,
        previous: &Value,
        fresh: bool,
        followers: Option<&[String]>,
    ) {
        let mut group = None;
        if let Value::Object(previous_owner) = *previous {
            if let Some(followers) = followers {
                self.follow_primary(previous_owner, key, followers);
            }
            group = self.traces_at(previous_owner, key, Some(owner));
            if let Some(group) = &group {
                let dom_value = self.proxy_value(owner, value.clone());
                self.check_reactivity_map(previous_owner, group, key, &dom_value, previous);
                if let Value::Object(next) = *value
                    && !fresh
                {
                    self.move_traces(previous_owner, next, group, owner);
                }
            }
        }
        let mut groups = self.proxies[&owner].traces.clone();
        groups.retain(|own| group.as_ref().is_none_or(|group| !Rc::ptr_eq(group, own)));
        if groups.is_empty() {
            return;
        }
        let dom_value = self.proxy_value(owner, value.clone());
        let deferred = if owner == self.root {
            self.signal_schedules
                .get(key)
                .copied()
                .unwrap_or(self.global_schedule)
        } else {
            self.is_async(owner)
        };
        for group in groups {
            self.queue_dom_update(deferred, &group, key, &dom_value, previous);
        }
    }

    pub(super) fn write_key(&mut self, owner: Proxy, key: &str, value: Value) {
        let record = self.proxies.get_mut(&owner).unwrap();
        if let Some(length) = &mut record.array_len
            && let Ok(index) = key.parse::<usize>()
        {
            *length = (*length).max(index.saturating_add(1));
        }
        record.values.insert(key.into(), value);
    }

    /// Writes `undefined` first so observers and bindings see the removal.
    pub(super) fn drop_field(&mut self, owner: Proxy, key: &str) {
        self.set_key(owner, key, Value::Undefined);
        self.proxies.get_mut(&owner).unwrap().values.remove(key);
    }

    fn delete_key(&mut self, owner: Proxy, key: &str, old: Value) {
        let mut errors = Vec::new();
        self.proxies
            .get_mut(&owner)
            .unwrap()
            .traces
            .retain(|group| {
                group.entries.borrow_mut().remove(key);
                !group.is_empty()
            });
        let record = self.proxies.get_mut(&owner).unwrap();
        if let Some(length) = &mut record.array_len {
            if let Ok(index) = key.parse::<usize>()
                && index < *length
            {
                for source in index + 1..*length {
                    if let Some(value) = record.values.remove(&source.to_string()) {
                        record.values.insert((source - 1).to_string(), value);
                    } else {
                        record.values.remove(&(source - 1).to_string());
                    }
                }
                *length -= 1;
                record.values.remove(&length.to_string());
            }
        } else {
            record.values.remove(key);
            if owner == self.root {
                self.signal_schedules.remove(key);
            }
        }
        if let Some(map) = record.observers
            && let Some(bucket) = self.observer_maps.get_mut(&map).unwrap().remove(key)
        {
            self.attempt(&mut errors, |hydro| {
                hydro.notify_bucket(&bucket, &Value::Null, &old, None)
            });
            bucket.borrow_mut().clear();
        }
        self.attempt(&mut errors, |hydro| {
            if let Value::Object(proxy) = old {
                hydro.release_proxy(proxy, owner, key);
            } else {
                hydro.remove_bound(owner);
            }
        });
        if owner == self.root {
            self.take_reactive_source(&old, key);
            self.notify_renderer(owner, key);
        }
        report(errors);
    }

    fn release_proxy(&mut self, proxy: Proxy, owner: Proxy, key: &str) {
        let object = Root::Proxy(proxy);
        // Another signal still holds the object, so keep its observers and views.
        let held = self.hydro_to_reactive.get(&object).is_some_and(|primary| {
            owner != self.root || self.reactive_aliases.contains_key(&object) || primary.0[0] != key
        });
        if !held {
            if let Some(map) = self.proxies[&proxy].observers {
                let buckets = std::mem::take(self.observer_maps.get_mut(&map).unwrap());
                for bucket in buckets.values() {
                    self.cancel_notifications(bucket, None);
                }
            }
            self.proxies.get_mut(&proxy).unwrap().traces.clear();
        }
        self.remove_bound(proxy);
    }

    fn remove_bound(&mut self, proxy: Proxy) {
        let mut errors = Vec::new();
        for node in std::mem::take(&mut self.proxies.get_mut(&proxy).unwrap().bound) {
            self.attempt(&mut errors, |hydro| hydro.remove_element(node));
        }
        report(errors);
    }

    fn swap_bound_rows(&mut self, owner: Proxy, key: &str, old: &Value, new: &Value) -> bool {
        let (Value::Object(old), Value::Object(new)) = (old, new) else {
            return false;
        };
        let (Some(&old_node), Some(&new_node)) = (
            self.proxies[old].bound.first(),
            self.proxies[new].bound.first(),
        ) else {
            return false;
        };
        let Some(length) = self.proxies[&owner].array_len else {
            return false;
        };
        let Some(index) =
            (0..length).find(|index| self.peek(owner, &index.to_string()) == Value::Object(*new))
        else {
            return false;
        };
        self.write_key(owner, key, (*new).into());
        self.write_key(owner, &index.to_string(), (*old).into());
        if old_node != new_node {
            self.swap_nodes(old_node, new_node);
        }
        true
    }

    pub fn observe(&mut self, signal: &Reactive, handler: Handler) -> Subscription {
        let (owner, key) = self.reactive_parent(signal);
        self.observe_key(owner, &key, handler)
    }

    pub(super) fn observe_key(
        &mut self,
        owner: Proxy,
        key: &str,
        handler: Handler,
    ) -> Subscription {
        let map = if let Some(map) = self.proxies[&owner].observers {
            map
        } else {
            let map = ObserverMapId(self.id());
            self.proxies.get_mut(&owner).unwrap().observers = Some(map);
            self.observer_maps.insert(map, BTreeMap::new());
            map
        };
        self.subscribe(map, key, handler)
    }

    pub(super) fn subscribe_renderer(&mut self, key: &str, handler: Handler) -> Subscription {
        self.subscribe(RENDERER_SUBSCRIBERS, key, handler)
    }

    fn subscribe(&mut self, map: ObserverMapId, key: &str, handler: Handler) -> Subscription {
        let insertion = self.id();
        let bucket = self
            .observer_maps
            .get_mut(&map)
            .unwrap()
            .entry(key.into())
            .or_default()
            .clone();
        if !bucket.borrow().iter().any(|(_, saved)| *saved == handler) {
            bucket.borrow_mut().push((insertion, handler));
        }
        self.subscription(Stop::Observer {
            map,
            bucket,
            key: key.into(),
            handler,
        })
    }

    pub(super) fn subscription(&mut self, stop: Stop) -> Subscription {
        let subscription = Subscription(self.id());
        self.subscriptions.insert(subscription, stop);
        subscription
    }

    pub(super) fn observer_bucket(&self, owner: Proxy, key: &str) -> Option<ObserverBucket> {
        self.proxies[&owner]
            .observers
            .and_then(|map| self.observer_maps[&map].get(key))
            .cloned()
    }

    fn notify_bucket(
        &mut self,
        handlers: &ObserverBucket,
        new: &Value,
        old: &Value,
        mut called: Option<&mut HashSet<Handler>>,
    ) {
        let mut errors = Vec::new();
        for (_, handler) in handlers.borrow().clone() {
            if let Some(id) = self.handlers[&handler].invalidator
                && self.computations[&id].accepts_write(handlers)
            {
                self.invoke(handler, Call::Lifecycle);
            }
        }
        let mut cursor = 0;
        loop {
            let next = handlers
                .borrow()
                .iter()
                .find(|(insertion, _)| *insertion > cursor)
                .copied();
            let Some((insertion, handler)) = next else {
                break;
            };
            cursor = insertion;
            if self.handlers[&handler].invalidator.is_some() {
                continue;
            }
            if called
                .as_mut()
                .is_some_and(|called| !called.insert(handler))
                || self.defer_notification(handlers, handler, new, old)
            {
                continue;
            }
            let call = Call::Change {
                new: new.clone(),
                old: old.clone(),
            };
            if *new == Value::Null {
                self.attempt(&mut errors, |hydro| hydro.invoke(handler, call));
            } else {
                self.invoke(handler, call);
            }
        }
        report(errors);
    }

    fn notify_observers(&mut self, owner: Proxy, key: &str, new: &Value, old: &Value) {
        if let Some(handlers) = self.observer_bucket(owner, key) {
            self.notify_bucket(&handlers, new, old, None);
        }
    }

    fn notify_renderer(&mut self, owner: Proxy, key: &str) {
        self.call_renderer(owner, key, &Call::Lifecycle);
    }

    /// Unlike a reset to `null`, `unset()` ends the subscription.
    fn release_renderer(&mut self, owner: Proxy, key: &str) {
        self.call_renderer(owner, key, &Call::Released);
    }

    fn call_renderer(&mut self, owner: Proxy, key: &str, call: &Call) {
        if owner != self.root {
            return;
        }
        let Some(bucket) = self.observer_maps[&RENDERER_SUBSCRIBERS].get(key).cloned() else {
            return;
        };
        let handlers = bucket.borrow().clone();
        for (insertion, handler) in handlers {
            if bucket.borrow().contains(&(insertion, handler)) {
                self.invoke(handler, call.clone());
            }
        }
    }

    /// The stop function drops everything it captured, so holding it is free.
    pub fn stop_observing(&mut self, subscription: &Subscription) {
        match self.subscriptions.remove(subscription) {
            Some(Stop::Observer {
                map,
                bucket,
                key,
                handler,
            }) => {
                self.cancel_notifications(&bucket, Some(handler));
                bucket.borrow_mut().retain(|(_, saved)| *saved != handler);
                if bucket.borrow().is_empty()
                    && let Some(map) = self.observer_maps.get_mut(&map)
                    && map
                        .get(&key)
                        .is_some_and(|current| Rc::ptr_eq(current, &bucket))
                {
                    map.remove(&key);
                }
            }
            Some(Stop::Dom {
                handlers, handler, ..
            }) => {
                handlers.borrow_mut().retain(|&saved| saved != handler);
            }
            Some(Stop::Effect(stops)) => {
                for stop in stops {
                    self.stop_observing(&stop);
                }
            }
            None => {}
        }
    }

    pub fn unobserve(&mut self, signal: &Reactive) {
        let (owner, key) = self.reactive_parent(signal);
        if let Some(bucket) = self.observer_bucket(owner, &key) {
            self.cancel_notifications(&bucket, None);
            let map = self.proxies[&owner].observers.unwrap();
            self.observer_maps.get_mut(&map).unwrap().remove(&key);
        }
    }

    pub fn watch_effect(&mut self, handler: Handler) -> Subscription {
        let previous = self.tracker.replace(HashMap::new());
        let result = self.catch(|hydro| hydro.invoke(handler, Call::Lifecycle));
        let tracked = std::mem::replace(&mut self.tracker, previous).unwrap();
        if let Err(payload) = result {
            resume_unwind(payload);
        }
        let rerun = self.handler(
            "watchEffect",
            [Root::Handler(handler)],
            move |hydro, call| {
                if let Call::Change { new, .. } = call
                    && new != Value::Null
                {
                    hydro.invoke(handler, Call::Lifecycle);
                }
            },
        );
        let mut stops = Vec::new();
        for (proxy, keys) in tracked {
            for key in keys {
                let run = if proxy == self.root && self.readonly_keys.contains_key(&key) {
                    let source = key.clone();
                    self.handler(
                        "watch derived",
                        [Root::Handler(handler)],
                        move |hydro, call| {
                            if let Call::Change { new, .. } = call
                                && (new != Value::Null || hydro.readonly_keys.contains_key(&source))
                            {
                                hydro.invoke(handler, Call::Lifecycle);
                            }
                        },
                    )
                } else {
                    rerun
                };
                stops.push(self.observe_key(proxy, &key, run));
            }
        }
        self.subscription(Stop::Effect(stops))
    }

    pub fn ternary(
        &mut self,
        condition: &Reactive,
        yes: impl Into<Value>,
        no: impl Into<Value>,
    ) -> Reactive {
        let (yes, no) = (yes.into(), no.into());
        let captures: Vec<_> = [condition.root(), yes.root(), no.root()]
            .into_iter()
            .flatten()
            .collect();
        self.ternary_with(condition, captures, move |_, value| {
            if !matches!(value, Value::Promise(_)) && value.truthy() {
                yes.clone()
            } else {
                no.clone()
            }
        })
    }

    pub fn ternary_with(
        &mut self,
        condition: &Reactive,
        mut captures: Vec<Root>,
        select: impl Fn(&mut Self, Value) -> Value + 'static,
    ) -> Reactive {
        let condition_value = self.get_value(condition);
        let initial = select(self, condition_value);
        let result = self.reactive(initial);
        let derived = result.clone();
        let key = condition.0[0].clone();
        captures.extend(result.root());
        let handler = self.handler("ternary", captures, move |hydro, call| {
            if let Call::Change { new, .. } = call {
                if new == Value::Null && !hydro.readonly_keys.contains_key(&key) {
                    hydro.unset(&derived);
                } else {
                    let value = select(hydro, new);
                    if hydro.get_value(&derived) != value {
                        hydro.set(&derived, value);
                    }
                }
            }
        });
        let subscription = self.observe(condition, handler);
        self.reactive_handles
            .get_mut(&result.1.unwrap())
            .unwrap()
            .disposer = Some((subscription, false));
        result
    }

    pub fn get_attribute_bindings(&self, element: Node) -> Vec<AttributeBinding> {
        self.nodes
            .get(&element)
            .and_then(|record| record.traces.as_ref())
            .into_iter()
            .flatten()
            .map(|trace| {
                let change = trace.borrow();
                let owner = Root::Proxy(change.owner);
                let alias = change.source.as_ref().and_then(|source| {
                    let aliases = self.reactive_aliases.get(&owner)?;
                    aliases.iter().find(|(key, _)| key == source)
                });
                AttributeBinding {
                    attribute: change.attribute.clone(),
                    source: alias
                        .map(|(_, signal)| signal)
                        .or_else(|| self.hydro_to_reactive.get(&owner))
                        .cloned(),
                }
            })
            .collect()
    }

    pub(super) fn set_trace(
        &mut self,
        node: Node,
        path: &[String],
        owner: Proxy,
        attribute: Option<&str>,
        range: Option<Range<usize>>,
        compiled: bool,
    ) -> Trace {
        let (key, parents) = path.split_last().unwrap();
        let source = parents.first().filter(|root| {
            self.peek(self.root, root)
                .root()
                .is_some_and(|owner| self.reactive_aliases.contains_key(&owner))
        });
        let trace = Rc::new(RefCell::new(Change {
            owner,
            key: key.clone(),
            node,
            node_slot: false,
            range,
            attribute: attribute.map(str::to_owned),
            source: source.cloned(),
            compiled,
        }));
        self.track_change(node, trace.clone());
        let position = parents.last().map(String::as_str);
        let group = self.proxies[&owner]
            .traces
            .iter()
            .find(|group| group.is_at(position))
            .cloned()
            .unwrap_or_else(|| {
                let group = self.create_group(owner, position);
                if parents.len() > 1 && position.is_some_and(is_index) {
                    *group.list.borrow_mut() = Some(parents[..parents.len() - 1].to_vec());
                }
                group
            });
        let before = group.entry(key);
        let added = match &before {
            Some(Entry::One(first)) => first.borrow().node != node,
            Some(Entry::Many(nodes)) => !nodes.borrow().contains_key(&node),
            None => false,
        };
        if let Some(queue) = self.add_trace(&group, trace.clone())
            && added
        {
            let mut queue = queue.borrow_mut();
            let last = queue.last.clone();
            queue.added.insert(node, last);
        }
        trace
    }

    /// A second binding turns a single change into a map, which takes over its queue.
    fn add_trace(&self, group: &Traces, trace: Trace) -> Option<Rc<RefCell<DomQueue>>> {
        let key = trace.borrow().key.clone();
        let before = group.entry(&key);
        group.add(trace);
        let queue = self.dom_queue(&before?)?;
        queue.borrow_mut().entry = group.entry(&key)?;
        Some(queue)
    }

    fn dom_queue(&self, entry: &Entry) -> Option<Rc<RefCell<DomQueue>>> {
        self.dom_queues
            .iter()
            .find(|queue| queue.borrow().entry.is(entry))
            .cloned()
    }

    fn remove_dom_queue(&mut self, queue: &Rc<RefCell<DomQueue>>) {
        self.dom_queues.retain(|other| !Rc::ptr_eq(other, queue));
    }

    fn track_change(&mut self, node: Node, trace: Trace) {
        let traces = &mut self.nodes.get_mut(&node).unwrap().traces;
        traces.get_or_insert_default().push(trace);
    }

    fn untrack_changes(&mut self, node: Node, changes: &[Trace]) {
        let traces = &mut self.nodes.get_mut(&node).unwrap().traces;
        let Some(all) = traces else { return };
        all.retain(|trace| !changes.iter().any(|dropped| Rc::ptr_eq(trace, dropped)));
        if all.is_empty() {
            *traces = None;
        }
    }

    fn still_tracked(&self, node: Node, trace: &Trace) -> bool {
        self.nodes[&node]
            .traces
            .as_ref()
            .is_some_and(|all| all.iter().any(|other| Rc::ptr_eq(other, trace)))
    }

    pub(super) fn bind_node_slot(&mut self, node: Node, path: &[String], owner: Proxy) {
        self.set_trace(node, path, owner, None, None, false)
            .borrow_mut()
            .node_slot = true;
    }

    /// Parsing a text or attribute again rewrites what its old bindings index into.
    pub(super) fn release_parsed_text(&mut self, node: Node, attribute: Option<&str>) {
        let Some(all) = &self.nodes[&node].traces else {
            return;
        };
        let stale: Changes = all
            .iter()
            .filter(|trace| {
                let change = trace.borrow();
                !change.node_slot && change.attribute.as_deref() == attribute
            })
            .cloned()
            .collect();
        if stale.is_empty() {
            return;
        }
        self.untrack_changes(node, &stale);
        for trace in &stale {
            let owner = trace.borrow().owner;
            if let Some(proxy) = self.proxies.get_mut(&owner) {
                proxy.traces.retain(|group| {
                    group.remove_change(trace);
                    !group.is_empty()
                });
            }
        }
    }

    pub(super) fn remove_trace(&mut self, node: Node, owner: Proxy, key: &str) {
        self.proxies
            .get_mut(&owner)
            .unwrap()
            .traces
            .retain(|group| {
                group.remove_node(key, node);
                !group.is_empty()
            });
    }

    pub fn bound_text(&mut self, signal: &Reactive) -> Node {
        let (owner, key) = self.reactive_parent(signal);
        let value = self.get_key(owner, &key);
        if let Value::Node(node) = value {
            self.bind_node_slot(node, &signal.0, owner);
            return node;
        }
        let node = self.text(&self.text_of(&value));
        self.set_trace(node, &signal.0, owner, None, None, false);
        node
    }

    pub(super) fn stringify(&self, value: &Value) -> String {
        match value {
            Value::Undefined => "undefined".into(),
            Value::Null => "null".into(),
            Value::Bool(value) => value.to_string(),
            Value::Number(value) => value.to_string(),
            Value::String(value) => value.clone(),
            Value::Node(_) => "[object Node]".into(),
            Value::Promise(_) => "[object Promise]".into(),
            Value::Function(handler) => self.handlers[handler].source.clone(),
            Value::Event(_) => "[object Object]".into(),
            Value::Object(proxy) => self.array_values(*proxy).map_or_else(
                || "[object Object]".into(),
                |values| {
                    values
                        .iter()
                        .map(|value| self.text_value(value))
                        .collect::<Vec<_>>()
                        .join(",")
                },
            ),
        }
    }

    pub(super) fn text_value(&self, value: &Value) -> String {
        if value.is_nullish() {
            String::new()
        } else {
            self.stringify(value)
        }
    }

    pub(super) fn text_of(&self, value: &Value) -> String {
        if value.is_object() {
            self.json_value(value, &mut HashSet::new()).to_string()
        } else {
            self.text_value(value)
        }
    }

    fn json_value(&self, value: &Value, seen: &mut HashSet<Proxy>) -> serde_json::Value {
        use serde_json::Value as Json;
        match value {
            Value::Object(proxy) => {
                assert!(
                    seen.insert(*proxy),
                    "cyclic reactive data cannot be stringified as JSON"
                );
                let result = if let Some(values) = self.array_values(*proxy) {
                    Json::Array(
                        values
                            .iter()
                            .map(|value| self.json_value(value, seen))
                            .collect(),
                    )
                } else {
                    Json::Object(
                        self.proxies[proxy]
                            .values
                            .iter()
                            .filter(|(_, value)| {
                                !matches!(value, Value::Undefined | Value::Function(_))
                            })
                            .map(|(key, value)| (key.clone(), self.json_value(value, seen)))
                            .collect(),
                    )
                };
                seen.remove(proxy);
                result
            }
            Value::String(value) => Json::String(value.clone()),
            Value::Bool(value) => Json::Bool(*value),
            Value::Number(value) if value.fract() == 0.0 && value.abs() < (1u64 << 53) as f64 => {
                Json::from(*value as i64)
            }
            Value::Number(value) => Json::from(*value),
            Value::Node(_) | Value::Promise(_) | Value::Event(_) => {
                Json::Object(Default::default())
            }
            _ => Json::Null,
        }
    }

    pub(super) fn array_values(&self, proxy: Proxy) -> Option<Vec<Value>> {
        (0..self.proxies[&proxy].array_len?)
            .map(|index| Some(self.peek(proxy, &index.to_string())))
            .collect()
    }

    fn check_reactivity_map(
        &mut self,
        owner: Proxy,
        group: &Traces,
        key: &str,
        value: &Value,
        old: &Value,
    ) {
        let deferred = self.is_async(owner);
        self.queue_dom_update(deferred, group, key, value, old);
        if let Value::Object(next) = *value {
            let keys: Vec<_> = {
                let values = &self.proxies[&next].values;
                let entries = group.entries.borrow();
                entries
                    .keys()
                    .filter(|name| {
                        values.contains_key(*name)
                            || (name.as_str() != key
                                && self.proxies[&owner].values.contains_key(*name))
                    })
                    .cloned()
                    .collect()
            };
            for key in keys {
                let value = self.read(next, &key);
                let old_value = match *old {
                    Value::Object(proxy) => self.read(proxy, &key),
                    _ => Value::Undefined,
                };
                let old = if old_value.truthy() { &old_value } else { old };
                self.queue_dom_update(deferred, group, &key, &value, old);
            }
        }
    }

    fn queue_dom_update(
        &mut self,
        deferred: bool,
        group: &Traces,
        key: &str,
        value: &Value,
        old: &Value,
    ) {
        let Some(entry) = group.entry(key) else {
            return;
        };
        let update = DomUpdate {
            deferred,
            group: group.clone(),
            key: key.into(),
            entry,
            value: value.clone(),
            old: old.clone(),
        };
        if let Some(update) = self.defer_publication(update) {
            self.publish_dom_update(update);
        }
    }

    pub(super) fn publish_dom_update(&mut self, update: DomUpdate) {
        let queue = self.dom_queue(&update.entry);
        if !update.deferred {
            let mut update = update;
            if let Some(queue) = &queue {
                // Cancels the older tasks, so replace what is mounted now.
                self.remove_dom_queue(queue);
                update.old = queue.borrow().previous.clone();
            }
            self.update_dom(&update, queue.as_deref(), usize::MAX);
            return;
        }

        if let Some(queue) = &queue {
            let queue = queue.borrow();
            let mut last = queue.last.borrow_mut();
            if last.order == self.task_order
                && update.entry.is_whole_text()
                && last.value.is_primitive()
                && update.value.is_primitive()
            {
                last.value = update.value;
                return;
            }
        }

        let DomUpdate {
            group,
            key,
            entry,
            value,
            old,
            ..
        } = update;
        let order = self.task_order + 1;
        let task = Rc::new(RefCell::new(DomTask { value, order }));
        let queue = if let Some(queue) = queue {
            queue.borrow_mut().last = task.clone();
            queue
        } else {
            let queue = Rc::new(RefCell::new(DomQueue {
                entry,
                previous: old,
                last: task.clone(),
                added: HashMap::new(),
            }));
            self.dom_queues.push(queue.clone());
            queue
        };
        let captured = (group.clone(), queue.clone(), task.clone());
        self.schedule_with(
            move || {
                let (group, queue, task) = &captured;
                let mut roots = group.roots();
                roots.extend(queue.borrow().roots());
                roots.extend(task.borrow().value.root());
                roots
            },
            move |hydro| hydro.run_dom_task(group, key, &queue, &task),
        );
    }

    fn run_dom_task(
        &mut self,
        group: Traces,
        key: String,
        queue: &Rc<RefCell<DomQueue>>,
        task: &Rc<RefCell<DomTask>>,
    ) {
        if !self.dom_queues.iter().any(|other| Rc::ptr_eq(other, queue)) {
            return;
        }
        let DomTask { value, order } = task.borrow().clone();
        let entry = queue.borrow().entry.clone();
        let old = std::mem::replace(&mut queue.borrow_mut().previous, value.clone());
        if Rc::ptr_eq(&queue.borrow().last, task) {
            self.remove_dom_queue(queue);
        }
        let update = DomUpdate {
            deferred: true,
            group,
            key,
            entry,
            value,
            old,
        };
        self.update_dom(&update, Some(queue.as_ref()), order);
    }

    fn update_dom(&mut self, update: &DomUpdate, queue: Option<&RefCell<DomQueue>>, order: usize) {
        let DomUpdate {
            group,
            key,
            entry,
            value,
            old,
            ..
        } = update;
        let mut errors = Vec::new();
        let mut replaced = Vec::new();
        let emptied = match entry {
            Entry::One(trace) => {
                let node = trace.borrow().node;
                if update.deferred && !self.still_tracked(node, trace) {
                    return;
                }
                self.apply_node_changes(
                    node,
                    std::slice::from_ref(trace),
                    value,
                    old,
                    &mut replaced,
                    &mut errors,
                )
                .is_none()
            }
            Entry::Many(nodes) => {
                let snapshot = nodes.borrow().clone();
                let mut rekeyed = Vec::new();
                for (node, changes) in snapshot {
                    if update.deferred && !self.still_tracked(node, &changes[0]) {
                        continue;
                    }
                    let initial = queue.and_then(|queue| queue.borrow().added.get(&node).cloned());
                    if let Some(initial) = &initial {
                        if order <= initial.borrow().order {
                            continue;
                        }
                        queue.unwrap().borrow_mut().added.remove(&node);
                    }
                    let initial = initial.map(|task| task.borrow().value.clone());
                    let next = self.apply_node_changes(
                        node,
                        &changes,
                        value,
                        initial.as_ref().unwrap_or(old),
                        &mut replaced,
                        &mut errors,
                    );
                    if next != Some(node) {
                        rekeyed.push((node, next, changes));
                    }
                }
                let mut nodes = nodes.borrow_mut();
                for (previous, next, changes) in rekeyed {
                    nodes.remove(&previous);
                    if let Some(node) = next {
                        nodes.entry(node).or_default().extend(changes);
                    }
                }
                nodes.is_empty()
            }
        };
        // A node bound since the update was queued may own the key by now.
        if emptied && group.entry(key).is_some_and(|current| current.is(entry)) {
            group.entries.borrow_mut().remove(key);
        }
        for node in replaced {
            self.purge_detached(node);
        }
        report(errors);
    }

    fn awaiting_mount(&self, node: Node) -> bool {
        self.pending_renders.iter().any(|(handle, candidate)| {
            if !self.unmounts.contains_key(handle) {
                return false;
            }
            let root = match candidate {
                RenderCandidate::Node(root) => *root,
                RenderCandidate::Signal(signal) => {
                    let (key, path) = signal.0.split_last().unwrap();
                    let Some(owner) = self.peek_proxy(path) else {
                        return false;
                    };
                    let Value::Node(root) = self.peek(owner, key) else {
                        return false;
                    };
                    root
                }
            };
            self.contains(root, node)
        })
    }

    fn apply_node_changes(
        &mut self,
        node: Node,
        changes: &[Trace],
        value: &Value,
        old: &Value,
        replaced: &mut Vec<Node>,
        errors: &mut Errors,
    ) -> Option<Node> {
        if !self.ignore_is_connected && !self.is_connected(node) && !self.awaiting_mount(node) {
            self.untrack_changes(node, changes);
            return None;
        }
        let replacement = match *value {
            Value::Node(next) if !changes[0].borrow().compiled => Some(next),
            _ if changes[0].borrow().node_slot => Some(self.text(&self.text_of(value))),
            _ => None,
        };
        if let Some(next) = replacement {
            if next == node {
                return Some(node);
            }
            let mut owner = None;
            if self.replace_pending_root(node, next) {
                self.run_lifecycle(node, true, errors);
            } else {
                if self.parent(node).is_some() {
                    owner = self.move_render_root(node, next);
                }
                self.replace_element(next, node, errors);
            }
            replaced.push(node);
            self.untrack_changes(node, changes);
            if self.nodes[&next].kind == NodeKind::Fragment
                || owner.is_some_and(|owner| !self.nodes[&next].render_owner.ptr_eq(&owner))
            {
                return None;
            }
            for trace in changes {
                let mut change = trace.borrow_mut();
                change.node = next;
                change.node_slot = matches!(value, Value::Node(_));
                change.range = None;
                self.track_change(next, trace.clone());
            }
            return Some(next);
        }
        for trace in changes {
            let (range, attribute, compiled) = {
                let change = trace.borrow();
                (
                    change.range.clone(),
                    change.attribute.clone(),
                    change.compiled,
                )
            };
            let text_node = matches!(self.nodes[&node].kind, NodeKind::Text(_));
            let length = if compiled && (value.is_object() || matches!(value, Value::Function(_))) {
                self.set_attribute(node, attribute.as_deref().unwrap(), None);
                0
            } else if text_node {
                #[cfg(test)]
                {
                    self.text_writes += 1;
                }
                let next = self.text_of(value);
                let NodeKind::Text(text) = &mut self.nodes.get_mut(&node).unwrap().kind else {
                    unreachable!()
                };
                let Some(range) = &range else {
                    *text = next;
                    continue;
                };
                replace_range(text, range, &next);
                next.len()
            } else {
                let Some(key) = attribute.as_deref() else {
                    continue;
                };
                if key == "two-way" {
                    if self.is_form_field(node) {
                        self.write_two_way(node, value, false);
                    }
                    continue;
                }
                if value.listener().is_some() {
                    self.bind_event(node, key, value, old, true);
                    continue;
                }
                if let Value::Object(proxy) = *value {
                    let names: Vec<_> = self.proxies[&proxy].values.keys().cloned().collect();
                    for name in names {
                        let next = self.read(proxy, &name);
                        if next.listener().is_some() {
                            let before = match *old {
                                Value::Object(old) => self.read(old, &name),
                                _ => Value::Undefined,
                            };
                            self.bind_event(node, &name, &next, &before, false);
                        } else {
                            self.write_attribute(node, &name, &next);
                        }
                    }
                    continue;
                }
                if let Some(listener) = old.listener() {
                    self.unlisten(
                        node,
                        key.strip_prefix("on").unwrap_or(key),
                        listener.handler,
                    );
                }
                let printed = self.stringify(value);
                let mut attr = self.attribute(node, key).unwrap_or_default().to_owned();
                if attr.is_empty() {
                    attr.clone_from(&printed);
                } else {
                    replace_range(&mut attr, range.as_ref().unwrap_or(&(0..0)), &printed);
                }
                let written = if attr == printed {
                    value.clone()
                } else {
                    attr.into()
                };
                if self.write_attribute(node, key, &written) && !is_boolean(key, &written) {
                    printed.len()
                } else {
                    0
                }
            };

            let Some(range) = range else {
                continue;
            };
            let difference = (range.start + length) as isize - range.end as isize;
            if difference == 0 {
                continue;
            }
            trace.borrow_mut().range = Some(range.start..range.start + length);
            // Only later markers in the same text or attribute need to shift.
            for later in self.nodes[&node]
                .traces
                .iter()
                .flatten()
                .skip_while(|current| !Rc::ptr_eq(trace, current))
                .filter(|current| !Rc::ptr_eq(trace, current))
            {
                let mut later = later.borrow_mut();
                if (text_node || later.attribute == attribute)
                    && let Some(range) = &mut later.range
                {
                    range.start = range.start.saturating_add_signed(difference);
                    range.end = range.end.saturating_add_signed(difference);
                }
            }
        }
        Some(node)
    }
}

/// Scheduled writes of one entry, listed in `dom_queues` until the last one ran.
pub(super) struct DomQueue {
    entry: Entry,
    /// What the DOM shows until the next task of this queue runs.
    previous: Value,
    last: Rc<RefCell<DomTask>>,
    /// Nodes bound while tasks were pending already show the value of that task.
    added: HashMap<Node, Rc<RefCell<DomTask>>>,
}

impl DomQueue {
    fn roots(&self) -> Vec<Root> {
        let mut roots = self.entry.roots();
        roots.extend(self.previous.root());
        roots
    }
}

#[derive(Clone)]
struct DomTask {
    value: Value,
    order: usize,
}

pub(super) struct DomUpdate {
    pub deferred: bool,
    pub group: Traces,
    pub key: String,
    pub entry: Entry,
    pub value: Value,
    pub old: Value,
}

impl DomUpdate {
    pub(super) fn roots(&self) -> Vec<Root> {
        let mut roots = self.group.roots();
        roots.extend(self.entry.roots());
        roots.extend([&self.value, &self.old].into_iter().filter_map(Value::root));
        roots
    }
}

fn is_index(position: &str) -> bool {
    position
        .parse::<u32>()
        .is_ok_and(|index| index.to_string() == position)
}

fn replace_range(value: &mut String, range: &Range<usize>, next: &str) {
    let start = value.floor_char_boundary(range.start.min(value.len()));
    let end = value
        .floor_char_boundary(range.end.min(value.len()))
        .max(start);
    value.replace_range(start..end, next);
}
