use super::{Hydro, Node, NodeKind, Reactive, Root, Unmount};
use js_sys::{Array, Function, Object, WeakRef};
use wasm_bindgen::prelude::*;
use web_sys::{Document, Element, Node as DomNode};

mod table;

fn document() -> Document {
    web_sys::window().unwrap().document().unwrap()
}

pub(super) fn create_node(document: &Document, kind: &NodeKind) -> DomNode {
    match kind {
        NodeKind::Element(tag) => document.create_element(tag).unwrap().into(),
        NodeKind::Text(text) => document.create_text_node(text).into(),
        NodeKind::Comment(text) => document.create_comment(text).into(),
        NodeKind::Fragment => document.create_document_fragment().into(),
    }
}

impl Hydro {
    fn with_web_dom() -> Self {
        let mut hydro = Self::default();
        let document = document();
        let host: DomNode = document.create_element("div").unwrap().into();
        document.body().unwrap().append_child(&host).unwrap();
        hydro.nodes.get_mut(&hydro.body).unwrap().web_node = Some(host);
        hydro.web_document = Some(document);
        hydro.set_global_schedule(false);
        hydro
    }

    fn web_node(&self, node: Node) -> &DomNode {
        self.nodes[&node].web_node.as_ref().unwrap()
    }

    pub(super) fn select_web_node(&self, selector: &str) -> Option<Node> {
        let host: &Element = self.web_node(self.body).unchecked_ref();
        let matched = host.query_selector(selector).unwrap()?;
        self.nodes.iter().find_map(|(&id, record)| {
            record
                .web_node
                .as_ref()?
                .is_same_node(Some(matched.as_ref()))
                .then_some(id)
        })
    }
}

#[wasm_bindgen]
pub struct DomPortAudit {
    hydro: Hydro,
    signal: Reactive,
    unmounts: Vec<Unmount>,
    samples: Vec<Node>,
    probes: Array,
}

#[wasm_bindgen]
impl DomPortAudit {
    #[wasm_bindgen(constructor)]
    pub fn new(workload: &str, count: u32) -> Self {
        Self::run(workload, count, true)
    }

    pub fn for_timing(workload: &str, count: u32) -> Self {
        Self::run(workload, count, false)
    }

    pub fn connected_moves_preserve_focus() -> bool {
        let mut audit = Self::run("text", 0, false);
        let hydro = &mut audit.hydro;
        let focus = |hydro: &Hydro, input| {
            hydro
                .web_node(input)
                .unchecked_ref::<web_sys::HtmlElement>()
                .focus()
                .unwrap();
        };
        let focused = |hydro: &Hydro, input| {
            document()
                .active_element()
                .is_some_and(|active| hydro.web_node(input).is_same_node(Some(active.as_ref())))
        };

        hydro.insert_before_diffing = true;
        let previous = hydro.element("main");
        let input = hydro.element("input");
        hydro.append(previous, input);
        hydro.render(previous, None);
        focus(hydro, input);
        let next = hydro.element("article");
        let candidate = hydro.element("input");
        hydro.append(next, candidate);
        let unmount = hydro.render(next, Some(previous));
        let diff_preserved = hydro.children(next) == [input] && focused(hydro, input);
        hydro.unmount(unmount);

        let root = hydro.element("div");
        let unmount = hydro.render(root, None);
        let rows = hydro.array(["first".into(), "second".into(), "third".into()]);
        let data = hydro.reactive(rows);
        hydro.keyed_view(
            root,
            &data,
            [],
            |hydro, value| hydro.stringify(value),
            |hydro, _, _| hydro.element("input"),
        );
        let last = hydro.children(root)[2];
        focus(hydro, last);
        hydro.set_array(&data, ["third".into(), "first".into(), "second".into()]);
        let keyed_preserved = hydro.children(root)[0] == last && focused(hydro, last);
        hydro.unmount(unmount);
        diff_preserved && keyed_preserved
    }

    pub fn finished(&self, keeps_original: bool) -> bool {
        let host = self.hydro.web_node(self.hydro.body);
        let state_matches = match host.first_child() {
            None => !keeps_original,
            Some(child) => {
                keeps_original
                    && child.node_name() == "P"
                    && child.next_sibling().is_none()
                    && child.text_content().as_deref() == Some("tracked")
            }
        };
        state_matches && self.hydro.memory_stats().node_traces == usize::from(keeps_original)
    }

    pub fn probes(&self) -> Array {
        self.probes.clone()
    }

    pub fn sweep(&mut self) -> usize {
        let roots: Vec<_> = self
            .signal
            .root()
            .into_iter()
            .chain(self.unmounts.iter().copied().map(Root::Unmount))
            .collect();
        self.hydro.collect(&roots);
        self.samples
            .iter()
            .filter(|&&node| self.hydro.is_alive(node))
            .count()
    }

    pub fn unset(&mut self) {
        self.hydro.unset(&self.signal);
    }
}

