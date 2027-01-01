use super::reactive::{DomUpdate, ObserverBucket};
use super::*;

const CYCLE_LIMIT: usize = 100;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Computation(usize);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Resource(usize);

/// The `AbortSignal` passed to a resource loader.
#[derive(Clone, Default)]
pub struct AbortSignal(Rc<Cell<bool>>);

impl AbortSignal {
    pub fn aborted(&self) -> bool {
        self.0.get()
    }
}

struct Dependency {
    version: usize,
    stop: Subscription,
    computed: Option<Computation>,
}

#[derive(Default)]
pub(super) struct ComputationRecord {
    derives: bool,
    dirty: bool,
    running: bool,
    publishing: bool,
    stopped: bool,
    callback: Option<Handler>,
    invalidate: Option<Handler>,
    version: usize,
    // The subscription keeps the bucket alive even when its map moves to another proxy.
    dependencies: HashMap<usize, Dependency>,
    cleanups: Vec<Handler>,
}

impl ComputationRecord {
    pub(super) fn accepts_write(&self, bucket: &ObserverBucket) -> bool {
        !self.running
            || self
                .dependencies
                .get(&Rc::as_ptr(bucket).addr())
                .is_some_and(|dep| dep.version == self.version)
    }

    pub(super) fn edges(&self) -> impl Iterator<Item = (&'static str, Root)> + '_ {
        self.callback
            .iter()
            .map(|&handler| ("computation callback", Root::Handler(handler)))
            .chain(
                self.invalidate
                    .iter()
                    .map(|&handler| ("computation invalidate", Root::Handler(handler))),
            )
            .chain(
                self.dependencies
                    .values()
                    .map(|dep| ("computation dependency", Root::Subscription(dep.stop))),
            )
            .chain(
                self.cleanups
                    .iter()
                    .map(|&handler| ("computation cleanup", Root::Handler(handler))),
            )
    }
}

struct PendingObserver {
    bucket: ObserverBucket,
    handler: Handler,
    new: Value,
    old: Value,
}

#[derive(Default)]
pub(super) struct Composition {
    installed: bool,
    tracking: bool,
    active: Option<Computation>,
    in_transaction: bool,
    batching: usize,
    derivations: Vec<Computation>,
    effects: Vec<Computation>,
    pub(super) computed: HashMap<String, Computation>,
    observers: Vec<PendingObserver>,
    publications: Option<Vec<DomUpdate>>,
}

impl Composition {
    pub(super) fn roots(&self) -> Vec<(&'static str, Root)> {
        let mut roots: Vec<_> = self
            .computed
            .values()
            .map(|&id| ("computedValues", Root::Computation(id)))
            .collect();
        roots.extend(
            self.derivations
                .iter()
                .chain(&self.effects)
                .chain(&self.active)
                .map(|&id| ("computation queue", Root::Computation(id))),
        );
        roots.extend(self.observers.iter().flat_map(|pending| {
            std::iter::once(Root::Handler(pending.handler))
                .chain(pending.new.root())
                .chain(pending.old.root())
                .map(|root| ("pending observer", root))
        }));
        roots.extend(
            self.publications
                .iter()
                .flatten()
                .flat_map(DomUpdate::roots)
                .map(|root| ("pending publication", root)),
        );
        roots
    }

    fn has_work(&self) -> bool {
        !self.derivations.is_empty()
            || !self.observers.is_empty()
            || !self.effects.is_empty()
            || self.publications.is_some()
    }

    fn dequeue(&mut self, id: Computation) {
        self.derivations.retain(|&current| current != id);
        self.effects.retain(|&current| current != id);
    }
}

#[derive(Default)]
pub(super) struct ResourceRecord {
    disposed: bool,
    source: Option<Handler>,
    loader: Option<Handler>,
    key: Value,
    previous: Option<Value>,
    revision: Option<Reactive>,
    output: Option<Reactive>,
    effect: Option<Computation>,
}

impl ResourceRecord {
    pub(super) fn edges(&self) -> impl Iterator<Item = (&'static str, Root)> + '_ {
        [
            ("resource source", self.source.map(Root::Handler)),
            ("resource loader", self.loader.map(Root::Handler)),
            ("resource key", self.key.root()),
            (
                "resource previous",
                self.previous.as_ref().and_then(Value::root),
            ),
            (
                "resource revision",
                self.revision.as_ref().and_then(Reactive::root),
            ),
            (
                "resource state",
                self.output.as_ref().and_then(Reactive::root),
            ),
            ("resource effect", self.effect.map(Root::Computation)),
        ]
        .into_iter()
        .filter_map(|(label, root)| root.map(|root| (label, root)))
    }
}

impl Hydro {
    pub(super) fn reactive_write<T>(&mut self, write: impl FnOnce(&mut Self) -> T) -> T {
        if !self.composition.installed {
            return write(self);
        }
        self.untracked(|hydro| hydro.transaction(write))
    }

