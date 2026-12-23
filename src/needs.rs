//! `herdr-app needs`: what a lead agent needs from the person, shown by the
//! `needs` mod. It only touches files in `<app home>/needs`, so it works without
//! a window. Each file has one writer: `n3.json` this command, `n3.reply.json`
//! (drafts, what was sent, dismissed) the window.

use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const USAGE: &str = "\
herdr-app needs: what you need from the person, in the window's \"Needs you\" panel.
Run it in a Herdr terminal. Only a lead adds items (a sub-agent reports to its parent).

  herdr-app needs add --title <text> [item flags]    prints the new item's id
  herdr-app needs add --json                         the item as one JSON object on stdin
  herdr-app needs set <id> [item flags | --json]     change it (an answered item opens again)
  herdr-app needs done <id> [--answer <text>]        close it: settled, or no longer needed
  herdr-app needs ls [--all]                         this terminal's items as JSON (--all: closed too)

Item flags:
  --title <text>       one line
  --question <text>    Markdown; `-` reads it from stdin
  --option <label>     repeat for each choice; --about <text> after it describes that one
  --recommend <label>  the option you'd pick (repeat with --multi)
  --multi, --single    whether several options may be picked
  --file <path>        repeat: files or images to look at
  --kind <kind>        question (default) or review

--json takes: title, question, options (labels or {label, about}), recommend,
multi, files, kind.
";

const MAX_TITLE: usize = 200;
const MAX_QUESTION: usize = 16 * 1024;
const MAX_OPTIONS: usize = 12;
const MAX_ABOUT: usize = 500;
const MAX_FILES: usize = 12;
const MAX_ANSWER: usize = 8 * 1024;
const MAX_STDIN: u64 = 64 * 1024;
/// Per terminal, open and answered together.
const MAX_OPEN: usize = 50;
/// Closed items kept as history.
const KEEP_CLOSED: usize = 100;

type Result<T> = std::result::Result<T, String>;

