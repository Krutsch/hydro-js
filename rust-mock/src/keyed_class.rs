use super::*;

/// The function returned by `keyedClass(selected, active, inactive)`.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct KeyedClass(usize);

#[derive(Clone, Debug, PartialEq)]
pub struct KeyedClassBinding {
    id: usize,
    pub(super) class: KeyedClass,
    key: Value,
}

pub(super) struct KeyedClassRecord {
    signal: String,
    active: String,
    inactive: String,
    nodes: Vec<(Value, Vec<Node>)>,
    current: Value,
    stop: Option<Subscription>,
}

impl KeyedClassRecord {
    pub(super) fn edges(&self) -> impl Iterator<Item = (&'static str, Root)> + '_ {
        self.nodes
            .iter()
            .flat_map(|(_, nodes)| nodes)
            .map(|&node| ("keyedClass nodes", Root::Node(node)))
            .chain(
                self.stop
                    .map(|stop| ("keyedClass stop", Root::Subscription(stop))),
            )
    }
}

impl Hydro {
    pub fn keyed_class(&mut self, selected: &Reactive, active: &str, inactive: &str) -> KeyedClass {
        let [signal] = selected.0.as_slice() else {
            panic!("expected a top-level signal from reactive()");
        };
        let class = KeyedClass(self.id());
        self.keyed_classes.insert(
            class,
            KeyedClassRecord {
                signal: signal.clone(),
                active: active.into(),
                inactive: inactive.into(),
                nodes: Vec::new(),
                current: Value::Undefined,
                stop: None,
            },
        );
        class
    }

    pub fn class_for(&mut self, class: KeyedClass, key: impl Into<Value>) -> KeyedClassBinding {
        KeyedClassBinding {
            id: self.id(),
            class,
            key: key.into(),
        }
    }

    pub(super) fn bind_keyed_class(&mut self, node: Node, binding: &KeyedClassBinding) {
        if let Some(previous) = self.nodes.get_mut(&node).unwrap().keyed_class.take() {
            self.detach_keyed_class(&previous, node);
        }
        let value = self.attach_keyed_class(binding, node);
        self.nodes.get_mut(&node).unwrap().keyed_class = Some(binding.clone());
        if !value.is_empty() || self.attribute(node, "class").is_some() {
            self.write_class(node, &value);
        }
    }

    pub(super) fn attach_keyed_class(&mut self, binding: &KeyedClassBinding, node: Node) -> String {
        let class = binding.class;
        if self.keyed_classes[&class].stop.is_none() {
            let signal = self.keyed_classes[&class].signal.clone();
            let current = self.renderer_value(&signal);
            let update = self.handler(
                "keyedClass update",
                [Root::KeyedClass(class)],
                move |hydro, call| hydro.update_keyed_class(class, call == Call::Released),
            );
            let stop = self.subscribe_renderer(&signal, update);
            let record = self.keyed_classes.get_mut(&class).unwrap();
            record.current = current;
            record.stop = Some(stop);
        }
        let record = self.keyed_classes.get_mut(&class).unwrap();
        if let Some((_, nodes)) = record.nodes.iter_mut().find(|(key, _)| *key == binding.key) {
            nodes.push(node);
        } else {
            record.nodes.push((binding.key.clone(), vec![node]));
        }
        if binding.key == record.current {
            record.active.clone()
        } else {
            record.inactive.clone()
        }
    }

    pub(super) fn detach_keyed_class(&mut self, binding: &KeyedClassBinding, node: Node) {
        let record = self.keyed_classes.get_mut(&binding.class).unwrap();
        for (key, nodes) in &mut record.nodes {
            if *key == binding.key {
                nodes.retain(|&current| current != node);
            }
        }
        record.nodes.retain(|(_, nodes)| !nodes.is_empty());
        if record.nodes.is_empty()
            && let Some(stop) = record.stop.take()
        {
            self.stop_observing(&stop);
        }
    }

    /// A binding source must hold a synchronous value.
    pub(super) fn renderer_value(&mut self, key: &str) -> Value {
        let value = self.get_key(self.root, key);
        assert!(
            !matches!(value, Value::Promise(_)),
            "renderer bindings require synchronous values"
        );
        value
    }

    fn update_keyed_class(&mut self, class: KeyedClass, released: bool) {
        let signal = self.keyed_classes[&class].signal.clone();
        let current = if released {
            Value::Undefined
        } else {
            self.renderer_value(&signal)
        };
        let record = self.keyed_classes.get_mut(&class).unwrap();
        let previous = std::mem::replace(&mut record.current, current.clone());
        if previous != current {
            for (key, value) in [
                (previous, record.inactive.clone()),
                (current, record.active.clone()),
            ] {
                let targets = self.keyed_classes[&class]
                    .nodes
                    .iter()
                    .find(|(target, _)| *target == key)
                    .map(|(_, nodes)| nodes.clone());
                for node in targets.into_iter().flatten() {
                    self.write_class(node, &value);
                }
            }
        }
        if released {
            let record = self.keyed_classes.get_mut(&class).unwrap();
            record.nodes.clear();
            let stop = record.stop.take().unwrap();
            self.stop_observing(&stop);
        }
    }

    fn write_class(&mut self, node: Node, value: &str) {
        self.set_attribute(node, "class", (!value.is_empty()).then_some(value));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selection_moves_between_rows_and_unmount_releases_them() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let selected = hydro.reactive(1);
        let class = hydro.keyed_class(&selected, "on", "");
        let list = hydro.element("ul");
        let rows: Vec<_> = (0..3)
            .map(|key| {
                let binding = hydro.class_for(class, key);
                let row = hydro.h("li", &[("class", binding.into())], &[]);
                hydro.append(list, row);
                row
            })
            .collect();
        let unmount = hydro.render(list, None);
        let classes = |hydro: &Hydro| {
            rows.iter()
                .map(|&row| hydro.attribute(row, "class").map(str::to_owned))
                .collect::<Vec<_>>()
        };
        assert_eq!(classes(&hydro), [None, Some("on".into()), None]);
        hydro.set(&selected, 2);
        assert_eq!(classes(&hydro), [None, None, Some("on".into())]);

        hydro.unmount(unmount);
        hydro.set(&selected, 0);
        assert_eq!(classes(&hydro), [None, None, Some("on".into())]);
        let roots = [Root::KeyedClass(class), selected.root().unwrap()];
        hydro.collect(&roots);
        assert!(rows.iter().all(|&row| !hydro.is_alive(row)));
        assert!(hydro.keyed_classes[&class].stop.is_none());
    }

    #[test]
    fn rebinding_or_discarding_a_node_detaches_its_previous_key() {
        let mut hydro = Hydro::default();
        let selected = hydro.reactive("a");
        let class = hydro.keyed_class(&selected, "tab active", "tab");
        let (first, second) = (hydro.class_for(class, "a"), hydro.class_for(class, "b"));
        let tab = hydro.h("a", &[("class", first.into())], &[]);
        assert_eq!(hydro.attribute(tab, "class"), Some("tab active"));
        hydro.bind_keyed_class(tab, &second);
        assert_eq!(hydro.attribute(tab, "class"), Some("tab"));
        assert_eq!(hydro.keyed_classes[&class].nodes.len(), 1);
        hydro.discard_render_candidate(tab);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(tab));
    }
}
