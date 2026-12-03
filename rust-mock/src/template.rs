use super::{dom::boolean_attribute, reactive::Trace, *};
use html5ever::{
    QualName, TokenizerResult, ns, parse_fragment,
    tendril::TendrilSink,
    tokenizer::{TagToken, Token, TokenSink, TokenSinkResult, Tokenizer, TokenizerOpts},
    tree_builder::TreeSink,
};
use markup5ever_rcdom::{Handle, NodeData, RcDom};
use std::{borrow::Cow, ops::Range};

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Template(usize);

#[derive(Clone, Debug)]
pub enum Slot {
    Value(Value),
    Reactive(Reactive),
    Children(Vec<Slot>),
    Attributes(Vec<(String, Slot)>),
}

impl<T: Into<Value>> From<T> for Slot {
    fn from(value: T) -> Self {
        Self::Value(value.into())
    }
}

impl From<&Reactive> for Slot {
    fn from(signal: &Reactive) -> Self {
        Self::Reactive(signal.clone())
    }
}

#[derive(Clone)]
struct Part {
    path: Vec<usize>,
    attribute: Option<String>,
    pattern: String,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum CacheMode {
    Disabled,
    General,
    PlainValues,
}

pub(super) struct TemplateRecord {
    segments: Vec<String>,
    cache: CacheMode,
    compiled: Option<(Node, Vec<Part>)>,
}

impl TemplateRecord {
    pub(super) fn prototype(&self) -> Option<Node> {
        self.compiled.as_ref().map(|(node, _)| *node)
    }
}

#[derive(Default)]
pub struct HtmlTagOptions<'policy> {
    pub policy: Option<&'policy mut dyn FnMut(&str) -> String>,
    pub reactivity: Option<bool>,
}

#[derive(Default)]
struct Interpolations {
    nodes: Vec<Node>,
    events: HashMap<String, Listener>,
}

const DOCUMENT_TAGS: [(&str, &str); 3] = [
    ("html", "html-dummy"),
    ("head", "head-dummy"),
    ("body", "body-dummy"),
];

fn stage_document_tags(markup: &str) -> Cow<'_, str> {
    let mut rewritten = String::new();
    let mut end = 0;
    for (start, _) in markup.match_indices('<') {
        let name_start = start
            + if markup[start..].starts_with("</") {
                2
            } else {
                1
            };
        let tag = &markup[name_start..];
        for (name, placeholder) in DOCUMENT_TAGS {
            if tag.strip_prefix(name).is_some_and(|suffix| {
                suffix.starts_with(|character: char| character == '>' || character.is_whitespace())
            }) {
                rewritten.push_str(&markup[end..name_start]);
                rewritten.push_str(placeholder);
                end = name_start + name.len();
                break;
            }
        }
    }
    if end == 0 {
        Cow::Borrowed(markup)
    } else {
        rewritten.push_str(&markup[end..]);
        Cow::Owned(rewritten)
    }
}

fn open_quoted_attribute(tag: &str) -> bool {
    let Some((name, attributes)) = tag.split_once(char::is_whitespace) else {
        return false;
    };
    if !name.starts_with(|character: char| character.is_ascii_alphabetic())
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_:-".contains(&byte))
    {
        return false;
    }
    let mut quote = None;
    let mut previous = None;
    for character in attributes.chars() {
        if let Some(delimiter) = quote {
            if character == delimiter {
                quote = None;
                previous = Some(character);
            }
        } else if matches!(character, '\'' | '"') {
            if previous != Some('=') {
                return false;
            }
            quote = Some(character);
        } else if !character.is_whitespace() {
            previous = Some(character);
        }
    }
    quote.is_some()
}

struct DocumentTagTokens<Sink>(Sink);

impl<Sink: TokenSink> TokenSink for DocumentTagTokens<Sink> {
    type Handle = Sink::Handle;

    fn process_token(&self, mut token: Token, line: u64) -> TokenSinkResult<Self::Handle> {
        if let TagToken(tag) = &mut token
            && let Some((_, placeholder)) =
                DOCUMENT_TAGS.iter().find(|(name, _)| &*tag.name == *name)
        {
            tag.name = (*placeholder).into();
        }
        self.0.process_token(token, line)
    }

    fn end(&self) {
        self.0.end();
    }

    fn adjusted_current_node_present_but_not_in_html_namespace(&self) -> bool {
        self.0
            .adjusted_current_node_present_but_not_in_html_namespace()
    }
}

impl Hydro {
    pub fn template(&mut self, segments: &[&str]) -> Template {
        assert!(!segments.is_empty());
        let mut prefix = String::new();
        let mut cache = CacheMode::General;
        for (index, segment) in segments.iter().enumerate() {
            if contains_marker(segment, self.server_side)
                || index + 1 < segments.len()
                    && segment.rsplit_once('&').is_some_and(|(_, suffix)| {
                        suffix
                            .bytes()
                            .all(|byte| byte == b'#' || byte.is_ascii_alphanumeric())
                    })
            {
                cache = CacheMode::Disabled;
                break;
            }
            prefix.push_str(segment);
            if index + 1 < segments.len()
                && let Some((_, tail)) = prefix.rsplit_once('<')
                && (tail.is_empty()
                    || tail == "/"
                    || !tail.contains('>') && tail.ends_with(char::is_whitespace))
            {
                if !open_quoted_attribute(tail) {
                    cache = CacheMode::Disabled;
                    break;
                }
                cache = CacheMode::PlainValues;
            }
        }
        if cache == CacheMode::PlainValues && prefix.contains("__hydro")
            || prefix.split('<').skip(1).any(|tag| {
                let tag = tag.strip_prefix('/').unwrap_or(tag);
                DOCUMENT_TAGS.iter().any(|(name, _)| {
                    tag.strip_prefix(name).is_some_and(|tail| {
                        tail.starts_with(|character: char| {
                            character == '>' || character.is_whitespace()
                        })
                    })
                })
            })
        {
            cache = CacheMode::Disabled;
        }
        let template = Template(self.id());
        self.templates.insert(
            template,
            TemplateRecord {
                segments: segments.iter().map(|segment| (*segment).into()).collect(),
                cache,
                compiled: None,
            },
        );
        template
    }

