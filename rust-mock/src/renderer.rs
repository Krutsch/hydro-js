use super::*;

/// A node created by a renderer host.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct HostNode(pub usize);

/// Host calls signal failure by panicking, before they change anything.
pub trait RendererHost {
    fn create_element(&mut self, tag: &str) -> HostNode;
    fn create_text(&mut self, value: &str) -> HostNode;
    fn create_anchor(&mut self) -> HostNode;
    fn insert(&mut self, parent: HostNode, node: HostNode, before: Option<HostNode>);
    fn remove(&mut self, parent: HostNode, node: HostNode);
    fn set_text(&mut self, node: HostNode, value: &str);
    fn patch_prop(&mut self, node: HostNode, name: &str, previous: &Value, next: &Value);
    fn dispose_node(&mut self, _node: HostNode) {}
}

type Build = Rc<dyn Fn(&mut Hydro, Value) -> Child>;
type Update = Rc<dyn Fn(&mut Hydro)>;

#[derive(Clone)]
pub enum Child {
    Empty,
    Text(String),
    Node(HostNode),
    Bind(Reactive),
    Block(Reactive, Build),
    List(Vec<Child>),
}

impl Child {
    pub fn block(signal: &Reactive, build: impl Fn(&mut Hydro, Value) -> Child + 'static) -> Self {
        Self::Block(signal.clone(), Rc::new(build))
    }
}

type ScopeId = usize;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Mount(ScopeId);

struct Owned {
    scope: ScopeId,
    parent: Option<HostNode>,
    claimed: bool,
}

#[derive(Default)]
struct Queue {
    pending: Vec<(usize, ScopeId, Update)>,
    scheduled: bool,
    updating: bool,
    unmount: Option<ScopeId>,
    releasing: Option<Vec<ScopeId>>,
}

struct Scope {
    queue: Rc<RefCell<Queue>>,
    active: bool,
    parent: Option<ScopeId>,
    branches: Vec<ScopeId>,
    nodes: Vec<HostNode>,
    stops: Vec<(usize, Subscription)>,
    props: Vec<(HostNode, String, Rc<RefCell<Value>>)>,
}

struct State<Host> {
    host: RefCell<Host>,
    owned: RefCell<HashMap<HostNode, Owned>>,
    scopes: RefCell<HashMap<ScopeId, Scope>>,
    current: Cell<Option<ScopeId>>,
}

pub struct Renderer<Host>(Rc<State<Host>>);

