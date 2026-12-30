//! Behavior added or fixed between 2.0.0 and 2.4.1.

use hydro_mock::{Call, HtmlTagOptions, Hydro, Root, Slot, Value};
use std::cell::{Cell, RefCell};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::rc::Rc;

fn sync() -> Hydro {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    hydro
}

#[test]
fn aliases_keep_separate_sources_and_nested_bindings() {
    let mut hydro = sync();
    let child = hydro.object([("name", "a".into())]);
    let user = hydro.object([("child", child.into())]);
    let primary = hydro.reactive(user);
    let alias = hydro.reactive(user);
    let [first, second] = [&primary, &alias].map(|signal| {
        let name = signal.at("child").at("name");
        let node = hydro.h("p", &[("data-name", (&name).into())], &[(&name).into()]);
        hydro.render(node, None);
        node
    });

    let next = hydro.object([("name", "b".into())]);
    hydro.set_object(&alias, [("child", next.into())]);
    assert_eq!(hydro.text_content(first), "a");
    assert_eq!(hydro.text_content(second), "b");
    hydro.unset(&alias);
    hydro.set(&primary.at("child").at("name"), "c");
    assert_eq!(hydro.text_content(first), "c");

    let label = hydro.object([("label", "x".into())]);
    let original = hydro.reactive(label);
    let copy = hydro.reactive(label);
    for signal in [&original, &copy] {
        let slot = Slot::from(&signal.at("label"));
        let node = hydro.h("p", &[("data-label", slot)], &[]);
        let bindings = hydro.get_attribute_bindings(node);
        assert_eq!(bindings[0].source.as_ref(), Some(signal));
    }
}

#[test]
fn an_object_keeps_its_observers_until_the_last_signal_is_unset() {
    let mut hydro = sync();
    let shared = hydro.object([("n", 0.into())]);
    let first = hydro.reactive(shared);
    let second = hydro.reactive(shared);
    let calls = Rc::new(Cell::new(0));
    let observer = hydro.handler("observe", [], {
        let calls = calls.clone();
        move |_, _| calls.set(calls.get() + 1)
    });
    hydro.observe(&first.at("n"), observer);
    hydro.unset(&first);
    hydro.set(&second.at("n"), 1);
    assert_eq!(calls.get(), 1);
    hydro.unset(&second);
    hydro.collect(&[]);
    assert_eq!(hydro.memory_stats().observers, 0);
}

#[test]
fn swapped_items_keep_their_position_in_a_batch() {
    let mut hydro = sync();
    let items = ["a", "b"].map(|id| Value::from(hydro.object([("id", id.into())])));
    let array = hydro.array(items);
    let data = hydro.reactive(array);
    let slots = [0, 1].map(|index| Slot::from(&data.at(index).at("id")));
    let node = hydro.h("p", &[], &slots);
    let unmount = hydro.render(node, None);
    let swap = |hydro: &mut Hydro| {
        let [left, right] = [0, 1].map(|index| hydro.get_value(&data.at(index)));
        hydro.set(&data.at(0), right);
        hydro.set(&data.at(1), left);
    };
    swap(&mut hydro);
    assert_eq!(hydro.text_content(node), "ba");
    hydro.batch(swap);
    assert_eq!(hydro.text_content(node), "ab");
    hydro.set(&data.at(0).at("id"), "first");
    assert_eq!(hydro.text_content(node), "firstb");
    hydro.unmount(unmount);
    hydro.collect(&[data.root().unwrap()]);
    assert!(!hydro.is_alive(node));
}

