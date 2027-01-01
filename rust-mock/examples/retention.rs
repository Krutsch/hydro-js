use hydro_mock::{Hydro, Listener, Node, Root, Slot, Value};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    panic::{AssertUnwindSafe, catch_unwind, resume_unwind},
    path::Path,
    process::Command,
    rc::Rc,
};

type Outcome = (&'static str, usize, usize);

#[derive(Clone, Copy)]
enum Workload {
    RawDetach,
    ReplaceText,
    ReplaceFragment,
    EqualRender,
    MissingSelector,
    RetainedParserFragments,
}

fn audit(workload: Workload, iterations: usize) -> Option<Outcome> {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let signal = hydro.reactive("tracked");
    let (label, segments, expected) = match workload {
        Workload::RawDetach => ("raw text detach (control)", ["", ""], iterations),
        Workload::ReplaceText => ("diff an element over a reactive text root", ["", ""], 0),
        Workload::ReplaceFragment => (
            "diff an element over a consumed fragment",
            ["<aside></aside><p>", "</p>"],
            0,
        ),
        Workload::EqualRender => (
            "equal render discards the incoming element",
            ["<p>", "</p>"],
            0,
        ),
        Workload::MissingSelector => ("render with a missing target selector", ["<p>", "</p>"], 0),
        Workload::RetainedParserFragments => (
            "unmount with retained parser fragments",
            ["<span>", "</span>"],
            0,
        ),
    };
    let site = hydro.template(&segments);
    let original = matches!(workload, Workload::EqualRender).then(|| {
        let original = hydro.html(site, &[(&signal).into()]);
        hydro.render(original, None);
        original
    });
    let mut roots = vec![Root::Template(site), signal.root().unwrap()];
    let mut probes: Vec<Node> = Vec::with_capacity(iterations);
    for index in 0..iterations {
        let value = if matches!(workload, Workload::RetainedParserFragments) {
            Value::Number(index as f64).into()
        } else {
            (&signal).into()
        };
        let incoming = hydro.html(site, &[value]);
        let sample = match workload {
            Workload::ReplaceFragment => hydro.children(hydro.children(incoming)[1])[0],
            Workload::EqualRender | Workload::MissingSelector => hydro.children(incoming)[0],
            _ => incoming,
        };
        match workload {
            Workload::RawDetach => {
                hydro.render(incoming, None);
                hydro.detach(incoming);
            }
            Workload::ReplaceText | Workload::ReplaceFragment => {
                hydro.render(incoming, None);
                let tag = if matches!(workload, Workload::ReplaceText) {
                    "p"
                } else {
                    "article"
                };
                let replacement = hydro.element(tag);
                let unmount = hydro.render(replacement, Some(incoming));
                hydro.unmount(unmount);
            }
            Workload::EqualRender => {
                hydro.render(incoming, original);
            }
            Workload::MissingSelector => {
                hydro.render_to(incoming, "#bench-missing-target");
            }
            Workload::RetainedParserFragments => {
                let fragment = hydro.parent(incoming).expect("missing parser fragment");
                roots.push(Root::Node(fragment));
                let unmount = hydro.render(incoming, None);
                hydro.unmount(unmount);
                assert!(hydro.children(fragment).is_empty());
            }
        }
        probes.push(sample);
    }

    hydro.collect(&roots);
    let survivors = probes.iter().filter(|&&node| hydro.is_alive(node)).count();
    let stats = hydro.memory_stats();
    println!(
        "{label:42} {survivors:>5}/{iterations} samples; {} live traces",
        stats.node_traces
    );
    assert_eq!(survivors, expected, "unexpected retention in {label}");
    if let Some(node) = probes.into_iter().find(|&node| hydro.is_alive(node)) {
        let path = hydro.retainer_path(Root::Node(node), &roots).unwrap();
        let labels = path
            .iter()
            .map(|(label, _)| *label)
            .collect::<Vec<_>>()
            .join(" -> ");
        println!("  {labels} -> detached text");
        hydro.unset(&signal);
        hydro.collect(&roots);
        assert!(!hydro.is_alive(node));
    }
    (!matches!(workload, Workload::RawDetach)).then_some((label, iterations, survivors))
}

fn check_released(
    hydro: &mut Hydro,
    label: &'static str,
    probes: Vec<Root>,
    roots: &[Root],
) -> Outcome {
    let samples = probes.len();
    let survivors = hydro.count_reachable(&probes, roots);
    println!("{label:42} {survivors:>5}/{samples} samples");
    assert_eq!(survivors, 0, "unexpected retention in {label}");
    (label, samples, survivors)
}

fn audit_listener_swaps(iterations: usize) -> Outcome {
    let label = "replace reactive function listeners on a live node";
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let initial = hydro.handler("initial", [], |_, _| {});
    let signal = hydro.reactive(initial);
    let site = hydro.template(&["<button onclick=", ">replace</button>"]);
    let button = hydro.html(site, &[(&signal).into()]);
    let unmount = hydro.render(button, None);
    let mut probes = Vec::with_capacity(iterations);
    for index in 0..iterations {
        let payload = hydro.object([("index", Value::Number(index as f64))]);
        let handler = hydro.handler(
            "payload listener",
            [Root::Proxy(payload)],
            move |hydro, _| {
                hydro.get_key(payload, "index");
            },
        );
        probes.push(Root::Proxy(payload));
        hydro.update(&signal, |_| handler.into());
    }
    let latest = hydro.handler("latest", [], |_, _| {});
    hydro.update(&signal, |_| latest.into());
    let roots = [
        Root::Template(site),
        Root::Unmount(unmount),
        signal.root().unwrap(),
    ];
    let result = check_released(&mut hydro, label, probes, &roots);
    hydro.unmount(unmount);
    result
}

fn audit_reactive_node_replacements(iterations: usize) -> Outcome {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let label = hydro.reactive("tracked");
    let mut current = hydro.element("section");
    let signal = hydro.reactive(current);
    let host_site = hydro.template(&["<main>", "</main>"]);
    let host = hydro.html(host_site, &[(&signal).into()]);
    let unmount = hydro.render(host, None);
    let site = hydro.template(&["<section><p>", "</p></section>"]);
    let mut probes = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        probes.push(Root::Node(current));
        current = hydro.html(site, &[(&label).into()]);
        hydro.set(&signal, current);
    }
    assert_eq!(hydro.children(host).last(), Some(&current));
    let roots = [
        Root::Template(site),
        Root::Template(host_site),
        Root::Unmount(unmount),
    ];
    check_released(&mut hydro, "replace a reactive Node value", probes, &roots)
}