#[derive(Serialize, Deserialize, Clone, Copy, Default, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
enum Kind {
    #[default]
    Question,
    Review,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
struct Choice {
    label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    about: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(default)]
struct Item {
    id: String,
    /// Raised by every `set`: an answer sent for an older one no longer counts.
    rev: u32,
    terminal: String,
    /// The terminal's creation time: its id could be used again after a wiped core.
    born: Option<u64>,
    /// Where it was asked, for when the terminal is gone.
    space: Option<String>,
    from: String,
    kind: Kind,
    title: String,
    question: String,
    options: Vec<Choice>,
    recommend: Vec<String>,
    multi: bool,
    files: Vec<String>,
    created_at: u64,
    updated_at: u64,
    closed_at: Option<u64>,
    answer: Option<String>,
}

/// The window's file, as far as this command reads it.
#[derive(Deserialize, Default)]
#[serde(default)]
struct Reply {
    sent: Option<Sent>,
    dismissed_at: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Sent {
    rev: u32,
    at: u64,
    picked: Vec<String>,
    text: String,
}

#[derive(Default)]
struct Place {
    space: Option<String>,
    born: Option<u64>,
    from: String,
}

/// What the command takes from its surroundings, so tests can give their own.
struct Env<'a> {
    dir: &'a Path,
    terminal: Option<String>,
    place: &'a dyn Fn(&str) -> Option<Place>,
    stdin: &'a mut dyn FnMut() -> Result<String>,
}

pub fn main(args: &[String]) -> i32 {
    let mut stdin = read_stdin;
    let dir = crate::mods::app_dir().join("needs");
    let mut env = Env { dir: &dir, terminal: std::env::var("HC_TERMINAL_ID").ok(), place: &ask_core, stdin: &mut stdin };
    match run(&mut env, args) {
        Ok(out) => {
            println!("{}", out.trim_end());
            0
        }
        Err(e) => {
            eprintln!("herdr-app needs: {e}");
            1
        }
    }
}

fn read_stdin() -> Result<String> {
    let stdin = std::io::stdin();
    if stdin.is_terminal() {
        return Err("nothing on stdin: pipe the text in".into());
    }
    let mut text = String::new();
    stdin.lock().take(MAX_STDIN + 1).read_to_string(&mut text).map_err(|e| format!("cannot read stdin: {e}"))?;
    if text.len() as u64 > MAX_STDIN {
        return Err("stdin is over 64 KiB".into());
    }
    Ok(text)
}

/// The terminal's space, creation time and name. A terminal outside any space
/// (a sub-agent's) takes its parent's.
fn ask_core(terminal: &str) -> Option<Place> {
    let get = |t: &str| {
        let args = ["get".to_owned(), t.to_owned(), "--json".to_owned()];
        let (code, out, _) = crate::mods::run_blocking("hc", &args, None, Duration::from_secs(5)).ok()?;
        (code == 0).then(|| serde_json::from_str::<Value>(&out).ok()).flatten()
    };
    let first = get(terminal)?;
    let text = |v: &Value, at: &str| v.pointer(at).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    let mut space = text(&first, "/labels/herdr.space");
    let mut parent = text(&first, "/parent");
    for _ in 0..4 {
        if space.is_some() {
            break;
        }
        let Some(record) = parent.and_then(|p| get(&p)) else { break };
        space = text(&record, "/labels/herdr.space");
        parent = text(&record, "/parent");
    }
    Some(Place {
        space,
        born: first["created_ms"].as_u64(),
        from: text(&first, "/name").or_else(|| text(&first, "/labels/where")).unwrap_or_default(),
    })
}

fn run(env: &mut Env, args: &[String]) -> Result<String> {
    let (command, rest) = args.split_first().map_or(("help", &[][..]), |(c, r)| (c.as_str(), r));
    if matches!(command, "help" | "-h" | "--help") || rest.iter().any(|a| a == "-h" || a == "--help") {
        return Ok(USAGE.into());
    }
    if !matches!(command, "add" | "set" | "done" | "ls") {
        return Err(format!("unknown command {command:?}; use add, set, done or ls (needs --help)"));
    }
    let terminal = env.terminal.clone().filter(|t| valid_terminal(t))
        .ok_or("run this inside a Herdr terminal ($HC_TERMINAL_ID is not set)")?;
    match command {
        "add" => add(env, terminal, rest),
        "set" => set(env, rest),
        "done" => done(env, rest),
        _ => ls(env, &terminal, rest),
    }
}

fn add(env: &mut Env, terminal: String, args: &[String]) -> Result<String> {
    let fields = fields(env, args)?;
    let place = (env.place)(&terminal);
    if place.is_none() {
        eprintln!("herdr-app needs: herdr-core didn't say where this terminal is; added without its space");
    }
    let place = place.unwrap_or_default();
    let store = Store::lock(env.dir)?;
    let open = store.items().iter().filter(|(item, reply)| item.terminal == terminal && state(item, reply) != "closed").count();
    if open >= MAX_OPEN {
        return Err(format!("this terminal already has {MAX_OPEN} open items; close some first (needs done)"));
    }
    let now = now();
    let mut item = Item { rev: 1, terminal, born: place.born, space: place.space, from: place.from, created_at: now, updated_at: now, ..Item::default() };
    apply(&mut item, fields)?;
    item.id = store.next_id()?;
    store.save(&item)?;
    store.prune();
    Ok(item.id)
}

fn set(env: &mut Env, args: &[String]) -> Result<String> {
    let (id, rest) = args.split_first().ok_or("which item? needs set <id> ...")?;
    let fields = fields(env, rest)?;
    let store = Store::lock(env.dir)?;
    let (mut item, reply) = store.load(id)?;
    if state(&item, &reply) == "closed" {
        return Err(format!("{id} is closed; add a new item"));
    }
    apply(&mut item, fields)?;
    item.rev += 1;
    item.updated_at = now();
    store.save(&item)?;
    Ok(item.id)
}

fn done(env: &mut Env, args: &[String]) -> Result<String> {
    let (id, rest) = args.split_first().ok_or("which item? needs done <id>")?;
    let mut answer = None;
    let mut rest = Flags(rest.iter());
    while let Some((flag, inline)) = rest.next() {
        match flag.as_str() {
            "--answer" => answer = Some(rest.value(&flag, inline)?),
            _ => return Err(format!("unknown argument {flag:?}; needs done <id> [--answer <text>]")),
        }
    }
    let answer = match answer.as_deref() {
        Some("-") => Some((env.stdin)()?),
        _ => answer,
    };
    let answer = answer.map(|a| block("--answer", &a, MAX_ANSWER)).transpose()?.filter(|a| !a.is_empty());
    let store = Store::lock(env.dir)?;
    let (mut item, _) = store.load(id)?;
    let now = now();
    item.closed_at.get_or_insert(now);
    item.answer = answer.or(item.answer);
    item.updated_at = now;
    store.save(&item)?;
    store.prune();
    Ok(item.id)
}

fn ls(env: &mut Env, terminal: &str, args: &[String]) -> Result<String> {
    let all = match args {
        [] => false,
        [flag] if flag == "--all" => true,
        _ => return Err("usage: needs ls [--all]".into()),
    };
    if !env.dir.is_dir() {
        return Ok("[]".into());
    }
    let born = (env.place)(terminal).and_then(|p| p.born);
    let list: Vec<Value> = Store::lock(env.dir)?.items().into_iter()
        .filter(|(item, _)| item.terminal == terminal && item.born.zip(born).is_none_or(|(a, b)| a == b))
        .filter(|(item, reply)| all || state(item, reply) != "closed")
        .map(|(item, reply)| describe(&item, &reply))
        .collect();
    serde_json::to_string_pretty(&list).map_err(|e| e.to_string())
}

fn describe(item: &Item, reply: &Reply) -> Value {
    let mut out = json!({
        "id": item.id, "state": state(item, reply), "kind": item.kind, "title": item.title, "question": item.question,
        "options": item.options, "recommend": item.recommend, "multi": item.multi, "files": item.files,
        "created_at": item.created_at, "updated_at": item.updated_at,
    });
    if let Some(sent) = reply.sent.as_ref().filter(|s| s.rev == item.rev) {
        out["sent"] = json!({ "at": sent.at, "picked": sent.picked, "text": sent.text });
    }
    if let Some(at) = item.closed_at.or(reply.dismissed_at) {
        out["closed_at"] = at.into();
        out["closed_by"] = if item.closed_at.is_some() { "lead" } else { "person" }.into();
    }
    if let Some(answer) = &item.answer {
        out["answer"] = answer.as_str().into();
    }
    out
}

fn state(item: &Item, reply: &Reply) -> &'static str {
    if item.closed_at.is_some() || reply.dismissed_at.is_some() {
        "closed"
    } else if reply.sent.as_ref().is_some_and(|s| s.rev == item.rev) {
        "answered"
    } else {
        "open"
    }
}

