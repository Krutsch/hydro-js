use super::*;
use std::{
    cell::RefCell,
    hash::Hash,
    panic::{AssertUnwindSafe, catch_unwind, resume_unwind},
};

const PENDING_CLEANUP_LIMIT: usize = 2000;

struct KeyedRow<Key> {
    key: Key,
    node: Node,
    value: Value,
}

struct KeyedState<Key> {
    rows: Vec<Rc<KeyedRow<Key>>>,
    pending: Option<Value>,
    updating: bool,
}

fn same_item(previous: &Value, next: &Value) -> bool {
    match (previous, next) {
        (Value::Number(previous), Value::Number(next)) => {
            previous.to_bits() == next.to_bits() || previous.is_nan() && next.is_nan()
        }
        _ => previous == next,
    }
}

fn rows_to_keep(old_indices: &[Option<usize>]) -> Vec<bool> {
    let mut tails = Vec::new();
    let mut predecessors = vec![None; old_indices.len()];
    for (index, &old_index) in old_indices.iter().enumerate() {
        if old_index.is_none() {
            continue;
        }
        let next = tails.partition_point(|&tail| old_indices[tail] < old_index);
        predecessors[index] = next.checked_sub(1).map(|previous| tails[previous]);
        if next == tails.len() {
            tails.push(index);
        } else {
            tails[next] = index;
        }
    }
    let mut keep = vec![false; old_indices.len()];
    let mut current = tails.last().copied();
    while let Some(index) = current {
        keep[index] = true;
        current = predecessors[index];
    }
    keep
}