fn audit_shared_node_slots(iterations: usize) -> Outcome {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let site = hydro.template(&["<div><i>", "</i><u>", "</u></div>"]);
    let mut roots = vec![Root::Template(site)];
    let mut probes = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let node = hydro.element("b");
        let slot = hydro.reactive(node);
        probes.push(Root::Node(node));
        let host = hydro.html(site, &[(&slot).into(), (&slot).into()]);
        roots.push(Root::Unmount(hydro.render(host, None)));
        roots.extend(slot.root());
        hydro.set(&slot, "done");
        assert_eq!(hydro.text_content(host), "done");
    }
    check_released(
        &mut hydro,
        "replace a shared Node with text",
        probes,
        &roots,
    )
}

fn audit_object_replacement(iterations: usize) -> Outcome {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let initial = hydro.object([("count", 0.into()), ("tone", "low".into())]);
    let signal = hydro.reactive(initial);
    let site = hydro.template(&["<p class=\"", "\">", "</p>"]);
    let slots = [(&signal.at("tone")).into(), (&signal.at("count")).into()];
    let mut unmounts = Vec::with_capacity(iterations);
    let mut probes = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let node = hydro.html(site, &slots);
        unmounts.push(hydro.render(node, None));
        probes.push(Root::Node(node));
    }
    hydro.set_object(&signal, [("count", 1.into()), ("tone", "high".into())]);
    for child in hydro.children(hydro.body) {
        assert_eq!(hydro.text_content(*child), "1");
        assert_eq!(hydro.attribute(*child, "class"), Some("high"));
    }
    for &unmount in &unmounts {
        hydro.unmount(unmount);
    }
    let roots: Vec<_> = std::iter::once(Root::Template(site))
        .chain(unmounts.into_iter().map(Root::Unmount))
        .collect();
    check_released(
        &mut hydro,
        "replace a reactive object, then unmount",
        probes,
        &roots,
    )
}