    fn untracked<T>(&mut self, run: impl FnOnce(&mut Self) -> T) -> T {
        let previous = self.composition.active.take();
        let result = self.catch(run);
        self.composition.active = previous;
        result.unwrap_or_else(|payload| resume_unwind(payload))
    }

    fn transaction<T>(&mut self, action: impl FnOnce(&mut Self) -> T) -> T {
        if self.composition.in_transaction {
            return action(self);
        }
        self.composition.in_transaction = true;
        let mut errors = Vec::new();
        let value = self
            .catch(action)
            .map_err(|payload| errors.push(payload))
            .ok();
        if value.is_none() || self.composition.has_work() {
            self.attempt(&mut errors, Self::flush_reactions);
        }
        self.composition.in_transaction = false;
        report(errors);
        value.unwrap()
    }

    /// Returns whether a batch keeps this notification for later.
    pub(super) fn defer_notification(
        &mut self,
        bucket: &ObserverBucket,
        handler: Handler,
        new: &Value,
        old: &Value,
    ) -> bool {
        if self.composition.batching == 0 {
            return false;
        }
        let pending = &mut self.composition.observers;
        if let Some(pending) = pending
            .iter_mut()
            .find(|pending| pending.handler == handler && Rc::ptr_eq(&pending.bucket, bucket))
        {
            pending.new = new.clone();
        } else {
            pending.push(PendingObserver {
                bucket: bucket.clone(),
                handler,
                new: new.clone(),
                old: old.clone(),
            });
        }
        true
    }

    pub(super) fn cancel_notifications(
        &mut self,
        bucket: &ObserverBucket,
        handler: Option<Handler>,
    ) {
        self.composition.observers.retain(|pending| {
            !Rc::ptr_eq(&pending.bucket, bucket)
                || handler.is_some_and(|handler| handler != pending.handler)
        });
    }

    /// Hands the update back unless a batch publishes it later.
    pub(super) fn defer_publication(&mut self, update: DomUpdate) -> Option<DomUpdate> {
        let Some(publications) = &mut self.composition.publications else {
            return Some(update);
        };
        if let Some(first) = publications
            .iter_mut()
            .find(|first| first.key == update.key && Rc::ptr_eq(&first.group, &update.group))
        {
            let old = std::mem::take(&mut first.old);
            *first = DomUpdate { old, ..update };
        } else {
            publications.push(update);
        }
        None
    }

    fn refresh(&mut self, id: Computation, visited: &mut HashSet<Computation>) {
        let Some(record) = self.computations.get(&id) else {
            return;
        };
        if record.publishing || record.stopped {
            return;
        }
        assert!(!record.running, "reactive computation cycle");
        if !record.dirty && !self.composition.derivations.is_empty() && visited.insert(id) {
            let inputs: Vec<_> = record
                .dependencies
                .values()
                .filter_map(|dep| dep.computed)
                .collect();
            for input in inputs {
                self.refresh(input, visited);
                if self.computations[&id].dirty || self.composition.derivations.is_empty() {
                    break;
                }
            }
        }
        if self.computations[&id].dirty {
            self.transaction(|hydro| hydro.run_computation(id));
        }
    }

    pub(super) fn track_computation(&mut self, owner: Proxy, key: &str) {
        if !self.composition.tracking {
            return;
        }
        let computed = (owner == self.root)
            .then(|| self.composition.computed.get(key).copied())
            .flatten();
        if let Some(id) = computed {
            self.refresh(id, &mut HashSet::new());
        }
        let Some(active) = self.composition.active else {
            return;
        };
        let bucket = self.observer_bucket(owner, key);
        let record = self.computations.get_mut(&active).unwrap();
        if record.stopped {
            return;
        }
        let invalidate = record.invalidate.unwrap();
        let version = record.version;
        if let Some(bucket) = bucket
            && let Some(dep) = record.dependencies.get_mut(&Rc::as_ptr(&bucket).addr())
        {
            if dep.version != version {
                dep.version = version;
                let mut handlers = bucket.borrow_mut();
                if handlers.len() > 1 {
                    handlers.retain(|&(_, handler)| handler != invalidate);
                    handlers.push((self.id(), invalidate));
                }
            }
            return;
        }
        let stop = self.observe_key(owner, key, invalidate);
        let bucket = self.observer_bucket(owner, key).unwrap();
        self.computations
            .get_mut(&active)
            .unwrap()
            .dependencies
            .insert(
                Rc::as_ptr(&bucket).addr(),
                Dependency {
                    version,
                    stop,
                    computed,
                },
            );
    }

