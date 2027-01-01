use super::*;
use std::hash::{DefaultHasher, Hash, Hasher};

const DIFF_INDEX_MIN: usize = 32;

#[derive(Default)]
struct DiffMatches {
    nodes: Vec<Node>,
    start: usize,
}

impl DiffMatches {
    fn remaining(&mut self, taken: &HashSet<Node>) -> &[Node] {
        while self
            .nodes
            .get(self.start)
            .is_some_and(|node| taken.contains(node))
        {
            self.start += 1;
        }
        &self.nodes[self.start..]
    }
}

#[derive(Default)]
struct DiffIndex {
    by_hash: HashMap<u64, DiffMatches>,
    dirty: HashMap<Node, u64>,
    order: Option<HashMap<Node, usize>>,
}

pub(super) fn boolean_attribute(name: &str) -> bool {
    matches!(
        name,
        "allowfullscreen"
            | "alpha"
            | "async"
            | "autofocus"
            | "autoplay"
            | "checked"
            | "controls"
            | "default"
            | "defer"
            | "disabled"
            | "formnovalidate"
            | "hidden"
            | "inert"
            | "ismap"
            | "itemscope"
            | "loop"
            | "multiple"
            | "muted"
            | "nomodule"
            | "novalidate"
            | "open"
            | "playsinline"
            | "readonly"
            | "required"
            | "reversed"
            | "selected"
            | "shadowrootclonable"
            | "shadowrootcustomelementregistry"
            | "shadowrootdelegatesfocus"
            | "shadowrootserializable"
    )
}

pub(super) fn is_boolean(name: &str, value: &Value) -> bool {
    boolean_attribute(name) && !(name == "hidden" && *value == "until-found".into())
}

/// `h()` never assigns these as DOM properties.
pub(super) fn attribute_only(name: &str) -> bool {
    boolean_attribute(name) || matches!(name, "draggable" | "spellcheck")
}

impl Hydro {
    pub fn children(&self, node: Node) -> &[Node] {
        &self.nodes[&node].children
    }

    pub fn parent(&self, node: Node) -> Option<Node> {
        self.nodes[&node].parent
    }

    pub(super) fn next_sibling(&self, node: Node) -> Option<Node> {
        self.next_sibling_at(node, 0).map(|(sibling, _)| sibling)
    }

    fn next_sibling_at(&self, node: Node, expected_index: usize) -> Option<(Node, usize)> {
        let siblings = self.children(self.parent(node)?);
        let index = if siblings.get(expected_index) == Some(&node) {
            expected_index
        } else {
            siblings.iter().position(|&sibling| sibling == node)?
        };
        siblings.get(index + 1).map(|&sibling| (sibling, index + 1))
    }

    pub fn is_connected(&self, mut node: Node) -> bool {
        #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
        if let Some(node) = &self.nodes[&node].web_node {
            return node.is_connected();
        }
        loop {
            if node == self.body {
                return true;
            }
            match self.parent(node) {
                Some(parent) => node = parent,
                None => return false,
            }
        }
    }

    pub fn text_content(&self, node: Node) -> String {
        match &self.nodes[&node].kind {
            NodeKind::Text(text) | NodeKind::Comment(text) => text.clone(),
            _ => self
                .children(node)
                .iter()
                .filter(|child| !matches!(self.nodes[child].kind, NodeKind::Comment(_)))
                .map(|child| self.text_content(*child))
                .collect(),
        }
    }

    pub fn attribute(&self, node: Node, name: &str) -> Option<&str> {
        self.nodes[&node].attrs.get(name).map(String::as_str)
    }

    pub(super) fn has_element_property(&self, node: Node, name: &str) -> bool {
        let NodeKind::Element(tag) = &self.nodes[&node].kind else {
            return false;
        };
        matches!(
            name,
            "id" | "className"
                | "title"
                | "textContent"
                | "tabIndex"
                | "onclick"
                | "oninput"
                | "onchange"
                | "onmouseover"
                | "onkeydown"
                | "onfocus"
                | "onblur"
        ) || matches!(name, "value" | "type" | "name")
            && matches!(
                tag.as_str(),
                "input" | "textarea" | "select" | "button" | "option"
            )
    }

    pub(super) fn set_native_event(&mut self, node: Node, name: &str, handler: &Value) {
        self.set_dom_property(node, name, handler);
        if self.track_native_events && matches!(handler, Value::Function(_)) {
            let names = &mut self.nodes.get_mut(&node).unwrap().native_events;
            names.push(name.into());
        }
    }

    pub(super) fn set_dom_property(&mut self, node: Node, name: &str, value: &Value) {
        if let Some(event) = name.strip_prefix("on") {
            self.nodes
                .get_mut(&node)
                .unwrap()
                .events
                .retain(|saved| saved.name != event || !saved.property);
            if let Value::Function(handler) = value {
                self.nodes.get_mut(&node).unwrap().events.push(EventRecord {
                    name: event.into(),
                    listener: (*handler).into(),
                    active: true,
                    tracked: false,
                    property: true,
                });
            }
            return;
        }
        let text = self.stringify(value);
        if name == "textContent" {
            for child in self.children(node).to_vec() {
                self.detach(child);
            }
            if !matches!(value, Value::Null | Value::Undefined) && !text.is_empty() {
                let child = self.text(&text);
                self.append(node, child);
            }
        } else if name == "value"
            && matches!(&self.nodes[&node].kind, NodeKind::Element(tag) if matches!(tag.as_str(), "input" | "textarea" | "select"))
        {
            self.set_input_value(node, &text);
        } else {
            let name = match name {
                "className" => "class",
                "tabIndex" => "tabindex",
                _ => name,
            };
            self.nodes
                .get_mut(&node)
                .unwrap()
                .attrs
                .insert(name.into(), text);
        }
    }

    /// Mirrors assigning `nodeValue` on a text node.
    pub fn set_node_value(&mut self, node: Node, value: &str) {
        let record = self.nodes.get_mut(&node).unwrap();
        if matches!(record.kind, NodeKind::Text(_)) {
            record.kind = NodeKind::Text(value.into());
        }
    }

    pub fn set_attribute(&mut self, node: Node, name: &str, value: Option<&str>) {
        let attrs = &mut self.nodes.get_mut(&node).unwrap().attrs;
        if let Some(value) = value {
            attrs.insert(name.into(), value.into());
        } else {
            attrs.remove(name);
        }
        let Some(handlers) = self.nodes[&node].attribute_change.clone() else {
            return;
        };
        let snapshot = handlers.borrow().clone();
        for handler in snapshot {
            if !handlers.borrow().contains(&handler) {
                continue;
            }
            self.invoke(
                handler,
                Call::Attribute {
                    node,
                    name: name.into(),
                },
            );
        }
    }