fn audit_observer_stop(iterations: usize, effect: bool) -> Outcome {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let initial = hydro.object([("count", 0.into())]);
    let state = hydro.reactive(initial);
    let count = state.at("count");
    let observed = Rc::new(Cell::new(0));
    let mut probes = Vec::with_capacity(iterations);
    let mut stops = Vec::with_capacity(iterations);
    for index in 0..iterations {
        let payload = hydro.object([("index", Value::Number(index as f64))]);
        probes.push(Root::Proxy(payload));
        let handler = hydro.handler("observe payload", [Root::Proxy(payload)], {
            let observed = observed.clone();
            let count = count.clone();
            move |hydro, _| {
                if effect {
                    hydro.get_value(&count);
                }
                hydro.get_key(payload, "index");
                observed.set(observed.get() + 1);
            }
        });
        stops.push(if effect {
            hydro.watch_effect(handler)
        } else {
            hydro.observe(&count, handler)
        });
    }
    hydro.set_object(&state, [("count", 1.into())]);
    let expected = if effect { 2 * iterations } else { iterations };
    assert_eq!(observed.get(), expected);
    for stop in &stops {
        hydro.stop_observing(stop);
    }
    hydro.set(&count, 2);
    assert_eq!(observed.get(), expected);
    let label = if effect {
        "watchEffect on a replaced object, then stop"
    } else {
        "observe a replaced object, then stop"
    };
    check_released(&mut hydro, label, probes, &[state.root().unwrap()])
}

/// Workloads that stay small: each returns the probes and the roots a caller still holds.
fn audit_released(
    iterations: usize,
    label: &'static str,
    run: impl Fn(&mut Hydro, usize) -> (Vec<Root>, Vec<Root>),
) -> Outcome {
    let mut hydro = Hydro::default();
    hydro.set_global_schedule(false);
    let (probes, roots) = run(&mut hydro, iterations);
    hydro.flush();
    check_released(&mut hydro, label, probes, &roots)
}

fn payload(hydro: &mut Hydro, index: usize) -> Root {
    Root::Proxy(hydro.object([("index", Value::Number(index as f64))]))
}

type Run = fn(&mut Hydro, usize) -> (Vec<Root>, Vec<Root>);

