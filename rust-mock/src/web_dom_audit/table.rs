use super::{DomNode, Element, Hydro, Node, document};
use crate::{Call, Handler, NodeKind, Root, Template, Value};
use js_sys::{Array, Function, Reflect};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wasm_bindgen::prelude::*;

const ROW_TEMPLATE: &[&str] = &[
    r#"<tr>
      <td class="col-md-1">"#,
    r#"</td>
      <td class="col-md-4"><a onclick="#,
    ">",
    r#"</a></td>
      <td class="col-md-1">
        <a><span class="glyphicon glyphicon-remove" aria-hidden="true"></span></a>
      </td>
      <td class="col-md-6"></td>
    </tr>"#,
];

struct LiveRow {
    node: Node,
    link: Element,
    click: Closure<dyn FnMut()>,
}

impl Drop for LiveRow {
    fn drop(&mut self) {
        let _ = self
            .link
            .remove_event_listener_with_callback("click", self.click.as_ref().unchecked_ref());
    }
}

#[wasm_bindgen]
pub struct DirectTableAudit {
    hydro: Rc<RefCell<Hydro>>,
    template: Option<Template>,
    table: Element,
    body: Element,
    append: Function,
    selected: Rc<Cell<Option<Node>>>,
    rows: Vec<LiveRow>,
    retired: Vec<LiveRow>,
}

#[wasm_bindgen]
impl DirectTableAudit {
    #[wasm_bindgen(constructor)]
    pub fn new(implementation: &str) -> Self {
        let document = document();
        let table = document.create_element("table").unwrap();
        let body = document.create_element("tbody").unwrap();
        table.append_child(&body).unwrap();
        document.body().unwrap().append_child(&table).unwrap();
        let append = Reflect::get(body.as_ref(), &"append".into())
            .unwrap()
            .unchecked_into();
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        hydro.web_document = Some(document);
        let template = match implementation {
            "html" => {
                let site = hydro.template(ROW_TEMPLATE);
                let click = hydro.handler("warm table template", [], |_, _| {});
                hydro.html(site, &[1.into(), click.into(), "warmup".into()]);
                hydro.collect(&[Root::Template(site)]);
                Some(site)
            }
            "h" => None,
            _ => panic!("unknown direct table implementation"),
        };
        Self {
            hydro: Rc::new(RefCell::new(hydro)),
            template,
            table,
            body,
            append,
            selected: Rc::default(),
            rows: Vec::new(),
            retired: Vec::new(),
        }
    }

    pub fn tbody(&self) -> Element {
        self.body.clone()
    }

    pub fn run(&mut self, rows: Array) {
        self.clear();
        self.add(rows);
    }

    pub fn add(&mut self, rows: Array) {
        let mut hydro = self.hydro.borrow_mut();
        let appended = Array::new();
        let first = self.rows.len();
        let id_key = JsValue::from_str("id");
        let label_key = JsValue::from_str("label");
        for data in rows.iter() {
            let id = Reflect::get(&data, &id_key).unwrap().as_f64().unwrap() as i32;
            let label = Reflect::get(&data, &label_key)
                .unwrap()
                .as_string()
                .unwrap();
            let selected = self.selected.clone();
            let on_click = hydro.handler("select table row", [], move |hydro, call| {
                if let Call::Event { current, .. } = call {
                    let cell = hydro.parent(current).unwrap();
                    let row = hydro.parent(cell).unwrap();
                    if let Some(previous) = selected.replace(Some(row)) {
                        row_element(hydro, previous).set_class_name("");
                    }
                    row_element(hydro, row).set_class_name("danger");
                }
            });
            let node = if let Some(template) = self.template {
                hydro.html(template, &[id.into(), on_click.into(), label.into()])
            } else {
                h_row(&mut hydro, id, label, on_click)
            };
            sync_row(&hydro, node, self.template.is_some());
            let label_cell = element_children(&hydro, node).nth(1).unwrap();
            let anchor = element_children(&hydro, label_cell).next().unwrap();
            let link = row_element(&hydro, anchor).clone();
            let dispatcher = self.hydro.clone();
            let click = Closure::<dyn FnMut()>::new(move || {
                dispatcher
                    .borrow_mut()
                    .emit(anchor, "click", Value::Undefined, false);
            });
            link.add_event_listener_with_callback("click", click.as_ref().unchecked_ref())
                .unwrap();
            appended.push(hydro.web_node(node).as_ref());
            self.rows.push(LiveRow { node, link, click });
        }
        self.append.apply(self.body.as_ref(), &appended).unwrap();
        for row in &self.rows[first..] {
            hydro.record_detach(row.node);
        }
    }