    pub(super) fn bind_event(
        &mut self,
        node: Node,
        key: &str,
        value: &Value,
        previous: &Value,
        remove_attribute: bool,
    ) {
        let event = key.strip_prefix("on").unwrap_or(key);
        if let Some(previous) = previous.listener() {
            self.unlisten(node, event, previous.handler);
        }
        if remove_attribute {
            self.nodes.get_mut(&node).unwrap().attrs.remove(key);
        }
        self.listen(node, event, value.listener().expect("expected a listener"));
    }

    /// Returns whether the attribute is present afterwards.
    pub(super) fn write_attribute(&mut self, node: Node, key: &str, value: &Value) -> bool {
        let boolean = is_boolean(key, value);
        if value.is_nullish() || boolean && !value.truthy() {
            self.set_attribute(node, key, None);
            return false;
        }
        let text = if boolean {
            String::new()
        } else {
            self.stringify(value)
        };
        self.set_attribute(node, key, Some(&text));
        true
    }

    /// The length a trace covers after `write_attribute()`.
    pub(super) fn attribute_length(&mut self, node: Node, key: &str, value: &Value) -> usize {
        if self.write_attribute(node, key, value) && !is_boolean(key, value) {
            self.stringify(value).len()
        } else {
            0
        }
    }

    pub fn input_value(&self, node: Node) -> &str {
        self.nodes[&node]
            .form_value
            .as_deref()
            .or_else(|| self.attribute(node, "value"))
            .unwrap_or_else(|| {
                if matches!(self.attribute(node, "type"), Some("checkbox" | "radio")) {
                    "on"
                } else {
                    ""
                }
            })
    }

    pub fn set_input_value(&mut self, node: Node, value: &str) {
        let value = if self.is_select(node) {
            let mut found = false;
            for option in self.select_options(node) {
                let selected = !found && self.option_value(option) == value;
                self.set_option_selected(option, selected);
                found |= selected;
            }
            if found { value } else { "" }
        } else {
            value
        };
        self.nodes.get_mut(&node).unwrap().form_value = Some(value.into());
    }

    pub fn checked(&self, node: Node) -> bool {
        self.nodes[&node]
            .checked
            .unwrap_or_else(|| self.attribute(node, "checked").is_some())
    }

    pub fn set_checked(&mut self, node: Node, checked: bool) {
        self.nodes.get_mut(&node).unwrap().checked = Some(checked);
    }

    pub(super) fn is_form_field(&self, node: Node) -> bool {
        matches!(&self.nodes[&node].kind, NodeKind::Element(tag) if matches!(tag.as_str(), "input" | "textarea" | "select"))
    }

    pub(super) fn is_select(&self, node: Node) -> bool {
        matches!(&self.nodes[&node].kind, NodeKind::Element(tag) if tag == "select")
    }

    pub(super) fn is_multiple_select(&self, node: Node) -> bool {
        self.is_select(node) && self.attribute(node, "multiple").is_some()
    }

    pub(super) fn select_options(&self, node: Node) -> Vec<Node> {
        let mut options = self.elements(node);
        options.retain(
            |option| matches!(&self.nodes[option].kind, NodeKind::Element(tag) if tag == "option"),
        );
        options
    }

    pub(super) fn option_value(&self, option: Node) -> String {
        self.attribute(option, "value").map_or_else(
            || {
                self.text_content(option)
                    .split_ascii_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            },
            str::to_owned,
        )
    }

    pub fn option_selected(&self, option: Node) -> bool {
        self.nodes[&option]
            .selected
            .unwrap_or_else(|| self.attribute(option, "selected").is_some())
    }

    pub fn set_option_selected(&mut self, option: Node, selected: bool) {
        self.nodes.get_mut(&option).unwrap().selected = Some(selected);
    }