fn audit_current_runtime(iterations: usize) -> Vec<Outcome> {
    let audit = |label, run: Run| audit_released(iterations, label, run);
    vec![
        audit("render/unmount (reactive, no unset)", |hydro, count| {
            let object = hydro.object([("n", 0.into())]);
            let state = hydro.reactive(object);
            let site = hydro.template(&["<p>", "</p>"]);
            let probes = (0..count).map(|_| {
                let node = hydro.html(site, &[(&state.at("n")).into()]);
                let stop = hydro.render(node, None);
                hydro.unmount(stop);
                Root::Node(node)
            });
            (
                probes.collect(),
                vec![Root::Template(site), state.root().unwrap()],
            )
        }),
        audit(
            "diff/replace churn (discarded old nodes)",
            |hydro, count| {
                let object = hydro.object([("n", 0.into())]);
                let state = hydro.reactive(object);
                let host = hydro.element("div");
                let site = hydro.template(&["<span>", " ", "</span>"]);
                let mut previous = hydro.html(site, &["seed".into(), (&state.at("n")).into()]);
                hydro.append(host, previous);
                hydro.render(host, None);
                let mut probes = Vec::new();
                for index in 0..count {
                    probes.push(Root::Node(previous));
                    let next =
                        hydro.html(site, &[index.to_string().into(), (&state.at("n")).into()]);
                    hydro.render(next, Some(previous));
                    previous = hydro.children(host)[0];
                }
                hydro.detach(host);
                (probes, vec![Root::Template(site), state.root().unwrap()])
            },
        ),
        audit(
            "event listeners + retained detached nodes",
            |hydro, count| {
                let site = hydro.template(&["<button onclick=", ">", "</button>"]);
                let mut roots = vec![Root::Template(site)];
                let mut probes = Vec::new();
                for index in 0..count {
                    let item = payload(hydro, index);
                    let click = hydro.handler("click", [item], |_, _| {});
                    let listener = if index % 2 == 0 {
                        Value::Event(Listener {
                            handler: click,
                            capture: true,
                            once: false,
                        })
                    } else {
                        click.into()
                    };
                    let button = hydro.html(site, &[listener.into(), index.to_string().into()]);
                    let stop = hydro.render(button, None);
                    hydro.unmount(stop);
                    probes.push(item);
                    roots.push(Root::Node(button));
                }
                (probes, roots)
            },
        ),
        audit("superseded promises release receivers", |hydro, count| {
            let pending = hydro.promise();
            let mut probes = Vec::new();
            for index in 0..count {
                let child = hydro.object([("index", Value::Number(index as f64))]);
                let receiver = hydro.object([("child", child.into())]);
                let state = hydro.reactive(receiver);
                hydro.set(&state.at("child"), pending);
                hydro.set_object(&state.at("child"), [("index", (-1).into())]);
                hydro.unset(&state);
                probes.push(Root::Proxy(receiver));
            }
            (probes, vec![Root::Promise(pending)])
        }),
        audit("unset releases keyedClass nodes", |hydro, count| {
            let selection = hydro.reactive(0);
            let class = hydro.keyed_class(&selection, "selected", "");
            let probes = (0..count)
                .map(|index| {
                    let binding = hydro.class_for(class, Value::Number(index as f64));
                    Root::Node(hydro.h("li", &[("class", binding.into())], &[]))
                })
                .collect();
            hydro.unset(&selection);
            (probes, vec![Root::KeyedClass(class)])
        }),
        audit("retained tree stops release roots", |hydro, count| {
            let mut probes = Vec::new();
            let mut roots = Vec::new();
            for _ in 0..count {
                let node = hydro.element("main");
                let handler = hydro.handler("tree", [], |_, _| {});
                let stop = hydro.on_tree_change(node, handler);
                hydro.stop_observing(&stop);
                probes.push(Root::Node(node));
                roots.push(Root::Subscription(stop));
            }
            (probes, roots)
        }),
        audit(
            "composition/resources release captured values",
            |hydro, count| {
                let shared = hydro.reactive(0);
                let before = hydro.memory_stats();
                let mut probes = Vec::new();
                for index in 0..count {
                    let item = payload(hydro, index);
                    let source = shared.clone();
                    let getter = hydro.getter([item], move |h, _, _| h.get_value(&source));
                    let derived = hydro.computed(getter);
                    let observed = derived.clone();
                    let read = hydro.handler("effect", [derived.root().unwrap()], move |h, _| {
                        h.get_value(&observed);
                    });
                    let effect = hydro.effect(read);
                    let source = shared.clone();
                    let key = hydro.getter([], move |h, _, _| h.get_value(&source));
                    let loader = hydro.getter([item], |_, _, _| Value::Undefined);
                    let resource = hydro.resource(key, loader);
                    hydro.stop_computation(effect);
                    hydro.unset(&derived);
                    hydro.dispose_resource(resource);
                    probes.push(item);
                }
                let after = hydro.memory_stats();
                assert_eq!(before.hydro_slots, after.hydro_slots);
                assert_eq!(before.observers, after.observers);
                (probes, vec![shared.root().unwrap()])
            },
        ),
        audit(
            "view + ternary(shared) + bind: repeated create/clear (real app pattern)",
            |h, count| cleared_rows(h, count, true),
        ),
        audit(
            "view + ternary(shared, never-nulled) + bind: repeated create/clear",
            |h, count| cleared_rows(h, count, false),
        ),
        audit("unmount after reactive root replacement", |hydro, count| {
            let slot = hydro.reactive("start");
            let label = hydro.reactive("label");
            let site = hydro.template(&["<b>", "</b>"]);
            let mut roots = vec![
                slot.root().unwrap(),
                label.root().unwrap(),
                Root::Template(site),
            ];
            let mut probes = Vec::new();
            for _ in 0..count {
                let before = hydro.bound_text(&slot);
                let stop = hydro.render(before, None);
                let after = hydro.html(site, &[(&label).into()]);
                hydro.set(&slot, after);
                hydro.unmount(stop);
                roots.push(Root::Unmount(stop));
                probes.extend([Root::Node(before), Root::Node(after)]);
                hydro.set(&slot, "start");
            }
            (probes, roots)
        }),
        audit("scheduled render handles release trees", |hydro, count| {
            hydro.set_global_schedule(true);
            let mut probes = Vec::new();
            let mut roots = Vec::new();
            let mut stops = Vec::new();
            for _ in 0..count {
                let old = hydro.h("p", &[], &["old".into()]);
                hydro.append(hydro.body, old);
                let next = hydro.h("p", &[], &["new".into()]);
                roots.push(Root::Unmount(hydro.render(next, Some(old))));
                let other = hydro.h("p", &[], &["unmounted".into()]);
                probes.extend([Root::Node(old), Root::Node(other)]);
                stops.push(hydro.render(other, None));
            }
            hydro.flush();
            for stop in stops {
                hydro.unmount(stop);
                roots.push(Root::Unmount(stop));
            }
            hydro.flush();
            for child in hydro.children(hydro.body).to_vec() {
                hydro.detach(child);
            }
            (probes, roots)
        }),
        audit("bind to an array signal, then unmount", |hydro, count| {
            let rows = [1, 2].map(|x| hydro.object([("x", x.into())]).into());
            let array = hydro.array(rows);
            let signal = hydro.reactive(array);
            let site = hydro.template(&["<p bind=", ">x</p>"]);
            let probes = (0..count).map(|_| {
                let node = hydro.html(site, &[(&signal).into()]);
                let stop = hydro.render(node, None);
                hydro.unmount(stop);
                Root::Node(node)
            });
            (
                probes.collect(),
                vec![Root::Template(site), signal.root().unwrap()],
            )
        }),
        audit("control: non-reactive", |hydro, count| {
            let site = hydro.template(&["<p>static-", "</p>"]);
            let probes = (0..count).map(|index| {
                let node = hydro.html(site, &[index.to_string().into()]);
                let stop = hydro.render(node, None);
                hydro.unmount(stop);
                Root::Node(node)
            });
            (probes.collect(), vec![Root::Template(site)])
        }),
        audit("control: reactive + unset", |hydro, count| {
            let site = hydro.template(&["<p>", "</p>"]);
            let probes = (0..count).map(|index| {
                let object = hydro.object([("n", Value::Number(index as f64))]);
                let signal = hydro.reactive(object);
                let node = hydro.html(site, &[(&signal.at("n")).into()]);
                let stop = hydro.render(node, None);
                hydro.unmount(stop);
                hydro.unset(&signal);
                Root::Node(node)
            });
            (probes.collect(), vec![Root::Template(site)])
        }),
        audit("bind + unmount (no unset)", |hydro, count| {
            let bound = hydro.object([("v", 0.into())]);
            let signal = hydro.reactive(bound);
            let probes = (0..count).map(|_| {
                let node = hydro.h("p", &[("bind", (&signal).into())], &[]);
                let unmount = hydro.render(node, None);
                hydro.unmount(unmount);
                Root::Node(node)
            });
            (probes.collect(), vec![signal.root().unwrap()])
        }),
        audit(
            "retained fragments release unmounted children",
            |hydro, count| {
                let shared = hydro.reactive(0);
                let site = hydro.template(&["<p>", "</p><i></i>"]);
                let mut roots = vec![Root::Template(site), shared.root().unwrap()];
                let mut probes = Vec::new();
                for _ in 0..count {
                    let fragment = hydro.html(site, &[(&shared).into()]);
                    probes.push(Root::Node(hydro.children(fragment)[0]));
                    let unmount = hydro.render(fragment, None);
                    hydro.unmount(unmount);
                    roots.push(Root::Node(fragment));
                }
                (probes, roots)
            },
        ),
        audit("retained watch stops release callbacks", |hydro, count| {
            retained_stops(hydro, count, true)
        }),
        audit(
            "retained observer stops release callbacks",
            |hydro, count| retained_stops(hydro, count, false),
        ),
        audit(
            "retained computed handles release getters",
            |hydro, count| {
                let shared = hydro.reactive(0);
                let mut roots = vec![shared.root().unwrap()];
                let mut probes = Vec::new();
                for index in 0..count {
                    let payload = payload(hydro, index);
                    let source = shared.clone();
                    let getter =
                        hydro.getter([payload], move |hydro, _, _| hydro.get_value(&source));
                    let derived = hydro.computed(getter);
                    hydro.unset(&derived);
                    probes.push(payload);
                    roots.push(derived.root().unwrap());
                }
                (probes, roots)
            },
        ),
        audit("retained resources release loaders", |hydro, count| {
            let mut roots = Vec::new();
            let mut probes = Vec::new();
            for index in 0..count {
                let payload = payload(hydro, index);
                let source = hydro.getter([], |_, _, _| Value::Undefined);
                let loader = hydro.getter([payload], |_, _, _| Value::Undefined);
                let resource = hydro.resource(source, loader);
                hydro.dispose_resource(resource);
                probes.push(payload);
                roots.push(Root::Resource(resource));
            }
            (probes, roots)
        }),
        audit("aborted pending requests release keys", |hydro, count| {
            let pending = hydro.promise();
            let mut resources = Vec::new();
            let mut probes = Vec::new();
            for index in 0..count {
                let key = payload(hydro, index);
                let Root::Proxy(proxy) = key else {
                    unreachable!()
                };
                let source = hydro.getter([key], move |_, _, _| proxy.into());
                let loader = hydro.getter([], move |_, _, _| pending.into());
                resources.push(hydro.resource(source, loader));
                probes.push(key);
            }
            hydro.flush();
            for resource in resources {
                hydro.dispose_resource(resource);
            }
            (probes, vec![Root::Promise(pending)])
        }),
        audit(
            "native handlers on retained unmounted nodes",
            |hydro, count| {
                let mut roots = Vec::new();
                let mut probes = Vec::new();
                for index in 0..count {
                    let payload = payload(hydro, index);
                    let click = hydro.handler("click", [payload], |_, _| {});
                    let button = hydro.h("button", &[("onclick", click.into())], &[]);
                    let unmount = hydro.render(button, None);
                    hydro.unmount(unmount);
                    probes.push(payload);
                    roots.push(Root::Node(button));
                }
                (probes, roots)
            },
        ),
        audit("unmount with a throwing cleanup", |hydro, count| {
            let shared = hydro.reactive(0);
            let mut probes = Vec::new();
            for _ in 0..count {
                let node = hydro.h("p", &[], &[(&shared).into()]);
                let cleanup = hydro.handler("throw", [], |_, _| resume_unwind(Box::new("cleanup")));
                hydro.on_cleanup(node, cleanup);
                let unmount = hydro.render(node, None);
                catch_unwind(AssertUnwindSafe(|| hydro.unmount(unmount))).unwrap_err();
                probes.push(Root::Node(node));
            }
            (probes, vec![shared.root().unwrap()])
        }),
        audit("hydration releases detached candidates", |hydro, count| {
            hydrated(hydro, count, false)
        }),
        audit(
            "hydration releases nodes with retained disposers",
            |hydro, count| hydrated(hydro, count, true),
        ),
        audit("hydration releases replaced roots", |hydro, count| {
            let label = hydro.reactive("server");
            let mut roots = vec![label.root().unwrap()];
            let mut probes = Vec::new();
            for _ in 0..count {
                let host = hydro.element("div");
                let server = hydro.text("server");
                hydro.append(host, server);
                let unmount = hydro.render(host, None);
                let slot = hydro.reactive("server");
                let candidate = hydro.h_fragment(&[(&slot).into()]);
                let dispose = hydro.hydrate(candidate, host).unwrap();
                let replacement = hydro.h("p", &[], &[(&label).into()]);
                hydro.set(&slot, replacement);
                probes.push(Root::Node(replacement));
                hydro.unmount(dispose);
                assert!(hydro.children(host).is_empty());
                roots.push(Root::Unmount(dispose));
                hydro.unset(&slot);
                hydro.unmount(unmount);
            }
            (probes, roots)
        }),
        audit("view unmount releases reactive data", |hydro, count| {
            let mut probes = Vec::new();
            for index in 0..count {
                let root = hydro.element("ul");
                let unmount = hydro.render(root, None);
                let Root::Proxy(row) = payload(hydro, index) else {
                    unreachable!()
                };
                let rows = hydro.array([row.into()]);
                let data = hydro.reactive(rows);
                let source = data.clone();
                hydro.view(root, &data, [], move |hydro, _, index| {
                    hydro.h("li", &[], &[(&source.at(index).at("index")).into()])
                });
                hydro.unmount(unmount);
                probes.push(Root::Proxy(rows));
            }
            (probes, Vec::new())
        }),
        audit(
            "detached node with one of two keys updated",
            |hydro, count| {
                let (first, second) = (hydro.reactive("a"), hydro.reactive("b"));
                let mut probes = Vec::new();
                for index in 0..count {
                    let props: [(&str, Slot); 2] =
                        [("x", (&first).into()), ("y", (&second).into())];
                    let node = hydro.h("p", &props, &[]);
                    let unmount = hydro.render(node, None);
                    hydro.detach(node);
                    hydro.set(&first, format!("n{index}"));
                    hydro.unmount(unmount);
                    probes.push(Root::Node(node));
                }
                (probes, vec![first.root().unwrap(), second.root().unwrap()])
            },
        ),
        audit("swap reactive rows, then unmount", |hydro, count| {
            let items: Vec<_> = (0..count)
                .map(|index| {
                    let Root::Proxy(item) = payload(hydro, index) else {
                        unreachable!()
                    };
                    item.into()
                })
                .collect();
            let items = hydro.array(items);
            let signal = hydro.reactive(items);
            let list = hydro.element("ul");
            let mut probes = Vec::new();
            for index in 0..count {
                let row = hydro.h("li", &[], &[(&signal.at(index).at("index")).into()]);
                hydro.append(list, row);
                probes.push(Root::Node(row));
            }
            let unmount = hydro.render(list, None);
            for index in (1..count).step_by(2) {
                let (left, right) = ((index - 1).to_string(), index.to_string());
                let values = [&left, &right].map(|key| hydro.get_key(items, key));
                let [first, second] = values;
                hydro.set_key(items, &left, second);
                hydro.set_key(items, &right, first);
            }
            hydro.unmount(unmount);
            (probes, vec![signal.root().unwrap()])
        }),
    ]
}