    pub fn html(&mut self, site: Template, slots: &[Slot]) -> Node {
        let template = &self.templates[&site];
        assert_eq!(template.segments.len(), slots.len() + 1);
        if self.should_set_reactivity
            && template.cache != CacheMode::Disabled
            && slots
                .iter()
                .all(|slot| self.cacheable_slot(slot, template.cache))
            && let Some(node) = self.cached_html(site, slots)
        {
            return node;
        }
        self.build_html(site, slots, HtmlTagOptions::default())
    }

    pub fn html_with_policy(
        &mut self,
        site: Template,
        slots: &[Slot],
        mut policy: impl FnMut(&str) -> String,
    ) -> Node {
        self.html_with_options(
            site,
            slots,
            HtmlTagOptions {
                policy: Some(&mut policy),
                reactivity: None,
            },
        )
    }

    pub fn html_with_options(
        &mut self,
        site: Template,
        slots: &[Slot],
        options: HtmlTagOptions<'_>,
    ) -> Node {
        assert_eq!(self.templates[&site].segments.len(), slots.len() + 1);
        self.build_html(site, slots, options)
    }

    fn build_html(&mut self, site: Template, slots: &[Slot], options: HtmlTagOptions<'_>) -> Node {
        let segments = self.templates[&site].segments.clone();
        let mut interpolations = Interpolations::default();
        let values = slots
            .iter()
            .map(|slot| self.slot_markup(slot, &mut interpolations))
            .collect::<Vec<_>>();
        let markup = interleave(&segments, &values);
        let fragment = self.parse_html(&markup, options.policy);
        if self.view_elements {
            self.view_events.extend(interpolations.events);
            return self.html_result(fragment);
        }
        for placeholder in self.elements(fragment) {
            if let Some(index) = self
                .attribute(placeholder, "id")
                .and_then(|id| id.strip_prefix("lbInsertNodes"))
                .and_then(|index| index.parse::<usize>().ok())
                && let Some(&node) = interpolations.nodes.get(index)
            {
                self.replace_raw(node, placeholder);
            }
        }
        if options.reactivity.unwrap_or(self.should_set_reactivity) {
            self.wire_tree(fragment, &interpolations.events);
            if let &[child] = self.children(fragment)
                && matches!(self.nodes[&child].kind, NodeKind::Text(_))
            {
                self.wire_text(child);
            }
        }
        self.html_result(fragment)
    }

    fn cached_html(&mut self, site: Template, slots: &[Slot]) -> Option<Node> {
        if self.templates[&site].compiled.is_none() {
            let markers = (0..slots.len())
                .map(|index| format!("__hydro{index}__"))
                .collect::<Vec<_>>();
            let markup = interleave(&self.templates[&site].segments, &markers);
            let prototype = self.parse_html(&markup, None);
            let mut parts = Vec::new();
            self.compile(prototype, &mut Vec::new(), &mut parts);
            if self.templates[&site].cache == CacheMode::PlainValues {
                let mut found = vec![false; slots.len()];
                for part in &parts {
                    let mut rest = part.pattern.as_str();
                    while let Some((range, index)) = compiled_marker(rest) {
                        if let Some(found) = found.get_mut(index) {
                            *found = true;
                        }
                        rest = &rest[range.end..];
                    }
                }
                if found.contains(&false) {
                    self.templates.get_mut(&site).unwrap().cache = CacheMode::Disabled;
                    return None;
                }
            }
            self.templates.get_mut(&site).unwrap().compiled = Some((prototype, parts));
        }
        let (prototype, parts) = self.templates[&site].compiled.clone().unwrap();
        let fragment = self.clone_dom(prototype);
        let targets = parts
            .iter()
            .map(|part| {
                part.path
                    .iter()
                    .fold(fragment, |node, &index| self.children(node)[index])
            })
            .collect::<Vec<_>>();
        let mut values = Interpolations::default();
        let mut select_bindings = Vec::new();
        for (part, node) in parts.iter().zip(targets) {
            if let Some(attribute) = &part.attribute
                && attribute.starts_with("on")
                && let Some((range, index)) = compiled_marker(&part.pattern)
                && compiled_marker(&part.pattern[range.end..]).is_none()
                && let Some(Slot::Value(value)) = slots.get(index)
                && value.listener().is_some()
            {
                self.apply_attribute(node, attribute, value, &Value::Undefined);
                continue;
            }
            let mut value = String::new();
            let mut rest = part.pattern.as_str();
            while let Some((range, index)) = compiled_marker(rest) {
                value.push_str(&rest[..range.start]);
                if let Some(slot) = slots.get(index) {
                    match slot {
                        Slot::Value(value_slot) => value.push_str(&self.stringify(value_slot)),
                        _ => value.push_str(&self.slot_markup(slot, &mut values)),
                    }
                } else {
                    value.push_str(&rest[range.clone()]);
                }
                rest = &rest[range.end..];
            }
            value.push_str(rest);
            if let Some(attribute) = &part.attribute {
                if !self.wire_or_defer_attribute(node, attribute, &value, &mut select_bindings) {
                    self.apply_attribute(node, attribute, &value.into(), &Value::Undefined);
                }
            } else {
                self.nodes.get_mut(&node).unwrap().kind = NodeKind::Text(value);
                self.wire_text(node);
            }
        }
        self.wire_select_bindings(select_bindings);
        let result = self.html_result(fragment);
        self.nodes.get_mut(&result).unwrap().prewired = true;
        Some(result)
    }

