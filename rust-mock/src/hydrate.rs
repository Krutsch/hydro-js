use super::*;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct HydrationMismatch {
    pub path: String,
    pub reason: &'static str,
}

#[derive(Clone, Debug, PartialEq)]
enum ControlValue {
    Checked(bool),
    Text(String),
    Selected(Vec<Value>),
}

struct TextEdit {
    parent: Node,
    before: Option<Node>,
    /// The kept server node, if any, comes first. New nodes stand in for the rest.
    kept: Option<Node>,
    texts: Vec<(Node, String)>,
}

#[derive(Default)]
struct Matches {
    pairs: Vec<(Node, Node)>,
    edits: Vec<TextEdit>,
    controls: Vec<(Proxy, String, ControlValue)>,
}

type Matched = Result<(), HydrationMismatch>;

fn fail(path: &str, reason: &'static str) -> Matched {
    Err(HydrationMismatch {
        path: path.into(),
        reason,
    })
}

impl Hydro {
    /// Moves the bindings of a detached candidate onto matching server nodes.
    /// Nothing changes if the trees differ.
    pub fn hydrate(
        &mut self,
        candidate: Node,
        container: Node,
    ) -> Result<Unmount, HydrationMismatch> {
        assert!(
            !self.is_connected(candidate)
                && self
                    .parent(candidate)
                    .is_none_or(|parent| self.nodes[&parent].kind == NodeKind::Fragment),
            "hydration requires an owned detached candidate"
        );
        assert!(
            self.nodes[&container].island.is_none() && !self.nodes[&candidate].hydrated,
            "this island or candidate has already been hydrated"
        );
        let path = match self.attribute(container, "id") {
            Some(id) => format!("#{id}"),
            None => format!("<{}>", self.tag(container)),
        };
        let fragment = (self.nodes[&candidate].kind == NodeKind::Fragment).then_some(candidate);
        let incoming = if fragment.is_some() {
            self.children(candidate).to_vec()
        } else {
            vec![candidate]
        };
        if incoming.iter().any(|node| {
            matches!(
                self.nodes[node].kind,
                NodeKind::Comment(_) | NodeKind::Fragment
            )
        }) {
            fail(&path, "island roots must be elements or text")?;
        }
        let mut matches = Matches::default();
        self.match_children(&incoming, container, &path, &mut matches)?;

        self.nodes.get_mut(&candidate).unwrap().hydrated = true;
        let handle = Unmount(self.id());
        self.nodes.get_mut(&container).unwrap().island = Some(handle);
        let roots = RenderedNodes::default();
        let activated = self.catch(|hydro| {
            let mut changed = Vec::new();
            for edit in matches.edits {
                let mut kept = edit.kept;
                for (from, text) in edit.texts {
                    if let Some(node) = kept.take() {
                        hydro.nodes.get_mut(&node).unwrap().kind = NodeKind::Text(text);
                    } else {
                        let node = hydro.text(&text);
                        hydro.insert_before(edit.parent, node, edit.before);
                        matches.pairs.push((from, node));
                    }
                }
                changed.push(edit.parent);
            }
            for (from, to) in matches.pairs {
                hydro.adopt_node(from, to);
            }
            roots.borrow_mut().nodes = hydro.children(container).to_vec();
            hydro.track_roots(&roots);
            hydro.batch(|hydro| {
                for (owner, key, value) in matches.controls {
                    match value {
                        ControlValue::Checked(value) => hydro.set_key(owner, &key, value),
                        ControlValue::Text(value) => hydro.set_key(owner, &key, value),
                        ControlValue::Selected(values) => hydro.set_array_key(owner, &key, values),
                    }
                }
            });
            for parent in changed {
                hydro.notify_tree_change(parent, None);
            }
            let mut errors = Vec::new();
            if let Some(fragment) = fragment {
                hydro.execute_lifecycle(fragment, false, &mut errors);
            }
            let current = roots.borrow().nodes.clone();
            for root in current {
                hydro.run_lifecycle(root, false, &mut errors);
            }
            report(errors);
        });
        if let Err(payload) = activated {
            self.nodes.get_mut(&container).unwrap().island = None;
            let mut errors = vec![payload];
            if roots.borrow().nodes.is_empty() {
                roots.borrow_mut().nodes = self.children(container).to_vec();
                roots.borrow_mut().nodes.extend(incoming);
            }
            self.release_targets(&roots, Some(false), &mut errors);
            if let Some(fragment) = fragment {
                self.execute_lifecycle(fragment, true, &mut errors);
            }
            report(errors);
        }

        roots.borrow_mut().cleanup = fragment.map_or_else(Vec::new, |fragment| {
            std::mem::take(&mut self.nodes.get_mut(&fragment).unwrap().on_cleanup)
        });
        self.unmounts
            .insert(handle, UnmountRecord::Hydrated { container, roots });
        if self.server_side {
            self.server_unmounts.insert(handle);
        }
        Ok(handle)
    }