fn cleared_rows(hydro: &mut Hydro, count: usize, reset: bool) -> (Vec<Root>, Vec<Root>) {
    hydro.reuse_elements = false;
    let root = hydro.element("ul");
    hydro.render(root, None);
    let selected = hydro.reactive(-1);
    let array = hydro.array([]);
    let data = hydro.reactive(array);
    let site = hydro.template(&["<li class=", " bind=", ">", "</li>"]);
    let probes = Rc::new(RefCell::new(Vec::new()));
    let rows = probes.clone();
    let condition = selected.clone();
    let source = data.clone();
    let captures = [
        Root::Template(site),
        selected.root().unwrap(),
        data.root().unwrap(),
    ];
    hydro.view(root, &data, captures, move |h, item, index| {
        let Value::Object(item) = item else {
            unreachable!()
        };
        let class = h.ternary_with(&condition, vec![Root::Proxy(item)], move |h, value| {
            if value == h.get_key(item, "id") {
                "danger".into()
            } else {
                "".into()
            }
        });
        let row = source.at(index);
        let node = h.html(
            site,
            &[(&class).into(), (&row).into(), (&row.at("id")).into()],
        );
        let cleanup = h.handler("unset", [class.root().unwrap()], move |h, _| {
            h.unset(&class)
        });
        h.on_cleanup(node, cleanup);
        rows.borrow_mut().push(Root::Node(node));
        node
    });
    for cycle in 0..(count / 100).max(3) {
        if reset {
            hydro.set(&selected, Value::Null);
        }
        let items: Vec<_> = (0..25)
            .map(|index| {
                hydro
                    .object([("id", Value::Number((cycle * 25 + index) as f64))])
                    .into()
            })
            .collect();
        hydro.set_array(&data, items);
        hydro.set_array(&data, []);
        if reset {
            hydro.set(&selected, Value::Null);
        }
    }
    hydro.detach(root);
    (probes.take(), captures.to_vec())
}