    fn compile(&self, node: Node, path: &mut Vec<usize>, parts: &mut Vec<Part>) {
        let record = &self.nodes[&node];
        if let NodeKind::Text(text) = &record.kind
            && compiled_marker(text).is_some()
        {
            parts.push(Part {
                path: path.clone(),
                attribute: None,
                pattern: text.clone(),
            });
        }
        for (name, value) in &record.attrs {
            if compiled_marker(value).is_some() {
                parts.push(Part {
                    path: path.clone(),
                    attribute: Some(name.clone()),
                    pattern: value.clone(),
                });
            }
        }
        for (index, &child) in record.children.iter().enumerate() {
            path.push(index);
            self.compile(child, path, parts);
            path.pop();
        }
    }

    fn clone_dom(&mut self, node: Node) -> Node {
        let record = &self.nodes[&node];
        let (kind, attrs, children) = (
            record.kind.clone(),
            record.attrs.clone(),
            record.children.clone(),
        );
        let clone = self.new_node(kind);
        self.nodes.get_mut(&clone).unwrap().attrs = attrs;
        for child in children {
            let child = self.clone_dom(child);
            self.append(clone, child);
        }
        clone
    }

    fn cacheable_slot(&self, slot: &Slot, cache: CacheMode) -> bool {
        match slot {
            Slot::Value(Value::String(value)) => {
                !value.contains('<')
                    && !contains_marker(value, self.server_side)
                    && (cache != CacheMode::PlainValues
                        || (!value.is_empty()
                            && !value.contains("__hydro")
                            && !value.contains(|character: char| {
                                character.is_whitespace() || "\"'&=<>`\0".contains(character)
                            })))
            }
            Slot::Value(
                Value::Number(_) | Value::Bool(_) | Value::Function(_) | Value::Event(_),
            )
            | Slot::Reactive(_) => true,
            _ => false,
        }
    }

