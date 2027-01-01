//! Regressions for defects that this model and the TypeScript library shared.

use hydro_mock::{Handler, Hydro, Node, Reactive, Root, Slot, Value};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};

fn sync() -> Hydro {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    hydro
}

fn catch(hydro: &mut Hydro, run: impl FnOnce(&mut Hydro)) -> bool {
    catch_unwind(AssertUnwindSafe(|| run(hydro))).is_err()
}

fn items(hydro: &mut Hydro, ids: &[&str]) -> Vec<Value> {
    ids.iter()
        .map(|&id| hydro.object([("id", id.into())]).into())
        .collect()
}

fn list(hydro: &mut Hydro, ids: &[&str]) -> Reactive {
    let items = items(hydro, ids);
    let array = hydro.array(items);
    hydro.reactive(array)
}

fn mounted_list(hydro: &mut Hydro) -> Node {
    let root = hydro.element("ul");
    hydro.render_now(root, None);
    root
}

/// An `onMount()` setup whose disposer fails.
fn failing_mount(hydro: &mut Hydro) -> Handler {
    let dispose = hydro.handler("dispose", [], |_, _| resume_unwind(Box::new("boom")));
    hydro.mount_setup([Root::Handler(dispose)], move |_, _| Some(dispose))
}

#[test]
fn an_item_that_moved_after_a_removal_can_be_replaced() {
    let mut hydro = sync();
    let data = list(&mut hydro, &["a", "b"]);
    let text = hydro.h("p", &[], &[(&data.at(1).at("id")).into()]);
    hydro.render(text, None);
    hydro.set(&data.at(0), Value::Null);
    hydro.set(&data.at(0).at("id"), "leaf");
    assert_eq!(hydro.text_content(text), "leaf");
    hydro.set_object(&data.at(0), [("id", "replaced".into())]);
    assert_eq!(hydro.get_value(&data.at(0).at("id")), "replaced".into());
    assert_eq!(hydro.text_content(text), "replaced");
}

#[test]
fn a_filtered_copy_and_another_list_keep_their_rows_bound() {
    let mut hydro = sync();
    let data = list(&mut hydro, &["a", "b"]);
    let other = list(&mut hydro, &["c"]);
    let text = hydro.h("p", &[], &[(&data.at(1).at("id")).into()]);
    hydro.render(text, None);
    let kept = hydro.get_value(&data.at(1));
    hydro.set_array(&data, [kept.clone()]);
    hydro.set_object(&data.at(0), [("id", "filtered".into())]);
    assert_eq!(hydro.text_content(text), "filtered");

    let moved = hydro.get_value(&data.at(0));
    hydro.set_array(&data, []);
    let first = hydro.get_value(&other.at(0));
    hydro.set_array(&other, [first, moved]);
    hydro.set_object(&other.at(1), [("id", "moved".into())]);
    assert_eq!(hydro.text_content(text), "moved");
    hydro.set(&other.at(0), Value::Null);
    hydro.set_object(&other.at(0), [("id", "again".into())]);
    assert_eq!(hydro.text_content(text), "again");
}

