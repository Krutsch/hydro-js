use super::*;
use std::hash::Hash;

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
        self.nodes.get_mut(&root).unwrap().is_view = true;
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
            let mut errors = Vec::new();
            for row in rows {
                if hydro.parent(row.node).is_none() {
                    hydro.purge_subtree_with(row.node, Some(&mut errors), &mut pending, false);
                }
            }
            report(errors);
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
        let duplicate = {
            let mut seen = HashSet::with_capacity(keys.len());
            keys.iter().position(|key| !seen.insert(key))
        };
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
                assert!(duplicate != Some(index), "keyed view requires unique keys");
                let existing = by_key.get(&key).copied().filter(|&old_index| {
                    let row = &previous[old_index];
                    self.parent(row.node) == Some(root) && row.value.same(&value)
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
            self.discard_rows(created, payload);
        }

        let mut errors = Vec::new();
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
                self.notify_tree_change(root, Some(&mut errors));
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
                self.notify_tree_change(root, Some(&mut errors));
            }
        }
        self.cleanup_detached_rows(removed, &mut errors);
        for node in created {
            self.run_lifecycle(node, false, &mut errors);
        }
        report(errors);
    }

    fn discard_rows(&mut self, rows: Vec<Node>, error: Box<dyn Any + Send>) -> ! {
        let mut errors = vec![error];
        for row in rows {
            self.attempt(&mut errors, |hydro| hydro.discard_render_candidate(row));
        }
        report(errors);
        unreachable!()
    }

    pub fn view(
        &mut self,
        root: Node,
        signal: &Reactive,
        captures: impl Into<Vec<Root>>,
        render_row: impl Fn(&mut Hydro, Value, usize) -> Node + 'static,
    ) {
        self.nodes.get_mut(&root).unwrap().is_view = true;
        let initial = self.get_value(signal);
        self.update_view(root, initial, Value::Undefined, &render_row);
        let data = signal.clone();
        let roots = data.root().into_iter().collect::<Vec<_>>();
        let unset = self.handler("unset(view data)", roots, move |hydro, _| {
            hydro.unset(&data)
        });
        self.on_cleanup(root, unset);

        let mut captures = captures.into();
        captures.push(Root::Node(root));
        let observer = self.handler("view observer", captures, move |hydro, call| {
            if let Call::Change { new, old } = call {
                hydro.update_view(root, new, old, &render_row);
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
        let outer = self.view_events.replace(HashMap::new());
        let mut errors = Vec::new();
        let result =
            self.catch(|hydro| hydro.update_view_rows(root, new, old, render_row, &mut errors));
        self.view_events = outer;
        errors.extend(result.err());
        report(errors);
    }

    fn update_view_rows(
        &mut self,
        root: Node,
        new: Value,
        old: Value,
        render_row: &impl Fn(&mut Hydro, Value, usize) -> Node,
        errors: &mut Errors,
    ) {
        let array = match new {
            Value::Object(array) => Some(array),
            _ => None,
        };
        let mut items = array
            .and_then(|array| self.array_values(array))
            .unwrap_or_default();
        let previous = match old {
            Value::Object(array) => self.array_values(array).unwrap_or_default(),
            _ => Vec::new(),
        };
        if items.is_empty() {
            if !old.is_nullish() {
                self.reset_view_rows(root, errors);
            }
            return;
        }
        let mut start = 0;
        if !previous.is_empty() {
            // Merging into rows that also moved would overwrite data that is still to be read.
            let moved = !items.starts_with(&previous)
                && items.iter().enumerate().any(|(index, item)| {
                    previous.get(index) != Some(item) && previous.contains(item)
                });
            let mut reused = self.reuse_elements && items.len() >= previous.len() && !moved;
            let mut dropped = false;
            for (index, row) in previous.iter().enumerate() {
                if !reused {
                    break;
                }
                if *row == items[index] {
                    continue;
                }
                reused = self.can_reuse_row(row, &items[index]);
                if let (true, Value::Object(row), Value::Object(next)) =
                    (reused, row, items[index].clone())
                {
                    dropped |= self.assign_row(*row, next);
                    self.set_key(array.unwrap(), &index.to_string(), *row);
                    items[index] = (*row).into();
                }
            }
            if reused && !dropped && items.len() == previous.len() {
                return;
            }
            if !dropped && items.len() > previous.len() && (reused || items.starts_with(&previous))
            {
                start = previous.len();
            } else {
                self.reset_view_rows(root, errors);
            }
        }
        let mut rows = Vec::new();
        let built = self.catch(|hydro| {
            for (index, value) in items.into_iter().enumerate().skip(start) {
                rows.push(render_row(hydro, value, index));
            }
        });
        if let Err(payload) = built {
            self.discard_rows(rows, payload);
        }
        self.mount_view_rows(root, rows, errors);
    }

    fn can_reuse_row(&self, row: &Value, replacement: &Value) -> bool {
        let (Value::Object(row), Value::Object(replacement)) = (row, replacement) else {
            return false;
        };
        self.proxies[row].array_len == self.proxies[replacement].array_len
    }

    /// Returns whether the row had fields that its replacement lacks.
    fn assign_row(&mut self, row: Proxy, replacement: Proxy) -> bool {
        let next = self.proxies[&replacement].values.clone();
        let missing: Vec<_> = self.proxies[&row]
            .values
            .keys()
            .filter(|key| !next.contains_key(*key))
            .cloned()
            .collect();
        for key in &missing {
            self.drop_field(row, key);
        }
        for (key, value) in next {
            self.set_key(row, &key, value);
        }
        !missing.is_empty()
    }

    fn mount_view_rows(&mut self, root: Node, elements: Vec<Node>, errors: &mut Errors) {
        let wired = self.view_events.as_ref().unwrap().is_empty()
            && elements.iter().all(|row| self.nodes[row].prewired);
        // Inserting empties a fragment row, so list its children up front.
        let rows: Vec<_> = elements
            .iter()
            .flat_map(|&row| {
                let children = if self.nodes[&row].kind == NodeKind::Fragment {
                    self.children(row)
                } else {
                    &[]
                };
                std::iter::once(row).chain(children.iter().copied())
            })
            .collect();
        for &row in &elements {
            self.append(root, row);
        }
        if !elements.is_empty() {
            self.notify_tree_change(root, Some(errors));
        }
        for &row in &rows {
            self.run_lifecycle(row, false, errors);
        }
        if !wired {
            let events = self.view_events.clone().unwrap();
            self.wire_new_rows(&rows, &events);
        }
    }

    fn reset_view_rows(&mut self, root: Node, errors: &mut Errors) {
        let rows = std::mem::take(&mut self.nodes.get_mut(&root).unwrap().children);
        if rows.is_empty() {
            return;
        }
        for row in &rows {
            self.nodes.get_mut(row).unwrap().parent = None;
        }
        self.notify_tree_change(root, Some(errors));
        self.pending_row_count += rows.len();
        self.pending_rows.push(rows);
        if self.pending_row_count >= PENDING_CLEANUP_LIMIT {
            self.flush_cleanup_queue(errors);
        } else if !self.cleanup_scheduled {
            self.cleanup_scheduled = true;
            self.schedule_background(|hydro| {
                let mut errors = Vec::new();
                hydro.flush_cleanup_queue(&mut errors);
                report(errors);
            });
        }
    }

    fn flush_cleanup_queue(&mut self, errors: &mut Errors) {
        self.cleanup_scheduled = false;
        self.pending_row_count = 0;
        let rows = std::mem::take(&mut self.pending_rows);
        self.cleanup_detached_rows(rows.into_iter().flatten(), errors);
    }

    fn cleanup_detached_rows(&mut self, rows: impl IntoIterator<Item = Node>, errors: &mut Errors) {
        let mut pending = Vec::new();
        for row in rows {
            let cleanup = self.has_cleanup_hooks || self.has_mount_setups;
            self.purge_subtree_with(row, cleanup.then_some(&mut *errors), &mut pending, false);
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
                    } else if value == "clear".into() {
                        hydro.set(&signal, Value::Undefined);
                    }
                    hydro.h("li", &[], &[value.into()])
                }
            },
        );
        assert_eq!(hydro.text_content(root), "second");
        assert_eq!(renders.get(), 2);

        hydro.set_array(&signal, ["clear".into()]);
        assert!(hydro.children(root).is_empty());
        hydro.set_array(&signal, ["again".into()]);
        assert_eq!(hydro.text_content(root), "again");
        hydro.unmount(unmount);
        hydro.set_array(&signal, ["third".into()]);
        hydro.flush();
        hydro.set_array(&signal, ["fourth".into()]);
        hydro.collect(&[]);
        assert_eq!(renders.get(), 4);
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
    fn duplicate_keys_discard_only_the_new_rows_built_so_far() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let root = hydro.element("ul");
        hydro.render(root, None);
        let values = hydro.array(["kept".into()]);
        let signal = hydro.reactive(values);
        let released = Rc::new(Cell::new(0));
        let cleanup = hydro.handler("row cleanup", [], {
            let released = released.clone();
            move |_, _| released.set(released.get() + 1)
        });
        hydro.keyed_view(
            root,
            &signal,
            [Root::Handler(cleanup)],
            |_, value| {
                let Value::String(key) = value else {
                    unreachable!()
                };
                key.clone()
            },
            move |hydro, _, _| {
                let row = hydro.element("li");
                hydro.on_cleanup(row, cleanup);
                row
            },
        );
        let kept = hydro.children(root)[0];
        let result = hydro.catch(|hydro| {
            hydro.set_array(&signal, ["a".into(), "kept".into(), "b".into(), "a".into()]);
        });
        assert!(result.is_err());
        assert_eq!(released.get(), 2);
        assert_eq!(hydro.children(root), &[kept]);
        hydro.set_array(&signal, ["new".into()]);
        assert_eq!(released.get(), 3);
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