    pub(super) fn selected_option_values(&self, node: Node) -> impl Iterator<Item = Value> + '_ {
        self.select_options(node)
            .into_iter()
            .filter(|&option| self.option_selected(option))
            .map(|option| self.option_value(option).into())
    }

    pub(super) fn write_two_way(&mut self, node: Node, value: &Value, initial: bool) {
        if self.is_select(node) {
            if self.is_multiple_select(node) {
                let values = match value {
                    Value::Null | Value::Undefined => Vec::new(),
                    Value::Object(proxy) => self
                        .array_values(*proxy)
                        .unwrap_or_else(|| vec![value.clone()]),
                    _ => vec![value.clone()],
                };
                let values: HashSet<_> = values.iter().map(|value| self.stringify(value)).collect();
                for option in self.select_options(node) {
                    self.set_option_selected(option, values.contains(&self.option_value(option)));
                }
            } else {
                self.set_input_value(node, &self.stringify(value));
            }
            return;
        }
        match self.attribute(node, "type") {
            Some("checkbox") => self.set_checked(node, value.truthy()),
            Some("radio") => {
                let checked = if initial {
                    matches!(value, Value::String(text) if text == self.input_value(node))
                } else if let Value::Object(proxy) = value
                    && let Some(values) = self.array_values(*proxy)
                {
                    values.contains(&Value::from(
                        self.attribute(node, "name").unwrap_or_default(),
                    ))
                } else {
                    self.stringify(value) == self.input_value(node)
                };
                self.set_checked(node, checked);
            }
            _ => self.set_input_value(node, &self.text_value(value)),
        }
    }

    /// Mock DOM detach (like `node.remove()`) does not run Hydro cleanup.
    pub fn detach(&mut self, node: Node) {
        #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
        if let Some(node) = &self.nodes[&node].web_node
            && let Some(parent) = node.parent_node()
        {
            parent.remove_child(node).unwrap();
        }
        self.record_detach(node);
    }

    pub(super) fn record_detach(&mut self, node: Node) {
        if let Some(parent) = self.nodes.get_mut(&node).unwrap().parent.take() {
            self.nodes
                .get_mut(&parent)
                .unwrap()
                .children
                .retain(|child| *child != node);
        }
    }

    pub fn append(&mut self, parent: Node, node: Node) {
        self.insert_before(parent, node, None);
    }

    pub(super) fn insert_before(&mut self, parent: Node, node: Node, before: Option<Node>) {
        if Some(node) == before {
            return;
        }
        assert!(!self.contains(node, parent), "cyclic DOM insertion");
        #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
        if let Some(parent) = &self.nodes[&parent].web_node {
            parent
                .insert_before(
                    self.nodes[&node].web_node.as_ref().unwrap(),
                    before.and_then(|node| self.nodes[&node].web_node.as_ref()),
                )
                .unwrap();
        }
        self.record_insertion(parent, node, before);
    }

    pub(super) fn try_move_connected(
        &mut self,
        parent: Node,
        node: Node,
        before: Option<Node>,
    ) -> bool {
        #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
        {
            use js_sys::{Function, Reflect};
            use wasm_bindgen::{JsCast, JsValue};

            let (Some(native_parent), Some(native_node)) =
                (&self.nodes[&parent].web_node, &self.nodes[&node].web_node)
            else {
                return false;
            };
            if self.server_side
                || !native_parent.is_connected()
                || !native_node.is_connected()
                || native_parent.owner_document() != native_node.owner_document()
            {
                return false;
            }
            let Some(move_before) = Reflect::get(native_parent.as_ref(), &"moveBefore".into())
                .ok()
                .and_then(|method| method.dyn_into::<Function>().ok())
            else {
                return false;
            };
            if before != Some(node) {
                let anchor = before.map(|id| self.nodes[&id].web_node.as_ref().unwrap());
                move_before
                    .call2(
                        native_parent.as_ref(),
                        native_node.as_ref(),
                        anchor.map_or(&JsValue::NULL, AsRef::as_ref),
                    )
                    .unwrap();
                self.record_insertion(parent, node, before);
            }
            true
        }
        #[cfg(not(all(feature = "web-dom-audit", target_arch = "wasm32")))]
        {
            let _ = (parent, node, before);
            false
        }
    }

    fn record_insertion(&mut self, parent: Node, node: Node, before: Option<Node>) {
        if self.nodes[&node].kind == NodeKind::Fragment {
            for child in self.children(node).to_vec() {
                self.record_insertion(parent, child, before);
            }
            return;
        }
        self.record_detach(node);
        let children = &mut self.nodes.get_mut(&parent).unwrap().children;
        let index = before.and_then(|before| children.iter().position(|child| *child == before));
        children.insert(index.unwrap_or(children.len()), node);
        self.nodes.get_mut(&node).unwrap().parent = Some(parent);
    }

    pub(super) fn contains(&self, root: Node, mut node: Node) -> bool {
        loop {
            if node == root {
                return true;
            }
            match self.parent(node) {
                Some(parent) => node = parent,
                None => return false,
            }
        }
    }

    pub(super) fn swap_nodes(&mut self, left: Node, right: Node) {
        if let (Some(left_parent), Some(right_parent)) = (self.parent(left), self.parent(right)) {
            let left_index = self
                .children(left_parent)
                .iter()
                .position(|node| *node == left)
                .unwrap();
            let right_index = self
                .children(right_parent)
                .iter()
                .position(|node| *node == right)
                .unwrap();
            self.nodes.get_mut(&left_parent).unwrap().children[left_index] = right;
            self.nodes.get_mut(&right_parent).unwrap().children[right_index] = left;
            self.nodes.get_mut(&left).unwrap().parent = Some(right_parent);
            self.nodes.get_mut(&right).unwrap().parent = Some(left_parent);
            self.notify_tree_change(left_parent, None);
            if left_parent != right_parent {
                self.notify_tree_change(right_parent, None);
            }
        }
    }

    fn subtree(&self, root: Node) -> Vec<Node> {
        let mut nodes = Vec::new();
        let mut pending = vec![root];
        while let Some(node) = pending.pop() {
            pending.extend(self.children(node).iter().rev().copied());
            nodes.push(node);
        }
        nodes
    }

    pub(super) fn elements(&self, root: Node) -> Vec<Node> {
        self.subtree(root)
            .into_iter()
            .filter(|node| matches!(self.nodes[node].kind, NodeKind::Element(_)))
            .collect()
    }

    pub fn select_all(&self, selector: &str) -> Vec<Node> {
        self.elements(self.body).into_iter().filter(|node| {
            if let Some(id) = selector.strip_prefix('#') {
                self.attribute(*node, "id") == Some(id)
            } else if let Some(class) = selector.strip_prefix('.') {
                self.attribute(*node, "class").is_some_and(|classes| classes.split_ascii_whitespace().any(|name| name == class))
            } else {
                selector == "*" || matches!(&self.nodes[node].kind, NodeKind::Element(tag) if tag == selector)
            }
        }).collect()
    }

    pub fn select(&self, selector: &str) -> Option<Node> {
        #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
        if self.web_document.is_some() {
            return self.select_web_node(selector);
        }
        self.select_all(selector).first().copied()
    }

    pub fn on_render(&mut self, node: Node, handler: Handler) {
        self.has_render_hooks = true;
        self.nodes.get_mut(&node).unwrap().on_render.push(handler);
    }

    pub fn on_cleanup(&mut self, node: Node, handler: Handler) {
        self.has_cleanup_hooks = true;
        self.nodes.get_mut(&node).unwrap().on_cleanup.push(handler);
    }

    pub fn mount_setup(
        &mut self,
        captures: impl Into<Vec<Root>>,
        action: impl Fn(&mut Self, Node) -> Option<Handler> + 'static,
    ) -> Handler {
        self.add_handler(
            "onMount setup",
            captures.into(),
            Action::Mount(Rc::new(action)),
        )
    }

    pub fn on_mount(&mut self, node: Node, setup: Handler) {
        assert!(matches!(self.nodes[&node].kind, NodeKind::Element(_)));
        assert!(matches!(self.handlers[&setup].action, Action::Mount(_)));
        self.has_mount_setups = true;
        if let Some(mount) = &mut self.nodes.get_mut(&node).unwrap().mount {
            assert!(
                !mount.started,
                "register on_mount before rendering the element"
            );
            mount.setups.push(setup);
        } else {
            let id = self.id();
            self.nodes.get_mut(&node).unwrap().mount = Some(Box::new(ElementMount {
                id,
                setups: vec![setup],
                started: false,
                cleanups: Vec::new(),
            }));
        }
    }

    fn run_element_mount(&mut self, node: Node, cleanup: bool, errors: &mut Errors) {
        if cleanup {
            if let Some(mount) = self.nodes.get_mut(&node).unwrap().mount.take() {
                self.attempt(errors, |hydro| hydro.invoke_all(mount.cleanups));
            }
            return;
        }
        if self.server_side || !self.is_connected(node) {
            return;
        }
        let Some(mount) = &mut self.nodes.get_mut(&node).unwrap().mount else {
            return;
        };
        if mount.started {
            return;
        }
        mount.started = true;
        let (id, setups) = (mount.id, mount.setups.clone());
        for setup in setups {
            if self.nodes[&node]
                .mount
                .as_ref()
                .is_none_or(|mount| mount.id != id)
            {
                break;
            }
            let Action::Mount(action) = &self.handlers[&setup].action else {
                unreachable!();
            };
            let action = action.clone();
            self.attempt(errors, |hydro| {
                if let Some(disposer) = action(hydro, node) {
                    if let Some(mount) = &mut hydro.nodes.get_mut(&node).unwrap().mount
                        && mount.id == id
                    {
                        mount.cleanups.push(disposer);
                    } else {
                        hydro.invoke(disposer, Call::Lifecycle);
                    }
                }
            });
        }
    }

    pub fn on_tree_change(&mut self, node: Node, handler: Handler) -> Subscription {
        self.subscribe_dom(node, handler, false)
    }

    pub fn off_tree_change(&mut self, node: Node, handler: Handler) {
        if let Some(handlers) = &self.nodes[&node].tree_change {
            handlers.borrow_mut().retain(|&current| current != handler);
        }
    }

    pub fn on_attribute_change(&mut self, node: Node, handler: Handler) -> Subscription {
        self.subscribe_dom(node, handler, true)
    }

    fn subscribe_dom(&mut self, node: Node, handler: Handler, attribute: bool) -> Subscription {
        let record = self.nodes.get_mut(&node).unwrap();
        // Hydration transfers the same set that existing stop handles close over.
        let set = if attribute {
            &mut record.attribute_change
        } else {
            &mut record.tree_change
        };
        let handlers = set.get_or_insert_default().clone();
        if !handlers.borrow().contains(&handler) {
            handlers.borrow_mut().push(handler);
        }
        self.subscription(reactive::Stop::Dom {
            node,
            handlers,
            handler,
        })
    }

    pub fn off_attribute_change(&mut self, node: Node, handler: Handler) {
        if let Some(handlers) = &self.nodes[&node].attribute_change {
            handlers.borrow_mut().retain(|&current| current != handler);
        }
    }

    pub(super) fn notify_tree_change(&mut self, parent: Node, mut errors: Option<&mut Errors>) {
        let mut current = Some(parent);
        while let Some(node) = current {
            if let Some(handlers) = self.nodes[&node].tree_change.clone() {
                let snapshot = handlers.borrow().clone();
                for handler in snapshot {
                    if !handlers.borrow().contains(&handler) {
                        continue;
                    }
                    if let Some(errors) = &mut errors {
                        self.attempt(errors, |hydro| hydro.invoke(handler, Call::Tree { parent }));
                    } else {
                        self.invoke(handler, Call::Tree { parent });
                    }
                }
            }
            current = self.parent(node);
        }
    }

    pub(super) fn execute_lifecycle(&mut self, node: Node, cleanup: bool, errors: &mut Errors) {
        if self.nodes[&node].mount.is_some() {
            self.run_element_mount(node, cleanup, errors);
        }
        let record = self.nodes.get_mut(&node).unwrap();
        let handlers = if cleanup {
            &mut record.on_cleanup
        } else {
            &mut record.on_render
        };
        let handlers = std::mem::take(handlers);
        if handlers.is_empty() {
            return;
        }
        let captures = self
            .global_schedule
            .then(|| handlers.iter().copied().map(Root::Handler).collect());
        let run = move |hydro: &mut Self| hydro.invoke_all(handlers);
        if let Some(captures) = captures {
            self.schedule(captures, run);
        } else {
            self.attempt(errors, run);
        }
    }

    pub(super) fn run_lifecycle(&mut self, node: Node, cleanup: bool, errors: &mut Errors) {
        if !self.has_mount_setups
            && !(if cleanup {
                self.has_cleanup_hooks
            } else {
                self.has_render_hooks
            })
        {
            return;
        }
        self.execute_lifecycle(node, cleanup, errors);
        if matches!(self.nodes[&node].kind, NodeKind::Element(_)) {
            self.run_text_lifecycles(node, cleanup, errors);
        }
        for element in self
            .elements(node)
            .into_iter()
            .filter(|&element| element != node)
        {
            self.execute_lifecycle(element, cleanup, errors);
            self.run_text_lifecycles(element, cleanup, errors);
        }
    }

    fn run_text_lifecycles(&mut self, parent: Node, cleanup: bool, errors: &mut Errors) {
        let mut next = self.children(parent).first().map(|&child| (child, 0));
        while let Some((child, index)) = next {
            if matches!(self.nodes[&child].kind, NodeKind::Text(_)) {
                self.execute_lifecycle(child, cleanup, errors);
            }
            next = self.next_sibling_at(child, index);
        }
    }

    pub fn listen(&mut self, node: Node, name: &str, listener: impl Into<Listener>) {
        self.has_tracked_listeners = true;
        self.register_listener(node, name, listener.into(), true);
    }

    pub(super) fn listen_direct(&mut self, node: Node, name: &str, handler: Handler) {
        self.register_listener(node, name, handler.into(), false);
    }

    fn register_listener(&mut self, node: Node, name: &str, listener: Listener, tracked: bool) {
        let events = &mut self.nodes.get_mut(&node).unwrap().events;
        if let Some(event) = events.iter_mut().find(|saved| {
            saved.name == name
                && saved.listener.handler == listener.handler
                && saved.listener.capture == listener.capture
                && saved.tracked == tracked
                && !saved.property
        }) {
            if !event.active {
                event.listener = listener;
                event.active = true;
            }
        } else {
            events.push(EventRecord {
                name: name.into(),
                listener,
                active: true,
                tracked,
                property: false,
            });
        }
    }

    pub fn unlisten(&mut self, node: Node, name: &str, handler: Handler) {
        if self.has_tracked_listeners {
            self.unregister_listener(node, name, handler, true);
        }
    }

    pub(super) fn unlisten_direct(&mut self, node: Node, name: &str, handler: Handler) {
        self.unregister_listener(node, name, handler, false);
    }

    fn unregister_listener(&mut self, node: Node, name: &str, handler: Handler, tracked: bool) {
        self.nodes.get_mut(&node).unwrap().events.retain(|event| {
            event.name != name
                || event.listener.handler != handler
                || event.tracked != tracked
                || event.property
        });
    }

    pub fn emit(&mut self, node: Node, name: &str, detail: impl Into<Value>, bubbles: bool) {
        let detail = detail.into();
        let mut path = vec![node];
        let mut current = node;
        while let Some(parent) = self.parent(current) {
            path.push(parent);
            current = parent;
        }
        for (current, capture) in path.iter().rev().map(|node| (*node, true)).chain(
            path.iter()
                .take(if bubbles { path.len() } else { 1 })
                .map(|node| (*node, false)),
        ) {
            for event in self.nodes[&current].events.clone() {
                if event.active && event.name == name && event.listener.capture == capture {
                    let Some(saved) = self
                        .nodes
                        .get_mut(&current)
                        .unwrap()
                        .events
                        .iter_mut()
                        .find(|saved| {
                            saved.active
                                && saved.name == name
                                && saved.listener == event.listener
                                && saved.tracked == event.tracked
                                && saved.property == event.property
                        })
                    else {
                        continue;
                    };
                    if saved.listener.once {
                        saved.active = false;
                    }
                    self.invoke(
                        event.listener.handler,
                        Call::Event {
                            target: node,
                            current,
                            name: name.into(),
                            detail: detail.clone(),
                        },
                    );
                }
            }
        }
    }

    pub fn bind(&mut self, node: Node, proxy: Proxy) {
        let bound = &mut self.nodes.get_mut(&node).unwrap().bound;
        if !bound.contains(&proxy) {
            bound.push(proxy);
            self.proxies.get_mut(&proxy).unwrap().bound.push(node);
        }
    }

    pub(super) fn purge_reactivity(&mut self, node: Node, native_events: bool) {
        let record = self.nodes.get_mut(&node).unwrap();
        let class = record.keyed_class.take();
        if native_events {
            for name in std::mem::take(&mut record.native_events) {
                record.events.retain(|event| {
                    !event.property || Some(event.name.as_str()) != name.strip_prefix("on")
                });
            }
        }
        if self.has_tracked_listeners {
            record.events.retain(|event| !event.tracked);
        }
        let (bound, traces) = (std::mem::take(&mut record.bound), record.traces.take());
        if let Some(binding) = class {
            self.detach_keyed_class(&binding, node);
        }
        for proxy in bound {
            self.unbind(node, proxy);
        }
        for trace in traces.into_iter().flatten() {
            let change = trace.borrow();
            self.remove_trace(node, change.owner, &change.key);
        }
    }

    pub(super) fn unbind(&mut self, node: Node, proxy: Proxy) {
        self.proxies
            .get_mut(&proxy)
            .unwrap()
            .bound
            .retain(|&bound| bound != node);
    }

    fn purge_subtree(&mut self, node: Node) {
        self.purge_subtree_with(node, None, &mut Vec::new(), false);
    }

    /// With `errors`, it also runs the cleanup hooks.
    pub(super) fn purge_subtree_with(
        &mut self,
        mut node: Node,
        mut errors: Option<&mut Errors>,
        pending: &mut Vec<(Node, usize)>,
        native_events: bool,
    ) {
        let mut next = None;
        loop {
            if let Some(errors) = &mut errors {
                self.execute_lifecycle(node, true, errors);
            }
            self.purge_reactivity(node, native_events);
            let child = self.children(node).first().map(|&child| (child, 0));
            if let (Some(_), Some(sibling)) = (child, next) {
                pending.push(sibling);
            }
            let Some((following, expected_index)) = child.or(next).or_else(|| pending.pop()) else {
                return;
            };
            next = self.next_sibling_at(following, expected_index);
            node = following;
        }
    }

    pub(super) fn purge_detached(&mut self, node: Node) {
        if self.ignore_is_connected {
            return;
        }
        if self.nodes[&node].kind == NodeKind::Fragment {
            let children = self.nodes[&node].rendered.borrow().nodes.clone();
            for child in children {
                if !self.is_connected(child) {
                    self.purge_subtree(child);
                }
            }
        } else if !self.is_connected(node) {
            self.purge_subtree(node);
        }
    }

    fn equal_nodes(&self, left: Node, right: Node) -> bool {
        let left = &self.nodes[&left];
        let right = &self.nodes[&right];
        #[cfg(all(feature = "web-dom-audit", target_arch = "wasm32"))]
        if let (Some(left), Some(right)) = (&left.web_node, &right.web_node) {
            return left.is_equal_node(Some(right));
        }
        left.kind == right.kind
            && left.attrs == right.attrs
            && left.children.len() == right.children.len()
            && left
                .children
                .iter()
                .zip(&right.children)
                .all(|(&left, &right)| self.equal_nodes(left, right))
    }

    fn same_callback(&self, next: Handler, previous: Handler) -> bool {
        next == previous || self.handlers[&next].source == self.handlers[&previous].source
    }

    fn compare_handlers(
        &self,
        left: Node,
        right: Node,
        updates: &mut Vec<(Node, usize, Handler)>,
    ) -> bool {
        if left == right {
            return true;
        }
        let next = &self.nodes[&left];
        let previous = &self.nodes[&right];
        let same_phase = |next: &[Handler], previous: &[Handler]| {
            next.len() == previous.len()
                && next
                    .iter()
                    .zip(previous)
                    .all(|(&next, &previous)| self.same_callback(next, previous))
        };
        let bindings = |record: &NodeRecord| record.traces.as_ref().map_or(0, Vec::len);
        if next.bound != previous.bound
            || bindings(next) != bindings(previous)
            || !next
                .traces
                .iter()
                .flatten()
                .zip(previous.traces.iter().flatten())
                .all(|(a, b)| a.borrow().same_binding(&b.borrow()))
            || next.keyed_class != previous.keyed_class
            || !same_phase(&next.on_render, &previous.on_render)
            || !same_phase(&next.on_cleanup, &previous.on_cleanup)
            || next.mount.as_ref().map(|mount| &mount.setups)
                != previous.mount.as_ref().map(|mount| &mount.setups)
        {
            return false;
        }

        if self.has_tracked_listeners && !self.same_tracked_events(next, previous, right, updates) {
            return false;
        }

        if next.native_events.len() != previous.native_events.len() {
            return false;
        }
        for name in &next.native_events {
            let property = |record: &NodeRecord| {
                record.events.iter().position(|event| {
                    event.property && name.strip_prefix("on") == Some(&event.name)
                })
            };
            let (Some(incoming), Some(current)) = (property(next), property(previous)) else {
                return false;
            };
            let handler = next.events[incoming].listener.handler;
            let old = previous.events[current].listener.handler;
            if !previous.native_events.contains(name) || !self.same_callback(handler, old) {
                return false;
            }
            if handler != old {
                updates.push((right, current, handler));
            }
        }

        next.children
            .iter()
            .zip(&previous.children)
            .all(|(&left, &right)| self.compare_handlers(left, right, updates))
    }

    fn same_tracked_events(
        &self,
        next: &NodeRecord,
        previous: &NodeRecord,
        right: Node,
        updates: &mut Vec<(Node, usize, Handler)>,
    ) -> bool {
        let mut previous_events = previous
            .events
            .iter()
            .enumerate()
            .filter(|(_, event)| event.tracked)
            .collect::<Vec<_>>();
        for event in next.events.iter().filter(|event| event.tracked) {
            let Some(index) = previous_events
                .iter()
                .position(|(_, previous)| event.name == previous.name)
            else {
                return false;
            };
            let (position, saved) = previous_events.remove(index);
            let listener = event.listener;
            let old = saved.listener;
            if listener.once
                || old.once
                || listener.capture != old.capture
                || !self.same_callback(listener.handler, old.handler)
            {
                return false;
            }
            if listener.handler != old.handler {
                if next.traces.is_some() || previous.traces.is_some() {
                    return false;
                }
                updates.push((right, position, listener.handler));
            }
        }

        previous_events.is_empty()
    }

    fn compare(&mut self, left: Node, right: Node) -> bool {
        #[cfg(test)]
        {
            self.diff_comparisons += 1;
        }
        let mut updates = Vec::new();
        if self.nodes[&left].kind == NodeKind::Fragment
            || self.nodes[&right].kind == NodeKind::Fragment
            || !self.equal_nodes(left, right)
            || !self.compare_handlers(left, right, &mut updates)
        {
            return false;
        }
        for (node, position, handler) in updates {
            self.nodes.get_mut(&node).unwrap().events[position]
                .listener
                .handler = handler;
        }
        true
    }

    pub(super) fn replace_raw(&mut self, node: Node, target: Node) -> Option<Node> {
        let parent = self.parent(target)?;
        if node != target {
            self.insert_before(parent, node, Some(target));
            self.detach(target);
        }
        Some(parent)
    }

    pub(super) fn replace_element(&mut self, node: Node, target: Node, errors: &mut Errors) {
        if self.nodes[&target].kind == NodeKind::Fragment {
            let previous = self.nodes[&target].rendered.clone();
            let (anchor, parent) = previous
                .borrow()
                .nodes
                .iter()
                .find_map(|&child| self.parent(child).map(|parent| (child, parent)))
                .expect("expected a mounted fragment");
            self.insert_before(parent, node, Some(anchor));
            self.release_targets(&previous, Some(true), errors);
        } else if let Some(parent) = self.replace_raw(node, target) {
            self.notify_tree_change(parent, Some(errors));
        }
        self.run_lifecycle(target, true, errors);
    }

    fn diff_key(&self, node: Node) -> (String, String) {
        let NodeKind::Element(tag) = &self.nodes[&node].kind else {
            unreachable!()
        };
        (
            tag.clone(),
            self.attribute(node, "id").unwrap_or_default().into(),
        )
    }

    fn diff_fingerprint(&self, root: Node, hashes: &mut HashMap<Node, u64>) -> u64 {
        if let Some(&known) = hashes.get(&root) {
            return known;
        }
        let mut pending = Vec::new();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            if hashes.contains_key(&node) {
                continue;
            }
            pending.push(node);
            stack.extend(
                self.children(node)
                    .iter()
                    .copied()
                    .filter(|child| matches!(self.nodes[child].kind, NodeKind::Element(_))),
            );
        }
        for element in pending.into_iter().rev() {
            let record = &self.nodes[&element];
            let mut hash = DefaultHasher::new();
            record.kind.hash(&mut hash);
            record.attrs.hash(&mut hash);
            for child in &record.children {
                self.nodes[child].kind.hash(&mut hash);
                hashes.get(child).hash(&mut hash);
            }
            hashes.insert(element, hash.finish());
        }
        hashes[&root]
    }

    fn refresh_diff_index(
        &self,
        index: &mut DiffIndex,
        candidates: &[Node],
        hashes: &mut HashMap<Node, u64>,
    ) {
        for (candidate, before) in index.dirty.drain() {
            let after = self.diff_fingerprint(candidate, hashes);
            if before == after {
                continue;
            }
            let Some(previous) = index.by_hash.get_mut(&before) else {
                continue;
            };
            let Some(offset) = previous.nodes.iter().position(|&node| node == candidate) else {
                continue;
            };
            previous.nodes.remove(offset);
            if offset < previous.start {
                previous.start -= 1;
            }
            if previous.nodes.is_empty() {
                index.by_hash.remove(&before);
            }
            let matches = index.by_hash.entry(after).or_default();
            if matches.nodes.is_empty() {
                matches.nodes.push(candidate);
                continue;
            }
            let order = index.order.get_or_insert_with(|| {
                candidates
                    .iter()
                    .enumerate()
                    .map(|(index, &node)| (node, index))
                    .collect()
            });
            let position = order[&candidate];
            let offset = matches.nodes.partition_point(|node| order[node] < position);
            matches.nodes.insert(offset, candidate);
            matches.start = matches.start.min(offset);
        }
    }

    fn tree_diff(&mut self, node: Node, target: Node, errors: &mut Errors) {
        let incoming = self.elements(node);
        let previous = self.elements(target);
        let staged = if self.insert_before_diffing {
            let stage = self.element(if self.server_side { "div" } else { "template" });
            if let Some(parent) = self.parent(target) {
                self.insert_before(parent, stage, Some(target));
            }
            self.append(stage, node);
            Some(stage)
        } else {
            None
        };
        let mut by_key: HashMap<_, DiffMatches> = HashMap::new();
        for &element in &previous {
            if element != target {
                by_key
                    .entry(self.diff_key(element))
                    .or_default()
                    .nodes
                    .push(element);
            }
        }
        let mut taken = HashSet::new();
        let mut hashes = HashMap::new();
        let mut indexed = HashMap::<_, DiffIndex>::new();
        let mut reused = None;
        let mut in_order = true;
        let can_move = staged.is_some() && self.is_connected(target);
        let mut moved = false;
        for &element in &incoming {
            if element == node || reused.is_some_and(|root| self.contains(root, element)) {
                continue;
            }
            let key = self.diff_key(element);
            let Some(same_key) = by_key.get_mut(&key) else {
                continue;
            };
            let large = same_key.nodes.len() >= DIFF_INDEX_MIN && incoming.len() >= DIFF_INDEX_MIN;
            let candidates = same_key.remaining(&taken);
            let Some(&first) = candidates.first() else {
                continue;
            };
            let matched = if large && in_order && self.compare(element, first) {
                Some(first)
            } else if large {
                in_order = false;
                let index = indexed.entry(key).or_insert_with(|| {
                    let mut index = DiffIndex::default();
                    for &candidate in candidates {
                        if !taken.contains(&candidate) {
                            let hash = self.diff_fingerprint(candidate, &mut hashes);
                            index.by_hash.entry(hash).or_default().nodes.push(candidate);
                        }
                    }
                    index
                });
                self.refresh_diff_index(index, &same_key.nodes, &mut hashes);
                let hash = self.diff_fingerprint(element, &mut hashes);
                let Some(matches) = index.by_hash.get_mut(&hash) else {
                    continue;
                };
                matches
                    .remaining(&taken)
                    .iter()
                    .copied()
                    .find(|&old| !taken.contains(&old) && self.compare(element, old))
            } else {
                candidates
                    .iter()
                    .copied()
                    .find(|&old| !taken.contains(&old) && self.compare(element, old))
            };
            if let Some(matched) = matched {
                taken.extend(self.elements(matched));
                reused = Some(element);
                if matched == element {
                    continue;
                }
                let mut parent = self.parent(matched);
                while let Some(ancestor) = parent {
                    let Some(before) = hashes.remove(&ancestor) else {
                        break;
                    };
                    if let Some(index) = indexed.get_mut(&self.diff_key(ancestor)) {
                        index.dirty.entry(ancestor).or_insert(before);
                    }
                    parent = self.parent(ancestor);
                }
                if can_move
                    && let Some(parent) = self.parent(element)
                    && self.try_move_connected(parent, matched, Some(element))
                {
                    self.detach(element);
                    moved = true;
                } else {
                    self.replace_raw(matched, element);
                }
                self.run_lifecycle(element, true, errors);
            }
        }
        if self.nodes[&node].kind == NodeKind::Fragment {
            self.nodes[&node].rendered.borrow_mut().nodes =
                self.children(staged.unwrap_or(node)).to_vec();
        }
        if let Some(stage) = staged {
            let next = if self.nodes[&node].kind == NodeKind::Fragment {
                self.children(stage).to_vec()
            } else {
                vec![node]
            };
            if let Some(parent) = self.parent(target) {
                for node in next {
                    if !moved || !self.try_move_connected(parent, node, Some(target)) {
                        self.insert_before(parent, node, Some(target));
                    }
                }
                self.detach(target);
                self.notify_tree_change(parent, Some(errors));
            }
            self.detach(stage);
            self.run_lifecycle(target, true, errors);
        } else {
            self.replace_element(node, target, errors);
        }
        if !self.ignore_is_connected {
            if matches!(
                self.nodes[&target].kind,
                NodeKind::Text(_) | NodeKind::Fragment
            ) {
                self.purge_detached(target);
            }
            for node in incoming.into_iter().chain(previous) {
                if !self.is_connected(node) {
                    self.purge_subtree(node);
                }
            }
        }
    }

    pub fn render(&mut self, node: Node, target: Option<Node>) -> Unmount {
        if !self.global_schedule {
            return self.render_now(node, target);
        }
        self.schedule_render(
            RenderCandidate::Node(node),
            target,
            move |hydro, node, errors| hydro.commit_render(node, target, errors),
        )
    }

    pub fn render_now(&mut self, node: Node, target: Option<Node>) -> Unmount {
        let mut errors = Vec::new();
        let unmount = self.commit_render(node, target, &mut errors);
        report(errors);
        unmount
    }

    fn commit_render(&mut self, node: Node, target: Option<Node>, errors: &mut Errors) -> Unmount {
        let children = self.remember_rendered_nodes(node);
        if let Some(target) = target {
            if !self.reuse_elements
                || matches!(self.nodes[&node].kind, NodeKind::Text(_))
                || self.nodes[&target].kind == NodeKind::Fragment
            {
                self.replace_element(node, target, errors);
                self.purge_detached(target);
            } else if !self.compare(node, target) {
                self.tree_diff(node, target, errors);
            } else if node != target {
                self.attempt(errors, |hydro| hydro.discard_render_candidate(node));
                return Unmount(0);
            }
        } else {
            self.append(self.body, node);
            self.notify_tree_change(self.body, Some(errors));
        }
        if self.nodes[&node].kind == NodeKind::Fragment {
            children.borrow_mut().cleanup =
                std::mem::take(&mut self.nodes.get_mut(&node).unwrap().on_cleanup);
        }
        let unmount = self.unmount_handle(children.clone());
        if self.server_side {
            self.server_unmounts.insert(unmount);
        }
        self.run_lifecycle(node, false, errors);
        if self.nodes[&node].kind == NodeKind::Fragment {
            let roots = children.borrow().nodes.clone();
            for child in roots {
                self.run_lifecycle(child, false, errors);
            }
        }
        unmount
    }

    pub fn render_to(&mut self, node: Node, selector: &str) -> Unmount {
        if selector.is_empty() {
            return self.render(node, None);
        }
        if !self.global_schedule {
            let mut errors = Vec::new();
            let unmount = self.render_to_now(node, selector, &mut errors);
            report(errors);
            return unmount;
        }
        let selector = selector.to_owned();
        self.schedule_render(
            RenderCandidate::Node(node),
            None,
            move |hydro, node, errors| hydro.render_to_now(node, &selector, errors),
        )
    }

    fn render_to_now(&mut self, node: Node, selector: &str, errors: &mut Errors) -> Unmount {
        if let Some(target) = self.select(selector) {
            self.commit_render(node, Some(target), errors)
        } else {
            self.discard_render_candidate(node);
            Unmount(0)
        }
    }

    fn can_discard(&self, node: Node) -> bool {
        let record = &self.nodes[&node];
        !self.is_connected(node)
            && record.parent.is_none_or(|parent| {
                record.parsed_root_id.is_some()
                    && record.parsed_root_id == self.nodes[&parent].parsed_root_id
            })
    }

    pub(super) fn replace_pending_root(&mut self, node: Node, next: Node) -> bool {
        if self.pending_renders.is_empty() || !self.can_discard(node) {
            return false;
        }
        let mut replaced = false;
        for (handle, candidate) in &mut self.pending_renders {
            if let RenderCandidate::Node(root) = candidate
                && *root == node
                && self.unmounts.contains_key(handle)
            {
                *root = next;
                replaced = true;
            }
        }
        replaced
    }

    pub fn discard_render_candidate(&mut self, node: Node) {
        if !self.can_discard(node) {
            return;
        }
        let mut errors = Vec::new();
        self.run_lifecycle(node, true, &mut errors);
        if self.nodes[&node].kind == NodeKind::Fragment {
            for child in self.children(node).to_vec() {
                if matches!(self.nodes[&child].kind, NodeKind::Text(_)) {
                    self.execute_lifecycle(child, true, &mut errors);
                }
            }
        }
        if !self.ignore_is_connected && self.can_discard(node) {
            self.purge_subtree(node);
        }
        report(errors);
    }

    fn remember_rendered_nodes(&mut self, node: Node) -> RenderedNodes {
        let fragment = self.nodes[&node].kind == NodeKind::Fragment;
        let targets = Rc::new(RefCell::new(RenderTargets {
            nodes: if fragment {
                self.children(node).to_vec()
            } else {
                vec![node]
            },
            connected: Vec::new(),
            cleanup: Vec::new(),
        }));
        if fragment {
            self.nodes.get_mut(&node).unwrap().rendered = targets.clone();
        }
        targets
    }

    pub fn render_reactive(&mut self, signal: &Reactive, target: Option<Node>) -> Unmount {
        if !self.global_schedule {
            let Value::Node(node) = self.get_value(signal) else {
                panic!("render requires a reactive node");
            };
            return self.render_now(node, target);
        }
        self.schedule_render(
            RenderCandidate::Signal(signal.clone()),
            target,
            move |hydro, node, errors| hydro.commit_render(node, target, errors),
        )
    }

    fn schedule_render(
        &mut self,
        candidate: RenderCandidate,
        target: Option<Node>,
        render: impl FnOnce(&mut Hydro, Node, &mut Errors) -> Unmount + 'static,
    ) -> Unmount {
        let handle = Unmount(self.id());
        self.unmounts.insert(handle, UnmountRecord::Pending);
        self.pending_renders.insert(handle, candidate);
        let mut captures = vec![Root::Unmount(handle)];
        captures.extend(target.map(Root::Node));
        self.schedule(captures, move |hydro| {
            let candidate = hydro.pending_renders.remove(&handle).unwrap();
            if !hydro.unmounts.contains_key(&handle) {
                if let RenderCandidate::Node(node) = candidate {
                    hydro.discard_render_candidate(node);
                }
                return;
            }
            let node = match candidate {
                RenderCandidate::Node(node) => node,
                RenderCandidate::Signal(signal) => {
                    let Value::Node(node) = hydro.get_value(&signal) else {
                        panic!("render requires a reactive node");
                    };
                    node
                }
            };
            let mut errors = Vec::new();
            let committed = render(hydro, node, &mut errors);
            if let Some(record) = hydro.unmounts.get_mut(&handle) {
                *record = UnmountRecord::Committed(committed);
            } else {
                hydro.attempt(&mut errors, |hydro| hydro.unmount(committed));
            }
            report(errors);
        });
        handle
    }

    pub(super) fn track_roots(&mut self, targets: &RenderedNodes) {
        let mut roots = targets.borrow_mut();
        roots.connected = roots
            .nodes
            .iter()
            .map(|&node| self.is_connected(node))
            .collect();
        for node in &roots.nodes {
            let record = self.nodes.get_mut(node).unwrap();
            if record.traces.is_some() {
                record.render_owner = Rc::downgrade(targets);
            }
        }
    }

    fn unmount_handle(&mut self, targets: RenderedNodes) -> Unmount {
        let handle = Unmount(self.id());
        self.track_roots(&targets);
        self.unmounts
            .insert(handle, UnmountRecord::Targets(targets));
        handle
    }

    pub(super) fn move_render_root(
        &mut self,
        previous: Node,
        next: Node,
    ) -> Option<Weak<RefCell<RenderTargets>>> {
        let owner = std::mem::take(&mut self.nodes.get_mut(&previous).unwrap().render_owner);
        let targets = owner.upgrade()?;
        let replacements = if self.nodes[&next].kind == NodeKind::Fragment {
            self.children(next).to_vec()
        } else {
            vec![next]
        };
        let connected = self.is_connected(previous);
        let mut roots = targets.borrow_mut();
        let index = roots.nodes.iter().position(|&node| node == previous)?;
        let mounted = roots.connected[index] || connected;
        roots.connected.splice(
            index..=index,
            std::iter::repeat_n(mounted, replacements.len()),
        );
        for node in &replacements {
            self.nodes.get_mut(node).unwrap().render_owner = owner.clone();
        }
        roots.nodes.splice(index..=index, replacements);
        Some(owner)
    }

    pub(super) fn release_targets(
        &mut self,
        targets: &RenderedNodes,
        remove: Option<bool>,
        errors: &mut Errors,
    ) {
        let owner = Rc::downgrade(targets);
        let mut index = 0;
        // Cleanup may replace later roots. Never hold a borrow across callbacks.
        while index < targets.borrow().nodes.len() {
            let node = targets.borrow().nodes[index];
            let record = self.nodes.get_mut(&node).unwrap();
            if record.render_owner.ptr_eq(&owner) {
                record.render_owner = Weak::new();
            }
            if let Some(remove) = remove {
                self.release_root(node, remove, errors);
            } else {
                let was_connected = targets.borrow().connected[index];
                self.remove_render_target(node, was_connected, errors);
            }
            index += 1;
        }
        let cleanup = targets.take().cleanup;
        if self.global_schedule && !cleanup.is_empty() {
            let captures = cleanup.iter().copied().map(Root::Handler).collect();
            self.schedule(captures, move |hydro| hydro.invoke_all(cleanup));
        } else {
            self.attempt(errors, |hydro| hydro.invoke_all(cleanup));
        }
    }

    pub fn unmount(&mut self, handle: Unmount) {
        let Some(record) = self.unmounts.remove(&handle) else {
            return;
        };
        self.server_unmounts.remove(&handle);
        let mut errors = Vec::new();
        match record {
            UnmountRecord::Pending => {}
            UnmountRecord::Committed(committed) => self.unmount(committed),
            UnmountRecord::Targets(targets) => {
                self.release_targets(&targets, None, &mut errors);
            }
            UnmountRecord::Hydrated { container, roots } => {
                self.nodes.get_mut(&container).unwrap().island = None;
                self.release_targets(&roots, Some(true), &mut errors);
            }
        }
        report(errors);
    }

    pub fn dispose_server_renders(&mut self) {
        let mut errors = Vec::new();
        for handle in self.server_unmounts.clone() {
            self.attempt(&mut errors, |hydro| hydro.unmount(handle));
        }
        report(errors);
    }

    pub(super) fn remove_element(&mut self, node: Node) {
        let mut errors = Vec::new();
        self.remove_render_target(node, false, &mut errors);
        report(errors);
    }

    fn remove_render_target(&mut self, node: Node, was_connected: bool, errors: &mut Errors) {
        if self.ignore_is_connected {
            return;
        }
        let connected = self.is_connected(node);
        if connected || was_connected {
            self.release_root(node, connected, errors);
        }
    }

    pub(super) fn release_root(&mut self, node: Node, remove: bool, errors: &mut Errors) {
        if remove {
            let parent = self.parent(node);
            self.detach(node);
            if let Some(parent) = parent {
                self.notify_tree_change(parent, Some(errors));
            }
        }
        let cleanup = self.has_cleanup_hooks || self.has_mount_setups;
        self.purge_subtree_with(node, cleanup.then_some(errors), &mut Vec::new(), true);
    }
}