#[test]
fn explicit_reactivity_wires_a_row_before_its_view_mounts_it() {
    let mut hydro = sync();
    let root = hydro.element("ul");
    hydro.render(root, None);
    let label = hydro.reactive("bound");
    let clicks = Rc::new(Cell::new(0));
    let click = hydro.handler("click", [], {
        let clicks = clicks.clone();
        move |_, _| clicks.set(clicks.get() + 1)
    });
    let site = hydro.template(&["<li onclick=", ">", "</li>"]);
    let array = hydro.array([1.into()]);
    let data = hydro.reactive(array);
    let captures = [Root::Template(site), Root::Handler(click)];
    hydro.view(root, &data, captures, move |hydro, _, _| {
        let options = HtmlTagOptions {
            reactivity: Some(true),
            ..HtmlTagOptions::default()
        };
        let row = hydro.html_with_options(site, &[click.into(), (&label).into()], options);
        assert_eq!(hydro.text_content(row), "bound");
        row
    });
    let row = hydro.children(root)[0];
    hydro.emit(row, "click", Value::Undefined, false);
    assert_eq!(clicks.get(), 1);
    assert_eq!(hydro.memory_stats().node_traces, 1);
}

#[test]
fn unmount_finishes_after_a_failed_cleanup_and_frees_native_handlers() {
    let mut hydro = sync();
    let label = hydro.reactive("tracked");
    let payload = hydro.object([("resource", true.into())]);
    let click = hydro.handler("click", [Root::Proxy(payload)], |_, _| {});
    let button = hydro.h("button", &[("onclick", click.into())], &[(&label).into()]);
    let ran = Rc::new(Cell::new(false));
    let failing = hydro.handler("fail", [], |_, _| resume_unwind(Box::new("boom")));
    let later = hydro.handler("later", [], {
        let ran = ran.clone();
        move |_, _| ran.set(true)
    });
    hydro.on_cleanup(button, failing);
    hydro.on_cleanup(button, later);
    let unmount = hydro.render(button, None);
    let result = catch_unwind(AssertUnwindSafe(|| hydro.unmount(unmount)));
    assert_eq!(result.unwrap_err().downcast_ref(), Some(&"boom"));
    assert!(ran.get());
    let roots = [Root::Node(button)];
    hydro.collect(&roots);
    assert_eq!(hydro.memory_stats().node_traces, 0);
    assert!(hydro.retainer_path(Root::Proxy(payload), &roots).is_none());
}

#[test]
fn a_retained_fragment_releases_its_unmounted_children() {
    let mut hydro = sync();
    let site = hydro.template(&["<p></p><i></i>"]);
    let fragment = hydro.html(site, &[]);
    let child = hydro.children(fragment)[0];
    let unmount = hydro.render(fragment, None);
    hydro.unmount(unmount);
    hydro.collect(&[Root::Node(fragment), Root::Template(site)]);
    assert!(!hydro.is_alive(child));
}

#[test]
fn a_dom_stop_follows_its_handlers_through_hydration() {
    let mut hydro = sync();
    let host = hydro.element("div");
    let live = hydro.element("p");
    hydro.append(host, live);
    hydro.render(host, None);
    let candidate = hydro.element("p");
    let calls = Rc::new(Cell::new(0));
    let listener = hydro.handler("attribute", [], {
        let calls = calls.clone();
        move |_, _| calls.set(calls.get() + 1)
    });
    let stop = hydro.on_attribute_change(candidate, listener);
    let dispose = hydro.hydrate(candidate, host).unwrap();
    let roots = [Root::Subscription(stop), Root::Unmount(dispose)];
    hydro.collect(&roots);
    assert!(hydro.is_alive(candidate));
    hydro.set_attribute(live, "title", Some("first"));
    hydro.stop_observing(&stop);
    hydro.set_attribute(live, "title", Some("second"));
    assert_eq!(calls.get(), 1);
    hydro.collect(&roots);
    assert!(!hydro.is_alive(candidate));
    assert!(
        hydro
            .retainer_path(Root::Handler(listener), &roots)
            .is_none()
    );
}

#[test]
fn a_retained_stop_function_releases_its_callback() {
    let mut hydro = sync();
    let signal = hydro.reactive(0);
    let callback = hydro.handler("observe", [], |_, _| {});
    let stop = hydro.observe(&signal, callback);
    hydro.stop_observing(&stop);
    hydro.stop_observing(&stop);
    let roots = [Root::Subscription(stop), signal.root().unwrap()];
    hydro.collect(&roots);
    assert!(
        hydro
            .retainer_path(Root::Handler(callback), &roots)
            .is_none()
    );
}