    fn flush_reactions(&mut self) {
        let mut errors = Vec::new();
        let mut executions = HashMap::<Computation, usize>::new();
        let mut notifications = HashMap::<_, usize>::new();
        while self.composition.has_work() {
            if let Some(&current) = self.composition.derivations.first() {
                self.run_queued(current, &mut executions, &mut errors);
            } else if !self.composition.observers.is_empty() {
                let pending = self.composition.observers.remove(0);
                let count = notifications
                    .entry((Rc::as_ptr(&pending.bucket), pending.handler))
                    .or_default();
                *count += 1;
                let within_limit = *count <= CYCLE_LIMIT;
                self.attempt(&mut errors, |hydro| {
                    assert!(within_limit, "reactive observer cycle");
                    let PendingObserver {
                        handler, new, old, ..
                    } = pending;
                    hydro.invoke(handler, Call::Change { new, old });
                });
            } else if let Some(&current) = self.composition.effects.first() {
                self.run_queued(current, &mut executions, &mut errors);
            } else {
                for mut update in self.composition.publications.take().unwrap() {
                    self.attempt(&mut errors, |hydro| {
                        if let Some(current) = update.group.entry(&update.key)
                            && (update.entry.is(&current) || update.entry.grew_into(&current))
                        {
                            update.entry = current;
                            hydro.publish_dom_update(update);
                        }
                    });
                }
            }
        }
        report(errors);
    }

    fn run_queued(
        &mut self,
        current: Computation,
        executions: &mut HashMap<Computation, usize>,
        errors: &mut Errors,
    ) {
        let count = executions.entry(current).or_default();
        *count += 1;
        if *count > CYCLE_LIMIT {
            self.attempt(errors, |hydro| hydro.stop_computation(current));
            self.attempt(errors, |_| panic!("reactive computation cycle"));
        } else {
            self.attempt(errors, |hydro| hydro.run_computation(current));
        }
    }

    fn computation(&mut self, id: Computation, callback: Handler, derives: bool) {
        self.composition.installed = true;
        self.composition.tracking = true;
        let invalidate = self.handler(
            "computation invalidate",
            [Root::Computation(id)],
            move |hydro, _| {
                let record = hydro.computations.get_mut(&id).unwrap();
                if record.stopped {
                    return;
                }
                record.dirty = true;
                let queue = if record.derives {
                    &mut hydro.composition.derivations
                } else {
                    &mut hydro.composition.effects
                };
                if !queue.contains(&id) {
                    queue.push(id);
                }
            },
        );
        self.handlers.get_mut(&invalidate).unwrap().invalidator = Some(id);
        self.computations.insert(
            id,
            ComputationRecord {
                derives,
                dirty: true,
                callback: Some(callback),
                invalidate: Some(invalidate),
                ..ComputationRecord::default()
            },
        );
    }

    fn run_computation(&mut self, id: Computation) {
        let record = self.computations.get_mut(&id).unwrap();
        if record.stopped || !record.dirty {
            return;
        }
        assert!(!record.running, "reactive computation cycle");
        record.dirty = false;
        self.composition.dequeue(id);
        let previous = self.composition.active.take();
        let mut errors = Vec::new();
        let result = self.catch(|hydro| {
            hydro.run_computation_cleanups(id);
            if hydro.computations[&id].stopped {
                return;
            }
            hydro.composition.active = Some(id);
            let record = hydro.computations.get_mut(&id).unwrap();
            record.version += 1;
            record.running = true;
            let callback = record.callback.unwrap();
            hydro.invoke(callback, Call::Lifecycle);
            hydro.clear_dependencies(id);
        });
        if let Err(payload) = result {
            errors.push(payload);
            self.attempt(&mut errors, |hydro| hydro.stop_computation(id));
        }
        self.computations.get_mut(&id).unwrap().running = false;
        self.composition.active = previous;
        report(errors);
    }

    fn run_computation_cleanups(&mut self, id: Computation) {
        let cleanups = std::mem::take(&mut self.computations.get_mut(&id).unwrap().cleanups);
        self.invoke_all(cleanups);
    }

    fn clear_dependencies(&mut self, id: Computation) {
        let record = self.computations.get_mut(&id).unwrap();
        let stale: Vec<_> = record
            .dependencies
            .extract_if(|_, dep| record.stopped || dep.version != record.version)
            .collect();
        for (_, dep) in stale {
            self.stop_observing(&dep.stop);
        }
    }

