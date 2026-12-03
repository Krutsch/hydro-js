use super::*;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Promise(usize);

enum Reaction {
    Assign {
        owner: Proxy,
        key: String,
        promise: Promise,
    },
    Adopt(Promise),
}

impl Reaction {
    fn root(&self) -> Root {
        match self {
            Self::Assign { owner, .. } => Root::Proxy(*owner),
            Self::Adopt(promise) => Root::Promise(*promise),
        }
    }
}

type Settlement = Result<Value, Value>;

enum State {
    Pending,
    Following,
    Settled(Settlement),
}

pub(super) struct PromiseRecord {
    state: State,
    reactions: Vec<Reaction>,
}

impl From<Promise> for Value {
    fn from(promise: Promise) -> Self {
        Self::Promise(promise)
    }
}

impl PromiseRecord {
    pub(super) fn edges(&self) -> impl Iterator<Item = (&'static str, Root)> + '_ {
        let value = match &self.state {
            State::Settled(Ok(value) | Err(value)) => value.root(),
            _ => None,
        };
        value
            .into_iter()
            .map(|root| ("promise result", root))
            .chain(
                self.reactions
                    .iter()
                    .map(|reaction| ("promise continuation", reaction.root())),
            )
    }
}

impl Hydro {
    pub fn promise(&mut self) -> Promise {
        let promise = Promise(self.id());
        self.promises.insert(
            promise,
            PromiseRecord {
                state: State::Pending,
                reactions: Vec::new(),
            },
        );
        promise
    }

    pub fn resolve(&mut self, promise: Promise, value: impl Into<Value>) {
        if matches!(self.promises[&promise].state, State::Pending) {
            self.settle_promise(promise, Ok(value.into()));
        }
    }

    pub fn reject(&mut self, promise: Promise, reason: impl Into<Value>) {
        if matches!(self.promises[&promise].state, State::Pending) {
            self.settle_promise(promise, Err(reason.into()));
        }
    }

    pub(super) fn assign_promise(&mut self, owner: Proxy, key: &str, promise: Promise) {
        self.write_key(owner, key, promise.into());
        self.register_reaction(
            promise,
            Reaction::Assign {
                owner,
                key: key.into(),
                promise,
            },
        );
    }

    fn register_reaction(&mut self, promise: Promise, reaction: Reaction) {
        let record = self.promises.get_mut(&promise).unwrap();
        if let State::Settled(result) = &record.state {
            let result = result.clone();
            self.queue_reaction(reaction, result);
        } else {
            record.reactions.push(reaction);
        }
    }

    fn settle_promise(&mut self, promise: Promise, mut result: Settlement) {
        if let Ok(Value::Promise(source)) = result {
            if source != promise {
                self.promises.get_mut(&promise).unwrap().state = State::Following;
                self.microtask(
                    move || vec![Root::Promise(source), Root::Promise(promise)],
                    move |hydro| {
                        hydro.register_reaction(source, Reaction::Adopt(promise));
                    },
                );
                return;
            }
            result = Err("promise cannot resolve to itself".into());
        }
        let record = self.promises.get_mut(&promise).unwrap();
        record.state = State::Settled(result.clone());
        for reaction in std::mem::take(&mut record.reactions) {
            self.queue_reaction(reaction, result.clone());
        }
    }

    fn queue_reaction(&mut self, reaction: Reaction, result: Settlement) {
        let owner = reaction.root();
        let assigned_promise = match &reaction {
            Reaction::Assign { promise, .. } => Some(Root::Promise(*promise)),
            Reaction::Adopt(_) => None,
        };
        let payload = match &result {
            Ok(value) | Err(value) => value.root(),
        };
        self.microtask(
            move || {
                std::iter::once(owner)
                    .chain(assigned_promise)
                    .chain(payload)
                    .collect()
            },
            move |hydro| match reaction {
                Reaction::Adopt(promise) => hydro.settle_promise(promise, result),
                Reaction::Assign {
                    owner,
                    key,
                    promise,
                } => {
                    if hydro.get_key(owner, &key) == Value::Promise(promise) {
                        hydro.set_key(owner, &key, result.unwrap_or(Value::Null));
                    }
                }
            },
        );
    }