#[test]
fn a_partly_updated_detached_node_is_still_released_by_unmount() {
    let mut hydro = sync();
    let (first, second) = (hydro.reactive("a"), hydro.reactive("b"));
    let props = [("data-x", (&first).into()), ("data-y", (&second).into())];
    let node = hydro.h("p", &props, &[]);
    let unmount = hydro.render(node, None);
    hydro.detach(node);
    hydro.set(&first, "updated");
    hydro.unmount(unmount);
    hydro.collect(&[]);
    assert!(!hydro.is_alive(node));
}

#[test]
fn nullish_slots_render_empty_and_slot_text_is_never_rescanned() {
    let mut hydro = sync();
    let site = hydro.template(&["<p>", "|", "</p>"]);
    let empty = hydro.html(site, &[Value::Null.into(), Value::Undefined.into()]);
    assert_eq!(hydro.text_content(empty), "|");
    let literal = hydro.html(site, &["__hydro1__".into(), "x".into()]);
    assert_eq!(hydro.text_content(literal), "__hydro1__|x");
}

#[test]
fn enumerated_attributes_are_written_as_text() {
    let mut hydro = sync();
    let props = [
        ("draggable", false.into()),
        ("hidden", "until-found".into()),
        ("disabled", false.into()),
    ];
    let node = hydro.h("button", &props, &[]);
    assert_eq!(hydro.attribute(node, "draggable"), Some("false"));
    assert_eq!(hydro.attribute(node, "hidden"), Some("until-found"));
    assert_eq!(hydro.attribute(node, "disabled"), None);
}

#[test]
fn compiled_templates_clone_one_prototype_and_undo_a_failed_setup() {
    let mut hydro = sync();
    let label = hydro.reactive("first");
    let selected = hydro.reactive("b");
    let markup = "<section><p></p><select><option value=\"a\"><option></select></section>";
    let template = hydro.compiled_template(markup, [], |hydro, root, values| {
        let [paragraph, select] = hydro.children(root)[..] else {
            unreachable!()
        };
        let option = hydro.children(select)[1];
        let text = hydro.text("");
        hydro.append(paragraph, text);
        hydro.bind_compiled_value(select, &values[1], Some("two-way"));
        hydro.bind_compiled_value(option, &"b".into(), Some("value"));
        hydro.bind_compiled_value(text, &values[0], None);
        hydro.bind_compiled_value(paragraph, &values[0], Some("title"));
        hydro.bind_compiled_value(paragraph, &values[2], Some("onclick"));
    });
    let click = hydro.handler("click", [], |_, _| {});
    let values = [(&label).into(), (&selected).into(), click.into()];
    let node = hydro.instantiate(template, &values);
    let unmount = hydro.render(node, None);
    let [paragraph, select] = hydro.children(node)[..] else {
        unreachable!()
    };
    assert_eq!(hydro.input_value(select), "b");
    hydro.set(&label, "second");
    assert_eq!(hydro.text_content(paragraph), "second");
    assert_eq!(hydro.attribute(paragraph, "title"), Some("second"));

    let traces = hydro.memory_stats().node_traces;
    let invalid = [(&label).into(), (&selected).into(), (&label).into()];
    let failed = catch_unwind(AssertUnwindSafe(|| hydro.instantiate(template, &invalid)));
    assert!(failed.is_err());
    assert_eq!(hydro.memory_stats().node_traces, traces);
    hydro.unmount(unmount);
    let roots = [Root::CompiledTemplate(template)];
    hydro.collect(&roots);
    assert!(!hydro.is_alive(node));
    assert!(hydro.retainer_path(Root::Handler(click), &roots).is_none());
}