impl Hydro {
    pub fn keyed_view<Key: Eq + Hash + 'static>(
        &mut self,
        root: Node,
        signal: &Reactive,
        captures: impl Into<Vec<Root>>,
        key_of: impl Fn(&mut Self, &Value) -> Key + 'static,
        render_row: impl Fn(&mut Self, Value, usize) -> Node + 'static,
    ) {
        let mut captures = captures.into();
        captures.push(Root::Node(root));
        let key_of = Rc::new(key_of);
        let render_row = Rc::new(render_row);
        if !self.is_connected(root) {
            let signal = signal.clone();
            let mut start_captures = captures.clone();
            start_captures.extend(signal.root());
            let start = self.handler("start keyed view", start_captures, move |hydro, _| {
                if hydro.is_connected(root) {
                    hydro.start_keyed_view(
                        root,
                        &signal,
                        captures.clone(),
                        key_of.clone(),
                        render_row.clone(),
                    );
                }
            });
            self.on_render(root, start);
            return;
        }
        self.start_keyed_view(root, signal, captures, key_of, render_row);
    }

    fn start_keyed_view<Key: Eq + Hash + 'static>(
        &mut self,
        root: Node,
        signal: &Reactive,
        captures: Vec<Root>,
        key_of: Rc<impl Fn(&mut Self, &Value) -> Key + 'static>,
        render_row: Rc<impl Fn(&mut Self, Value, usize) -> Node + 'static>,
    ) {
        let state = Rc::new(RefCell::new(KeyedState {
            rows: Vec::new(),
            pending: None,
            updating: false,
        }));
        let observer = self.handler("keyed view observer", captures, {
            let state = state.clone();
            move |hydro, call| {
                if let Call::Change { new, .. } = call {
                    hydro.update_keyed_view(root, &state, new, &*key_of, &*render_row);
                }
            }
        });
        self.handlers.get_mut(&observer).unwrap().state_captures = Some(Box::new({
            let state = state.clone();
            move || {
                let state = state.borrow();
                state
                    .rows
                    .iter()
                    .flat_map(|row| std::iter::once(Root::Node(row.node)).chain(row.value.root()))
                    .chain(state.pending.as_ref().and_then(Value::root))
                    .collect()
            }
        }));

        let subscription = self.observe(signal, observer);
        let initial = self.get_value(signal);
        let result = catch_unwind(AssertUnwindSafe(|| {
            self.invoke(
                observer,
                Call::Change {
                    new: initial,
                    old: Value::Undefined,
                },
            );
        }));
        if let Err(payload) = result {
            self.stop_observing(&subscription);
            resume_unwind(payload);
        }
        let dispose = move |hydro: &mut Self| {
            hydro.stop_observing(&subscription);
            let rows = std::mem::take(&mut state.borrow_mut().rows);
            let mut pending = Vec::new();
            for row in rows {
                if hydro.parent(row.node).is_none() {
                    hydro.purge_subtree_with_stack(row.node, true, &mut pending);
                }
            }
        };
        if self.is_connected(root) {
            let stop = self.handler(
                "dispose keyed view",
                [Root::Subscription(subscription)],
                move |hydro, _| dispose(hydro),
            );
            self.on_cleanup(root, stop);
        } else {
            dispose(self);
        }
    }

    fn update_keyed_view<Key: Eq + Hash>(
        &mut self,
        root: Node,
        state: &RefCell<KeyedState<Key>>,
        value: Value,
        key_of: &impl Fn(&mut Self, &Value) -> Key,
        render_row: &impl Fn(&mut Self, Value, usize) -> Node,
    ) {
        if !self.is_connected(root) {
            return;
        }
        {
            let mut state = state.borrow_mut();
            state.pending = Some(value);
            if state.updating {
                return;
            }
            state.updating = true;
        }
        let result = catch_unwind(AssertUnwindSafe(|| {
            while self.is_connected(root) {
                let Some(value) = state.borrow_mut().pending.take() else {
                    break;
                };
                let items = match value {
                    Value::Null | Value::Undefined => Vec::new(),
                    Value::Object(array) => self
                        .array_values(array)
                        .expect("keyed view data must be an array"),
                    _ => panic!("keyed view data must be an array"),
                };
                self.reconcile_keyed_rows(root, state, items, key_of, render_row);
            }
        }));
        let mut state = state.borrow_mut();
        state.updating = false;
        state.pending = None;
        if let Err(payload) = result {
            resume_unwind(payload);
        }
    }

    fn reconcile_keyed_rows<Key: Eq + Hash>(
        &mut self,
        root: Node,
        state: &RefCell<KeyedState<Key>>,
        items: Vec<Value>,
        key_of: &impl Fn(&mut Self, &Value) -> Key,
        render_row: &impl Fn(&mut Self, Value, usize) -> Node,
    ) {
        let keys: Vec<_> = items.iter().map(|item| key_of(self, item)).collect();
        assert_eq!(
            keys.iter().collect::<HashSet<_>>().len(),
            keys.len(),
            "keyed view requires unique keys"
        );
        let previous = state.borrow().rows.clone();
        let by_key: HashMap<_, _> = previous
            .iter()
            .enumerate()
            .map(|(index, row)| (&row.key, index))
            .collect();
        let mut retained = vec![false; previous.len()];
        let mut old_indices = Vec::with_capacity(keys.len());
        let mut next = Vec::with_capacity(keys.len());
        let mut created = Vec::new();
        let mut fresh = HashSet::new();
        let built = catch_unwind(AssertUnwindSafe(|| {
            for (index, (key, value)) in keys.into_iter().zip(items).enumerate() {
                let existing = by_key.get(&key).copied().filter(|&old_index| {
                    let row = &previous[old_index];
                    self.parent(row.node) == Some(root) && same_item(&row.value, &value)
                });
                old_indices.push(existing);
                if let Some(old_index) = existing {
                    retained[old_index] = true;
                    next.push(previous[old_index].clone());
                } else {
                    let node = render_row(self, value.clone(), index);
                    assert!(
                        matches!(self.nodes[&node].kind, NodeKind::Element(_))
                            && !self.is_connected(node)
                            && fresh.insert(node),
                        "each keyed row must render a fresh element"
                    );
                    created.push(node);
                    next.push(Rc::new(KeyedRow { key, node, value }));
                }
            }
        }));
        if let Err(payload) = built {
            for node in created {
                self.discard_render_candidate(node);
            }
            resume_unwind(payload);
        }

        let mut removed = Vec::new();
        let mut changed = false;
        for (row, retained) in previous.iter().zip(retained) {
            if retained {
                continue;
            }
            match self.parent(row.node) {
                Some(parent) if parent == root => {
                    self.detach(row.node);
                    changed = true;
                }
                Some(_) => continue,
                None => {}
            }
            removed.push(row.node);
        }
        state.borrow_mut().rows.clone_from(&next);
        if previous.is_empty() {
            for &node in &created {
                self.append(root, node);
            }
            if !created.is_empty() {
                self.notify_tree_change(root);
            }
        } else {
            let keep = rows_to_keep(&old_indices);
            let mut anchor = None;
            for ((row, keep), previous) in next.iter().zip(keep).zip(old_indices).rev() {
                if !keep {
                    if previous.is_none() || !self.try_move_connected(root, row.node, anchor) {
                        self.insert_before(root, row.node, anchor);
                    }
                    changed = true;
                }
                anchor = Some(row.node);
            }
            if changed {
                self.notify_tree_change(root);
            }
        }
        self.cleanup_detached_rows(removed);
        for node in created {
            self.run_lifecycle(node, false);
        }
    }

    pub fn view(
        &mut self,
        root: Node,
        signal: &Reactive,
        captures: impl Into<Vec<Root>>,
        render_row: impl Fn(&mut Hydro, Value, usize) -> Node + 'static,
    ) {
        self.in_view(|hydro| {
            let Value::Object(data) = hydro.get_value(signal) else {
                panic!("view data must be an array");
            };
            let data = hydro
                .array_values(data)
                .expect("view data must be an array");
            let rows = data
                .into_iter()
                .enumerate()
                .map(|(index, value)| render_row(hydro, value, index))
                .collect();
            hydro.append_view_rows(root, rows, true);

            let data = signal.clone();
            let roots = data.root().into_iter().collect::<Vec<_>>();
            let unset = hydro.handler("unset(view data)", roots, move |hydro, _| {
                hydro.unset(&data)
            });
            hydro.on_cleanup(root, unset);
        });

        let mut captures = captures.into();
        captures.push(Root::Node(root));
        let observer = self.handler("view observer", captures, move |hydro, call| {
            if let Call::Change { new, old } = call {
                hydro.in_view(|hydro| hydro.update_view(root, new, old, &render_row));
            }
        });
        let subscription = self.observe(signal, observer);
        let stop = self.handler(
            "stop view observer",
            [Root::Subscription(subscription)],
            move |hydro, _| hydro.stop_observing(&subscription),
        );
        self.on_cleanup(root, stop);
    }

    fn update_view(
        &mut self,
        root: Node,
        new: Value,
        old: Value,
        render_row: &impl Fn(&mut Hydro, Value, usize) -> Node,
    ) {
        let old_values = match old {
            Value::Object(proxy) => self.array_values(proxy),
            _ => None,
        };
        let old_len = old_values.as_ref().map(Vec::len);
        let mut new_values = match new {
            Value::Object(proxy) => self.array_values(proxy).unwrap_or_default(),
            _ => Vec::new(),
        };
        if new_values.is_empty() || !self.reuse_elements && Some(new_values.len()) == old_len {
            self.reset_view_rows(root);
            if new == Value::Null {
                return;
            }
        } else if self.reuse_elements
            && let (Some(old_values), Value::Object(array)) = (&old_values, new)
        {
            for (index, (old, next)) in old_values.iter().zip(&mut new_values).enumerate() {
                if let (Value::Object(old), Value::Object(next)) = (old, &*next) {
                    for (key, value) in self.proxies[next].values.clone() {
                        self.set_key(*old, &key, value);
                    }
                }
                self.set_key(array, &index.to_string(), old.clone());
                *next = old.clone();
            }
        }

        let start = if let Some(old) = &old_values
            && !old.is_empty()
            && new_values.len() > old.len()
            && new_values[0] == old[0]
        {
            old.len()
        } else if old_len == Some(0) || !self.reuse_elements && !new_values.is_empty() {
            if !self.reuse_elements
                && old_len.unwrap_or_default() > 0
                && !self.children(root).is_empty()
            {
                self.reset_view_rows(root);
            }
            0
        } else {
            return;
        };
        let rows = new_values
            .into_iter()
            .enumerate()
            .skip(start)
            .map(|(index, value)| render_row(self, value, index))
            .collect();
        self.append_view_rows(root, rows, false);
    }

    fn in_view(&mut self, run: impl FnOnce(&mut Hydro)) {
        self.view_elements = true;
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(self)));
        self.view_elements = false;
        self.view_events.clear();
        if let Err(payload) = result {
            std::panic::resume_unwind(payload);
        }
    }

    fn append_view_rows(&mut self, root: Node, rows: Vec<Node>, initial: bool) {
        let prewired =
            self.view_events.is_empty() && rows.iter().all(|row| self.nodes[row].prewired);
        for &row in &rows {
            self.append(root, row);
        }
        if !rows.is_empty() {
            self.notify_tree_change(root);
        }
        for &row in &rows {
            self.run_lifecycle(row, false);
        }
        if !prewired {
            let events = self.view_events.clone();
            if initial && !self.children(root).is_empty() {
                self.set_reactivity_with_events(root, &events);
            } else if !initial {
                for row in rows {
                    if self.nodes[&row].kind == NodeKind::Fragment {
                        for child in self.children(row).to_vec() {
                            self.set_reactivity_with_events(child, &events);
                        }
                    } else {
                        self.set_reactivity_with_events(row, &events);
                    }
                }
            }
            self.view_events.clear();
        }
    }

    fn reset_view_rows(&mut self, root: Node) {
        let rows = std::mem::take(&mut self.nodes.get_mut(&root).unwrap().children);
        if rows.is_empty() {
            return;
        }
        for row in &rows {
            self.nodes.get_mut(row).unwrap().parent = None;
        }
        self.notify_tree_change(root);
        self.pending_row_count += rows.len();
        self.pending_rows.push(rows);
        if self.pending_row_count >= PENDING_CLEANUP_LIMIT {
            self.flush_cleanup_queue();
        } else if !self.cleanup_scheduled {
            self.cleanup_scheduled = true;
            self.schedule_background(Self::flush_cleanup_queue);
        }
    }

    fn flush_cleanup_queue(&mut self) {
        self.cleanup_scheduled = false;
        self.pending_row_count = 0;
        let rows = std::mem::take(&mut self.pending_rows);
        self.cleanup_detached_rows(rows.into_iter().flatten());
    }

    fn cleanup_detached_rows(&mut self, rows: impl IntoIterator<Item = Node>) {
        let mut pending = Vec::new();
        for row in rows {
            self.purge_subtree_with_stack(
                row,
                self.has_cleanup_hooks || self.has_mount_setups,
                &mut pending,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keyed_view_moves_equal_records_and_disposes_replaced_rows() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let root = hydro.element("ul");
        let unmount = hydro.render(root, None);
        let first = hydro.object([("id", "first".into()), ("label", "one".into())]);
        let second = hydro.object([("id", "second".into()), ("label", "two".into())]);
        let third = hydro.object([("id", "third".into()), ("label", "three".into())]);
        let array = hydro.array([first.into(), second.into(), third.into()]);
        let signal = hydro.reactive(array);
        let mounts = Rc::new(std::cell::Cell::new(0));
        let cleanups = Rc::new(std::cell::Cell::new(0));
        let setup = hydro.mount_setup([], {
            let mounts = mounts.clone();
            let cleanups = cleanups.clone();
            move |hydro, node| {
                assert!(hydro.is_connected(node));
                mounts.set(mounts.get() + 1);
                let cleanups = cleanups.clone();
                Some(hydro.handler("dispose row", [], move |_, _| {
                    cleanups.set(cleanups.get() + 1)
                }))
            }
        });
        hydro.keyed_view(
            root,
            &signal,
            [Root::Handler(setup)],
            |hydro, value| {
                let Value::Object(proxy) = *value else {
                    unreachable!()
                };
                let Value::String(key) = hydro.get_key(proxy, "id") else {
                    unreachable!()
                };
                key
            },
            move |hydro, value, _| {
                let Value::Object(proxy) = value else {
                    unreachable!()
                };
                let label = hydro.get_key(proxy, "label");
                let row = hydro.h("li", &[], &[label.into()]);
                hydro.on_mount(row, setup);
                row
            },
        );
        let original = hydro.children(root).to_vec();
        hydro.set_array(&signal, [third.into(), first.into(), second.into()]);
        assert_eq!(
            rows_to_keep(&[Some(2), Some(0), Some(1)]),
            [false, true, true]
        );
        assert_eq!(
            hydro.children(root),
            &[original[2], original[0], original[1]]
        );
        assert_eq!((mounts.get(), cleanups.get()), (3, 0));

        let replacement = hydro.object([("id", "first".into()), ("label", "updated".into())]);
        hydro.set_array(&signal, [third.into(), replacement.into()]);
        assert_eq!(hydro.children(root)[0], original[2]);
        assert_eq!(hydro.text_content(root), "threeupdated");
        assert_eq!((mounts.get(), cleanups.get()), (4, 2));
        hydro.collect(&[Root::Unmount(unmount)]);
        assert!(!hydro.is_alive(original[0]) && !hydro.is_alive(original[1]));
        assert!(!hydro.proxies.contains_key(&first) && !hydro.proxies.contains_key(&second));

        hydro.unmount(unmount);
        assert_eq!((mounts.get(), cleanups.get()), (4, 4));
        hydro.set_array(&signal, [replacement.into()]);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(root));
        assert_eq!(hydro.memory_stats().observers, 0);
        assert_eq!((mounts.get(), cleanups.get()), (4, 4));
    }

    #[test]
    fn keyed_view_drains_reentrant_updates_and_stops_after_root_cleanup() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(true);
        let root = hydro.element("ul");
        let unmount = hydro.render_now(root, None);
        let values = hydro.array(["first".into()]);
        let signal = hydro.reactive(values);
        let renders = Rc::new(std::cell::Cell::new(0));
        hydro.keyed_view(
            root,
            &signal,
            [signal.root().unwrap()],
            |_, value| {
                let Value::String(label) = value else {
                    unreachable!()
                };
                label.clone()
            },
            {
                let signal = signal.clone();
                let renders = renders.clone();
                move |hydro, value, _| {
                    renders.set(renders.get() + 1);
                    if value == "first".into() {
                        hydro.set_array(&signal, ["second".into()]);
                    }
                    hydro.h("li", &[], &[value.into()])
                }
            },
        );
        assert_eq!(hydro.text_content(root), "second");
        assert_eq!(renders.get(), 2);

        hydro.unmount(unmount);
        hydro.set_array(&signal, ["third".into()]);
        hydro.flush();
        hydro.set_array(&signal, ["fourth".into()]);
        hydro.collect(&[]);
        assert_eq!(renders.get(), 2);
        assert_eq!(hydro.memory_stats().observers, 0);
        assert!(!hydro.is_alive(root));
    }

    #[test]
    fn keyed_view_waits_to_subscribe_until_the_root_mounts() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let root = hydro.element("ul");
        let abandoned = hydro.element("ul");
        let array = hydro.array(["first".into()]);
        let signal = hydro.reactive(array);
        for list in [root, abandoned] {
            hydro.keyed_view(
                list,
                &signal,
                [],
                |hydro, value| hydro.stringify(value),
                |hydro, value, _| hydro.h("li", &[], &[value.into()]),
            );
        }
        assert_eq!(hydro.memory_stats().observers, 0);
        assert!(hydro.children(root).is_empty());
        hydro.set_array(&signal, ["latest".into()]);
        hydro.collect(&[Root::Node(root)]);
        assert!(!hydro.is_alive(abandoned));

        let unmount = hydro.render(root, None);
        assert_eq!(hydro.text_content(root), "latest");
        assert_eq!(hydro.memory_stats().observers, 1);
        hydro.unmount(unmount);
        hydro.collect(&[]);
        assert_eq!(hydro.memory_stats().observers, 0);
        assert!(!hydro.is_alive(root));
    }

    #[test]
    fn keyed_view_disposes_orphans_but_leaves_adopted_rows_alone() {
        for replace in [true, false] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            let root = hydro.element("ul");
            let other = hydro.element("aside");
            let unmount = hydro.render(root, None);
            let unmount_other = hydro.render(other, None);
            let array = hydro.array([1.into(), 2.into()]);
            let signal = hydro.reactive(array);
            let label = hydro.reactive("tracked");
            let disposals = Rc::new(std::cell::Cell::new(0));
            let setup = hydro.mount_setup([], {
                let disposals = disposals.clone();
                move |hydro, _| {
                    let disposals = disposals.clone();
                    Some(hydro.handler("dispose row", [], move |_, _| {
                        disposals.set(disposals.get() + 1)
                    }))
                }
            });
            hydro.keyed_view(
                root,
                &signal,
                [Root::Handler(setup), label.root().unwrap()],
                |hydro, value| hydro.stringify(value),
                {
                    let label = label.clone();
                    move |hydro, _, _| {
                        let row = hydro.h("li", &[], &[(&label).into()]);
                        hydro.on_mount(row, setup);
                        row
                    }
                },
            );
            let orphan = hydro.children(root)[0];
            let adopted = hydro.children(root)[1];
            hydro.detach(orphan);
            hydro.append(other, adopted);
            hydro.collect(&[Root::Unmount(unmount), Root::Unmount(unmount_other)]);
            assert!(hydro.is_alive(orphan));
            if replace {
                hydro.set_array(&signal, []);
            }
            hydro.unmount(unmount);
            hydro.collect(&[Root::Unmount(unmount_other)]);
            assert!(!hydro.is_alive(orphan));
            assert_eq!(disposals.get(), 1);
            hydro.set(&label, "updated");
            assert_eq!(hydro.text_content(adopted), "updated");
            hydro.unmount(unmount_other);
            assert_eq!(disposals.get(), 2);
        }
    }

    #[test]
    fn keyed_view_releases_uncommitted_rows_when_rendering_fails() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let root = hydro.element("ul");
        hydro.render(root, None);
        let values = hydro.array(["first".into(), "invalid".into()]);
        let signal = hydro.reactive(values);
        let label = hydro.reactive("tracked");
        let candidate = Rc::new(std::cell::Cell::new(None));
        let result = catch_unwind(AssertUnwindSafe(|| {
            hydro.keyed_view(
                root,
                &signal,
                [label.root().unwrap()],
                |_, value| {
                    let Value::String(key) = value else {
                        unreachable!()
                    };
                    key.clone()
                },
                {
                    let candidate = candidate.clone();
                    let label = label.clone();
                    move |hydro, _, index| {
                        if index == 0 {
                            let node = hydro.h("li", &[], &[(&label).into()]);
                            candidate.set(Some(node));
                            node
                        } else {
                            hydro.text("not an element")
                        }
                    }
                },
            );
        }));
        assert!(result.is_err());
        assert!(hydro.children(root).is_empty());
        hydro.collect(&[signal.root().unwrap(), label.root().unwrap()]);
        assert!(!hydro.is_alive(candidate.get().unwrap()));
        assert_eq!(hydro.memory_stats().observers, 0);
        assert_eq!(hydro.get_value(&label), "tracked".into());
    }

    #[test]
    fn removing_a_replaced_view_row_releases_it() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let first = hydro.object([("id", 1.into())]);
        let second = hydro.object([("id", 2.into())]);
        let array = hydro.array([first.into(), second.into()]);
        let data = hydro.reactive(array);
        let list = hydro.element("ul");
        hydro.render(list, None);
        let site = hydro.template(&["<li bind=\"", "\">", "</li>"]);
        hydro.view(list, &data, [Root::Template(site), data.root().unwrap()], {
            let data = data.clone();
            move |hydro, _, index| {
                let row = data.at(index);
                hydro.html(site, &[(&row).into(), (&row.at("id")).into()])
            }
        });
        let removed = hydro.children(list)[0];
        hydro.set_object(&data.at(0), [("id", 9.into())]);
        assert_eq!(hydro.text_content(list), "92");
        hydro.set(&data.at(0), Value::Null);
        assert_eq!(hydro.text_content(list), "2");
        hydro.collect(&[]);
        assert!(!hydro.is_alive(removed));
    }

    #[test]
    fn uncached_view_rows_wire_after_the_synchronous_render_hook() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let list = hydro.element("ul");
        hydro.render(list, None);
        let rows = hydro.array(["row".into()]);
        let data = hydro.reactive(rows);
        let label = hydro.reactive("bound");
        let observed = label.clone();
        let clicks = Rc::new(std::cell::Cell::new(0));
        let counted = clicks.clone();
        let click = hydro.handler("row click", [], move |_, _| counted.set(counted.get() + 1));
        let site = hydro.template(&["<li ", ">", "</li>"]);
        hydro.view(
            list,
            &data,
            [Root::Template(site), Root::Handler(click)],
            move |hydro, _, _| {
                let row = hydro.html(
                    site,
                    &[
                        Slot::Attributes(vec![("onclick".into(), click.into())]),
                        (&observed).into(),
                    ],
                );
                let render = hydro.handler("row render", [Root::Node(row)], move |hydro, _| {
                    assert!(hydro.is_connected(row));
                    assert!(hydro.text_content(row).starts_with("{{hydror"));
                    hydro.emit(row, "click", Value::Undefined, false);
                });
                hydro.on_render(row, render);
                row
            },
        );
        let row = hydro.children(list)[0];
        assert_eq!(hydro.text_content(row), "bound");
        assert_eq!(clicks.get(), 0);
        hydro.emit(row, "click", Value::Undefined, false);
        assert_eq!(clicks.get(), 1);
        hydro.set(&label, "updated");
        assert_eq!(hydro.text_content(row), "updated");
    }

    #[test]
    fn view_clear_releases_rows_and_derived_signals_after_queue_drains() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        hydro.reuse_elements = false;
        let list = hydro.element("ul");
        let unmount = hydro.render(list, None);
        let data = hydro.array([Value::from("row")]);
        let data = hydro.reactive(data);
        let selected = hydro.reactive(false);
        let condition = selected.clone();
        hydro.view(list, &data, [], move |hydro, _, _| {
            let derived = hydro.ternary(&condition, "selected", "unselected");
            let row = hydro.element("li");
            let text = hydro.bound_text(&derived);
            hydro.append(row, text);
            let cleanup = hydro.handler("unset(row ternary)", [], move |hydro, _| {
                hydro.unset(&derived)
            });
            hydro.on_cleanup(row, cleanup);
            row
        });
        let row = hydro.children(list)[0];
        hydro.set(&selected, true);
        assert_eq!(hydro.text_content(row), "selected");

        let empty = hydro.array([]);
        hydro.set(&data, empty);
        assert!(hydro.children(list).is_empty());
        let roots = [Root::Unmount(unmount)];
        assert_eq!(
            hydro.retainer_path(Root::Node(row), &roots).unwrap()[0].0,
            "pendingCleanupRows"
        );
        hydro.collect(&roots);
        assert!(hydro.is_alive(row));
        let urgent = Rc::new(std::cell::Cell::new(false));
        hydro.schedule(Vec::new(), {
            let urgent = urgent.clone();
            move |_| urgent.set(true)
        });
        assert!(hydro.step());
        assert!(urgent.get());
        assert_eq!(hydro.memory_stats().pending_cleanup_rows, 1);
        hydro.flush();
        hydro.collect(&roots);
        assert!(!hydro.is_alive(row));
        assert_eq!(hydro.memory_stats().observers, 1);
        assert_eq!(hydro.proxies[&hydro.root].values.len(), 2);

        hydro.unmount(unmount);
        hydro.flush();
        hydro.collect(&[]);
        assert!(!hydro.is_alive(list));
        assert_eq!(hydro.memory_stats().observers, 0);
        assert_eq!(hydro.get_value(&selected), Value::Bool(true));
    }

    #[test]
    fn view_clear_preserves_a_later_child_moved_during_cleanup() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let list = hydro.element("ul");
        hydro.render(list, None);
        let label = hydro.reactive("tracked");
        let moved = hydro.bound_text(&label);
        let row = hydro.element("li");
        let first = hydro.element("span");
        let middle = hydro.element("span");
        for child in [first, middle, moved] {
            hydro.append(row, child);
        }
        let cleanup = hydro.handler("move later child", [Root::Node(moved)], move |hydro, _| {
            hydro.append(hydro.body, moved);
        });
        hydro.on_cleanup(first, cleanup);
        let rows = hydro.array([row.into()]);
        let data = hydro.reactive(rows);
        hydro.view(list, &data, [], |_, value, _| {
            let Value::Node(row) = value else {
                unreachable!()
            };
            row
        });

        hydro.set_array(&data, []);
        hydro.flush();
        assert!(hydro.is_connected(moved));
        hydro.set(&label, "updated");
        assert_eq!(hydro.text_content(moved), "updated");
    }

    #[test]
    fn view_clear_releases_deep_row_bindings_without_recursion() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let list = hydro.element("ul");
        hydro.render(list, None);
        let label = hydro.reactive("tracked");
        let text = hydro.bound_text(&label);
        let mut row = text;
        for _ in 0..20_000 {
            let parent = hydro.element("div");
            hydro.append(parent, row);
            row = parent;
        }
        let sibling = hydro.bound_text(&label);
        hydro.append(row, sibling);
        let rows = hydro.array([row.into()]);
        let data = hydro.reactive(rows);
        hydro.view(list, &data, [], |_, value, _| {
            let Value::Node(row) = value else {
                unreachable!()
            };
            row
        });
        assert!(hydro.is_connected(text));

        hydro.set_array(&data, []);
        hydro.flush();
        hydro.collect(&[]);
        for node in [row, text, sibling] {
            assert!(!hydro.is_alive(node));
        }
        assert_eq!(hydro.get_value(&label), "tracked".into());
    }

    #[test]
    fn growing_a_reused_view_updates_existing_rows_and_appends_new_ones() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let list = hydro.element("ul");
        hydro.render(list, None);
        let first = hydro.object([("label", "first".into())]);
        let array = hydro.array([first.into()]);
        let data = hydro.reactive(array);
        let rows = data.clone();
        hydro.view(list, &data, [], move |hydro, _, index| {
            hydro.h(
                "li",
                &[("bind", (&rows.at(index)).into())],
                &[(&rows.at(index).at("label")).into()],
            )
        });
        let original = hydro.children(list)[0];

        let updated = hydro.object([("label", "updated".into())]);
        let second = hydro.object([("label", "second".into())]);
        let array = hydro.array([updated.into(), second.into()]);
        hydro.set(&data, array);
        assert_eq!(hydro.children(list).len(), 2);
        assert_eq!(hydro.children(list)[0], original);
        assert_eq!(hydro.text_content(list), "updatedsecond");
        assert_eq!(hydro.get_value(&data.at(0)), Value::Object(first));
    }
}