fn retained_stops(hydro: &mut Hydro, count: usize, effect: bool) -> (Vec<Root>, Vec<Root>) {
    let shared = hydro.reactive(0);
    let mut roots = vec![shared.root().unwrap()];
    let mut probes = Vec::new();
    for index in 0..count {
        let payload = payload(hydro, index);
        let source = shared.clone();
        let callback = hydro.handler("callback", [payload], move |hydro, _| {
            hydro.get_value(&source);
        });
        let stop = if effect {
            hydro.watch_effect(callback)
        } else {
            hydro.observe(&shared, callback)
        };
        hydro.stop_observing(&stop);
        probes.push(payload);
        roots.push(Root::Subscription(stop));
    }
    (probes, roots)
}

/// Probes the candidates while hydrated, or the server nodes once disposed.
fn hydrated(hydro: &mut Hydro, count: usize, disposed: bool) -> (Vec<Root>, Vec<Root>) {
    let label = hydro.reactive("server");
    let markup = if disposed {
        "<p>server</p>"
    } else {
        "<section><input value=\"server\"><p>server</p></section>"
    };
    let server_site = hydro.template(&[markup]);
    let candidate_site = hydro.template(if disposed {
        &["<p>", "</p>"]
    } else {
        &["<section><input two-way=", "><p>", "</p></section>"]
    });
    let slots = vec![Slot::from(&label); if disposed { 1 } else { 2 }];
    let mut roots = vec![
        label.root().unwrap(),
        Root::Template(server_site),
        Root::Template(candidate_site),
    ];
    let mut probes = Vec::new();
    for _ in 0..count {
        let host = hydro.element("div");
        let server = hydro.html(server_site, &[]);
        hydro.append(host, server);
        let unmount = hydro.render(host, None);
        let candidate = hydro.html(candidate_site, &slots);
        let dispose = hydro.hydrate(candidate, host).expect("matching markup");
        roots.push(Root::Unmount(dispose));
        if disposed {
            hydro.unmount(dispose);
            hydro.unmount(unmount);
        }
        probes.push(Root::Node(if disposed { server } else { candidate }));
    }
    (probes, roots)
}