#[test]
fn a_field_does_not_reach_a_parent_binding_with_the_same_name() {
    let mut hydro = sync();
    let user = hydro.object([("name", "a".into())]);
    let state = hydro.object([("name", "top".into()), ("user", user.into())]);
    let state = hydro.reactive(state);
    let texts = [
        state.at("name"),
        state.at("user"),
        state.at("user").at("name"),
    ]
    .map(|signal| {
        let text = hydro.h("p", &[], &[(&signal).into()]);
        hydro.render(text, None);
        text
    });
    hydro.set_object(&state.at("user"), [("name", "b".into())]);
    let shown = texts.map(|text| hydro.text_content(text));
    assert_eq!(shown, ["top", r#"{"name":"b"}"#, "b"]);
}

#[test]
fn a_node_bound_during_a_batch_does_not_hide_the_first_one() {
    let mut hydro = sync();
    let count = hydro.reactive(1);
    let first = hydro.h("p", &[], &[(&count).into()]);
    hydro.render(first, None);
    let second = hydro.batch(|hydro| {
        hydro.set(&count, 2);
        let second = hydro.h("p", &[], &[(&count).into()]);
        hydro.render(second, None);
        second
    });
    assert_eq!(hydro.text_content(first), "2");
    assert_eq!(hydro.text_content(second), "2");
}

#[test]
fn a_stale_scheduled_update_keeps_a_newer_binding() {
    let mut hydro = Hydro::default();
    let count = hydro.reactive(1);
    let other = hydro.reactive("keeps the trace group alive");
    let keep = hydro.h("i", &[], &[(&other).into()]);
    hydro.render_now(keep, None);
    let first = hydro.h("p", &[], &[(&count).into()]);
    let unmount = hydro.render_now(first, None);

    hydro.set(&count, 2);
    hydro.unmount(unmount);
    let second = hydro.h("p", &[], &[(&count).into()]);
    hydro.render_now(second, None);
    hydro.flush();
    hydro.set(&count, 3);
    hydro.flush();
    assert_eq!(hydro.get_value(&count), 3.into());
    assert_eq!(hydro.text_content(second), "3");
}

#[test]
fn reordering_existing_items_in_a_positional_view_keeps_the_data() {
    let mut hydro = sync();
    let root = mounted_list(&mut hydro);
    let data = list(&mut hydro, &["a", "b", "c"]);
    let rows = data.clone();
    hydro.view(root, &data, [], move |hydro, _, index| {
        hydro.h("li", &[], &[(&rows.at(index).at("id")).into()])
    });
    let reversed: Vec<_> = (0..3)
        .rev()
        .map(|index| hydro.get_value(&data.at(index)))
        .collect();
    hydro.set_array(&data, reversed);
    assert_eq!(hydro.text_content(root), "cba");
}

#[test]
fn a_failing_mount_disposer_releases_every_cleared_row() {
    for keyed in [false, true] {
        let mut hydro = Hydro::default();
        let root = mounted_list(&mut hydro);
        let label = hydro.reactive("shared");
        let data = list(&mut hydro, &["a", "b", "c"]);
        let setup = failing_mount(&mut hydro);
        let render = {
            let label = label.clone();
            move |hydro: &mut Hydro, _, index| {
                let row = hydro.h("li", &[], &[(&label).into()]);
                if index == 0 {
                    hydro.on_mount(row, setup);
                }
                row
            }
        };
        if keyed {
            let key = |hydro: &mut Hydro, item: &Value| {
                let Value::Object(item) = *item else {
                    unreachable!()
                };
                format!("{:?}", hydro.get_key(item, "id"))
            };
            hydro.keyed_view(root, &data, [Root::Handler(setup)], key, render);
        } else {
            hydro.view(root, &data, [Root::Handler(setup)], render);
        }
        let last = hydro.children(root)[2];
        let threw =
            catch(&mut hydro, |hydro| hydro.set_array(&data, [])) | catch(&mut hydro, Hydro::flush);
        assert!(threw);
        hydro.flush();
        hydro.collect(&[]);
        assert!(!hydro.is_alive(last));
        assert_eq!(hydro.memory_stats().node_traces, 0);
    }
}

#[test]
fn a_failing_mount_disposer_still_runs_the_cleanup_hooks_of_its_node() {
    let mut hydro = sync();
    let root = hydro.element("ul");
    let setup = failing_mount(&mut hydro);
    hydro.on_mount(root, setup);
    let unmount = hydro.render(root, None);
    let data = list(&mut hydro, &["a"]);
    hydro.view(root, &data, [], |hydro, _, _| hydro.element("li"));
    assert!(catch(&mut hydro, |hydro| hydro.unmount(unmount)));
    hydro.collect(&[]);
    assert_eq!(hydro.memory_stats().observers, 0);
    assert!(!hydro.is_alive(root));
}

#[test]
fn a_scheduled_render_with_a_failing_mount_can_be_unmounted() {
    let mut hydro = Hydro::default();
    let root = hydro.element("p");
    let setup = hydro.mount_setup([], |_, _| resume_unwind(Box::new("boom")));
    hydro.on_mount(root, setup);
    let later = hydro.mount_setup([], |hydro, node| {
        hydro.set_attribute(node, "title", Some("ready"));
        None
    });
    hydro.on_mount(root, later);
    let unmount = hydro.render(root, None);
    assert!(catch(&mut hydro, Hydro::flush));
    assert!(hydro.is_connected(root));
    assert_eq!(hydro.attribute(root, "title"), Some("ready"));
    hydro.unmount(unmount);
    assert!(!hydro.is_connected(root));
}

#[test]
fn a_failing_row_builder_releases_the_rows_built_before_it() {
    let mut hydro = sync();
    let root = mounted_list(&mut hydro);
    let label = hydro.reactive("shared");
    let data = list(&mut hydro, &[]);
    hydro.view(root, &data, [], move |hydro, _, index| {
        if index == 2 {
            resume_unwind(Box::new("bad row"));
        }
        hydro.h("li", &[], &[(&label).into()])
    });
    let rows = items(&mut hydro, &["a", "b", "c"]);
    assert!(catch(&mut hydro, |hydro| hydro.set_array(&data, rows)));
    hydro.collect(&[]);
    assert_eq!(hydro.memory_stats().node_traces, 0);
}

#[test]
fn a_failing_cleanup_hook_releases_a_replaced_root() {
    let mut hydro = sync();
    let label = hydro.reactive("shared");
    let previous = hydro.h("p", &[], &[(&label).into()]);
    hydro.render(previous, None);
    let cleanup = hydro.handler("cleanup", [], |_, _| resume_unwind(Box::new("boom")));
    hydro.on_cleanup(previous, cleanup);
    let next = hydro.text("next");
    assert!(catch(&mut hydro, |hydro| {
        hydro.render(next, Some(previous));
    }));
    hydro.collect(&[]);
    assert!(hydro.is_connected(next) && !hydro.is_alive(previous));
}

#[test]
fn one_failing_server_cleanup_does_not_stop_the_rest() {
    let mut hydro = Hydro::new(true);
    hydro.set_global_schedule(false);
    let [first, second] = [(); 2].map(|()| hydro.element("p"));
    let cleanup = hydro.handler("cleanup", [], |_, _| resume_unwind(Box::new("boom")));
    hydro.on_cleanup(first, cleanup);
    hydro.render(first, None);
    hydro.render(second, None);
    assert!(catch(&mut hydro, Hydro::dispose_server_renders));
    assert_eq!(hydro.memory_stats().server_unmounts, 0);
}

#[test]
fn unsetting_a_selection_releases_unmounted_keyed_class_nodes() {
    let mut hydro = sync();
    let selected = hydro.reactive(1);
    let class = hydro.keyed_class(&selected, "on", "");
    let binding = hydro.class_for(class, 1);
    let abandoned = hydro.h("p", &[("class", binding.into())], &[]);
    hydro.set(&selected, Value::Null);
    hydro.set(&selected, 1);
    assert_eq!(hydro.attribute(abandoned, "class"), Some("on"));
    hydro.unset(&selected);
    assert_eq!(hydro.attribute(abandoned, "class"), None);
    hydro.collect(&[Root::KeyedClass(class)]);
    assert!(!hydro.is_alive(abandoned));
}

#[test]
fn authored_marker_text_in_a_cached_template_stays() {
    let mut hydro = sync();
    let slots: [Slot; 1] = ["x".into()];
    for (site, expected) in [
        (["<p>__hydro0__ ", "</p>"], "__hydro0__ x"),
        (["<p>__hydro6__ ", "</p>"], "__hydro6__ x"),
    ] {
        let site = hydro.template(&site);
        let node = hydro.html(site, &slots);
        assert_eq!(hydro.text_content(node), expected);
    }
}

#[test]
fn a_promise_result_takes_over_the_bindings_of_the_replaced_object() {
    let mut hydro = sync();
    let first = hydro.object([("n", 1.into())]);
    let state = hydro.reactive(first);
    let text = hydro.h("p", &[], &[(&state.at("n")).into()]);
    hydro.render(text, None);
    let promise = hydro.promise();
    hydro.set(&state, promise);
    let path = hydro.retainer_path(Root::Proxy(first), &[]).unwrap();
    assert_eq!(path.last().unwrap().0, "pendingObjects");
    let second = hydro.object([("n", 2.into())]);
    hydro.resolve(promise, second);
    hydro.flush();
    assert_eq!(hydro.text_content(text), "2");
    hydro.set(&state.at("n"), 3);
    assert_eq!(hydro.text_content(text), "3");
    hydro.collect(&[Root::Promise(promise)]);
    assert!(
        hydro
            .retainer_path(Root::Proxy(first), &[Root::Promise(promise)])
            .is_none()
    );
}

#[test]
fn superseding_one_assignment_keeps_other_reactions_to_the_same_promise() {
    let mut hydro = sync();
    let left = hydro.object([("n", 0.into())]);
    let right = hydro.object([("n", 1.into())]);
    let owner = hydro.object([("left", left.into()), ("right", right.into())]);
    let state = hydro.reactive(owner);
    let promise = hydro.promise();
    for key in ["left", "right"] {
        hydro.set(&state.at(key), promise);
    }
    hydro.set_object(&state.at("left"), [("n", 3.into())]);
    let result = hydro.object([("n", 2.into())]);
    hydro.resolve(promise, result);
    hydro.flush();
    assert_eq!(hydro.get_value(&state.at("left").at("n")), 3.into());
    assert_eq!(hydro.get_value(&state.at("right").at("n")), 2.into());
}

#[test]
fn a_moved_promise_does_not_take_over_the_row_at_its_old_index() {
    let mut hydro = sync();
    let data = list(&mut hydro, &["a", "b", "c"]);
    let nodes = [0, 1, 2].map(|index| {
        let node = hydro.h("p", &[], &[(&data.at(index).at("id")).into()]);
        hydro.render(node, None);
        node
    });
    let promise = hydro.promise();
    hydro.set(&data.at(1), promise);
    hydro.set(&data.at(0), Value::Null);
    hydro.set_object(&data.at(1), [("id", "new".into())]);
    let shown = nodes.map(|node| hydro.text_content(node));
    assert_eq!(shown, ["a", "b", "new"]);
}

#[test]
fn unsetting_a_nested_reference_keeps_an_object_another_signal_holds() {
    let mut hydro = sync();
    let user = hydro.object([("name", "a".into())]);
    let signal = hydro.reactive(user);
    let text = hydro.h("p", &[], &[(&signal.at("name")).into()]);
    hydro.render(text, None);
    let holder = hydro.object([("current", user.into())]);
    let app = hydro.reactive(holder);
    hydro.unset(&app.at("current"));
    hydro.set(&signal.at("name"), "b");
    assert_eq!(hydro.text_content(text), "b");
}

#[test]
fn a_handler_inside_a_spread_object_can_be_replaced() {
    let mut hydro = sync();
    let calls = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
    let [old, new] = ["old", "new"].map(|name| {
        let calls = calls.clone();
        hydro.handler(name, [], move |_, _| calls.borrow_mut().push(name))
    });
    let props = hydro.object([("onclick", old.into())]);
    let props = hydro.reactive(props);
    let site = hydro.template(&["<button ", "></button>"]);
    let button = hydro.html(site, &[(&props).into()]);
    hydro.render(button, None);
    hydro.set(&props.at("onclick"), new);
    hydro.emit(button, "click", Value::Undefined, false);
    assert_eq!(*calls.borrow(), ["new"]);
}

const LONG: &str = "text that is longer than the marker range of a node";

fn mounted(hydro: &mut Hydro, slots: &[Slot]) -> Node {
    let root = hydro.h("div", &[], slots);
    hydro.render(root, None);
    root
}

fn node_signal(hydro: &mut Hydro) -> (Node, Reactive) {
    let node = hydro.h("b", &[], &["node".into()]);
    (node, hydro.reactive(node))
}

#[test]
fn a_hydrated_node_can_switch_to_text() {
    let mut hydro = sync();
    let server = hydro.h("b", &[], &["node".into()]);
    let server = hydro.h("div", &[], &[server.into()]);
    let host = hydro.element("section");
    hydro.append(host, server);
    hydro.render(host, None);
    let (_, slot) = node_signal(&mut hydro);
    let candidate = hydro.h("div", &[], &[(&slot).into()]);
    hydro.hydrate(candidate, host).unwrap();
    hydro.set(&slot, "closed");
    assert_eq!(hydro.text_content(host), "closed");
}

#[test]
fn a_hydrated_text_node_is_replaced_whole() {
    let mut hydro = sync();
    let server = hydro.h("div", &[], &[LONG.into()]);
    let host = hydro.element("section");
    hydro.append(host, server);
    hydro.render(host, None);
    let text = hydro.text(LONG);
    let slot = hydro.reactive(text);
    let candidate = hydro.h("div", &[], &[(&slot).into()]);
    hydro.hydrate(candidate, host).unwrap();
    hydro.set(&slot, "x");
    assert_eq!(hydro.text_content(host), "x");
}

#[test]
fn a_promise_result_replaces_the_node_before_it() {
    let mut hydro = sync();
    let (_, slot) = node_signal(&mut hydro);
    let root = mounted(&mut hydro, &[(&slot).into()]);
    let promise = hydro.promise();
    hydro.set(&slot, promise);
    hydro.resolve(promise, "done");
    hydro.flush();
    assert_eq!(hydro.text_content(root), "done");
}

#[test]
fn two_slots_with_one_node_print_text_once_and_release_the_node() {
    let mut hydro = sync();
    let (node, slot) = node_signal(&mut hydro);
    let root = mounted(&mut hydro, &[(&slot).into(), (&slot).into()]);
    hydro.set(&slot, "short");
    let roots = [Root::Node(root), slot.root().unwrap()];
    assert_eq!(hydro.retainer_path(Root::Node(node), &roots), None);
    hydro.set(&slot, LONG);
    assert_eq!(hydro.text_content(root), LONG);
}

#[test]
fn switching_kept_nodes_does_not_accumulate_changes() {
    let mut hydro = sync();
    hydro.ignore_is_connected = true;
    let (first, slot) = node_signal(&mut hydro);
    let second = hydro.element("i");
    mounted(&mut hydro, &[(&slot).into()]);
    for _ in 0..100 {
        hydro.set(&slot, second);
        hydro.set(&slot, first);
    }
    assert_eq!(hydro.get_attribute_bindings(first).len(), 1);
    assert!(hydro.get_attribute_bindings(second).is_empty());
}

#[test]
fn merged_slots_move_together() {
    let mut hydro = sync();
    hydro.ignore_is_connected = true;
    let slot = hydro.reactive("initial");
    let site = hydro.template(&["<div><i>", "</i><u>", "</u></div>"]);
    let root = hydro.html(site, &[(&slot).into(), (&slot).into()]);
    hydro.render(root, None);
    let first = hydro.element("b");
    let second = hydro.element("i");
    hydro.set(&slot, first);
    hydro.set(&slot, second);
    assert!(hydro.get_attribute_bindings(first).is_empty());
    assert_eq!(hydro.get_attribute_bindings(second).len(), 2);
}

#[test]
fn a_node_slot_follows_parent_replacements() {
    let mut hydro = sync();
    let first = hydro.element("b");
    let object = hydro.object([("slot", first.into())]);
    let state = hydro.reactive(object);
    let root = mounted(&mut hydro, &[(&state.at("slot")).into()]);
    assert_eq!(hydro.children(root).last(), Some(&first));
    let next = hydro.element("i");
    hydro.set_object(&state, [("slot", next.into())]);
    assert_eq!(hydro.children(root).last(), Some(&next));
    hydro.set_object(&state, [("slot", "done".into())]);
    assert_eq!(hydro.text_content(root), "done");
}

#[test]
fn reparsing_a_reset_placeholder_replaces_its_binding() {
    let mut hydro = sync();
    let abc = Reactive::path(["abc"]);
    hydro.set(&abc, "jja");
    let site = hydro.template(&["<a id=\"{{abc}}\">a {{abc}} b</a>"]);
    let link = hydro.html(site, &[]);
    let first = hydro.h("p", &[], &[link.into()]);
    hydro.render_now(first, None);
    hydro.set_attribute(link, "id", Some("{{abc}}"));
    let text = hydro.children(link)[0];
    hydro.set_node_value(text, "a {{abc}} b");
    let second = hydro.h("p", &[], &[link.into()]);
    hydro.render_now(second, None);
    assert_eq!(hydro.attribute(link, "id"), Some("jja"));
    hydro.set(&abc, "three");
    assert_eq!(hydro.attribute(link, "id"), Some("three"));
    assert_eq!(hydro.text_content(link), "a three b");
    assert_eq!(hydro.get_attribute_bindings(link).len(), 1);
}