    /// Stops an effect. The stopped handle no longer owns its callback.
    pub fn stop_computation(&mut self, id: Computation) {
        let Some(record) = self.computations.get_mut(&id) else {
            return;
        };
        if record.stopped {
            return;
        }
        record.stopped = true;
        record.dirty = false;
        record.callback = None;
        self.composition.dequeue(id);
        self.clear_dependencies(id);
        self.untracked(|hydro| hydro.run_computation_cleanups(id));
    }

    pub fn effect(&mut self, callback: Handler) -> Computation {
        let id = Computation(self.id());
        self.computation(id, callback, false);
        if let Err(payload) =
            self.catch(|hydro| hydro.transaction(|hydro| hydro.run_computation(id)))
        {
            let mut errors = vec![payload];
            self.attempt(&mut errors, |hydro| hydro.stop_computation(id));
            report(errors);
        }
        id
    }

    /// Registers cleanup for the running effect, before its next run or stop.
    pub fn on_effect_cleanup(&mut self, cleanup: Handler) {
        let record = self
            .composition
            .active
            .and_then(|id| self.computations.get_mut(&id))
            .filter(|record| record.running && !record.stopped)
            .expect("register effect cleanup synchronously");
        record.cleanups.push(cleanup);
    }

    /// The returned signal is read-only. `unset()` disposes it.
    pub fn computed(&mut self, getter: Handler) -> Reactive {
        let id = Computation(self.id());
        let output = Rc::new(RefCell::new(None::<Reactive>));
        let callback = self.handler("computed", [Root::Handler(getter)], {
            let output = output.clone();
            move |hydro, _| {
                let value = hydro.evaluate(getter, Value::Undefined, &AbortSignal::default());
                assert!(
                    !matches!(value, Value::Promise(_)),
                    "computed values must be synchronous"
                );
                let current = output.borrow().clone();
                if let Some(signal) = current {
                    hydro.computations.get_mut(&id).unwrap().publishing = true;
                    let result = hydro.catch(|hydro| hydro.publish_readonly(&signal, value));
                    hydro.computations.get_mut(&id).unwrap().publishing = false;
                    result.unwrap_or_else(|payload| resume_unwind(payload));
                } else {
                    let signal = hydro.readonly_signal(value, Root::Computation(id));
                    hydro.composition.computed.insert(signal.0[0].clone(), id);
                    *output.borrow_mut() = Some(signal);
                }
            }
        });
        self.computation(id, callback, true);
        if let Err(payload) =
            self.catch(|hydro| hydro.transaction(|hydro| hydro.run_computation(id)))
        {
            if let Some(signal) = output.take() {
                self.unset(&signal);
            }
            resume_unwind(payload);
        }
        let signal = output.borrow().clone();
        signal.unwrap()
    }

    pub fn batch<T>(&mut self, action: impl FnOnce(&mut Self) -> T) -> T {
        self.composition.installed = true;
        self.composition.publications.get_or_insert_default();
        self.transaction(|hydro| {
            hydro.composition.batching += 1;
            let result = hydro.catch(action);
            hydro.composition.batching -= 1;
            result.unwrap_or_else(|payload| resume_unwind(payload))
        })
    }

    /// `source` returns `Undefined` for no request. `loader` may return a promise.
    pub fn resource(&mut self, source: Handler, loader: Handler) -> Resource {
        let id = Resource(self.id());
        let revision = self.reactive(0);
        self.resources.insert(
            id,
            ResourceRecord {
                source: Some(source),
                loader: Some(loader),
                revision: Some(revision.clone()),
                ..ResourceRecord::default()
            },
        );
        let idle = self.resource_state(id, "idle", None);
        let output = self.readonly_signal(idle, Root::Resource(id));
        self.resources.get_mut(&id).unwrap().output = Some(output);

        let callback = self.handler("resource effect", [Root::Resource(id)], move |hydro, _| {
            hydro.start_request(id, &revision);
        });
        let effect = self.catch(|hydro| hydro.effect(callback));
        match effect {
            Ok(effect) => self.resources.get_mut(&id).unwrap().effect = Some(effect),
            Err(payload) => {
                self.dispose_resource(id);
                resume_unwind(payload);
            }
        }
        id
    }