impl DomPortAudit {
    fn run(workload: &str, count: u32, probe: bool) -> Self {
        let mut hydro = Hydro::with_web_dom();
        let signal = hydro.reactive("tracked");
        let mut unmounts = Vec::new();
        let mut samples = Vec::with_capacity(if probe { count as usize } else { 0 });
        let probes = Array::new();

        let original = (workload == "equal").then(|| {
            let original = bound_element(&mut hydro, &signal).0;
            hydro.render(original, None);
            original
        });
        for _ in 0..count {
            let sample = match workload {
                "detach" | "detach-unmount" => {
                    let text = hydro.bound_text(&signal);
                    let unmount = hydro.render(text, None);
                    hydro.detach(text);
                    if workload == "detach-unmount" {
                        hydro.unmount(unmount);
                        unmounts.push(unmount);
                    }
                    text
                }
                "text" => {
                    let text = hydro.bound_text(&signal);
                    hydro.render(text, None);
                    let replacement = hydro.element("p");
                    let unmount = hydro.render(replacement, Some(text));
                    if probe {
                        assert!(hydro.web_node(replacement).is_connected());
                    }
                    hydro.unmount(unmount);
                    text
                }
                "fragment" => {
                    let fragment = hydro.fragment();
                    let first = hydro.element("aside");
                    let (second, text) = bound_element(&mut hydro, &signal);
                    hydro.append(fragment, first);
                    hydro.append(fragment, second);
                    hydro.render(fragment, None);
                    if probe {
                        assert!(!hydro.web_node(fragment).has_child_nodes());
                    }
                    let replacement = hydro.element("article");
                    let unmount = hydro.render(replacement, Some(fragment));
                    if probe {
                        assert!(hydro.web_node(replacement).is_connected());
                    }
                    hydro.unmount(unmount);
                    text
                }
                "equal" => {
                    let (incoming, text) = bound_element(&mut hydro, &signal);
                    let original = original.unwrap();
                    if probe {
                        assert!(
                            hydro
                                .web_node(original)
                                .is_equal_node(Some(hydro.web_node(incoming)))
                        );
                    }
                    hydro.render(incoming, Some(original));
                    if probe {
                        assert!(hydro.web_node(original).is_connected());
                    }
                    text
                }
                "missing" => {
                    let (incoming, text) = bound_element(&mut hydro, &signal);
                    hydro.render_to(incoming, "#bench-missing-target");
                    text
                }
                _ => panic!("unknown web DOM workload"),
            };
            if probe {
                let native = hydro.web_node(sample);
                assert!(!native.is_connected());
                probes.push(WeakRef::new(native).as_ref());
                samples.push(sample);
            }
        }
        Self {
            hydro,
            signal,
            unmounts,
            samples,
            probes,
        }
    }
}

impl Drop for DomPortAudit {
    fn drop(&mut self) {
        let host = self.hydro.web_node(self.hydro.body);
        if let Some(parent) = host.parent_node() {
            parent.remove_child(host).unwrap();
        }
    }
}

fn bound_element(hydro: &mut Hydro, signal: &Reactive) -> (Node, Node) {
    let element = hydro.element("p");
    let text = hydro.bound_text(signal);
    hydro.append(element, text);
    (element, text)
}

#[wasm_bindgen]
pub struct DomHandleControl {
    nodes: Vec<DomNode>,
    probes: Array,
}

#[wasm_bindgen]
impl DomHandleControl {
    #[wasm_bindgen(constructor)]
    pub fn new(count: u32) -> Self {
        let document = document();
        let body = document.body().unwrap();
        let probes = Array::new();
        let mut nodes = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let node: DomNode = document.create_element("div").unwrap().into();
            body.append_child(&node).unwrap();
            body.remove_child(&node).unwrap();
            assert!(!node.is_connected());
            probes.push(WeakRef::new(&node).as_ref());
            nodes.push(node);
        }
        Self { nodes, probes }
    }

    pub fn probes(&self) -> Array {
        self.probes.clone()
    }

    pub fn release(&mut self) {
        self.nodes = Vec::new();
    }
}

#[wasm_bindgen]
pub struct DomListenerControl {
    callbacks: Vec<Closure<dyn FnMut()>>,
    probes: Array,
}

#[wasm_bindgen]
impl DomListenerControl {
    #[wasm_bindgen(constructor)]
    pub fn new(count: u32) -> Self {
        let probes = Array::new();
        let mut callbacks = Vec::with_capacity(count as usize);
        for _ in 0..count {
            let payload = Object::new();
            probes.push(WeakRef::new(&payload).as_ref());
            let callback = Closure::<dyn FnMut()>::new(move || {
                std::hint::black_box(&payload);
            });
            probes.push(WeakRef::new(callback.as_ref().unchecked_ref::<Function>()).as_ref());
            callbacks.push(callback);
        }
        Self { callbacks, probes }
    }

    pub fn probes(&self) -> Array {
        self.probes.clone()
    }

    pub fn callback(&self, index: usize) -> Function {
        self.callbacks[index]
            .as_ref()
            .unchecked_ref::<Function>()
            .clone()
    }

    pub fn swap_and_remove(&self, button: &DomNode) {
        let mut previous = None;
        for callback in &self.callbacks {
            let callback = callback.as_ref().unchecked_ref::<Function>();
            if let Some(previous) = previous {
                button
                    .remove_event_listener_with_callback("click", previous)
                    .unwrap();
            }
            button
                .add_event_listener_with_callback("click", callback)
                .unwrap();
            previous = Some(callback);
        }
        if let Some(previous) = previous {
            button
                .remove_event_listener_with_callback("click", previous)
                .unwrap();
        }
    }

    pub fn release(&mut self) {
        self.callbacks = Vec::new();
    }
}
