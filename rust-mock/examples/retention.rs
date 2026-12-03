use hydro_mock::{Hydro, Node, Root, Value};
use std::{cell::Cell, path::Path, process::Command, rc::Rc};

#[derive(Clone, Copy)]
enum Workload {
    RawDetach,
    ReplaceText,
    ReplaceFragment,
    EqualRender,
    MissingSelector,
    RetainedParserFragments,
}

fn audit(workload: Workload, iterations: usize) -> Option<(&'static str, usize)> {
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
    (!matches!(workload, Workload::RawDetach)).then_some((label, survivors))
}

fn check_released(
    hydro: &mut Hydro,
    label: &'static str,
    probes: Vec<Root>,
    roots: &[Root],
) -> (&'static str, usize) {
    let samples = probes.len();
    hydro.collect(roots);
    let survivors = probes
        .into_iter()
        .filter(|&probe| match probe {
            Root::Node(node) => hydro.is_alive(node),
            _ => hydro.retainer_path(probe, roots).is_some(),
        })
        .count();
    println!("{label:42} {survivors:>5}/{samples} samples");
    assert_eq!(survivors, 0, "unexpected retention in {label}");
    (label, survivors)
}

fn audit_listener_swaps(iterations: usize) -> (&'static str, usize) {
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

fn audit_reactive_node_replacements(iterations: usize) -> (&'static str, usize) {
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

fn audit_object_replacement(iterations: usize) -> (&'static str, usize) {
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

fn audit_observer_stop(iterations: usize, effect: bool) -> (&'static str, usize) {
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

fn check_browser(iterations: usize, outcomes: &[(&str, usize)]) {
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
    for (name, rust_alive) in outcomes {
        let scenario = scenarios
            .iter()
            .find(|scenario| scenario["name"] == *name)
            .unwrap_or_else(|| panic!("missing Chromium scenario: {name}"));
        assert_eq!(
            scenario["n"].as_u64(),
            Some(iterations as u64),
            "iterations for {name}"
        );
        let chromium_alive = scenario["alive"]
            .as_u64()
            .expect("missing Chromium survivor count");
        assert_eq!(
            chromium_alive, *rust_alive as u64,
            "Rust/Chromium survivor mismatch for {name}"
        );
        println!("Chromium matches: {name} ({chromium_alive}/{iterations})");
    }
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
        audit_object_replacement(iterations),
        audit_observer_stop(iterations, false),
        audit_observer_stop(iterations, true),
    ]);
    if browser {
        check_browser(iterations, &outcomes);
    }
}