    fn tag(&self, node: Node) -> &str {
        match &self.nodes[&node].kind {
            NodeKind::Element(tag) => tag,
            _ => "",
        }
    }

    fn has_ownership(&self, node: Node) -> bool {
        let record = &self.nodes[&node];
        record.traces.is_some()
            || !record.bound.is_empty()
            || (self.has_tracked_listeners && record.events.iter().any(|event| event.tracked))
            || !record.native_events.is_empty()
            || !record.two_way.is_empty()
            || record.keyed_class.is_some()
            || !record.on_render.is_empty()
            || !record.on_cleanup.is_empty()
            || record.mount.is_some()
            || record
                .tree_change
                .as_ref()
                .is_some_and(|set| !set.borrow().is_empty())
            || record
                .attribute_change
                .as_ref()
                .is_some_and(|set| !set.borrow().is_empty())
    }

    fn pair(&self, from: Node, to: Node, path: &str, matches: &mut Matches) -> Matched {
        for node in [from, to] {
            let record = &self.nodes[&node];
            if record.is_view || record.mount.as_ref().is_some_and(|mount| mount.started) {
                fail(
                    path,
                    "initialized views and mounted candidates require an adapter",
                )?;
            }
        }
        if self.has_ownership(to) {
            fail(path, "the server node already has Hydro ownership")?;
        }
        matches.pairs.push((from, to));
        Ok(())
    }

    fn match_node(&self, from: Node, to: Node, path: &str, matches: &mut Matches) -> Matched {
        let (next, previous) = (&self.nodes[&from], &self.nodes[&to]);
        let tag = match (&next.kind, &previous.kind) {
            (NodeKind::Comment(next), NodeKind::Comment(previous)) => {
                return if next == previous {
                    Ok(())
                } else {
                    fail(path, "comment differs")
                };
            }
            (NodeKind::Element(next), NodeKind::Element(previous)) if next == previous => next,
            (NodeKind::Element(_), NodeKind::Element(_)) => {
                return fail(path, "element name or namespace differs");
            }
            _ => return fail(path, "node type differs"),
        };
        if tag == "template" {
            fail(path, "templates require an adapter")?;
        }
        self.pair(from, to, path, matches)?;
        for name in next.attrs.keys().chain(previous.attrs.keys()) {
            let live = matches!(
                (tag.as_str(), name.as_str()),
                ("input", "value" | "checked") | ("option", "selected") | ("details", "open")
            );
            if !live && next.attrs.get(name) != previous.attrs.get(name) {
                fail(&format!("{path}@{name}"), "attribute differs")?;
            }
        }
        if self.is_form_field(from) {
            self.match_control(from, to, path, matches)?;
        }
        if tag == "textarea" && next.children.is_empty() {
            return Ok(());
        }
        self.match_children(&next.children, to, path, matches)
    }

    fn match_control(&self, from: Node, to: Node, path: &str, matches: &mut Matches) -> Matched {
        let value = self.control_value(to);
        let edited = self.edited(to);
        if !edited && value != self.control_value(from) {
            fail(path, "initial control value differs")?;
        }
        for trace in self.nodes[&from].traces.iter().flatten() {
            let change = trace.borrow();
            if change.attribute.as_deref() != Some("two-way") {
                continue;
            }
            if change.owner == self.root && self.readonly_keys.contains_key(&change.key) {
                fail(path, "two-way bindings require a writable source")?;
            }
            if !edited || self.attribute(to, "type") == Some("radio") && !self.checked(to) {
                continue;
            }
            let shared = matches
                .controls
                .iter()
                .find(|(owner, key, _)| *owner == change.owner && *key == change.key);
            match shared {
                Some((_, _, existing)) if *existing != value => {
                    fail(path, "edited controls disagree about their shared source")?;
                }
                Some(_) => {}
                None => {
                    matches
                        .controls
                        .push((change.owner, change.key.clone(), value.clone()));
                }
            }
        }
        Ok(())
    }

