use super::*;
use std::cell::RefCell;

pub(super) type Tracker = HashMap<Proxy, BTreeSet<String>>;
pub(super) type Trace = Rc<RefCell<Change>>;
pub(super) type TraceMap = Rc<RefCell<BTreeMap<String, Entry>>>;
type Entry = Rc<RefCell<ByNode>>;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AttributeBinding {
    pub attribute: Option<String>,
    pub source: Option<Reactive>,
}

pub(super) struct Change {
    pub owner: Proxy,
    pub key: String,
    attribute: Option<String>,
    start: usize,
    end: usize,
}

#[derive(Clone)]
pub(super) enum Changes {
    One(Trace),
    Many(Vec<Trace>),
}

impl Changes {
    pub(super) fn as_slice(&self) -> &[Trace] {
        match self {
            Self::One(trace) => std::slice::from_ref(trace),
            Self::Many(traces) => traces,
        }
    }

    fn push(&mut self, trace: Trace) {
        match self {
            Self::One(previous) => *self = Self::Many(vec![previous.clone(), trace]),
            Self::Many(traces) => traces.push(trace),
        }
    }
}

pub(super) enum ByNode {
    One(Node, Changes),
    Many(BTreeMap<Node, Changes>),
}

impl ByNode {
    fn retarget(&self, owner: Proxy) {
        let retarget = |changes: &Changes| {
            for trace in changes.as_slice() {
                trace.borrow_mut().owner = owner;
            }
        };
        match self {
            Self::One(_, changes) => retarget(changes),
            Self::Many(nodes) => nodes.values().for_each(retarget),
        }
    }

    fn roots(&self) -> Vec<Root> {
        let mut roots = Vec::new();
        let mut add = |node, changes: &Changes| {
            roots.push(Root::Node(node));
            roots.extend(
                changes
                    .as_slice()
                    .iter()
                    .map(|trace| Root::Proxy(trace.borrow().owner)),
            );
        };
        match self {
            Self::One(node, changes) => add(*node, changes),
            Self::Many(nodes) => nodes.iter().for_each(|(&node, changes)| add(node, changes)),
        }
        roots
    }

    fn insert(&mut self, node: Node, trace: Trace) {
        match self {
            Self::One(old, changes) if *old == node => changes.push(trace),
            Self::One(old, changes) => {
                *self = Self::Many(BTreeMap::from([
                    (*old, changes.clone()),
                    (node, Changes::One(trace)),
                ]));
            }
            Self::Many(nodes) => {
                nodes
                    .entry(node)
                    .and_modify(|changes| changes.push(trace.clone()))
                    .or_insert(Changes::One(trace));
            }
        }
    }
}