    fn start_request(&mut self, id: Resource, revision: &Reactive) {
        self.get_value(revision);
        let record = self.resources.get_mut(&id).unwrap();
        record.key = Value::Undefined;
        let source = record.source.unwrap();
        let key = match self
            .catch(|hydro| hydro.evaluate(source, Value::Undefined, &AbortSignal::default()))
        {
            Ok(_) if self.resources[&id].disposed => return,
            Ok(key) => key,
            Err(payload) if self.resources[&id].disposed => resume_unwind(payload),
            Err(_) => {
                self.publish_resource(id, "error", Some("source failed".into()));
                return;
            }
        };
        if key == Value::Undefined {
            self.publish_resource(id, "idle", None);
            return;
        }
        let signal = AbortSignal::default();
        let record = self.resources.get_mut(&id).unwrap();
        record.key = key;
        let abort = self.handler("abort request", [], {
            let signal = signal.clone();
            move |_, _| signal.0.set(true)
        });
        self.on_effect_cleanup(abort);
        self.publish_resource(id, "pending", None);
        self.microtask(
            move || vec![Root::Resource(id)],
            move |hydro| hydro.load_resource(id, signal),
        );
    }

    fn load_resource(&mut self, id: Resource, signal: AbortSignal) {
        if signal.aborted() {
            return;
        }
        let record = &self.resources[&id];
        let (loader, key) = (record.loader.unwrap(), record.key.clone());
        let request = signal.clone();
        let settle = move |hydro: &mut Self, result: Result<Value, Value>| {
            if signal.aborted() {
                return;
            }
            match result {
                Ok(value) => {
                    hydro.resources.get_mut(&id).unwrap().previous = Some(value.clone());
                    hydro.publish_resource(id, "ready", Some(value));
                }
                Err(error) => hydro.publish_resource(id, "error", Some(error)),
            }
        };
        match self.catch(|hydro| hydro.evaluate(loader, key, &request)) {
            Ok(Value::Promise(promise)) => {
                self.on_settled(promise, Root::Resource(id), settle);
            }
            Ok(value) => settle(self, Ok(value)),
            Err(_) => settle(self, Err("loader failed".into())),
        }
    }

    fn resource_state(&mut self, id: Resource, status: &str, value: Option<Value>) -> Value {
        let mut fields = vec![("status", Value::from(status))];
        if let Some(value) = value {
            fields.push((if status == "error" { "error" } else { "value" }, value));
        }
        if matches!(status, "pending" | "error")
            && let Some(previous) = self.resources[&id].previous.clone()
        {
            fields.push(("previous", self.object([("value", previous)]).into()));
        }
        self.object(fields).into()
    }

    fn publish_resource(&mut self, id: Resource, status: &str, value: Option<Value>) {
        let state = self.resource_state(id, status, value);
        let output = self.resources[&id].output.clone().unwrap();
        self.batch(|hydro| hydro.publish_readonly(&output, state));
    }

    pub fn resource_signal(&self, id: Resource) -> Reactive {
        self.resources[&id].output.clone().unwrap()
    }

    /// Returns whether a request will run.
    pub fn reload_resource(&mut self, id: Resource) -> bool {
        let record = &self.resources[&id];
        assert!(!record.disposed, "cannot reload a disposed resource");
        let revision = record.revision.clone().unwrap();
        self.update(&revision, |value| match value {
            Value::Number(value) => Value::Number(value + 1.0),
            _ => unreachable!(),
        });
        self.resources[&id].key != Value::Undefined
    }

    pub fn dispose_resource(&mut self, id: Resource) {
        let Some(record) = self.resources.get_mut(&id) else {
            return;
        };
        if record.disposed {
            return;
        }
        record.disposed = true;
        record.source = None;
        record.loader = None;
        record.key = Value::Undefined;
        record.previous = None;
        let effect = record.effect.take();
        let revision = record.revision.clone().unwrap();
        let output = record.output.clone();
        let mut errors = Vec::new();
        if let Some(effect) = effect {
            self.attempt(&mut errors, |hydro| hydro.stop_computation(effect));
        }
        self.attempt(&mut errors, |hydro| hydro.unset(&revision));
        if let Some(output) = output {
            self.attempt(&mut errors, |hydro| hydro.unset(&output));
        }
        report(errors);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn number(hydro: &mut Hydro, signal: &Reactive) -> f64 {
        let Value::Number(value) = hydro.get_value(signal) else {
            panic!("expected a number");
        };
        value
    }

    fn status(hydro: &mut Hydro, resource: Resource) -> Value {
        let state = hydro.resource_signal(resource);
        hydro.get_value(&state.at("status"))
    }

    #[test]
    fn effects_track_dynamic_dependencies_and_release_them_on_stop() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let (gate, left, right) = (hydro.reactive(true), hydro.reactive(1), hydro.reactive(2));
        let payload = hydro.object([("resource", true.into())]);
        let seen = Rc::new(RefCell::new(Vec::new()));
        let cleanups = Rc::new(Cell::new(0));
        let cleanup = hydro.handler("cleanup", [], {
            let cleanups = cleanups.clone();
            move |_, _| cleanups.set(cleanups.get() + 1)
        });
        let callback = hydro.handler("effect", [Root::Proxy(payload), Root::Handler(cleanup)], {
            let (gate, left, right) = (gate.clone(), left.clone(), right.clone());
            let seen = seen.clone();
            move |hydro, _| {
                let source = if hydro.get_value(&gate).truthy() {
                    &left
                } else {
                    &right
                };
                seen.borrow_mut().push(number(hydro, source));
                hydro.on_effect_cleanup(cleanup);
            }
        });
        let effect = hydro.effect(callback);
        hydro.set(&right, 20);
        hydro.set(&left, 10);
        hydro.set(&gate, false);
        hydro.set(&left, 100);
        hydro.set(&right, 30);
        assert_eq!(*seen.borrow(), [1.0, 10.0, 20.0, 30.0]);
        assert_eq!(cleanups.get(), 3);
        assert_eq!(hydro.memory_stats().observers, 2);

        hydro.stop_computation(effect);
        hydro.stop_computation(effect);
        hydro.set(&right, 40);
        assert_eq!((seen.borrow().len(), cleanups.get()), (4, 4));
        let roots = [Root::Computation(effect)];
        hydro.collect(&roots);
        assert_eq!(hydro.memory_stats().observers, 0);
        assert!(hydro.retainer_path(Root::Proxy(payload), &roots).is_none());
    }