/// An item's fields as given to `add` or `set`: absent ones stay as they are.
#[derive(Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Fields {
    title: Option<String>,
    question: Option<String>,
    kind: Option<Kind>,
    options: Option<Vec<Value>>,
    recommend: Option<Value>,
    multi: Option<bool>,
    files: Option<Vec<String>>,
}

/// `--name value` or `--name=value`, one at a time.
struct Flags<'a>(std::slice::Iter<'a, String>);

impl Flags<'_> {
    fn next(&mut self) -> Option<(String, Option<String>)> {
        let arg = self.0.next()?;
        Some(match arg.split_once('=').filter(|_| arg.starts_with("--")) {
            Some((flag, value)) => (flag.into(), Some(value.into())),
            None => (arg.clone(), None),
        })
    }

    fn value(&mut self, flag: &str, inline: Option<String>) -> Result<String> {
        inline.or_else(|| self.0.next().cloned()).ok_or_else(|| format!("{flag} needs a value"))
    }
}

fn fields(env: &mut Env, args: &[String]) -> Result<Fields> {
    let mut out = Fields::default();
    let mut options: Vec<(String, Option<String>)> = Vec::new();
    let mut recommend: Vec<String> = Vec::new();
    let mut files: Vec<String> = Vec::new();
    let (mut from_json, mut given) = (false, false);
    let mut args = Flags(args.iter());
    while let Some((flag, inline)) = args.next() {
        match flag.as_str() {
            "--json" | "-" => from_json = true,
            "--multi" => out.multi = Some(true),
            "--single" => out.multi = Some(false),
            "--title" => out.title = Some(args.value(&flag, inline)?),
            "--question" => out.question = Some(args.value(&flag, inline)?),
            "--kind" => out.kind = Some(serde_json::from_value(args.value(&flag, inline)?.into()).map_err(|_| "--kind is question or review")?),
            "--option" => options.push((args.value(&flag, inline)?, None)),
            "--about" => {
                let about = args.value(&flag, inline)?;
                options.last_mut().ok_or("--about follows the --option it describes")?.1 = Some(about);
            }
            "--recommend" => recommend.push(args.value(&flag, inline)?),
            "--file" => files.push(args.value(&flag, inline)?),
            _ => return Err(format!("unknown argument {flag:?} (needs --help)")),
        }
        given |= !matches!(flag.as_str(), "--json" | "-");
    }
    if from_json {
        if given {
            return Err("with --json the whole item is on stdin: give no other item flags".into());
        }
        let text = (env.stdin)()?;
        return serde_json::from_str(&text).map_err(|e| format!("bad JSON on stdin: {e}"));
    }
    if !options.is_empty() {
        out.options = Some(options.into_iter().map(|(label, about)| json!({ "label": label, "about": about })).collect());
    }
    if !recommend.is_empty() {
        out.recommend = Some(json!(recommend));
    }
    if !files.is_empty() {
        out.files = Some(files);
    }
    if out.question.as_deref() == Some("-") {
        out.question = Some((env.stdin)()?);
    }
    if !given {
        return Err("nothing to add or change (needs --help)".into());
    }
    Ok(out)
}