    pub fn update_every_10th(&mut self) {
        let hydro = self.hydro.borrow();
        for row in self.rows.iter().step_by(10) {
            let link = row_element(&hydro, row.node)
                .query_selector("a")
                .unwrap()
                .unwrap();
            let label = link.text_content().unwrap();
            link.set_text_content(Some(&format!("{label} !!!")));
        }
    }

    pub fn swap(&mut self, left: usize, right: usize) {
        let hydro = self.hydro.borrow();
        let first = hydro.web_node(self.rows[left].node);
        let second = hydro.web_node(self.rows[right].node);
        let marker: DomNode = hydro
            .web_document
            .as_ref()
            .unwrap()
            .create_text_node("")
            .into();
        self.body.insert_before(&marker, Some(first)).unwrap();
        self.body.insert_before(first, Some(second)).unwrap();
        self.body.replace_child(second, &marker).unwrap();
        self.rows.swap(left, right);
    }

    pub fn remove_at(&mut self, index: usize) {
        let row = self.rows.remove(index);
        self.body
            .remove_child(self.hydro.borrow().web_node(row.node))
            .unwrap();
        self.retired.push(row);
    }

    pub fn clear(&mut self) {
        self.body.set_text_content(Some(""));
        self.selected.set(None);
        self.retired.append(&mut self.rows);
    }

    pub fn sweep(&mut self) {
        self.retired.clear();
        let roots: Vec<_> = self
            .rows
            .iter()
            .map(|row| Root::Node(row.node))
            .chain(self.selected.get().map(Root::Node))
            .chain(self.template.map(Root::Template))
            .collect();
        self.hydro.borrow_mut().collect(&roots);
    }
}

impl Drop for DirectTableAudit {
    fn drop(&mut self) {
        self.table.remove();
    }
}

fn row_element(hydro: &Hydro, node: Node) -> &Element {
    hydro.web_node(node).unchecked_ref()
}

fn sync_row(hydro: &Hydro, node: Node, compiled: bool) {
    let record = &hydro.nodes[&node];
    match &record.kind {
        NodeKind::Element(_) => {
            let element = row_element(hydro, node);
            for (name, value) in &record.attrs {
                element.set_attribute(name, value).unwrap();
            }
            for &child in &record.children {
                sync_row(hydro, child, compiled);
            }
        }
        NodeKind::Text(text) if compiled && !text.trim().is_empty() => {
            hydro.web_node(node).set_node_value(Some(text));
        }
        _ => {}
    }
}

fn element_children(hydro: &Hydro, node: Node) -> impl Iterator<Item = Node> + '_ {
    hydro
        .children(node)
        .iter()
        .copied()
        .filter(|child| matches!(hydro.nodes[child].kind, NodeKind::Element(_)))
}

fn h_row(hydro: &mut Hydro, id: i32, label: String, on_click: Handler) -> Node {
    let id_cell = hydro.h(
        "td",
        &[("class", "col-md-1".into())],
        &[id.to_string().into()],
    );
    let anchor = hydro.h("a", &[("onclick", on_click.into())], &[label.into()]);
    let label_cell = hydro.h("td", &[("class", "col-md-4".into())], &[anchor.into()]);
    let icon = hydro.h(
        "span",
        &[
            ("class", "glyphicon glyphicon-remove".into()),
            ("aria-hidden", "true".into()),
        ],
        &[],
    );
    let button = hydro.h("a", &[], &[icon.into()]);
    let remove = hydro.h("td", &[("class", "col-md-1".into())], &[button.into()]);
    let padding = hydro.h("td", &[("class", "col-md-6".into())], &[]);
    hydro.h(
        "tr",
        &[],
        &[
            id_cell.into(),
            label_cell.into(),
            remove.into(),
            padding.into(),
        ],
    )
}