pub(super) fn map_roots(map: &TraceMap) -> Vec<Root> {
    map.borrow()
        .values()
        .flat_map(|entry| entry.borrow().roots())
        .collect()
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Subscription(usize);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct ObserverMapId(usize);

type ObserverBucket = Rc<RefCell<Vec<(usize, Handler)>>>;
type ObserverChange = (ObserverBucket, Value, Value);
pub(super) type ObserverMap = BTreeMap<String, ObserverBucket>;

#[derive(Clone)]
pub(super) enum Stop {
    Observer {
        map: ObserverMapId,
        key: String,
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
                async_update: self.global_schedule,
                ..ProxyRecord::default()
            },
        );
        proxy
    }

    pub fn reactive(&mut self, value: impl Into<Value>) -> Reactive {
        let key = loop {
            let key = format!("hydror{}", self.next_slot);
            self.next_slot += 1;
            if !self.proxies[&self.root].values.contains_key(&key) {
                break key;
            }
        };
        let value = value.into();
        let object = matches!(value, Value::Object(_) | Value::Node(_) | Value::Promise(_));
        if self.tracker.is_none() && !object && !matches!(value, Value::Null | Value::Undefined) {
            self.write_key(self.root, &key, value);
        } else {
            self.set_key(self.root, &key, value);
        }
        let id = ReactiveId(self.id());
        self.reactive_handles.insert(
            id,
            ReactiveRecord {
                base: id,
                cached: None,
                disposer: None,
            },
        );
        let signal = Reactive(vec![key], Some(id), false);
        if object && let Some(root) = self.get_key(self.root, &signal.0[0]).root() {
            self.hydro_to_reactive.insert(root, signal.clone());
        }
        signal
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
                self.reactive_handles.insert(
                    child,
                    ReactiveRecord {
                        base,
                        cached: None,
                        disposer: None,
                    },
                );
                self.reactive_handles.get_mut(&id).unwrap().cached = Some((key, child));
                next.1 = Some(child);
            }
        }
        next
    }

    pub fn get_key(&mut self, owner: Proxy, key: &str) -> Value {
        self.track(owner, key);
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

    fn peek(&self, owner: Proxy, key: &str) -> Value {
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
        let (owner, key) = self.setter_parent(signal);
        self.set_key(owner, &key, value);
    }

    pub fn set_object(
        &mut self,
        signal: &Reactive,
        values: impl IntoIterator<Item = (impl Into<String>, Value)>,
    ) {
        let (owner, key) = self.setter_parent(signal);
        let value = self.object(values);
        self.assign_key(owner, &key, value.into(), true);
    }

    pub fn set_array(&mut self, signal: &Reactive, values: impl IntoIterator<Item = Value>) {
        let (owner, key) = self.setter_parent(signal);
        self.set_array_key(owner, &key, values);
    }

    pub(super) fn set_array_key(
        &mut self,
        owner: Proxy,
        key: &str,
        values: impl IntoIterator<Item = Value>,
    ) {
        let value = self.array(values);
        self.assign_key(owner, key, value.into(), true);
    }

    pub fn update(&mut self, signal: &Reactive, f: impl FnOnce(Value) -> Value) {
        let (owner, key) = self.setter_parent(signal);
        let previous = self.get_key(owner, &key);
        let next = f(previous);
        if !matches!(next, Value::Null | Value::Undefined) {
            self.set_key(owner, &key, next);
        }
    }

    pub fn unset(&mut self, signal: &Reactive) {
        if let Some(id) = signal.1
            && let Some((subscription, done)) = self
                .reactive_handles
                .get_mut(&id)
                .and_then(|record| record.disposer.as_mut())
        {
            if *done {
                return;
            }
            let subscription = *subscription;
            *done = true;
            self.stop_observing(&subscription);
        }
        let (owner, key) = self.reactive_parent(signal);
        let previous = self.get_key(owner, &key);
        self.set_key(owner, &key, Value::Null);
        if owner == self.root
            && let Some(previous) = previous.root()
        {
            self.hydro_to_reactive.remove(&previous);
        }
    }

    pub fn set_async_update(&mut self, signal: &Reactive, enabled: bool) {
        let (owner, _) = self.reactive_parent(signal);
        self.proxies.get_mut(&owner).unwrap().async_update = enabled;
    }

    pub fn set_global_schedule(&mut self, enabled: bool) {
        self.global_schedule = enabled;
        let mut pending = vec![self.root];
        let mut seen = HashSet::new();
        while let Some(proxy) = pending.pop() {
            if seen.insert(proxy) {
                let record = self.proxies.get_mut(&proxy).unwrap();
                record.async_update = enabled;
                pending.extend(record.values.values().filter_map(|value| match value {
                    Value::Object(proxy) => Some(*proxy),
                    _ => None,
                }));
            }
        }
    }

    pub fn set_key(&mut self, owner: Proxy, key: &str, value: impl Into<Value>) {
        self.assign_key(owner, key, value.into(), false);
    }

    fn assign_key(&mut self, owner: Proxy, key: &str, value: Value, fresh: bool) {
        let old = self.get_key(owner, key);
        if old == value {
            return;
        }
        if value == Value::Null {
            self.delete_key(owner, key, old);
            return;
        }
        if let Value::Promise(promise) = value {
            self.assign_promise(owner, key, promise);
            return;
        }
        if !self.reuse_elements && self.swap_bound_rows(owner, key, &old, &value) {
            return;
        }
        self.write_key(owner, key, value.clone());
        let old_proxy = match old {
            Value::Object(proxy) => Some(proxy),
            _ => None,
        };
        let old_map = old_proxy.and_then(|proxy| self.proxies[&proxy].traces.clone());
        if old_map.is_some() || self.proxies[&owner].traces.is_some() {
            let dom_value = self.proxy_value(owner, value.clone());
            self.check_reactivity_map(
                if old_map.is_some() {
                    old_proxy.unwrap()
                } else {
                    owner
                },
                key,
                &dom_value,
                &old,
            );
        }
        let mut changed = Vec::new();
        if fresh
            && self.reuse_elements
            && let (Some(previous), Value::Object(next)) = (old_proxy, &value)
            && self.is_adoptable(previous, *next)
        {
            let old_root = Root::Proxy(previous);
            if owner == self.root
                && self
                    .hydro_to_reactive
                    .get(&old_root)
                    .is_some_and(|source| source.0[0] == key)
                && let Some(source) = self.hydro_to_reactive.remove(&old_root)
            {
                self.hydro_to_reactive.insert(Root::Proxy(*next), source);
            }
            self.adopt_bindings(previous, *next, true, &mut changed);
        } else if let (Some(previous), Some(map), Value::Object(next)) =
            (old_proxy, old_map, &value)
        {
            if self.reuse_elements {
                self.proxies.get_mut(&previous).unwrap().swap = Some(map);
            }
            let replacement = self
                .proxies
                .get_mut(next)
                .unwrap()
                .swap
                .take()
                .or_else(|| self.proxies[next].traces.clone());
            self.proxies.get_mut(&previous).unwrap().traces = replacement;
        }
        self.notify_observers(owner, key, value, old.clone());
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
                self.notify_bucket(&bucket, &after, &before, |handler| called.insert(handler));
            }
        }
        if !self.reuse_elements
            && let Some(proxy) = old_proxy
        {
            self.clean_proxy(proxy);
        }
    }

    fn is_adoptable(&self, previous: Proxy, next: Proxy) -> bool {
        previous != next
            && self.proxies[&previous].array_len.is_some()
                == self.proxies[&next].array_len.is_some()
    }

    fn adopt_bindings(
        &mut self,
        previous: Proxy,
        next: Proxy,
        include_children: bool,
        changed: &mut Vec<ObserverChange>,
    ) {
        if self.proxies[&next].traces.is_some() || !self.proxies[&next].bound.is_empty() {
            return;
        }
        let before = self.proxies.get_mut(&previous).unwrap();
        let traces = before.traces.take();
        let bound = std::mem::take(&mut before.bound);
        if let Some(traces) = &traces {
            for entry in traces.borrow().values() {
                entry.borrow().retarget(next);
            }
        }
        for node in &bound {
            for proxy in &mut self.nodes.get_mut(node).unwrap().bound {
                if *proxy == previous {
                    *proxy = next;
                }
            }
        }
        let replacement = self.proxies.get_mut(&next).unwrap();
        replacement.traces = traces;
        replacement.bound = bound;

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
                    self.check_reactivity_map(*before, &key, &next_child, &previous_child);
                    self.adopt_bindings(*before, *after, false, changed);
                }
            }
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

    fn delete_key(&mut self, owner: Proxy, key: &str, old: Value) {
        let record = self.proxies.get_mut(&owner).unwrap();
        if let Some(map) = &record.traces {
            map.borrow_mut().remove(key);
            if map.borrow().is_empty() {
                record.traces = None;
            }
        }
        self.notify_observers(owner, key, Value::Null, old.clone());
        self.remove_observer_key(owner, key);
        if let Value::Object(proxy) = old {
            self.clean_proxy(proxy);
        } else {
            self.remove_bound(owner);
        }
        let record = self.proxies.get_mut(&owner).unwrap();
        if let Some(length) = &mut record.array_len
            && let Ok(index) = key.parse::<usize>()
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
        } else {
            record.values.remove(key);
        }
    }

    fn clean_proxy(&mut self, proxy: Proxy) {
        let record = self.proxies.get_mut(&proxy).unwrap();
        if let Some(map) = record.observers {
            self.observer_maps.get_mut(&map).unwrap().clear();
        }
        record.traces = None;
        self.remove_bound(proxy);
    }

    fn remove_bound(&mut self, proxy: Proxy) {
        for node in std::mem::take(&mut self.proxies.get_mut(&proxy).unwrap().bound) {
            self.remove_element(node);
        }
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
        self.swap_nodes(old_node, new_node);
        true
    }

    pub fn observe(&mut self, signal: &Reactive, handler: Handler) -> Subscription {
        let (owner, key) = self.reactive_parent(signal);
        let map = self.register_observer(owner, &key, handler);
        self.subscription(Stop::Observer { map, key, handler })
    }

    fn subscription(&mut self, stop: Stop) -> Subscription {
        let subscription = Subscription(self.id());
        self.subscriptions.insert(subscription, stop);
        subscription
    }

    fn register_observer(&mut self, owner: Proxy, key: &str, handler: Handler) -> ObserverMapId {
        let map = if let Some(map) = self.proxies[&owner].observers {
            map
        } else {
            let map = ObserverMapId(self.id());
            self.proxies.get_mut(&owner).unwrap().observers = Some(map);
            self.observer_maps.insert(map, BTreeMap::new());
            map
        };
        let insertion = self.id();
        let handlers = self
            .observer_maps
            .get_mut(&map)
            .unwrap()
            .entry(key.into())
            .or_default();
        let mut handlers = handlers.borrow_mut();
        if !handlers.iter().any(|(_, saved)| *saved == handler) {
            handlers.push((insertion, handler));
        }
        map
    }

    fn remove_observer_key(&mut self, owner: Proxy, key: &str) {
        if let Some(map) = self.proxies[&owner].observers {
            self.observer_maps.get_mut(&map).unwrap().remove(key);
        }
    }

    fn observer_bucket(&self, owner: Proxy, key: &str) -> Option<ObserverBucket> {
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
        mut should_notify: impl FnMut(Handler) -> bool,
    ) {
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
            if should_notify(handler) {
                self.invoke(
                    handler,
                    Call::Change {
                        new: new.clone(),
                        old: old.clone(),
                    },
                );
            }
        }
    }

    fn notify_observers(&mut self, owner: Proxy, key: &str, new: Value, old: Value) {
        if let Some(handlers) = self.observer_bucket(owner, key) {
            self.notify_bucket(&handlers, &new, &old, |_| true);
            if new == Value::Null {
                handlers.borrow_mut().clear();
            }
        }
    }

    pub fn stop_observing(&mut self, subscription: &Subscription) {
        match self.subscriptions.get_mut(subscription) {
            Some(Stop::Observer { map, key, handler }) => {
                let (map, key, handler) = (*map, key.clone(), *handler);
                self.remove_observer(map, &key, handler);
            }
            Some(Stop::Effect(stops)) => {
                for stop in std::mem::take(stops) {
                    self.stop_observing(&stop);
                }
            }
            None => {}
        }
    }

    fn remove_observer(&mut self, map: ObserverMapId, key: &str, handler: Handler) {
        let map = self.observer_maps.get_mut(&map).unwrap();
        if let Some(handlers) = map.get(key) {
            handlers.borrow_mut().retain(|(_, saved)| *saved != handler);
            if handlers.borrow().is_empty() {
                map.remove(key);
            }
        }
    }

    pub fn unobserve(&mut self, signal: &Reactive) {
        let (owner, key) = self.reactive_parent(signal);
        self.remove_observer_key(owner, &key);
    }

    pub fn watch_effect(&mut self, handler: Handler) -> Subscription {
        let previous = self.tracker.replace(HashMap::new());
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            self.invoke(handler, Call::Lifecycle)
        }));
        let tracked = std::mem::replace(&mut self.tracker, previous).unwrap();
        if let Err(payload) = result {
            std::panic::resume_unwind(payload);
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
                let map = self.register_observer(proxy, &key, rerun);
                stops.push(self.subscription(Stop::Observer {
                    map,
                    key,
                    handler: rerun,
                }));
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
        captures.extend(result.root());
        let handler = self.handler("ternary", captures, move |hydro, call| {
            if let Call::Change { new, .. } = call {
                if new == Value::Null {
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
        let Some(changes) = self
            .nodes
            .get(&element)
            .and_then(|record| record.traces.as_ref())
        else {
            return Vec::new();
        };
        changes
            .as_slice()
            .iter()
            .map(|trace| {
                let change = trace.borrow();
                AttributeBinding {
                    attribute: change.attribute.clone(),
                    source: self
                        .hydro_to_reactive
                        .get(&Root::Proxy(change.owner))
                        .cloned(),
                }
            })
            .collect()
    }

    pub(super) fn set_trace(
        &mut self,
        node: Node,
        owner: Proxy,
        key: &str,
        attribute: Option<&str>,
        start: usize,
        end: usize,
    ) -> Trace {
        let trace = Rc::new(RefCell::new(Change {
            owner,
            key: key.into(),
            attribute: attribute.map(str::to_owned),
            start,
            end,
        }));
        let traces = &mut self.nodes.get_mut(&node).unwrap().traces;
        match traces {
            Some(changes) => changes.push(trace.clone()),
            None => *traces = Some(Changes::One(trace.clone())),
        }
        let map = self
            .proxies
            .get_mut(&owner)
            .unwrap()
            .traces
            .get_or_insert_with(Default::default);
        map.borrow_mut()
            .entry(key.into())
            .and_modify(|entry| entry.borrow_mut().insert(node, trace.clone()))
            .or_insert_with(|| {
                Rc::new(RefCell::new(ByNode::One(node, Changes::One(trace.clone()))))
            });
        trace
    }

    pub(super) fn remove_trace(&mut self, node: Node, owner: Proxy, key: &str) {
        let record = self.proxies.get_mut(&owner).unwrap();
        if let Some(map) = &record.traces {
            let remove =
                map.borrow()
                    .get(key)
                    .is_some_and(|entry| match &mut *entry.borrow_mut() {
                        ByNode::One(saved, _) => *saved == node,
                        ByNode::Many(nodes) => nodes.remove(&node).is_some() && nodes.is_empty(),
                    });
            if remove {
                map.borrow_mut().remove(key);
            }
            if map.borrow().is_empty() {
                record.traces = None;
            }
        }
    }

    pub fn bound_text(&mut self, signal: &Reactive) -> Node {
        let (owner, key) = self.reactive_parent(signal);
        let value = self.get_key(owner, &key);
        if let Value::Node(node) = value {
            self.set_trace(node, owner, &key, None, 0, self.stringify(&value).len());
            return node;
        }
        let text = self.initial_text_value(&value);
        let node = self.text(&text);
        self.set_trace(node, owner, &key, None, 0, self.stringify(&value).len());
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
        if matches!(value, Value::Null | Value::Undefined) {
            String::new()
        } else {
            self.stringify(value)
        }
    }

    pub(super) fn initial_text_value(&self, value: &Value) -> String {
        if matches!(value, Value::Object(_) | Value::Promise(_)) {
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
            Value::Node(_) | Value::Promise(_) => Json::Object(Default::default()),
            _ => Json::Null,
        }
    }

    pub(super) fn array_values(&self, proxy: Proxy) -> Option<Vec<Value>> {
        (0..self.proxies[&proxy].array_len?)
            .map(|index| Some(self.peek(proxy, &index.to_string())))
            .collect()
    }

    fn check_reactivity_map(&mut self, owner: Proxy, key: &str, value: &Value, old: &Value) {
        let Some(map) = self.proxies[&owner].traces.clone() else {
            return;
        };
        self.update_key(owner, &map, key, value, old);
        if let Value::Object(next) = value {
            let values = self.proxies[next].values.clone();
            for (key, value) in values {
                let old_value = match old {
                    Value::Object(proxy) => self.peek(*proxy, &key),
                    _ => Value::Undefined,
                };
                self.update_key(
                    owner,
                    &map,
                    &key,
                    &value,
                    if old_value.truthy() { &old_value } else { old },
                );
            }
        }
    }

    fn update_key(&mut self, owner: Proxy, map: &TraceMap, key: &str, value: &Value, old: &Value) {
        let Some(entry) = map.borrow().get(key).cloned() else {
            return;
        };
        if self.proxies[&owner].async_update {
            let (map, captures_map) = (map.clone(), map.clone());
            let captured_entry = entry.clone();
            let roots = [value.root(), old.root()];
            let (key, value, old) = (key.to_owned(), value.clone(), old.clone());
            self.schedule_with(
                move || {
                    let mut captures = map_roots(&captures_map);
                    captures.extend(captured_entry.borrow().roots());
                    captures.extend(roots.into_iter().flatten());
                    captures
                },
                move |hydro| hydro.update_dom(&map, &key, &entry, &value, &old),
            );
        } else {
            self.update_dom(map, key, &entry, value, old);
        }
    }

    fn update_dom(&mut self, map: &TraceMap, key: &str, entry: &Entry, value: &Value, old: &Value) {
        let mut single = None;
        let snapshot = match &*entry.borrow() {
            ByNode::One(node, changes) => {
                single = Some(*node);
                BTreeMap::from([(*node, changes.clone())])
            }
            ByNode::Many(nodes) => nodes.clone(),
        };
        let mut rekeyed = Vec::new();
        let mut replaced = Vec::new();
        for (node, changes) in snapshot {
            let next = self.apply_node_changes(node, &changes, value, old, &mut replaced);
            if next != Some(node) {
                rekeyed.push((node, next, changes));
            }
        }
        let mut index = entry.borrow_mut();
        if single.is_some() {
            if let Some((_, next, changes)) = rekeyed.pop() {
                if let Some(node) = next {
                    *index = ByNode::One(node, changes);
                } else {
                    map.borrow_mut().remove(key);
                }
            }
        } else if let ByNode::Many(nodes) = &mut *index {
            for (previous, next, changes) in rekeyed {
                nodes.remove(&previous);
                if let Some(node) = next {
                    nodes.insert(node, changes);
                }
            }
            if nodes.is_empty() {
                map.borrow_mut().remove(key);
            }
        }
        drop(index);
        for node in replaced {
            self.purge_detached(node);
        }
    }

    fn apply_node_changes(
        &mut self,
        mut node: Node,
        changes: &Changes,
        value: &Value,
        old: &Value,
        replaced: &mut Vec<Node>,
    ) -> Option<Node> {
        if !self.ignore_is_connected && !self.is_connected(node) {
            self.nodes.get_mut(&node).unwrap().traces = None;
            return None;
        }
        let mut mapped = Some(node);
        for trace in changes.as_slice() {
            node = mapped.unwrap_or(node);
            if let Value::Node(next) = value
                && (!self.server_side || *next != node)
            {
                self.replace_element(*next, node);
                if *next != node {
                    replaced.push(node);
                    mapped = (self.nodes[next].kind != NodeKind::Fragment).then_some(*next);
                }
                continue;
            }
            let change = trace.borrow();
            let (start, end, attribute) = (change.start, change.end, change.attribute.clone());
            drop(change);
            let text_node = matches!(self.nodes[&node].kind, NodeKind::Text(_));
            if text_node {
                let next = self.stringify(value);
                if let NodeKind::Text(text) = &mut self.nodes.get_mut(&node).unwrap().kind {
                    replace_range(text, start, end, &next);
                }
            } else if let Some(key) = &attribute {
                if key == "two-way" {
                    self.write_two_way(node, value, false);
                    continue;
                }
                if let Value::Object(proxy) = value {
                    for (name, value) in self.proxies[proxy].values.clone() {
                        let before = match old {
                            Value::Object(proxy) => self.peek(*proxy, &name),
                            _ => Value::Undefined,
                        };
                        self.apply_attribute(node, &name, &value, &before);
                    }
                    continue;
                }
                if value.listener().is_some() {
                    self.apply_attribute(node, key, value, old);
                    continue;
                }
                let next = self.stringify(value);
                let mut attr = self.attribute(node, key).unwrap_or_default().to_owned();
                if !attr.is_empty() {
                    replace_range(&mut attr, start, end, &next);
                }
                if attr.is_empty() || attr == next {
                    self.apply_attribute(node, key, value, old);
                } else {
                    self.apply_attribute(node, key, &Value::String(attr), old);
                }
            }
            let length = self.stringify(value).len();
            trace.borrow_mut().end = start + length;
            let difference = length as isize - self.stringify(old).len() as isize;
            if difference != 0
                && let Some(all) = &self.nodes[&node].traces
            {
                let mut passed = false;
                for later in all.as_slice() {
                    if Rc::ptr_eq(trace, later) {
                        passed = true;
                    } else if passed {
                        let mut later = later.borrow_mut();
                        if text_node || later.attribute == attribute {
                            later.start = later.start.saturating_add_signed(difference);
                            later.end = later.end.saturating_add_signed(difference);
                        }
                    }
                }
            }
        }
        mapped
    }
}

fn replace_range(value: &mut String, start: usize, end: usize, next: &str) {
    let start = value.floor_char_boundary(start.min(value.len()));
    let end = value.floor_char_boundary(end.min(value.len())).max(start);
    value.replace_range(start..end, next);
}