    #[test]
    fn effects_reuse_adopted_buckets_and_ignore_writes_before_the_first_read() {
        let mut hydro = Hydro::default();
        let object = hydro.object([("value", 1.into())]);
        let state = hydro.reactive(object);
        let other = hydro.reactive(0);
        let seen = Rc::new(RefCell::new(Vec::new()));
        let callback = hydro.handler("effect", [state.root().unwrap(), other.root().unwrap()], {
            let value = state.at("value");
            let seen = seen.clone();
            move |hydro, _| {
                let next = hydro.get_value(&value);
                hydro.set(&other, next);
                seen.borrow_mut().push(hydro.get_value(&other));
            }
        });
        let effect = hydro.effect(callback);
        let bucket = hydro.observer_bucket(object, "value").unwrap();
        hydro.set_object(&state, [("value", 2.into())]);
        let Value::Object(replacement) = hydro.get_value(&state) else {
            unreachable!()
        };
        assert!(Rc::ptr_eq(
            &bucket,
            &hydro.observer_bucket(replacement, "value").unwrap()
        ));
        hydro.collect(&[Root::Computation(effect)]);
        assert!(!hydro.proxies.contains_key(&object));
        hydro.set(&state.at("value"), 3);
        assert_eq!(*seen.borrow(), [1.into(), 2.into(), 3.into()]);
        hydro.stop_computation(effect);
        assert!(bucket.borrow().is_empty());
    }

    #[test]
    fn computed_reads_refresh_transitive_inputs_and_allow_readback_during_publication() {
        let mut hydro = Hydro::default();
        let input = hydro.reactive(1);
        let getter = hydro.getter([], {
            let input = input.clone();
            move |hydro, _, _| Value::Number(number(hydro, &input) * 2.0)
        });
        let doubled = hydro.computed(getter);
        let getter = hydro.getter([], {
            let doubled = doubled.clone();
            move |hydro, _, _| Value::Number(number(hydro, &doubled) + 1.0)
        });
        let total = hydro.computed(getter);
        let seen = Rc::new(RefCell::new(Vec::new()));
        let watcher = hydro.handler("read back", [], {
            let total = total.clone();
            let seen = seen.clone();
            move |hydro, _| seen.borrow_mut().push(hydro.get_value(&total))
        });
        hydro.watch_effect(watcher);
        hydro.batch(|hydro| {
            hydro.set(&input, 2);
            assert_eq!(hydro.get_value(&total), 5.into());
        });
        hydro.set(&input, 3);
        assert_eq!(*seen.borrow(), [Value::from(3), 5.into(), 7.into()]);
    }

    #[test]
    fn final_observers_can_read_derived_state_and_repeat_teardown() {
        let mut hydro = Hydro::default();
        let source = hydro.reactive("live");
        let getter = hydro.getter([], {
            let source = source.clone();
            move |hydro, _, _| hydro.get_value(&source)
        });
        let derived = hydro.computed(getter);
        let observer = hydro.handler("final", [], {
            let source = source.clone();
            let derived = derived.clone();
            move |hydro, _| {
                assert_eq!(hydro.get_value(&derived), Value::Undefined);
                hydro.unset(&source);
            }
        });
        hydro.observe(&source, observer);
        hydro.unset(&source);
        assert_eq!(hydro.get_value(&derived), Value::Undefined);
        hydro.unset(&derived);
        assert_eq!(hydro.memory_stats().observers, 0);
    }

