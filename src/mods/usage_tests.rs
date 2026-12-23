//! The Agent usage window (mods/usage) and its sidebar button.
use super::*;

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs()
}

/// Loads a mod, lets what it reads arrive, and describes it.
fn settled(cx: &mut TestAppContext, entry: &str, values: BTreeMap<String, Value>) -> (String, Rc<RefCell<Calls>>) {
    cx.update(herdr_shell::init);
    let staged = Staged::new();
    let calls = Rc::new(RefCell::new(Calls::default()));
    let policy = Policy::new()
        .with_storage_path(staged.0.join("store-usage.json"))
        .with_capabilities(Capabilities::new().storage(true).read_roots([staged.0.clone()]))
        .with_host_module(module(values, calls.clone())).unwrap();
    let window = cx.add_window(|_, _| Empty);
    let mut session = window.update(cx, |_, window, cx| {
        DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), staged.0.join(entry), policy, window, cx).unwrap()
    }).unwrap();
    cx.run_until_parked();
    let tree = window.update(cx, |_, window, cx| {
        let tree = session.describe(window, cx).unwrap();
        window.remove_window();
        tree
    }).unwrap();
    cx.run_until_parked();
    assert!(calls.borrow().unexpected.is_empty(), "{:?}", calls.borrow().unexpected);
    (tree, calls)
}

fn window_with(cx: &mut TestAppContext, accounts: Value) -> (String, Rc<RefCell<Calls>>) {
    let mut values = fixture(false, props(), updates("current", "current"));
    values.insert("usage.ls".into(), json!({"folder": "/fixture/usage", "accounts": accounts}));
    settled(cx, "mods/usage", values)
}

#[gpui::test]
fn each_account_shows_its_limits(cx: &mut TestAppContext) {
    let now = now();
    let limit = |label: &str, used: f64, resets: u64| json!({"id": label, "label": label, "used_percent": used, "resets_at": resets});
    let (tree, calls) = window_with(cx, json!([
        {"version": 1, "vendor": "claude", "account": "claude", "name": "Claude", "at": now,
         "limits": [limit("5-hour limit", 42.4, now + 2 * 3600 + 10 * 60 + 30), limit("Weekly limit", 81.0, now + 3 * 86400 + 4 * 3600 + 90)]},
        {"version": 1, "vendor": "claude", "account": "claude-b", "name": "Claude b", "custom_name": "Second", "at": now - 2 * 3600 - 30,
         "limits": [limit("Old limit", 97.0, now - 60)]},
        {"version": 1, "vendor": "ollama", "account": "local", "name": "Local AI", "hidden": true, "notes": ["Loaded: a-model"], "at": now},
    ]));
    for expected in ["Agent usage", "Claude", "Second", "42%", "81%", "resets in 2 h 10 min", "resets in 3 d 4 h", "0%", "reset", "as of 2 h ago", "1 hidden", "usage-close"] {
        assert!(tree.contains(expected), "{expected}: {tree}");
    }
    for absent in ["Claude b", "97%", "Local AI", "statusLine"] {
        assert!(!tree.contains(absent), "{absent}: {tree}");
    }
    assert_eq!(calls.borrow().shared.get("usage.window"), Some(&json!("o1")));
}

#[gpui::test]
fn without_records_it_explains_the_status_line(cx: &mut TestAppContext) {
    let (tree, _) = window_with(cx, json!([]));
    for expected in ["No usage recorded yet", "herdr-app usage claude", "~/.claude/settings.json", "usage-copy"] {
        assert!(tree.contains(expected), "{expected}: {tree}");
    }
}

#[gpui::test]
fn the_sidebar_has_its_button_when_folded_too(cx: &mut TestAppContext) {
    for (part, width) in [("foot", 268), ("agents", 44)] {
        let mut values = fixture(true, json!({"part": part}), updates("current", "current"));
        values.insert("checking".into(), json!(true));
        values.get_mut("layout").unwrap()["children"][0]["size"]["px"] = json!(width);
        let (tree, _) = settled(cx, "mods/sheet-side", values);
        assert!(tree.contains("sheet-usage"), "{part} {width}: {tree}");
    }
}

/// The real view, so the input's own Enter, Escape and blur are what's tested.
#[gpui::test]
fn enter_saves_a_new_name_and_escape_drops_it(cx: &mut TestAppContext) {
    use gpui::VisualTestContext;
    cx.update(herdr_shell::init);
    for (key, saved) in [("enter", vec![json!(["usage", "name", "claude", "claude", "Mine"])]), ("escape", vec![])] {
        let staged = Staged::new();
        let calls = Rc::new(RefCell::new(Calls::default()));
        let mut values = fixture(false, props(), updates("current", "current"));
        values.insert("usage.ls".into(), json!({"folder": "/fixture/usage", "accounts": [
            {"version": 1, "vendor": "claude", "account": "claude", "name": "Claude", "limits": [], "at": now()},
        ]}));
        herdr_shell::policy::set_default(Policy::new()
            .with_storage_path(staged.0.join("store-usage.json"))
            .with_capabilities(Capabilities::new().storage(true).read_roots([staged.0.clone()]))
            .with_host_module(module(values, calls.clone())).unwrap());
        let root = staged.wrapper("mods/usage", "cx.spawn(async (cx) => this.rename({ vendor: 'claude', account: 'claude', name: 'Claude' }, cx));");
        let runtime = ShellRuntime::new_isolated().unwrap();
        let window = cx.add_window(|window, cx| RootedView(runtime.try_load(&root, window, cx).unwrap()));
        let mut context = VisualTestContext::from_window(window.into(), cx);
        let settle = |context: &mut VisualTestContext| {
            for _ in 0..2 {
                context.run_until_parked();
                context.update(|window, cx| window.draw(cx).clear(cx));
            }
            context.run_until_parked();
        };
        settle(&mut context);
        // The whole name starts selected: typing replaces it.
        context.simulate_input("Mine");
        context.simulate_keystrokes(key);
        settle(&mut context);
        let named: Vec<Value> = calls.borrow().effects.iter()
            .filter(|(name, args)| name == "herdr-app" && args[0][1] == "name")
            .map(|(_, args)| args[0].clone()).collect();
        assert_eq!(named, saved, "{key}");
        context.update(|window, _| window.remove_window());
        context.run_until_parked();
    }
}