/// Puts `fields` into `item`, checking sizes and that everything fits together.
fn apply(item: &mut Item, fields: Fields) -> Result<()> {
    if let Some(title) = fields.title {
        item.title = line("title", &title, MAX_TITLE)?;
    }
    if item.title.is_empty() {
        return Err("give it a --title".into());
    }
    if let Some(question) = fields.question {
        item.question = block("question", &question, MAX_QUESTION)?;
    }
    item.kind = fields.kind.unwrap_or(item.kind);
    item.multi = fields.multi.unwrap_or(item.multi);
    if let Some(options) = fields.options {
        if options.len() > MAX_OPTIONS {
            return Err(format!("at most {MAX_OPTIONS} options"));
        }
        let mut out: Vec<Choice> = Vec::new();
        for option in options {
            let choice: Choice = match option {
                Value::String(label) => Choice { label, about: None },
                other => serde_json::from_value(other).map_err(|_| r#"an option is "label" or {"label": …, "about": …}"#)?,
            };
            let label = line("option", &choice.label, MAX_TITLE)?;
            let about = choice.about.map(|a| block("about", &a, MAX_ABOUT)).transpose()?.filter(|a| !a.is_empty());
            if label.is_empty() || out.iter().any(|o| o.label == label) {
                return Err(format!("options need different, non-empty labels ({label:?})"));
            }
            out.push(Choice { label, about });
        }
        item.options = out;
    }
    let labels: Vec<&str> = item.options.iter().map(|o| o.label.as_str()).collect();
    match fields.recommend {
        Some(recommend) => {
            let list: Vec<String> = match recommend {
                Value::Null => Vec::new(),
                Value::String(one) => vec![one],
                other => serde_json::from_value(other).map_err(|_| "recommend is an option's label, or a list of them")?,
            };
            let list: Vec<String> = list.iter().map(|l| l.trim().to_owned()).collect();
            if let Some(unknown) = list.iter().find(|l| !labels.contains(&l.as_str())) {
                return Err(format!("--recommend {unknown:?} is not one of the options: {labels:?}"));
            }
            if list.len() > 1 && !item.multi {
                return Err("recommend one option, or add --multi".into());
            }
            item.recommend = list;
        }
        // New options or --single: drop what no longer fits.
        None => {
            item.recommend.retain(|r| labels.contains(&r.as_str()));
            if !item.multi {
                item.recommend.truncate(1);
            }
        }
    }
    if let Some(files) = fields.files {
        if files.len() > MAX_FILES {
            return Err(format!("at most {MAX_FILES} files"));
        }
        item.files = files.iter().map(|f| absolute(f)).collect::<Result<_>>()?;
    }
    Ok(())
}

fn absolute(file: &str) -> Result<String> {
    let path = std::path::absolute(file).map_err(|e| format!("bad file path {file:?}: {e}"))?;
    if !path.exists() {
        return Err(format!("no such file: {}", path.display()));
    }
    path.to_str().filter(|p| p.len() <= 4096 && !p.chars().any(char::is_control)).map(str::to_owned)
        .ok_or_else(|| format!("unusable file path: {}", path.display()))
}

/// One line of text. It ends up in a message pasted into a terminal.
fn line(name: &str, text: &str, max: usize) -> Result<String> {
    let text = text.trim();
    if text.chars().count() > max || text.chars().any(char::is_control) {
        return Err(format!("{name}: one line of at most {max} characters"));
    }
    Ok(text.to_owned())
}

/// Several lines, without control characters other than newlines and tabs.
fn block(name: &str, text: &str, max: usize) -> Result<String> {
    let text: String = text.replace("\r\n", "\n").chars().filter(|c| !c.is_control() || matches!(c, '\n' | '\t')).collect();
    let text = text.trim_matches('\n').trim_end();
    if text.len() > max {
        return Err(format!("{name} is over {max} bytes"));
    }
    Ok(text.to_owned())
}

fn valid_terminal(t: &str) -> bool {
    t.len() >= 2 && t.len() <= 16 && t.starts_with('t') && t.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// The number in an item id (`n12`): all that may name a file.
fn number(id: &str) -> Option<u64> {
    let digits = id.strip_prefix('n')?;
    (!digits.is_empty() && digits.len() <= 12 && !digits.starts_with('0') && digits.bytes().all(|b| b.is_ascii_digit()))
        .then(|| digits.parse().ok())
        .flatten()
}

fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// The folder, held against other `needs` commands until dropped.
struct Store {
    dir: PathBuf,
    _lock: std::fs::File,
}

impl Store {
    fn lock(dir: &Path) -> Result<Store> {
        let at = |e: std::io::Error| format!("cannot use {}: {e}", dir.display());
        std::fs::create_dir_all(dir).map_err(at)?;
        let lock = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(dir.join(".lock")).map_err(at)?;
        lock.lock().map_err(at)?;
        Ok(Store { dir: dir.to_owned(), _lock: lock })
    }

    fn read<T: for<'de> Deserialize<'de>>(&self, name: String) -> Option<T> {
        serde_json::from_str(&std::fs::read_to_string(self.dir.join(name)).ok()?).ok()
    }

    fn load(&self, id: &str) -> Result<(Item, Reply)> {
        let missing = || format!("no item {id:?} (needs ls --all)");
        number(id).ok_or_else(missing)?;
        let item: Item = self.read(format!("{id}.json")).filter(|i: &Item| i.id == id).ok_or_else(missing)?;
        Ok((item, self.read(format!("{id}.reply.json")).unwrap_or_default()))
    }

    fn numbers(&self) -> Vec<u64> {
        let mut out: Vec<u64> = std::fs::read_dir(&self.dir).into_iter().flatten().flatten()
            .filter_map(|e| number(e.file_name().to_str()?.strip_suffix(".json")?))
            .collect();
        out.sort_unstable();
        out
    }

    fn items(&self) -> Vec<(Item, Reply)> {
        self.numbers().into_iter().filter_map(|n| self.load(&format!("n{n}")).ok()).collect()
    }

    fn write(&self, name: &str, body: String) -> Result<()> {
        crate::persist::write_atomic(&self.dir.join(name), body).map_err(|e| format!("cannot write in {}: {e}", self.dir.display()))
    }

    fn save(&self, item: &Item) -> Result<()> {
        self.write(&format!("{}.json", item.id), serde_json::to_string_pretty(item).map_err(|e| e.to_string())?)
    }

    /// Ids count up and are never used again, so a lead's old note can't close a new item.
    fn next_id(&self) -> Result<String> {
        let saved: u64 = self.read(".next".into()).unwrap_or(1);
        let n = saved.max(self.numbers().last().map_or(1, |n| n + 1));
        self.write(".next", (n + 1).to_string())?;
        Ok(format!("n{n}"))
    }

    fn prune(&self) {
        let mut closed: Vec<(u64, String)> = self.items().into_iter()
            .filter_map(|(item, reply)| Some((item.closed_at.or(reply.dismissed_at)?, item.id)))
            .collect();
        closed.sort_unstable_by(|a, b| b.cmp(a));
        for (_, id) in closed.into_iter().skip(KEEP_CLOSED) {
            let _ = std::fs::remove_file(self.dir.join(format!("{id}.json")));
            let _ = std::fs::remove_file(self.dir.join(format!("{id}.reply.json")));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Scratch {
            let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
            Scratch(crate::test_tmp().join(format!("herdr-app-needs-{name}-{}-{stamp}", std::process::id())))
        }

        fn run_as(&self, terminal: Option<&str>, born: u64, input: &str, args: &[&str]) -> Result<String> {
            let place = |_: &str| Some(Place { space: Some("sp1".into()), born: Some(born), from: "lead".into() });
            let mut stdin = || Ok(input.to_owned());
            let dir = self.0.join("needs");
            let mut env = Env { dir: &dir, terminal: terminal.map(str::to_owned), place: &place, stdin: &mut stdin };
            run(&mut env, &args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>())
        }

        fn run(&self, args: &[&str]) -> Result<String> {
            self.run_as(Some("t3"), 7, "", args)
        }

        fn list(&self, args: &[&str]) -> Vec<Value> {
            serde_json::from_str(&self.run(args).unwrap()).unwrap()
        }

        fn reply(&self, id: &str, body: Value) {
            std::fs::write(self.0.join(format!("needs/{id}.reply.json")), body.to_string()).unwrap();
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn add_set_done_and_ls_follow_an_item_through_its_states() {
        let s = Scratch::new("states");
        assert_eq!(s.list(&["ls"]), Vec::<Value>::new());
        let id = s.run(&["add", "--title", "Which database?", "--option", "SQLite", "--about", "one file", "--option=Postgres", "--recommend", "SQLite"]).unwrap();
        assert_eq!(id, "n1");
        let item = &s.list(&["ls"])[0];
        assert_eq!((item["state"].as_str(), item["kind"].as_str(), item["multi"].as_bool()), (Some("open"), Some("question"), Some(false)));
        assert_eq!(item["options"], json!([{"label": "SQLite", "about": "one file"}, {"label": "Postgres"}]));
        assert_eq!(item["recommend"], json!(["SQLite"]));
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(s.0.join("needs/n1.json")).unwrap()).unwrap();
        assert_eq!((saved["terminal"].as_str(), saved["space"].as_str(), saved["born"].as_u64()), (Some("t3"), Some("sp1"), Some(7)));

        // What the window sends counts for the version it answered.
        s.reply("n1", json!({"draft": {"rev": 1}, "sent": {"rev": 1, "at": 5, "picked": ["Postgres"], "text": "please"}}));
        let item = &s.list(&["ls"])[0];
        assert_eq!(item["state"], "answered");
        assert_eq!(item["sent"], json!({"at": 5, "picked": ["Postgres"], "text": "please"}));
        s.run(&["set", "n1", "--option", "DuckDB"]).unwrap();
        let item = &s.list(&["ls"])[0];
        assert_eq!((item["state"].as_str(), item.get("sent")), (Some("open"), None));
        assert_eq!(item["recommend"], json!([]), "a recommendation that's no longer an option goes");

        s.run(&["done", "n1", "--answer", "told me in the terminal"]).unwrap();
        assert!(s.list(&["ls"]).is_empty());
        let item = &s.list(&["ls", "--all"])[0];
        assert_eq!((item["state"].as_str(), item["closed_by"].as_str(), item["answer"].as_str()), (Some("closed"), Some("lead"), Some("told me in the terminal")));
        assert!(s.run(&["set", "n1", "--title", "again"]).unwrap_err().contains("closed"));
    }

    #[test]
    fn json_and_stdin_give_long_text() {
        let s = Scratch::new("json");
        // As the item keeps it: on Windows that names the drive.
        let file = std::path::absolute(s.0.join("shot.png")).unwrap();
        std::fs::create_dir_all(&s.0).unwrap();
        std::fs::write(&file, b"png").unwrap();
        let item = json!({"title": "Review", "question": "# Look\r\n\u{1b}[31mhere\n", "kind": "review", "multi": true,
            "options": ["keep", {"label": "drop", "about": "why"}], "recommend": ["keep", "drop"], "files": [file.to_str().unwrap()]});
        let id = s.run_as(Some("t3"), 7, &item.to_string(), &["add", "--json"]).unwrap();
        let second = s.run_as(Some("t3"), 7, "line one\n\nline two\n", &["add", "--title", "Long", "--question", "-"]).unwrap();
        assert_eq!((id.as_str(), second.as_str()), ("n1", "n2"));
        let list = s.list(&["ls"]);
        assert_eq!(list[0]["question"], "# Look\n[31mhere");
        assert_eq!(list[0]["files"], json!([file.to_str().unwrap()]));
        assert_eq!(list[1]["question"], "line one\n\nline two");
        assert!(s.run_as(Some("t3"), 7, r#"{"title":"x","option":["a"]}"#, &["add", "--json"]).unwrap_err().contains("option"));
        assert!(s.run_as(Some("t3"), 7, "{}", &["add", "--json", "--title", "x"]).unwrap_err().contains("no other"));
    }

    #[test]
    fn bad_input_is_refused_and_writes_nothing() {
        let s = Scratch::new("bad");
        for (args, why) in [
            (vec!["add"], "nothing"),
            (vec!["add", "--question", "no title"], "--title"),
            (vec!["add", "--title", "two\nlines"], "one line"),
            (vec!["add", "--title", "x", "--option", "a", "--option", "a"], "different"),
            (vec!["add", "--title", "x", "--option", "a", "--recommend", "b"], "not one of"),
            (vec!["add", "--title", "x", "--option", "a", "--option", "b", "--recommend", "a", "--recommend", "b"], "--multi"),
            (vec!["add", "--title", "x", "--about", "a"], "follows"),
            (vec!["add", "--title", "x", "--file", "/no/such/file"], "no such file"),
            (vec!["add", "--title", "x", "--kind", "poll"], "question or review"),
            (vec!["add", "--title", "x", "--colour", "red"], "unknown argument"),
            (vec!["done", "../secrets"], "no item"),
            (vec!["done", "n01"], "no item"),
            (vec!["remove"], "unknown command"),
        ] {
            let error = s.run(&args).unwrap_err();
            assert!(error.contains(why), "{args:?}: {error}");
        }
        let long = "x".repeat(MAX_TITLE + 1);
        assert!(s.run(&["add", "--title", &long]).is_err());
        assert!(!s.0.join("needs/n1.json").exists());
        for terminal in [None, Some(""), Some("machine/t1"), Some("t../x")] {
            assert!(s.run_as(terminal, 7, "", &["ls"]).unwrap_err().contains("Herdr terminal"), "{terminal:?}");
        }
    }

    #[test]
    fn each_terminal_lists_its_own_items() {
        let s = Scratch::new("own");
        s.run(&["add", "--title", "mine"]).unwrap();
        s.run_as(Some("t4"), 8, "", &["add", "--title", "theirs"]).unwrap();
        assert_eq!(s.list(&["ls"]).len(), 1);
        // The same id on a core that started over is another terminal.
        assert_eq!(s.run_as(Some("t3"), 99, "", &["ls"]).unwrap(), "[]");
    }

    #[test]
    fn dismissed_items_close_and_history_is_limited() {
        let s = Scratch::new("history");
        let first = s.run(&["add", "--title", "dismiss me"]).unwrap();
        s.reply(&first, json!({"dismissed_at": 1}));
        assert!(s.list(&["ls"]).is_empty());
        assert_eq!(s.list(&["ls", "--all"])[0]["closed_by"], "person");
        for i in 0..KEEP_CLOSED {
            let id = s.run(&["add", "--title", &format!("item {i}")]).unwrap();
            s.run(&["done", &id]).unwrap();
        }
        assert!(!s.0.join(format!("needs/{first}.json")).exists(), "the oldest closed item goes");
        assert!(!s.0.join(format!("needs/{first}.reply.json")).exists());
        assert_eq!(s.list(&["ls", "--all"]).len(), KEEP_CLOSED);
        assert_eq!(s.run(&["add", "--title", "next"]).unwrap(), format!("n{}", KEEP_CLOSED + 2), "ids aren't reused");
        for i in 1..MAX_OPEN {
            s.run(&["add", "--title", &format!("open {i}")]).unwrap();
        }
        assert!(s.run(&["add", "--title", "one too many"]).unwrap_err().contains("open items"));
    }
}