    fn slot_markup(&mut self, slot: &Slot, pending: &mut Interpolations) -> String {
        match slot {
            Slot::Reactive(path) => self.marker(path),
            Slot::Value(Value::Node(node)) => {
                let index = pending.nodes.len();
                pending.nodes.push(*node);
                format!(r#"<template id="lbInsertNodes{index}"></template>"#)
            }
            Slot::Value(value) if let Some(listener) = value.listener() => {
                let marker = format!("hydro-event-{}", self.next_event);
                self.next_event += 1;
                pending.events.insert(marker.clone(), listener);
                marker
            }
            Slot::Value(Value::Object(proxy)) => self.proxies[proxy]
                .values
                .clone()
                .into_iter()
                .map(|(name, value)| {
                    format!(r#"{name}="{}""#, self.slot_markup(&value.into(), pending))
                })
                .collect::<Vec<_>>()
                .join(" "),
            Slot::Value(value) => self.stringify(value),
            Slot::Children(children) => children
                .iter()
                .map(|slot| self.slot_markup(slot, pending))
                .collect(),
            Slot::Attributes(attrs) => attrs
                .iter()
                .map(|(name, slot)| format!(r#"{name}="{}""#, self.slot_markup(slot, pending)))
                .collect::<Vec<_>>()
                .join(" "),
        }
    }

    fn parse_html(&mut self, markup: &str, policy: Option<&mut dyn FnMut(&str) -> String>) -> Node {
        let markup = markup.trim();
        let first = markup
            .strip_prefix('<')
            .unwrap_or_default()
            .split(|ch: char| ch.is_whitespace() || ch == '>' || ch == '/')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase();
        let context = match first.as_str() {
            "tr" => "tbody",
            "td" | "th" => "tr",
            "col" => "colgroup",
            "thead" | "tbody" | "tfoot" | "caption" | "colgroup" => "table",
            _ => "template",
        };
        let use_document_tag_tokens = policy.is_none()
            && !self.view_elements
            && ["<html", "<head", "<body"].into_iter().any(|prefix| {
                markup.match_indices(prefix).any(|(start, _)| {
                    markup[start + prefix.len()..]
                        .starts_with(|ch: char| ch == '>' || ch.is_whitespace())
                })
            });
        let restore_document_tags =
            !self.view_elements && (use_document_tag_tokens || policy.is_some());
        let transformed;
        let markup = if let Some(policy) = policy {
            transformed = policy(&stage_document_tags(markup));
            transformed.as_str()
        } else {
            markup
        };
        let parser = parse_fragment(
            RcDom::default(),
            Default::default(),
            QualName::new(None, ns!(html), context.into()),
            vec![],
            false,
        );
        let parsed = if use_document_tag_tokens {
            let builder = parser.tokenizer.sink;
            let options = TokenizerOpts {
                initial_state: Some(builder.tokenizer_state_for_context_elem(false)),
                ..Default::default()
            };
            let tokenizer = Tokenizer::new(DocumentTagTokens(builder), options);
            parser.input_buffer.push_back(markup.into());
            while !matches!(tokenizer.feed(&parser.input_buffer), TokenizerResult::Done) {}
            tokenizer.end();
            tokenizer.sink.0.sink.finish()
        } else {
            parser.one(markup)
        };
        let fragment = self.fragment();
        for root in parsed.document.children.borrow().iter() {
            for child in root.children.borrow().iter() {
                if let Some(node) = self.import_node(child, restore_document_tags) {
                    self.append(fragment, node);
                }
            }
        }
        fragment
    }

    fn import_node(&mut self, source: &Handle, restore_document_tags: bool) -> Option<Node> {
        let node = match &source.data {
            NodeData::Text { contents } => self.text(&contents.borrow()),
            NodeData::Comment { contents } => self.comment(contents),
            NodeData::Element { name, attrs, .. } => {
                let tag = name.local.as_ref();
                let tag = if restore_document_tags {
                    DOCUMENT_TAGS
                        .iter()
                        .find(|(_, placeholder)| *placeholder == tag)
                        .map_or(tag, |(name, _)| *name)
                } else {
                    tag
                };
                let node = self.element(tag);
                self.nodes.get_mut(&node).unwrap().attrs = attrs
                    .borrow()
                    .iter()
                    .map(|attr| {
                        let name = attr.name.prefix.as_ref().map_or_else(
                            || attr.name.local.to_string(),
                            |prefix| format!("{prefix}:{}", attr.name.local),
                        );
                        (name, attr.value.to_string())
                    })
                    .collect();
                node
            }
            _ => return None,
        };
        for child in source.children.borrow().iter() {
            if let Some(child) = self.import_node(child, restore_document_tags) {
                self.append(node, child);
            }
        }
        Some(node)
    }

    fn html_result(&mut self, fragment: Node) -> Node {
        match self.children(fragment) {
            [] => self.text(""),
            &[child] => {
                let id = Some(fragment.0);
                self.nodes.get_mut(&fragment).unwrap().parsed_root_id = id;
                self.nodes.get_mut(&child).unwrap().parsed_root_id = id;
                child
            }
            _ => fragment,
        }
    }

    pub fn h(&mut self, tag: &str, props: &[(&str, Slot)], children: &[Slot]) -> Node {
        let node = self.element(&tag.to_ascii_lowercase());
        self.h_node(node, props, children)
    }

    pub fn h_fragment(&mut self, children: &[Slot]) -> Node {
        let node = self.fragment();
        self.h_node(node, &[], children)
    }

    fn h_node(&mut self, node: Node, props: &[(&str, Slot)], children: &[Slot]) -> Node {
        let mut prewired = self.view_elements;
        let mut needs_scan = false;
        for (key, slot) in props {
            if self.view_elements && (*key == "bind" || matches!(slot, Slot::Reactive(_))) {
                if let Slot::Reactive(path) = slot
                    && self.wire_view_prop(node, key, path)
                {
                    continue;
                }
                prewired = false;
            } else if !self.view_elements && !needs_scan {
                needs_scan = matches!(*key, "bind" | "two-way") || self.contains_reactive(slot);
            }
            let property = self.has_element_property(node, key) && !boolean_attribute(key);
            match slot {
                Slot::Value(value) => {
                    if property {
                        self.set_dom_property(node, key, value);
                    } else if value.listener().is_some() {
                        self.apply_attribute(
                            node,
                            key,
                            &self.stringify(value).into(),
                            &Value::Undefined,
                        );
                    } else {
                        self.apply_attribute(node, key, value, &Value::Undefined);
                    }
                }
                Slot::Reactive(path) => {
                    let marker = self.marker(path);
                    if property {
                        self.set_dom_property(node, key, &marker.into());
                    } else {
                        self.set_attribute(node, key, Some(&marker));
                    }
                }
                _ => panic!("expected a value for h() property {key}"),
            }
        }
        for child in children {
            self.h_child(node, child, &mut prewired, &mut needs_scan);
        }
        if !self.view_elements {
            if needs_scan {
                self.set_reactivity(node);
            }
            prewired = true;
        }
        if prewired {
            self.nodes.get_mut(&node).unwrap().prewired = true;
        }
        node
    }

    fn h_child(&mut self, parent: Node, child: &Slot, prewired: &mut bool, needs_scan: &mut bool) {
        let node = match child {
            Slot::Value(Value::Node(node)) => {
                if self.view_elements {
                    *prewired &= self.nodes[node].prewired;
                } else if !*needs_scan {
                    *needs_scan = !self.nodes[node].prewired;
                }
                *node
            }
            Slot::Value(value) => {
                if !self.view_elements && !*needs_scan {
                    *needs_scan = self.contains_reactive(child);
                }
                self.text(&self.stringify(value))
            }
            Slot::Reactive(path) => {
                if self.view_elements {
                    let (owner, key) = self.reactive_parent(path);
                    let value = self.get_key(owner, &key);
                    if !matches!(value, Value::Node(_)) {
                        let text = self.initial_text_value(&value);
                        let node = self.text(&text);
                        self.append(parent, node);
                        self.set_trace(node, owner, &key, None, 0, text.len());
                        return;
                    }
                    *prewired = false;
                } else {
                    *needs_scan = true;
                }
                self.text(&self.marker(path))
            }
            Slot::Children(children) => {
                for child in children {
                    self.h_child(parent, child, prewired, needs_scan);
                }
                return;
            }
            Slot::Attributes(_) => panic!("attribute spread is not an h() child"),
        };
        self.append(parent, node);
    }

    fn contains_reactive(&self, slot: &Slot) -> bool {
        match slot {
            Slot::Reactive(_) => true,
            Slot::Value(Value::String(text)) => contains_marker(text, self.server_side),
            Slot::Children(children) => children.iter().any(|child| self.contains_reactive(child)),
            Slot::Attributes(attrs) => attrs.iter().any(|(_, slot)| self.contains_reactive(slot)),
            _ => false,
        }
    }

    fn wire_view_prop(&mut self, node: Node, attribute: &str, path: &Reactive) -> bool {
        if attribute != "bind"
            && (attribute == "two-way"
                || boolean_attribute(attribute)
                || self.has_element_property(node, attribute))
        {
            return false;
        }
        let (owner, key) = self.reactive_parent(path);
        let value = self.get_key(owner, &key);
        if attribute == "bind" {
            self.bind(
                node,
                if let Value::Object(proxy) = value {
                    proxy
                } else {
                    owner
                },
            );
            return true;
        }
        if !matches!(value, Value::Bool(_) | Value::Number(_) | Value::String(_)) {
            return false;
        }
        let applied = self.apply_attribute(node, attribute, &value, &Value::Undefined);
        let end = if applied {
            self.stringify(&value).len()
        } else {
            0
        };
        self.set_trace(node, owner, &key, Some(attribute), 0, end);
        true
    }

    pub fn set_reactivity(&mut self, root: Node) {
        self.set_reactivity_with_events(root, &HashMap::new());
    }

    pub(super) fn set_reactivity_with_events(
        &mut self,
        root: Node,
        events: &HashMap<String, Listener>,
    ) {
        if matches!(self.nodes[&root].kind, NodeKind::Text(_)) {
            self.wire_text(root);
        } else {
            self.wire_tree(root, events);
        }
    }

    fn wire_tree(&mut self, root: Node, events: &HashMap<String, Listener>) {
        let mut select_bindings = Vec::new();
        for node in self.elements(root) {
            for (key, value) in self.nodes[&node].attrs.clone() {
                if key.starts_with("on")
                    && let Some(listener) = events.get(&value)
                {
                    self.apply_attribute(node, &key, &Value::Event(*listener), &Value::Undefined);
                } else {
                    let value = if value.is_empty() { &key } else { &value };
                    self.wire_or_defer_attribute(node, &key, value, &mut select_bindings);
                }
            }
            for child in self.children(node).to_vec() {
                self.wire_text(child);
            }
        }
        self.wire_select_bindings(select_bindings);
    }

    fn wire_or_defer_attribute(
        &mut self,
        node: Node,
        attribute: &str,
        value: &str,
        select_bindings: &mut Vec<(Node, String)>,
    ) -> bool {
        if attribute == "two-way"
            && self.is_select(node)
            && contains_marker(value, self.server_side)
        {
            select_bindings.push((node, value.into()));
            true
        } else {
            self.wire_attribute(node, attribute, value)
        }
    }

    fn wire_select_bindings(&mut self, select_bindings: Vec<(Node, String)>) {
        for (node, value) in select_bindings {
            self.wire_attribute(node, "two-way", &value);
        }
    }

    fn marker(&self, path: &Reactive) -> String {
        let path = path.0.join(".");
        if self.server_side {
            format!("hydro-reactive-{path}:")
        } else {
            format!("{{{{{path}}}}}")
        }
    }

    fn wire_text(&mut self, node: Node) {
        let NodeKind::Text(mut text) = self.nodes[&node].kind.clone() else {
            return;
        };
        while let Some((range, path)) = reactive_marker(&text, self.server_side) {
            let (owner, key) = self.reactive_parent(&path);
            let value = self.get_key(owner, &key);
            let start = range.start;
            let end = start + self.stringify(&value).len();
            if let Value::Node(value) = value {
                text.replace_range(range, "");
                self.nodes.get_mut(&node).unwrap().kind = NodeKind::Text(text);
                if let Some(parent) = self.parent(node) {
                    let before = self
                        .children(parent)
                        .iter()
                        .skip_while(|child| **child != node)
                        .nth(1)
                        .copied();
                    self.insert_before(parent, value, before);
                    self.notify_tree_change(parent);
                }
                self.set_trace(value, owner, &key, None, start, end);
                return;
            }
            let replacement = self.initial_text_value(&value);
            if text[range.clone()] == replacement {
                return;
            }
            text.replace_range(range, &replacement);
            self.nodes.get_mut(&node).unwrap().kind = NodeKind::Text(text.clone());
            self.set_trace(node, owner, &key, None, start, end);
        }
    }

    fn wire_attribute(&mut self, node: Node, attribute: &str, value: &str) -> bool {
        let mut text = value.to_owned();
        let mut wired = false;
        while let Some((range, path)) = reactive_marker(&text, self.server_side) {
            wired = true;
            let (owner, key) = self.reactive_parent(&path);
            let value = self.get_key(owner, &key);
            let start = range.start;
            let printed = self.stringify(&value);
            if attribute == &text[range.clone()] {
                self.nodes.get_mut(&node).unwrap().attrs.remove(attribute);
            }
            if attribute == "bind" {
                text.replace_range(range, "");
                self.nodes.get_mut(&node).unwrap().attrs.remove(attribute);
                self.bind(
                    node,
                    if let Value::Object(proxy) = value {
                        proxy
                    } else {
                        owner
                    },
                );
                continue;
            }
            if attribute == "two-way" {
                text.replace_range(range, "");
                let trace = self.set_trace(
                    node,
                    owner,
                    &key,
                    Some(attribute),
                    start,
                    start + printed.len(),
                );
                self.bind_two_way(node, trace, &value);
                self.nodes.get_mut(&node).unwrap().attrs.remove(attribute);
                continue;
            } else if let Value::Object(proxy) = value {
                text.replace_range(range, "");
                for (key, value) in self.proxies[&proxy].values.clone() {
                    let applied = self.apply_attribute(node, &key, &value, &Value::Undefined);
                    let end = start
                        + if applied {
                            self.stringify(&value).len()
                        } else {
                            0
                        };
                    self.set_trace(node, proxy, &key, Some(&key), start, end);
                }
                continue;
            } else if value.listener().is_some() {
                text.replace_range(range, "");
                self.apply_attribute(node, attribute, &value, &Value::Undefined);
            } else {
                if text[range.clone()] == printed {
                    return wired;
                }
                text.replace_range(range, &printed);
                let rendered = if text == printed {
                    value
                } else {
                    text.clone().into()
                };
                self.apply_attribute(node, attribute, &rendered, &Value::Undefined);
            }
            self.set_trace(
                node,
                owner,
                &key,
                Some(attribute),
                start,
                start + printed.len(),
            );
        }
        wired
    }

    fn bind_two_way(&mut self, node: Node, trace: Trace, value: &Value) {
        let NodeKind::Element(tag) = &self.nodes[&node].kind else {
            return;
        };
        if !matches!(tag.as_str(), "select" | "input" | "textarea") {
            return;
        }
        let kind = self.attribute(node, "type");
        let checked = tag == "input" && kind == Some("checkbox");
        let event =
            if tag == "textarea" || tag == "input" && !matches!(kind, Some("checkbox" | "radio")) {
                "input"
            } else {
                "change"
            };
        self.write_two_way(node, value, true);
        let listener = self.handler("two-way listener", [Root::Node(node)], {
            let trace = trace.clone();
            move |hydro, call| {
                if let Call::Event { .. } = call {
                    let (owner, key) = {
                        let trace = trace.borrow();
                        (trace.owner, trace.key.clone())
                    };
                    if hydro.is_multiple_select(node) {
                        let values: Vec<_> = hydro.selected_option_values(node).collect();
                        hydro.set_array_key(owner, &key, values);
                    } else {
                        let value: Value = if checked {
                            hydro.checked(node).into()
                        } else if hydro.is_select(node) {
                            hydro
                                .selected_option_values(node)
                                .next()
                                .unwrap_or_else(|| "".into())
                        } else {
                            hydro.input_value(node).into()
                        };
                        hydro.set_key(owner, &key, value);
                    }
                }
            }
        });
        self.handlers.get_mut(&listener).unwrap().trace_capture = Some(trace);
        self.listen_direct(node, event, listener);
        let cleanup = self.handler(
            "remove two-way listener",
            [Root::Node(node), Root::Handler(listener)],
            move |hydro, _| hydro.unlisten_direct(node, event, listener),
        );
        self.on_cleanup(node, cleanup);
    }
}

fn interleave(segments: &[String], values: &[String]) -> String {
    let mut result = segments[0].clone();
    for (value, segment) in values.iter().zip(&segments[1..]) {
        result.push_str(value);
        result.push_str(segment);
    }
    result
}

fn contains_marker(value: &str, server: bool) -> bool {
    value.contains("{{") || server && value.contains("hydro-reactive-")
}

fn compiled_marker(value: &str) -> Option<(Range<usize>, usize)> {
    value.match_indices("__hydro").find_map(|(start, prefix)| {
        let tail = &value[start + prefix.len()..];
        let end = tail.find("__")?;
        let index = tail[..end].parse().ok()?;
        Some((start..start + prefix.len() + end + 2, index))
    })
}

fn reactive_marker(value: &str, server: bool) -> Option<(Range<usize>, Reactive)> {
    let curly = value.find("{{").and_then(|start| {
        let end = start + 2 + value[start + 2..].find("}}")?;
        Some((start..end + 2, &value[start + 2..end]))
    });
    let prefixed = server
        .then(|| {
            value
                .match_indices("hydro-reactive-")
                .find_map(|(start, prefix)| {
                    let first = start + prefix.len();
                    let end = first + value[first..].find(':')?;
                    let key = &value[first..end];
                    (!key.is_empty()
                        && key
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte)))
                    .then_some((start..end + 1, key))
                })
        })
        .flatten();
    let (range, chain) = curly
        .into_iter()
        .chain(prefixed)
        .min_by_key(|(range, _)| range.start)?;
    Some((
        range,
        Reactive::path(
            chain
                .trim()
                .replace('\n', "")
                .split(['.', '[', ']'])
                .filter(|key| !key.is_empty()),
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uncached_templates_restore_nested_document_tags_before_inserting_nodes() {
        let mut hydro = Hydro::default();
        let inserted = hydro.text("inserted");
        let site = hydro.template(&[
            "<section><div><body data-restored=\"yes\">",
            "</body></div></section>",
        ]);
        let root = hydro.html(site, &[inserted.into()]);
        let wrapper = hydro.children(root)[0];
        let body = hydro.children(wrapper)[0];
        assert_eq!(hydro.nodes[&body].kind, NodeKind::Element("body".into()));
        assert_eq!(hydro.attribute(body, "data-restored"), Some("yes"));
        assert_eq!(hydro.children(body), &[inserted]);
    }

    #[test]
    fn cached_and_uncached_templates_preserve_table_nodes_and_reactive_text() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let first = hydro.reactive("a");
        let second = hydro.reactive("b");
        let site = hydro.template(&["<tr><td>", " / ", "</td></tr>"]);
        let row = hydro.html(site, &[(&first).into(), (&second).into()]);
        let unmount = hydro.render(row, None);
        hydro.set(&first, "longer");
        hydro.set(&second, "updated");
        assert_eq!(hydro.text_content(row), "longer / updated");
        assert_eq!(hydro.select("tr"), Some(row));
        assert!(hydro.templates[&site].prototype().is_some());
        hydro.unmount(unmount);

        let child = hydro.h("td", &[], &[(&second).into()]);
        let uncached = hydro.template(&["<tr>", "</tr>"]);
        let row = hydro.html(uncached, &[child.into()]);
        assert_eq!(hydro.children(row), &[child]);
        assert_eq!(hydro.text_content(row), "updated");
        assert!(hydro.templates[&uncached].prototype().is_none());
    }

    #[test]
    fn cached_templates_resolve_later_parts_before_inserting_a_reactive_node() {
        let mut hydro = Hydro::default();
        let inserted = hydro.element("i");
        let slot = hydro.reactive(inserted);
        let site = hydro.template(&["<div>", "<b class=\"", "\"></b></div>"]);
        let slots = [(&slot).into(), "target".into()];
        hydro.html(site, &slots);

        let root = hydro.html(site, &slots);
        let bold = *hydro.children(root).last().unwrap();
        assert_eq!(hydro.attribute(bold, "class"), Some("target"));
        assert_eq!(hydro.attribute(inserted, "class"), None);
        assert_eq!(hydro.parent(inserted), Some(root));
    }

    #[test]
    fn quoted_attribute_slots_cache_plain_values_but_keep_native_parsing() {
        let mut hydro = Hydro::default();
        let site = hydro.template(&["<p class=\"base ", " ", "\"></p>"]);
        let unsafe_slots = ["&amp;".into(), "two words".into()];
        let parsed = hydro.html(site, &unsafe_slots);
        assert_eq!(hydro.attribute(parsed, "class"), Some("base & two words"));
        assert!(hydro.templates[&site].prototype().is_none());

        let cached = hydro.html(site, &["selected".into(), "active".into()]);
        let prototype = hydro.templates[&site].prototype().unwrap();
        assert_eq!(
            hydro.attribute(cached, "class"),
            Some("base selected active")
        );
        let parsed = hydro.html(site, &unsafe_slots);
        assert_eq!(hydro.attribute(parsed, "class"), Some("base & two words"));
        hydro.collect(&[Root::Template(site)]);
        assert!(hydro.is_alive(prototype));
        assert!(!hydro.is_alive(cached) && !hydro.is_alive(parsed));
    }

    #[test]
    fn character_references_split_by_slots_use_the_parser() {
        let mut hydro = Hydro::default();
        let named = hydro.template(&["<p class=\"&", "; ", "\"></p>"]);
        for (reference, expected) in [("amp", "& tail"), ("lt", "< tail")] {
            let node = hydro.html(named, &[reference.into(), "tail".into()]);
            assert_eq!(hydro.attribute(node, "class"), Some(expected));
        }
        let numeric = hydro.template(&["<p class=\"&#x", "; ", "\"></p>"]);
        let node = hydro.html(numeric, &["41".into(), "tail".into()]);
        assert_eq!(hydro.attribute(node, "class"), Some("A tail"));
        assert!(hydro.templates[&named].prototype().is_none());
        assert!(hydro.templates[&numeric].prototype().is_none());
    }

    #[test]
    fn html_tag_options_scope_reactivity_without_skipping_policy() {
        let mut hydro = Hydro::default();
        let signal = hydro.reactive("bound");
        let slots = [(&signal).into()];
        let marker = hydro.marker(&signal);
        let row = hydro.template(&["<tr data-policy=\"unreviewed\"><td>", "</td></tr>"]);
        let paragraph = hydro.template(&["<p>", "</p>"]);
        let mut policy = |markup: &str| markup.replace("unreviewed", "reviewed");
        let raw = hydro.html_with_options(
            row,
            &slots,
            HtmlTagOptions {
                policy: Some(&mut policy),
                reactivity: Some(false),
            },
        );
        assert_eq!(hydro.nodes[&raw].kind, NodeKind::Element("tr".into()));
        assert_eq!(hydro.attribute(raw, "data-policy"), Some("reviewed"));
        assert_eq!(hydro.text_content(raw), marker);
        assert_eq!(hydro.memory_stats().node_traces, 0);
        let normal = hydro.html(paragraph, &slots);
        assert_eq!(hydro.text_content(normal), "bound");

        hydro.should_set_reactivity = false;
        let wired = hydro.html_with_options(
            paragraph,
            &slots,
            HtmlTagOptions {
                reactivity: Some(true),
                ..HtmlTagOptions::default()
            },
        );
        let default_raw = hydro.html(paragraph, &slots);
        assert_eq!(hydro.text_content(wired), "bound");
        assert_eq!(hydro.text_content(default_raw), marker);
        assert_eq!(hydro.memory_stats().node_traces, 2);
    }

    #[test]
    fn html_policy_receives_each_assembled_fragment_without_reusing_the_cache() {
        let mut hydro = Hydro::default();
        let paragraph = hydro.template(&[" <p>", "</p> "]);
        let row = hydro.template(&["<tr><td>", "</td></tr>"]);
        let document_tag = hydro.template(&["<div><body>", "</body></div>"]);
        let plain = hydro.html(paragraph, &["unreviewed".into()]);
        let prototype = hydro.templates[&paragraph].prototype().unwrap();
        let mut inputs = Vec::new();
        for (site, label) in [
            (paragraph, "one"),
            (paragraph, "two"),
            (row, "three"),
            (document_tag, "four"),
        ] {
            let node =
                hydro.html_with_policy(site, &[format!("unreviewed {label}").into()], |markup| {
                    inputs.push(markup.to_owned());
                    markup.replace("unreviewed", "reviewed")
                });
            assert_eq!(hydro.text_content(node), format!("reviewed {label}"));
            if site == row {
                assert_eq!(hydro.nodes[&node].kind, NodeKind::Element("tr".into()));
            } else if site == document_tag {
                assert_eq!(
                    hydro.nodes[&hydro.children(node)[0]].kind,
                    NodeKind::Element("body".into())
                );
            }
        }
        assert_eq!(
            inputs,
            [
                "<p>unreviewed one</p>",
                "<p>unreviewed two</p>",
                "<tr><td>unreviewed three</td></tr>",
                "<div><body-dummy>unreviewed four</body-dummy></div>",
            ]
        );
        assert_eq!(hydro.text_content(plain), "unreviewed");
        assert_eq!(hydro.templates[&paragraph].prototype(), Some(prototype));
        assert!(hydro.templates[&row].prototype().is_none());
    }

    #[test]
    fn quoted_attribute_templates_require_every_slot_to_compile() {
        let mut hydro = Hydro::default();
        let site = hydro.template(&["<p class=\"base ", "\"></p><!--", "-->"]);
        let fragment = hydro.html(site, &["active".into(), "comment".into()]);
        assert_eq!(
            hydro.attribute(hydro.children(fragment)[0], "class"),
            Some("base active")
        );
        assert!(hydro.templates[&site].prototype().is_none());
    }

    #[test]
    fn template_cache_uses_the_site_as_a_weak_key() {
        let mut hydro = Hydro::default();
        let site = hydro.template(&["<p>", "</p>"]);
        let first = hydro.html(site, &["first".into()]);
        let second = hydro.html(site, &["second".into()]);
        let prototype = hydro.templates[&site].prototype().unwrap();
        assert_ne!(first, second);
        assert_eq!(hydro.text_content(first), "first");
        hydro.collect(&[Root::Template(site)]);
        assert!(hydro.is_alive(prototype));
        assert!(!hydro.is_alive(first));
        hydro.collect(&[]);
        assert!(!hydro.is_alive(prototype));
    }

    #[test]
    fn two_way_input_and_boolean_attributes_use_typed_values() {
        let mut hydro = Hydro::default();
        hydro.set_global_schedule(false);
        let checked = hydro.reactive(false);
        let input = hydro.h(
            "input",
            &[
                ("type", "checkbox".into()),
                ("two-way", (&checked).into()),
                ("disabled", (&checked).into()),
            ],
            &[],
        );
        let unmount = hydro.render(input, None);
        assert_eq!(hydro.attribute(input, "disabled"), None);
        hydro.set_checked(input, true);
        hydro.emit(input, "change", Value::Undefined, true);
        assert_eq!(hydro.get_value(&checked), Value::Bool(true));
        assert_eq!(hydro.attribute(input, "disabled"), Some(""));
        hydro.unmount(unmount);
        hydro.set_checked(input, false);
        hydro.emit(input, "change", Value::Undefined, true);
        assert_eq!(hydro.get_value(&checked), Value::Bool(true));
    }

    #[test]
    fn two_way_selects_wire_options_before_initial_selection_and_read_back_values() {
        for cached in [true, false] {
            let mut hydro = Hydro::default();
            hydro.set_global_schedule(false);
            let values = hydro.array(["two".into(), "three".into()]);
            let selected = hydro.reactive(values);
            let option_value = hydro.reactive("two");
            let site = hydro.template(&[
                "<select multiple two-way=",
                "><option value=\"one\">One</option><option value=",
                ">Two</option><option>",
                "</option></select>",
            ]);
            if !cached {
                hydro.templates.get_mut(&site).unwrap().cache = CacheMode::Disabled;
            }
            let select = hydro.html(
                site,
                &[(&selected).into(), (&option_value).into(), "three".into()],
            );
            assert_eq!(hydro.templates[&site].prototype().is_some(), cached);
            let options = hydro.children(select).to_vec();
            let option_flags = |hydro: &Hydro| {
                options
                    .iter()
                    .map(|&option| hydro.option_selected(option))
                    .collect::<Vec<_>>()
            };
            assert_eq!(option_flags(&hydro), [false, true, true]);
            let unmount = hydro.render(select, None);
            hydro.set_array(&selected, ["one".into()]);
            assert_eq!(option_flags(&hydro), [true, false, false]);
            hydro.set_option_selected(options[1], true);
            hydro.emit(select, "change", Value::Undefined, false);
            let Value::Object(selection) = hydro.get_value(&selected) else {
                unreachable!()
            };
            assert_eq!(
                hydro.array_values(selection).unwrap(),
                ["one".into(), "two".into()]
            );
            hydro.unmount(unmount);
            hydro.collect(&[Root::Template(site)]);
            assert!(!hydro.is_alive(select));
        }
    }
}