    fn control_value(&self, node: Node) -> ControlValue {
        if self.is_multiple_select(node) {
            ControlValue::Selected(self.selected_option_values(node).collect())
        } else if self.is_select(node) {
            let selected = self.selected_option_values(node).last();
            let value = selected.or_else(|| {
                let first = self.select_options(node).into_iter().next()?;
                Some(self.option_value(first).into())
            });
            ControlValue::Text(value.map_or_else(String::new, |value| self.stringify(&value)))
        } else if self.attribute(node, "type") == Some("checkbox") {
            ControlValue::Checked(self.checked(node))
        } else {
            let text = &self.nodes[&node].form_value;
            ControlValue::Text(text.clone().unwrap_or_else(|| self.default_value(node)))
        }
    }

    fn default_value(&self, node: Node) -> String {
        if self.tag(node) == "textarea" {
            self.text_content(node)
        } else {
            self.attribute(node, "value").unwrap_or_default().into()
        }
    }

    fn edited(&self, node: Node) -> bool {
        if self.is_select(node) {
            return self.select_options(node).into_iter().any(|option| {
                self.option_selected(option) != self.attribute(option, "selected").is_some()
            });
        }
        if matches!(self.attribute(node, "type"), Some("checkbox" | "radio")) {
            return self.checked(node) != self.attribute(node, "checked").is_some();
        }
        let value = self.nodes[&node].form_value.as_ref();
        value.is_some_and(|value| *value != self.default_value(node))
    }

    fn match_children(
        &self,
        incoming: &[Node],
        parent: Node,
        path: &str,
        matches: &mut Matches,
    ) -> Matched {
        let text = |node: &Node| match &self.nodes[node].kind {
            NodeKind::Text(text) => Some(text.clone()),
            _ => None,
        };
        let server = self.children(parent);
        let (mut next, mut previous) = (0, 0);
        while next < incoming.len() {
            let location = format!("{path}[{next}]");
            if text(&incoming[next]).is_none() {
                let Some(&node) = server.get(previous) else {
                    return fail(&location, "server child is missing");
                };
                self.match_node(incoming[next], node, &location, matches)?;
                next += 1;
                previous += 1;
                continue;
            }
            let next_texts: Vec<_> = incoming[next..].iter().map_while(text).collect();
            let old_texts: Vec<_> = server[previous..].iter().map_while(text).collect();
            let nodes = &incoming[next..next + next_texts.len()];
            let old_nodes = &server[previous..previous + old_texts.len()];
            next += next_texts.len();
            previous += old_texts.len();
            if next_texts.concat() != old_texts.concat() {
                fail(&location, "text differs")?;
            }
            if next_texts == old_texts {
                for (&from, &to) in nodes.iter().zip(old_nodes) {
                    self.pair(from, to, &location, matches)?;
                }
                continue;
            }
            if old_nodes.len() > 1 {
                fail(&location, "ambiguous text boundaries")?;
            }
            // The parser merged adjacent text: keep its node and add the rest.
            let kept = old_nodes.first().copied();
            if let Some(to) = kept {
                self.pair(nodes[0], to, &location, matches)?;
            }
            matches.edits.push(TextEdit {
                parent,
                before: server.get(previous).copied(),
                kept,
                texts: nodes.iter().copied().zip(next_texts).collect(),
            });
        }
        if previous < server.len() {
            fail(path, "unexpected server children")?;
        }
        Ok(())
    }