    #[test]
    fn a_nullable_computed_remains_live_until_disposal() {
        let mut hydro = Hydro::default();
        let input = hydro.reactive(true);
        let getter = hydro.getter([], {
            let input = input.clone();
            move |hydro, _, _| {
                if hydro.get_value(&input).truthy() {
                    true.into()
                } else {
                    Value::Null
                }
            }
        });
        let derived = hydro.computed(getter);
        let label = hydro.ternary(&derived, "on", "off");
        let runs = Rc::new(Cell::new(0));
        let watch = hydro.handler("watch", [], {
            let derived = derived.clone();
            let runs = runs.clone();
            move |hydro, _| {
                hydro.get_value(&derived);
                runs.set(runs.get() + 1);
            }
        });
        hydro.watch_effect(watch);
        hydro.set(&input, false);
        assert_eq!(hydro.get_value(&label), "off".into());
        hydro.set(&input, true);
        assert_eq!(hydro.get_value(&label), "on".into());
        hydro.unset(&derived);
        assert_eq!(hydro.get_value(&label), Value::Undefined);
        assert_eq!(runs.get(), 3);
    }

    #[test]
    fn computed_values_update_once_per_write_and_release_their_getter() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let source = hydro.reactive(2);
        let payload = hydro.object([("factor", 3.into())]);
        let runs = Rc::new(Cell::new(0));
        let getter = hydro.getter([Root::Proxy(payload)], {
            let (source, runs) = (source.clone(), runs.clone());
            move |hydro, _, _| {
                runs.set(runs.get() + 1);
                Value::Number(number(hydro, &source) * 3.0)
            }
        });
        let derived = hydro.computed(getter);
        let text = hydro.bound_text(&derived);
        hydro.render(text, None);
        hydro.set(&source, 4);
        assert_eq!((hydro.text_content(text).as_str(), runs.get()), ("12", 2));
        assert!(hydro.catch(|hydro| hydro.set(&derived, 1)).is_err());
        assert_eq!(hydro.get_value(&derived), 12.into());

        let slots = hydro.memory_stats().hydro_slots;
        hydro.unset(&derived);
        hydro.unset(&derived);
        hydro.set(&source, 5);
        assert_eq!(runs.get(), 2);
        assert_eq!(hydro.memory_stats().hydro_slots, slots - 1);
        let roots = [derived.root().unwrap()];
        hydro.collect(&roots);
        assert!(hydro.retainer_path(Root::Proxy(payload), &roots).is_none());
    }

    #[test]
    fn an_undisposed_computed_value_stays_reachable() {
        let mut hydro = Hydro::default();
        let source = hydro.reactive(1);
        let getter = hydro.getter([], move |hydro, _, _| hydro.get_value(&source));
        hydro.computed(getter);
        hydro.collect(&[]);
        assert_eq!(
            hydro.retainer_path(Root::Handler(getter), &[]).unwrap()[0].0,
            "computedValues"
        );
    }

    #[test]
    fn a_batch_publishes_the_last_value_with_the_first_previous_value() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let first = hydro.reactive("a");
        let second = hydro.reactive("b");
        let row = hydro.h("p", &[], &[(&first).into(), (&second).into()]);
        hydro.render(row, None);
        let calls = Rc::new(RefCell::new(Vec::new()));
        let observer = hydro.handler("observe", [], {
            let calls = calls.clone();
            move |_, call| calls.borrow_mut().push(call)
        });
        hydro.observe(&first, observer);
        hydro.batch(|hydro| {
            hydro.set(&first, "x");
            hydro.set(&second, "longer");
            hydro.set(&first, "final");
            assert_eq!(hydro.text_content(row), "ab");
            assert!(calls.borrow().is_empty());
        });
        assert_eq!(hydro.text_content(row), "finallonger");
        assert_eq!(
            *calls.borrow(),
            [Call::Change {
                new: "final".into(),
                old: "a".into()
            }]
        );
    }

    #[test]
    fn a_failing_effect_releases_what_it_registered() {
        let mut hydro = Hydro::default();
        let source = hydro.reactive(1);
        let cleanups = Rc::new(Cell::new(0));
        let cleanup = hydro.handler("cleanup", [], {
            let cleanups = cleanups.clone();
            move |_, _| cleanups.set(cleanups.get() + 1)
        });
        let callback = hydro.handler("effect", [Root::Handler(cleanup)], move |hydro, _| {
            hydro.get_value(&source);
            hydro.on_effect_cleanup(cleanup);
            resume_unwind(Box::new("effect failed"));
        });
        assert!(hydro.catch(|hydro| hydro.effect(callback)).is_err());
        hydro.collect(&[]);
        assert_eq!(cleanups.get(), 1);
        assert_eq!(hydro.memory_stats().observers, 0);
        assert!(!hydro.handlers.contains_key(&callback));
    }