    fn microtask(
        &mut self,
        captures: impl Fn() -> Vec<Root> + 'static,
        run: impl FnOnce(&mut Hydro) + 'static,
    ) {
        self.microtasks.push_back(Job {
            captures: Box::new(captures),
            run: Box::new(run),
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn promise_assignment_defers_notification_and_dom_update() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("before");
        let text = hydro.bound_text(&signal);
        hydro.render_now(text, None);
        let changes = Rc::new(std::cell::RefCell::new(Vec::new()));
        let log = changes.clone();
        let observer = hydro.handler("observe promise assignment", [], move |_, call| {
            log.borrow_mut().push(call)
        });
        hydro.observe(&signal, observer);
        let promise = hydro.promise();

        hydro.set(&signal, promise);
        assert_eq!(hydro.get_value(&signal), promise.into());
        assert_eq!(hydro.text_content(text), "before");
        assert!(changes.borrow().is_empty());
        hydro.resolve(promise, "after");
        assert!(hydro.step());
        assert_eq!(
            changes.borrow().as_slice(),
            &[Call::Change {
                new: "after".into(),
                old: promise.into()
            }]
        );
        assert_eq!(hydro.text_content(text), "before");
        hydro.flush();
        assert_eq!(hydro.text_content(text), "after");
    }

    #[test]
    fn superseded_promises_do_not_write_or_retain_their_result() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let signal = hydro.reactive("before");
        let text = hydro.bound_text(&signal);
        hydro.render(text, None);

        let stale = hydro.promise();
        let latest = hydro.promise();
        let payload = hydro.element("article");
        hydro.set(&signal, stale);
        hydro.set(&signal, latest);
        hydro.resolve(stale, payload);
        hydro.flush();
        assert_eq!(hydro.get_value(&signal), latest.into());
        assert_eq!(hydro.text_content(text), "before");
        hydro.collect(&[]);
        assert!(!hydro.is_alive(payload));

        hydro.resolve(latest, "latest");
        hydro.flush();
        assert_eq!(hydro.text_content(text), "latest");

        let stale = hydro.promise();
        hydro.set(&signal, stale);
        hydro.reject(stale, "rejected");
        hydro.set(&signal, "replacement");
        hydro.flush();
        assert_eq!(hydro.get_value(&signal), "replacement".into());
        assert_eq!(hydro.text_content(text), "replacement");
    }

    #[test]
    fn pending_promises_and_queued_reactions_keep_only_the_needed_receiver_alive() {
        let mut hydro = Hydro::default();
        let abandoned = hydro.object([("name", "orphan".into())]);
        let orphan_promise = hydro.promise();
        hydro.set_key(abandoned, "pending", orphan_promise);
        hydro.collect(&[]);
        assert!(!hydro.promises.contains_key(&orphan_promise));
        assert!(!hydro.proxies.contains_key(&abandoned));

        let receiver = hydro.object([("name", "receiver".into())]);
        let promise = hydro.promise();
        hydro.set_key(receiver, "pending", promise);
        hydro.collect(&[Root::Promise(promise)]);
        assert_eq!(
            hydro
                .retainer_path(Root::Proxy(receiver), &[Root::Promise(promise)])
                .unwrap()[1]
                .0,
            "promise continuation"
        );
        hydro.reject(promise, "rejected");
        hydro.collect(&[]);
        assert_eq!(
            hydro.retainer_path(Root::Proxy(receiver), &[]).unwrap()[0].0,
            "promise reaction"
        );
        hydro.flush();
        assert_eq!(hydro.get_key(receiver, "pending"), Value::Undefined);
        hydro.collect(&[]);
        assert!(!hydro.proxies.contains_key(&receiver));
    }
}