    fn adopt_node(&mut self, from: Node, to: Node) {
        let source = self.nodes.get_mut(&from).unwrap();
        let traces = source.traces.take();
        let on_render = std::mem::take(&mut source.on_render);
        let on_cleanup = std::mem::take(&mut source.on_cleanup);
        let mount = source.mount.take();
        let tree_change = std::mem::take(&mut source.tree_change);
        let attribute_change = std::mem::take(&mut source.attribute_change);
        let native_events = std::mem::take(&mut source.native_events);
        let two_way = std::mem::take(&mut source.two_way);
        let class = source.keyed_class.take();
        let bound = std::mem::take(&mut source.bound);
        let events =
            if self.has_tracked_listeners || !native_events.is_empty() || !two_way.is_empty() {
                let (events, kept) =
                    std::mem::take(&mut source.events)
                        .into_iter()
                        .partition(|event| {
                            event.tracked
                                || event.property
                                    && native_events
                                        .iter()
                                        .any(|name| name.strip_prefix("on") == Some(&event.name))
                                || two_way
                                    .iter()
                                    .any(|binding| binding.listener == event.listener.handler)
                        });
                source.events = kept;
                events
            } else {
                Vec::new()
            };

        for trace in traces.iter().flatten() {
            let mut change = trace.borrow_mut();
            change.node = to;
            for group in &self.proxies[&change.owner].traces {
                if let Some(entry) = group.entry(&change.key) {
                    entry.move_node(from, to);
                }
            }
        }
        for binding in &two_way {
            binding.node.set(to);
        }
        if let Some(binding) = &class {
            self.detach_keyed_class(binding, from);
            self.attach_keyed_class(binding, to);
        }
        for &proxy in &bound {
            self.unbind(from, proxy);
            self.bind(to, proxy);
        }
        let target = self.nodes.get_mut(&to).unwrap();
        target.traces = traces;
        target.on_render = on_render;
        target.on_cleanup = on_cleanup;
        target.mount = mount;
        target.tree_change = tree_change;
        target.attribute_change = attribute_change;
        target.native_events = native_events;
        target.two_way = two_way;
        target.keyed_class = class;
        target.events.extend::<Vec<_>>(events);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(hydro: &mut Hydro, markup: &str) -> Node {
        let host = hydro.element("div");
        let site = hydro.template(&[markup]);
        let content = hydro.html(site, &[]);
        hydro.append(host, content);
        hydro.render(host, None);
        host
    }

    #[test]
    fn server_disposal_releases_the_island_reserved_during_setup() {
        let mut hydro = Hydro::new(true);
        hydro.set_global_schedule(false);
        let host = hydro.element("div");
        let server = hydro.element("p");
        hydro.append(host, server);
        let first = hydro.element("p");
        let second = hydro.element("p");
        let setup = hydro.handler("activate", [Root::Node(host)], move |hydro, _| {
            assert!(hydro.nodes[&host].island.is_some());
        });
        hydro.on_render(first, setup);
        let old = hydro.hydrate(first, host).unwrap();
        hydro.dispose_server_renders();
        assert!(hydro.children(host).is_empty());
        let server = hydro.element("p");
        hydro.append(host, server);
        let current = hydro.hydrate(second, host).unwrap();
        hydro.unmount(old);
        assert_eq!(hydro.children(host), &[server]);
        hydro.unmount(current);
        assert!(hydro.children(host).is_empty());
    }

    #[test]
    fn dispose_follows_root_replacements_during_and_after_activation() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let host = server(&mut hydro, "start");
        let slot = hydro.reactive("start");
        let candidate = hydro.h_fragment(&[(&slot).into()]);
        let first = hydro.element("b");
        let replace = hydro.handler("replace", [Root::Node(first)], {
            let slot = slot.clone();
            move |hydro, _| hydro.set(&slot, first)
        });
        hydro.on_render(candidate, replace);
        let dispose = hydro.hydrate(candidate, host).unwrap();
        assert_eq!(hydro.children(host), &[first]);
        let next = hydro.h_fragment(&["one".into(), "two".into()]);
        hydro.set(&slot, next);
        assert_eq!(hydro.text_content(host), "onetwo");
        hydro.unmount(dispose);
        assert!(hydro.children(host).is_empty());
    }