    #[test]
    fn an_effect_that_invalidates_itself_forever_is_stopped() {
        let mut hydro = Hydro::default();
        let source = hydro.reactive(0);
        let runs = Rc::new(Cell::new(0));
        let callback = hydro.handler("cycle", [], {
            let runs = runs.clone();
            move |hydro, _| {
                runs.set(runs.get() + 1);
                let value = number(hydro, &source);
                hydro.set(&source, Value::Number(value + 1.0));
            }
        });
        assert!(hydro.catch(|hydro| hydro.effect(callback)).is_err());
        assert_eq!(runs.get(), CYCLE_LIMIT + 1);
        assert_eq!(hydro.memory_stats().observers, 0);
    }

    #[test]
    fn resources_ignore_stale_results_and_keep_the_previous_value() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let id = hydro.reactive(1);
        let requests = Rc::new(RefCell::new(Vec::new()));
        let source = hydro.getter([], {
            let id = id.clone();
            move |hydro, _, _| hydro.get_value(&id)
        });
        let loader = hydro.getter([], {
            let requests = requests.clone();
            move |hydro, _, signal| {
                let promise = hydro.promise();
                requests.borrow_mut().push((promise, signal.clone()));
                promise.into()
            }
        });
        let resource = hydro.resource(source, loader);
        assert_eq!(status(&mut hydro, resource), "pending".into());
        hydro.flush();
        hydro.set(&id, 2);
        hydro.flush();
        let (stale, latest) = (requests.borrow()[0].clone(), requests.borrow()[1].clone());
        assert!(stale.1.aborted() && !latest.1.aborted());
        hydro.resolve(latest.0, "latest");
        hydro.resolve(stale.0, "stale");
        hydro.flush();
        let state = hydro.resource_signal(resource);
        assert_eq!(status(&mut hydro, resource), "ready".into());
        assert_eq!(hydro.get_value(&state.at("value")), "latest".into());

        assert!(hydro.reload_resource(resource));
        hydro.flush();
        assert_eq!(
            hydro.get_value(&state.at("previous").at("value")),
            "latest".into()
        );
        let failed = requests.borrow()[2].0;
        hydro.reject(failed, "offline");
        hydro.flush();
        assert_eq!(hydro.get_value(&state.at("error")), "offline".into());
        hydro.dispose_resource(resource);
        assert!(requests.borrow()[2].1.aborted());
    }

    #[test]
    fn a_source_can_dispose_its_resource_during_reevaluation() {
        let mut hydro = Hydro::default();
        let active = hydro.reactive(true);
        let resource = Rc::new(Cell::new(None));
        let source = hydro.getter([], {
            let active = active.clone();
            let resource = resource.clone();
            move |hydro, _, _| {
                if !hydro.get_value(&active).truthy() {
                    hydro.dispose_resource(resource.get().unwrap());
                }
                1.into()
            }
        });
        let loader = hydro.getter([], |_, _, _| panic!("cancelled before loading"));
        let id = hydro.resource(source, loader);
        resource.set(Some(id));
        let output = hydro.resource_signal(id);
        hydro.set(&active, false);
        hydro.flush();
        assert_eq!(hydro.get_value(&output), Value::Undefined);
        assert_eq!(hydro.memory_stats().observers, 0);
    }

    #[test]
    fn disposing_a_resource_releases_a_pending_request() {
        let mut hydro = Hydro::default();
        let slots = hydro.memory_stats().hydro_slots;
        let key = hydro.object([("id", 1.into())]);
        let pending = hydro.promise();
        let source = hydro.getter([Root::Proxy(key)], move |_, _, _| key.into());
        let loader = hydro.getter([Root::Promise(pending)], move |_, _, _| pending.into());
        let resource = hydro.resource(source, loader);
        hydro.flush();
        let roots = [Root::Promise(pending), Root::Resource(resource)];
        hydro.collect(&roots);
        assert!(hydro.proxies.contains_key(&key));

        hydro.dispose_resource(resource);
        hydro.collect(&roots);
        assert!(!hydro.proxies.contains_key(&key));
        assert!(!hydro.handlers.contains_key(&loader));
        let stats = hydro.memory_stats();
        assert_eq!((stats.hydro_slots, stats.observers), (slots, 0));
    }
}