#[test]
fn nested_compiled_selects_finish_in_their_own_setup_scope() {
    let mut hydro = sync();
    let selected = hydro.reactive("b");
    let markup = "<select><option value=\"a\"></option><option></option></select>";
    let inner = hydro.compiled_template(markup, [], |hydro, select, values| {
        hydro.bind_compiled_value(select, &values[0], Some("two-way"));
        let option = hydro.children(select)[1];
        hydro.bind_compiled_value(option, &"b".into(), Some("value"));
    });
    let outer = hydro.compiled_template(
        markup,
        [Root::CompiledTemplate(inner)],
        move |hydro, select, values| {
            hydro.bind_compiled_value(select, &values[0], Some("two-way"));
            let nested = hydro.instantiate(inner, values);
            assert_eq!(hydro.input_value(nested), "b");
            hydro.discard_render_candidate(nested);
            let option = hydro.children(select)[1];
            hydro.bind_compiled_value(option, &"b".into(), Some("value"));
        },
    );
    let select = hydro.instantiate(outer, &[(&selected).into()]);
    assert_eq!(hydro.input_value(select), "b");
    hydro.discard_render_candidate(select);
    assert_eq!(hydro.memory_stats().node_traces, 0);
}

#[test]
fn a_positional_view_drops_omitted_fields_and_rebuilds_other_rows() {
    let mut hydro = sync();
    let root = hydro.element("ul");
    hydro.render(root, None);
    let row = hydro.object([("id", 1.into()), ("note", "x".into())]);
    let array = hydro.array([row.into()]);
    let data = hydro.reactive(array);
    let seen = Rc::new(RefCell::new(Vec::new()));
    let observer = hydro.handler("observe note", [], {
        let seen = seen.clone();
        move |_, call| seen.borrow_mut().push(call)
    });
    hydro.observe(&data.at(0).at("note"), observer);
    hydro.view(root, &data, [], |hydro, item, _| {
        let text = match item {
            Value::Object(item) => hydro.get_key(item, "note"),
            value => value,
        };
        hydro.h("li", &[], &[text.into()])
    });
    let next = hydro.object([("id", 2.into())]);
    hydro.set_array(&data, [next.into()]);
    assert_eq!(hydro.get_value(&data.at(0)), row.into());
    assert_eq!(hydro.text_content(root), "undefined");
    let change = Call::Change {
        new: Value::Undefined,
        old: "x".into(),
    };
    assert_eq!(*seen.borrow(), [change]);
    hydro.set_array(&data, ["a".into(), "b".into()]);
    hydro.set_array(&data, ["c".into(), "d".into()]);
    assert_eq!(hydro.text_content(root), "cd");
}

#[test]
fn a_live_node_switches_to_empty_text_and_releases_the_reopened_branch() {
    let mut hydro = sync();
    let open = hydro.reactive(true);
    let label = hydro.reactive("before");
    let captures = vec![label.root().unwrap()];
    let branch = hydro.ternary_with(&open, captures, {
        let label = label.clone();
        move |hydro, open| {
            if !open.truthy() {
                return "".into();
            }
            let slot = Slot::from(&label);
            hydro.h("b", &[("title", slot.clone())], &[slot]).into()
        }
    });
    let root = hydro.h("div", &[], &[(&branch).into()]);
    let unmount = hydro.render(root, None);
    let first = *hydro.children(root).last().unwrap();
    hydro.set(&open, false);
    assert_eq!(hydro.text_content(root), "");
    assert!(!hydro.is_connected(first));
    hydro.set(&open, true);
    let second = *hydro.children(root).last().unwrap();
    hydro.set(&label, "after");
    assert_ne!(first, second);
    assert_eq!(hydro.attribute(first, "title"), Some("before"));
    assert_eq!(hydro.attribute(second, "title"), Some("after"));

    let mut roots = [&open, &label, &branch]
        .map(|signal| signal.root().unwrap())
        .to_vec();
    roots.push(Root::Unmount(unmount));
    hydro.collect(&roots);
    assert!(!hydro.is_alive(first) && hydro.is_alive(second));
    hydro.unmount(unmount);
    hydro.append(hydro.body, root);
    hydro.set(&open, false);
    hydro.set(&label, "detached");
    assert_eq!(hydro.children(root).last(), Some(&second));
    assert_eq!(hydro.text_content(second), "after");
    assert_eq!(hydro.memory_stats().node_traces, 0);
}