impl<Host> Clone for Renderer<Host> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<Host: RendererHost + 'static> Renderer<Host> {
    pub fn new(host: Host) -> Self {
        Self(Rc::new(State {
            host: RefCell::new(host),
            owned: RefCell::default(),
            scopes: RefCell::default(),
            current: Cell::new(None),
        }))
    }

    pub fn host(&self) -> std::cell::RefMut<'_, Host> {
        self.0.host.borrow_mut()
    }

    /// Owned host nodes and live scopes. Both are zero once everything is released.
    pub fn live(&self) -> (usize, usize) {
        (self.0.owned.borrow().len(), self.0.scopes.borrow().len())
    }

    /// Values retained by the host even when there are no reactive bindings.
    pub fn roots(&self) -> Vec<Root> {
        self.0
            .scopes
            .borrow()
            .values()
            .flat_map(|scope| {
                scope
                    .props
                    .iter()
                    .filter_map(|(_, _, value)| value.borrow().root())
            })
            .collect()
    }

    fn scope<T>(&self, id: ScopeId, run: impl FnOnce(&mut Scope) -> T) -> Option<T> {
        self.0.scopes.borrow_mut().get_mut(&id).map(run)
    }

    fn own(&self, scope: ScopeId, node: HostNode) {
        let owned = Owned {
            scope,
            parent: None,
            claimed: false,
        };
        assert!(
            self.0.owned.borrow_mut().insert(node, owned).is_none(),
            "host must create a fresh node"
        );
        self.scope(scope, |scope| scope.nodes.push(node));
    }

    fn insert(&self, parent: HostNode, children: &[HostNode], before: Option<HostNode>) {
        for &child in children {
            self.host().insert(parent, child, before);
            self.0.owned.borrow_mut().get_mut(&child).unwrap().parent = Some(parent);
        }
    }

    fn create_scope(
        &self,
        hydro: &mut Hydro,
        queue: Rc<RefCell<Queue>>,
        parent: Option<ScopeId>,
    ) -> ScopeId {
        let id = hydro.id();
        if let Some(parent) = parent {
            self.scope(parent, |scope| scope.branches.push(id));
        }
        self.0.scopes.borrow_mut().insert(
            id,
            Scope {
                queue,
                active: true,
                parent,
                branches: Vec::new(),
                nodes: Vec::new(),
                stops: Vec::new(),
                props: Vec::new(),
            },
        );
        id
    }

    fn watch(&self, hydro: &mut Hydro, scope: ScopeId, signal: &Reactive, update: Update) {
        let [key] = signal.0.as_slice() else {
            panic!("expected a top-level signal from reactive()");
        };
        let queue = self.scope(scope, |scope| scope.queue.clone()).unwrap();
        let id = hydro.id();
        let renderer = self.clone();
        let notify = hydro.handler(
            "renderer watch",
            signal.root().into_iter().collect::<Vec<_>>(),
            move |hydro, _| {
                if renderer.scope(scope, |scope| scope.active) != Some(true) {
                    return;
                }
                let mut state = queue.borrow_mut();
                if state.pending.iter().all(|(pending, ..)| *pending != id) {
                    state.pending.push((id, scope, update.clone()));
                }
                if !std::mem::replace(&mut state.scheduled, true) {
                    let (renderer, queue) = (renderer.clone(), queue.clone());
                    hydro.microtask(Vec::new, move |hydro| renderer.flush(hydro, &queue));
                }
            },
        );
        let subscription = hydro.subscribe_renderer(key, notify);
        // The live subscriber closes over the scope, including its own stop.
        hydro
            .handlers
            .get_mut(&notify)
            .unwrap()
            .captures
            .push(Root::Subscription(subscription));
        self.scope(scope, |scope| scope.stops.push((id, subscription)));
    }

    fn flush(&self, hydro: &mut Hydro, queue: &RefCell<Queue>) {
        let pending = {
            let mut queue = queue.borrow_mut();
            queue.scheduled = false;
            std::mem::take(&mut queue.pending)
        };
        let mut errors = Vec::new();
        for (_, scope, update) in pending {
            if self.scope(scope, |scope| scope.active) == Some(true) {
                queue.borrow_mut().updating = true;
                hydro.attempt(&mut errors, |hydro| update(hydro));
                queue.borrow_mut().updating = false;
                let unmount = queue.borrow_mut().unmount.take();
                if let Some(root) = unmount {
                    self.release(hydro, root, &mut errors);
                    break;
                }
            }
        }
        report(errors);
    }

    fn read(hydro: &mut Hydro, signal: &Reactive) -> Value {
        hydro.renderer_value(&signal.0[0])
    }

    fn read_text(hydro: &mut Hydro, signal: &Reactive) -> String {
        let value = Self::read(hydro, signal);
        assert!(
            !value.is_object() && !matches!(value, Value::Function(_)),
            "a renderer text binding must produce text"
        );
        hydro.text_value(&value)
    }

    fn collect(&self, hydro: &mut Hydro, scope: ScopeId, child: Child, nodes: &mut Vec<HostNode>) {
        match child {
            Child::Empty => {}
            Child::Text(text) => {
                let node = self.host().create_text(&text);
                self.own(scope, node);
                nodes.push(node);
            }
            Child::Node(node) => {
                let mut owned = self.0.owned.borrow_mut();
                let entry = owned.get_mut(&node).expect("invalid child");
                assert!(
                    entry.scope == scope && !entry.claimed,
                    "a renderer node can only appear once in the build that created it"
                );
                entry.claimed = true;
                nodes.push(node);
            }
            Child::List(children) => {
                for child in children {
                    self.collect(hydro, scope, child, nodes);
                }
            }
            Child::Bind(signal) => {
                let previous = RefCell::new(Self::read_text(hydro, &signal));
                let node = self.host().create_text(&previous.borrow());
                self.own(scope, node);
                nodes.push(node);
                let (renderer, source) = (self.clone(), signal.clone());
                let update = Rc::new(move |hydro: &mut Hydro| {
                    let next = Self::read_text(hydro, &source);
                    if next != *previous.borrow() {
                        renderer.host().set_text(node, &next);
                        previous.replace(next);
                    }
                });
                self.watch(hydro, scope, &signal, update);
            }
            Child::Block(signal, build) => self.collect_block(hydro, scope, signal, build, nodes),
        }
    }

    fn collect_block(
        &self,
        hydro: &mut Hydro,
        scope: ScopeId,
        signal: Reactive,
        build: Build,
        nodes: &mut Vec<HostNode>,
    ) {
        let initial = Self::read(hydro, &signal);
        let anchor = self.host().create_anchor();
        self.own(scope, anchor);
        let queue = self.scope(scope, |scope| scope.queue.clone()).unwrap();
        let first = self.create_scope(hydro, queue.clone(), Some(scope));
        let state = RefCell::new((initial.clone(), first));
        let update = Rc::new({
            let (renderer, source, build) = (self.clone(), signal.clone(), build.clone());
            move |hydro: &mut Hydro| {
                let next = Self::read(hydro, &source);
                let parent = renderer.0.owned.borrow()[&anchor].parent;
                let Some(parent) = parent.filter(|_| !state.borrow().0.same(&next)) else {
                    return;
                };
                let candidate = renderer.create_scope(hydro, queue.clone(), Some(scope));
                let built = hydro.catch(|hydro| {
                    let nodes =
                        renderer.prepare(hydro, candidate, |hydro| build(hydro, next.clone()));
                    renderer.insert(parent, &nodes, Some(anchor));
                });
                if let Err(cause) = built {
                    renderer.abort(hydro, candidate, cause);
                }
                let (_, previous) = state.replace((next, candidate));
                let mut errors = Vec::new();
                renderer.release(hydro, previous, &mut errors);
                report(errors);
            }
        });
        self.watch(hydro, scope, &signal, update);
        nodes.extend(self.prepare(hydro, first, |hydro| build(hydro, initial)));
        nodes.push(anchor);
    }

    /// Props accept `Child::Bind` for reactive values.
    pub fn h(
        &self,
        hydro: &mut Hydro,
        tag: &str,
        props: &[(&str, Slot)],
        children: Vec<Child>,
    ) -> Child {
        let scope = self
            .0
            .current
            .get()
            .expect("renderer h() must be called inside a build");
        let node = self.host().create_element(tag);
        self.own(scope, node);
        for (name, slot) in props {
            let name = (*name).to_owned();
            let previous = Rc::new(RefCell::new(Value::Undefined));
            self.scope(scope, |scope| {
                scope.props.push((node, name.clone(), previous.clone()))
            });
            match slot {
                Slot::Value(value) => self.patch(node, &name, &previous, value.clone()),
                Slot::Reactive(signal) => {
                    let value = Self::read(hydro, signal);
                    self.patch(node, &name, &previous, value);
                    let (renderer, source) = (self.clone(), signal.clone());
                    let update = Rc::new(move |hydro: &mut Hydro| {
                        let value = Self::read(hydro, &source);
                        renderer.patch(node, &name, &previous, value);
                    });
                    self.watch(hydro, scope, signal, update);
                }
                _ => panic!("expected a value for renderer property {name}"),
            }
        }
        let mut nodes = Vec::new();
        for child in children {
            self.collect(hydro, scope, child, &mut nodes);
        }
        self.insert(node, &nodes, None);
        Child::Node(node)
    }

    fn patch(&self, node: HostNode, name: &str, previous: &RefCell<Value>, next: Value) {
        if previous.borrow().same(&next) {
            return;
        }
        self.host()
            .patch_prop(node, name, &previous.borrow(), &next);
        previous.replace(next);
    }

    fn prepare(
        &self,
        hydro: &mut Hydro,
        scope: ScopeId,
        build: impl FnOnce(&mut Hydro) -> Child,
    ) -> Vec<HostNode> {
        let previous = self.0.current.replace(Some(scope));
        let result = hydro.catch(|hydro| {
            let mut nodes = Vec::new();
            let child = build(hydro);
            self.collect(hydro, scope, child, &mut nodes);
            nodes
        });
        self.0.current.set(previous);
        result.unwrap_or_else(|payload| resume_unwind(payload))
    }

    fn release(&self, hydro: &mut Hydro, scope: ScopeId, errors: &mut Errors) {
        let Some(queue) = self.scope(scope, |scope| scope.queue.clone()) else {
            return;
        };
        // A host callback can request unmount while another scope is released.
        if let Some(releasing) = &mut queue.borrow_mut().releasing {
            if !releasing.contains(&scope) {
                releasing.push(scope);
            }
            return;
        }
        queue.borrow_mut().releasing = Some(vec![scope]);
        let mut index = 0;
        loop {
            let next = queue
                .borrow()
                .releasing
                .as_ref()
                .unwrap()
                .get(index)
                .copied();
            let Some(current) = next else {
                break;
            };
            self.release_scope(hydro, current, &queue, errors);
            index += 1;
        }
        queue.borrow_mut().releasing = None;
    }

    fn release_scope(
        &self,
        hydro: &mut Hydro,
        root: ScopeId,
        queue: &RefCell<Queue>,
        errors: &mut Errors,
    ) {
        let mut retired = vec![root];
        let mut index = 0;
        while let Some(&current) = retired.get(index) {
            self.scope(current, |scope| {
                scope.active = false;
                retired.extend(&scope.branches);
            });
            index += 1;
        }
        for &current in &retired {
            let stops = self.scope(current, |scope| std::mem::take(&mut scope.stops));
            for (id, stop) in stops.into_iter().flatten() {
                hydro.stop_observing(&stop);
                queue
                    .borrow_mut()
                    .pending
                    .retain(|(pending, ..)| *pending != id);
            }
        }
        for &current in retired.iter().rev() {
            let props = self.scope(current, |scope| std::mem::take(&mut scope.props));
            for (node, name, previous) in props.into_iter().flatten() {
                hydro.attempt(errors, |_| {
                    self.patch(node, &name, &previous, Value::Undefined)
                });
            }
        }

        let nodes: Vec<_> = retired
            .iter()
            .rev()
            .filter_map(|&current| {
                self.scope(current, |scope| {
                    scope.nodes.iter().rev().copied().collect::<Vec<_>>()
                })
            })
            .flatten()
            .collect();
        let parent_of = |node: HostNode| self.0.owned.borrow()[&node].parent;
        let mut child_counts = HashMap::<HostNode, usize>::new();
        for parent in nodes.iter().filter_map(|&node| parent_of(node)) {
            *child_counts.entry(parent).or_default() += 1;
        }
        let mut ready: Vec<_> = nodes
            .iter()
            .copied()
            .filter(|node| !child_counts.contains_key(node))
            .collect();
        let mut index = 0;
        while let Some(&node) = ready.get(index) {
            index += 1;
            let parent = parent_of(node);
            if let Some(parent) = parent
                && let Err(payload) = hydro.catch(|_| self.host().remove(parent, node))
            {
                errors.push(payload);
                continue;
            }
            self.0.owned.borrow_mut().remove(&node);
            hydro.attempt(errors, |_| self.host().dispose_node(node));
            if let Some(parent) = parent {
                let remaining = child_counts.get_mut(&parent).unwrap();
                *remaining -= 1;
                if *remaining == 0 && nodes.contains(&parent) {
                    ready.push(parent);
                }
            }
        }

        // Failed removals and their still-attached ancestors stay for a retry.
        let mut scopes = self.0.scopes.borrow_mut();
        for current in retired.into_iter().rev() {
            let Some(scope) = scopes.get_mut(&current) else {
                continue;
            };
            let owned = self.0.owned.borrow();
            scope.nodes.retain(|node| owned.contains_key(node));
            if scope.nodes.is_empty() && scope.branches.is_empty() {
                let parent = scope.parent;
                scopes.remove(&current);
                if let Some(parent) = parent.and_then(|parent| scopes.get_mut(&parent)) {
                    parent.branches.retain(|&branch| branch != current);
                }
            }
        }
    }

    fn abort(&self, hydro: &mut Hydro, scope: ScopeId, cause: Box<dyn Any + Send>) -> ! {
        let mut errors = vec![cause];
        self.release(hydro, scope, &mut errors);
        report(errors);
        unreachable!("the cause is always reported")
    }

    pub fn mount(
        &self,
        hydro: &mut Hydro,
        root: HostNode,
        build: impl FnOnce(&mut Hydro) -> Child,
    ) -> Mount {
        assert!(
            !self.0.owned.borrow().contains_key(&root),
            "renderer mount() requires a caller-owned root"
        );
        let scope = self.create_scope(hydro, Rc::default(), None);
        let built = hydro.catch(|hydro| {
            let nodes = self.prepare(hydro, scope, build);
            self.insert(root, &nodes, None);
        });
        if let Err(cause) = built {
            self.abort(hydro, scope, cause);
        }
        Mount(scope)
    }

    /// Can be called again to retry host removals that failed.
    pub fn unmount(&self, hydro: &mut Hydro, mount: Mount) {
        if let Some(queue) = self.scope(mount.0, |scope| scope.queue.clone())
            && queue.borrow().updating
        {
            queue.borrow_mut().unmount = Some(mount.0);
            return;
        }
        let mut errors = Vec::new();
        self.release(hydro, mount.0, &mut errors);
        report(errors);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct TestHost {
        next: usize,
        text: HashMap<HostNode, String>,
        children: HashMap<HostNode, Vec<HostNode>>,
        disposed: usize,
        fail_removal: Option<HostNode>,
    }

    impl TestHost {
        fn create(&mut self, text: &str) -> HostNode {
            self.next += 1;
            self.text.insert(HostNode(self.next), text.into());
            HostNode(self.next)
        }

        fn print(&self, node: HostNode) -> String {
            let children = self.children.get(&node).into_iter().flatten();
            let own = self.text.get(&node).cloned().unwrap_or_default();
            children.fold(own, |text, &child| text + &self.print(child))
        }
    }

    impl RendererHost for TestHost {
        fn create_element(&mut self, _tag: &str) -> HostNode {
            self.create("")
        }
        fn create_text(&mut self, value: &str) -> HostNode {
            self.create(value)
        }
        fn create_anchor(&mut self) -> HostNode {
            self.create("")
        }
        fn insert(&mut self, parent: HostNode, node: HostNode, before: Option<HostNode>) {
            let children = self.children.entry(parent).or_default();
            let index = before.and_then(|before| children.iter().position(|&it| it == before));
            children.insert(index.unwrap_or(children.len()), node);
        }
        fn remove(&mut self, parent: HostNode, node: HostNode) {
            if self.fail_removal == Some(node) {
                resume_unwind(Box::new("removal failed"));
            }
            let children = self.children.get_mut(&parent).unwrap();
            children.retain(|&child| child != node);
        }
        fn set_text(&mut self, node: HostNode, value: &str) {
            self.text.insert(node, value.into());
        }
        fn patch_prop(&mut self, node: HostNode, name: &str, _: &Value, next: &Value) {
            if name == "label" {
                let next = if let Value::String(next) = next {
                    next
                } else {
                    ""
                };
                self.text.insert(node, next.into());
            }
        }
        fn dispose_node(&mut self, _node: HostNode) {
            self.disposed += 1;
        }
    }

    const ROOT: HostNode = HostNode(0);

    #[test]
    fn a_block_can_unmount_its_own_build() {
        let mut hydro = Hydro::default();
        let renderer = Renderer::new(TestHost::default());
        let mode = hydro.reactive(false);
        let handle = Rc::new(Cell::new(None));
        let block = Child::block(&mode, {
            let renderer = renderer.clone();
            let handle = handle.clone();
            move |hydro, next| {
                if next.truthy() {
                    renderer.unmount(hydro, handle.get().unwrap());
                }
                renderer.h(hydro, "item", &[], vec![])
            }
        });
        handle.set(Some(renderer.mount(&mut hydro, ROOT, |_| block)));
        hydro.set(&mode, true);
        hydro.flush();
        assert_eq!(renderer.live(), (0, 0));
        assert_eq!(hydro.memory_stats().observers, 0);
    }

    #[test]
    fn blocks_replace_their_branch_and_unmount_releases_everything() {
        let mut hydro = Hydro::default();
        let renderer = Renderer::new(TestHost::default());
        let label = hydro.reactive("a");
        let open = hydro.reactive(true);
        let mount = renderer.mount(&mut hydro, ROOT, |hydro| {
            let block = Child::block(&open, {
                let (renderer, label) = (renderer.clone(), label.clone());
                move |hydro, open| {
                    if open.truthy() {
                        renderer.h(hydro, "b", &[], vec![Child::Bind(label.clone())])
                    } else {
                        Child::Text("closed".into())
                    }
                }
            });
            let props = [("label", (&label).into())];
            renderer.h(hydro, "p", &props, vec![Child::Text(":".into()), block])
        });
        assert_eq!(renderer.host().print(ROOT), "a:a");
        hydro.collect(&[]);
        hydro.set(&label, "x");
        hydro.set(&label, "b");
        assert_eq!(renderer.host().print(ROOT), "a:a");
        hydro.flush();
        assert_eq!(renderer.host().print(ROOT), "b:b");
        hydro.set(&open, false);
        hydro.flush();
        assert_eq!(renderer.host().print(ROOT), "b:closed");
        assert_eq!(hydro.memory_stats().observers, 2);

        hydro.set(&label, "late");
        renderer.unmount(&mut hydro, mount);
        renderer.unmount(&mut hydro, mount);
        hydro.flush();
        assert_eq!(renderer.host().print(ROOT), "");
        assert_eq!(renderer.live(), (0, 0));
        assert_eq!(hydro.memory_stats().observers, 0);
        let host = renderer.host();
        assert_eq!(host.next, host.disposed);
    }

    #[test]
    fn host_props_hold_static_handlers_only_until_release() {
        let mut hydro = Hydro::default();
        let renderer = Renderer::new(TestHost::default());
        let handler = hydro.handler("listener", [], |_, _| {});
        let mount = renderer.mount(&mut hydro, ROOT, |hydro| {
            renderer.h(hydro, "button", &[("onclick", handler.into())], vec![])
        });
        hydro.collect(&renderer.roots());
        assert!(hydro.handlers.contains_key(&handler));
        renderer.unmount(&mut hydro, mount);
        hydro.collect(&renderer.roots());
        assert!(!hydro.handlers.contains_key(&handler));
    }

    #[test]
    fn a_failed_build_releases_eager_children_and_keeps_the_previous_branch() {
        let mut hydro = Hydro::default();
        let renderer = Renderer::new(TestHost::default());
        let step = hydro.reactive(1);
        let label = hydro.reactive("nested");
        let mount = renderer.mount(&mut hydro, ROOT, |_| {
            Child::block(&step, {
                let renderer = renderer.clone();
                let label = label.clone();
                move |hydro, step| {
                    let child = renderer.h(hydro, "b", &[], vec![Child::Bind(label.clone())]);
                    if step == 2.into() {
                        resume_unwind(Box::new("build failed"));
                    }
                    child
                }
            })
        });
        let live = renderer.live();
        hydro.set(&step, 2);
        assert!(hydro.catch(Hydro::flush).is_err());
        assert_eq!(renderer.host().print(ROOT), "nested");
        assert_eq!(renderer.live(), live);
        assert_eq!(hydro.memory_stats().observers, 2);
        renderer.unmount(&mut hydro, mount);
        assert_eq!(renderer.live(), (0, 0));
    }

    #[test]
    fn a_failed_removal_is_kept_for_a_retry() {
        let mut hydro = Hydro::default();
        let renderer = Renderer::new(TestHost::default());
        let label = hydro.reactive("text");
        let mount = renderer.mount(&mut hydro, ROOT, |hydro| {
            renderer.h(hydro, "p", &[], vec![Child::Bind(label.clone())])
        });
        let element = renderer.host().children[&ROOT][0];
        let text = renderer.host().children[&element][0];
        renderer.host().fail_removal = Some(text);
        assert!(hydro.catch(|hydro| renderer.unmount(hydro, mount)).is_err());
        assert_eq!(renderer.live(), (2, 1));
        assert_eq!(hydro.memory_stats().observers, 0);
        renderer.host().fail_removal = None;
        renderer.unmount(&mut hydro, mount);
        assert_eq!(renderer.live(), (0, 0));
        assert_eq!(renderer.host().print(ROOT), "");
    }
}