fn check_browser(iterations: usize, outcomes: &[Outcome]) {
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let npm = if cfg!(windows) { "npm.cmd" } else { "npm" };
    let result = Command::new(npm)
        .current_dir(manifest.parent().unwrap())
        .args(["--silent", "run", "bench:mem", "--", "--json"])
        .env("MEMORY_ITERATIONS", iterations.to_string())
        .output()
        .expect("start the Chromium memory benchmark with npm");
    let report: serde_json::Value =
        serde_json::from_slice(&result.stdout).unwrap_or_else(|error| {
            panic!(
                "cannot read Chromium memory report: {error}\n{}\n{}",
                String::from_utf8_lossy(&result.stdout),
                String::from_utf8_lossy(&result.stderr)
            );
        });
    let scenarios = report["results"]
        .as_array()
        .expect("missing Chromium memory scenarios");
    let mut expected: BTreeMap<_, _> = outcomes
        .iter()
        .map(|&(name, samples, alive)| (name, (samples, alive)))
        .collect();
    assert_eq!(expected.len(), outcomes.len(), "duplicate Rust workload");
    for scenario in scenarios {
        let name = scenario["name"].as_str().expect("missing workload name");
        let (samples, rust_alive) = expected.remove(name).unwrap_or_else(|| {
            panic!("missing Rust workload or duplicate browser scenario: {name}")
        });
        assert_eq!(
            scenario["n"].as_u64(),
            Some(iterations as u64),
            "iterations for {name}"
        );
        assert_eq!(
            scenario["samples"].as_u64(),
            Some(samples as u64),
            "probe count for {name}"
        );
        let chromium_alive = scenario["alive"]
            .as_u64()
            .expect("missing Chromium survivor count");
        assert_eq!(
            chromium_alive, rust_alive as u64,
            "Rust/Chromium survivor mismatch for {name}"
        );
        println!("Chromium matches: {name} ({chromium_alive}/{samples})");
    }
    assert!(
        expected.is_empty(),
        "missing browser scenarios: {expected:?}"
    );
    assert!(
        result.status.success() && report["pass"] == true,
        "Chromium memory benchmark failed: {report}"
    );
    let total_survivors: u64 = scenarios
        .iter()
        .map(|scenario| scenario["alive"].as_u64().expect("missing survivor count"))
        .sum();
    println!(
        "Full Chromium memory suite: {} scenarios, {total_survivors} total survivors",
        scenarios.len()
    );
}

fn main() {
    let mut iterations = None;
    let mut browser = false;
    for arg in std::env::args().skip(1) {
        if arg == "--browser" {
            browser = true;
        } else {
            assert!(
                iterations.is_none(),
                "usage: retention [iterations] [--browser]"
            );
            iterations = Some(arg.parse().expect("expected a positive iteration count"));
        }
    }
    let iterations = iterations.unwrap_or(1500);
    assert!(iterations > 0);
    let mut outcomes: Vec<_> = [
        Workload::RawDetach,
        Workload::ReplaceText,
        Workload::ReplaceFragment,
        Workload::EqualRender,
        Workload::MissingSelector,
        Workload::RetainedParserFragments,
    ]
    .into_iter()
    .filter_map(|workload| audit(workload, iterations))
    .collect();
    outcomes.extend([
        audit_listener_swaps(iterations),
        audit_reactive_node_replacements(iterations),
        audit_shared_node_slots(iterations),
        audit_object_replacement(iterations),
        audit_observer_stop(iterations, false),
        audit_observer_stop(iterations, true),
    ]);
    outcomes.extend(audit_current_runtime(iterations));
    if browser {
        check_browser(iterations, &outcomes);
    }
}