    #[test]
    fn hydration_moves_bindings_to_server_nodes_and_frees_the_candidate() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let host = server(
            &mut hydro,
            "<section><input value=\"server\"><p>server</p></section>",
        );
        let label = hydro.reactive("server");
        let payload = hydro.object([("resource", true.into())]);
        let clicks = Rc::new(Cell::new(0));
        let click = hydro.handler("click", [Root::Proxy(payload)], {
            let clicks = clicks.clone();
            move |_, _| clicks.set(clicks.get() + 1)
        });
        let site = hydro.template(&[
            "<section><input two-way=",
            "><p onclick=",
            ">",
            "</p></section>",
        ]);
        let candidate = hydro.html(site, &[(&label).into(), click.into(), (&label).into()]);
        let section = hydro.children(host)[0];
        let [input, paragraph] = hydro.children(section)[..] else {
            panic!("expected two server children");
        };

        let dispose = hydro.hydrate(candidate, host).unwrap();
        let roots = [Root::Unmount(dispose), Root::Node(host)];
        hydro.collect(&roots);
        assert!(!hydro.is_alive(candidate));
        assert_eq!(hydro.children(section), [input, paragraph]);
        hydro.set(&label, "updated");
        assert_eq!(hydro.text_content(paragraph), "updated");
        assert_eq!(hydro.input_value(input), "updated");
        hydro.set_input_value(input, "typed");
        hydro.emit(input, "input", Value::Undefined, false);
        assert_eq!(hydro.get_value(&label), "typed".into());
        hydro.emit(paragraph, "click", Value::Undefined, false);
        assert_eq!(clicks.get(), 1);

        hydro.unmount(dispose);
        hydro.unmount(dispose);
        hydro.collect(&roots);
        assert!(hydro.children(host).is_empty());
        assert!(!hydro.is_alive(section) && !hydro.proxies.contains_key(&payload));
        assert_eq!(hydro.memory_stats().node_traces, 0);
    }

    #[test]
    fn hydration_keeps_edited_controls_and_splits_merged_text() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let host = server(&mut hydro, "<label>Hi Ada<input value=\"Ada\"></label>");
        let label = hydro.children(host)[0];
        let [text, input] = hydro.children(label)[..] else {
            panic!("expected text and an input");
        };
        hydro.set_input_value(input, "Grace");
        let name = hydro.reactive("Ada");
        let candidate = hydro.h("label", &[], &["Hi ".into(), (&name).into()]);
        let field = hydro.h("input", &[("two-way", (&name).into())], &[]);
        hydro.append(candidate, field);
        let dispose = hydro.hydrate(candidate, host).unwrap();
        assert_eq!(hydro.get_value(&name), "Grace".into());
        assert_eq!(hydro.text_content(label), "Hi Grace");
        assert_eq!(hydro.children(label).len(), 3);
        assert_eq!(hydro.children(label)[0], text);
        hydro.unmount(dispose);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(text));
    }

    #[test]
    fn a_mismatch_changes_nothing_and_the_candidate_can_be_discarded() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let host = server(&mut hydro, "<p title=\"a\">server</p>");
        let label = hydro.reactive("client");
        let candidate = hydro.h("p", &[("title", "a".into())], &[(&label).into()]);
        let mismatch = hydro.hydrate(candidate, host).unwrap_err();
        assert_eq!(mismatch.path, "<div>[0][0]");
        assert_eq!(mismatch.reason, "text differs");
        assert_eq!(hydro.text_content(host), "server");
        hydro.discard_render_candidate(candidate);
        hydro.collect(&[]);
        assert!(!hydro.is_alive(candidate));
    }

    #[test]
    fn failed_activation_releases_the_adopted_bindings() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let host = server(&mut hydro, "<p>server</p>");
        let label = hydro.reactive("server");
        let candidate = hydro.h("p", &[], &[(&label).into()]);
        let failing = hydro.handler("render", [], |_, _| resume_unwind(Box::new("failed")));
        hydro.on_render(candidate, failing);
        assert!(hydro.catch(|hydro| hydro.hydrate(candidate, host)).is_err());
        assert_eq!(hydro.memory_stats().node_traces, 0);
        assert_eq!(hydro.text_content(host), "server");
        assert!(hydro.nodes[&host].island.is_none());
    }
}