#[test]
fn text_stays_live_after_a_node_and_is_disconnected_on_unmount() {
    let mut hydro = sync();
    let node = hydro.element("b");
    let slot = hydro.reactive(node);
    let root = hydro.h("div", &[], &[(&slot).into()]);
    let unmount = hydro.render(root, None);
    hydro.set(&slot, "none");
    assert_eq!(hydro.text_content(root), "none");
    let next = hydro.element("i");
    hydro.set(&slot, next);
    hydro.set(&slot, Value::Undefined);
    assert_eq!(hydro.text_content(root), "");
    hydro.set(&slot, "text that is longer than the first marker range");
    assert_eq!(
        hydro.text_content(root),
        "text that is longer than the first marker range"
    );
    let signal = [slot.root().unwrap()];
    hydro.collect(&[signal[0], Root::Unmount(unmount)]);
    assert!(!hydro.is_alive(node) && !hydro.is_alive(next));
    hydro.unmount(unmount);
    assert_eq!(hydro.memory_stats().node_traces, 0);
    hydro.collect(&signal);
    assert!(!hydro.is_alive(root));
}

#[test]
fn a_replaced_node_takes_its_binding_through_a_batch() {
    let mut hydro = sync();
    let slot = hydro.reactive("start");
    let root = hydro.h("div", &[], &[(&slot).into(), (&slot).into()]);
    hydro.render(root, None);
    hydro.set(&slot, "ab");
    assert_eq!(hydro.text_content(root), "abab");
    let node = hydro.element("b");
    let single = hydro.reactive(node);
    let other = hydro.h("div", &[], &[(&single).into()]);
    hydro.render(other, None);
    hydro.batch(|hydro| {
        hydro.set(&single, "one");
        hydro.set(&single, "two");
    });
    assert_eq!(hydro.text_content(other), "two");
    assert_eq!(hydro.memory_stats().node_traces, 3);
}

#[test]
fn a_computed_array_filters_a_keyed_view() {
    let mut hydro = sync();
    let array = hydro.array([1.into(), 2.into(), 3.into()]);
    let items = hydro.reactive(array);
    let least = hydro.reactive(1);
    let captures = [&items, &least].map(|signal| signal.root().unwrap());
    let getter = hydro.getter(captures, {
        let (items, least) = (items.clone(), least.clone());
        move |hydro, _, _| {
            let Value::Number(least) = hydro.get_value(&least) else {
                unreachable!()
            };
            let visible: Vec<_> = (0..3)
                .map(|index| hydro.get_value(&items.at(index)))
                .filter(|item| matches!(item, Value::Number(id) if *id >= least))
                .collect();
            hydro.array(visible).into()
        }
    });
    let visible = hydro.computed(getter);
    let list = hydro.element("ul");
    hydro.keyed_view(
        list,
        &visible,
        [],
        |_, item| match item {
            Value::Number(id) => *id as i64,
            _ => unreachable!(),
        },
        |hydro, item, _| hydro.h("li", &[], &[Slot::Value(item)]),
    );
    hydro.render(list, None);
    let kept = hydro.children(list)[1];
    hydro.set(&least, 2);
    assert_eq!(hydro.text_content(list), "23");
    assert_eq!(hydro.children(list)[0], kept);
}

#[test]
fn unmount_releases_every_owner_of_an_element() {
    let mut hydro = sync();
    let array = hydro.array([1.into()]);
    let list = hydro.reactive(array);
    let user = hydro.object([("y", 1.into())]);
    let user = hydro.reactive(user);
    let site = hydro.template(&["<p bind=\"", " ", "\">x</p>"]);
    let element = hydro.html(site, &[(&list).into(), (&user).into()]);
    let unmount = hydro.render(element, None);
    hydro.set_array(&list, [2.into()]);
    hydro.set_object(&user, [("y", 2.into())]);
    hydro.unmount(unmount);

    hydro.render(element, None);
    hydro.unset(&list);
    hydro.unset(&user);
    assert!(hydro.is_connected(element));
}
