//! Agent usage: how much of each account's limits is used and when they reset.
//! One JSON record per account, in a folder every workspace shares. Adapters
//! write records (`usage claude` is Claude Code's, `usage put` takes any other
//! vendor's); the window (`mods/usage`) reads them with `usage ls`. The format
//! is documented in defaults/AGENTS.md.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const HELP: &str = "\
Usage:
  herdr-app usage claude                            Claude Code's statusLine command: records its limits, prints nothing
  herdr-app usage put                               store one record read as JSON from stdin (other vendors)
  herdr-app usage ls                                the records, as JSON
  herdr-app usage name <vendor> <account> [name]    rename an account (no name: the default again)
  herdr-app usage hide|show <vendor> <account>      hide it from the window, or bring it back
";

/// A record is small; so is Claude Code's status line input.
const MAX_RECORD: u64 = 64 * 1024;
const MAX_INPUT: u64 = 1024 * 1024;
/// The year 9999, unix seconds.
const MAX_TIME: u64 = 253_402_300_799;
/// How long a window that stopped being reported still shows as reset.
const FORGET_AFTER: u64 = 7 * 24 * 60 * 60;
/// Claude Code's windows, in the order shown.
const CLAUDE_WINDOWS: [(&str, &str); 3] = [("five_hour", "5-hour limit"), ("seven_day", "Weekly limit"), ("spend_limit", "Spend limit")];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Limit {
    id: String,
    label: String,
    used_percent: f64,
    /// Unix seconds.
    resets_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Record {
    version: u32,
    vendor: String,
    account: String,
    /// The default name; the person's own is in names.json.
    name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    #[serde(default)]
    limits: Vec<Limit>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    notes: Vec<String>,
    /// When it was read, unix seconds.
    #[serde(default)]
    at: u64,
}

/// What the person chose for an account, in names.json by "vendor.account".
#[derive(Serialize, Deserialize, Default)]
struct Chosen {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    hidden: bool,
}

type Names = BTreeMap<String, Chosen>;

/// `herdr-app usage ...`: returns the exit code.
pub fn command(args: &[String]) -> i32 {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let result = match args.as_slice() {
        ["claude"] => {
            // A status line must never disturb Claude Code: no output, always 0.
            std::panic::set_hook(Box::new(|_| {}));
            let _ = std::panic::catch_unwind(claude_status_line);
            return 0;
        }
        ["put"] => read_stdin(MAX_RECORD).and_then(|body| put(&data_folder(), &body, now())),
        ["ls"] => list(&data_folder()).map(|records| _ = writeln!(io::stdout(), "{records}")),
        ["name", vendor, account, name @ ..] if name.len() <= 1 => {
            rename(&data_folder(), vendor, account, name.first().copied().unwrap_or_default())
        }
        [verb @ ("hide" | "show"), vendor, account] => choose(&data_folder(), vendor, account, |c| c.hidden = *verb == "hide"),
        ["-h" | "--help" | "help"] => {
            let _ = write!(io::stdout(), "{HELP}");
            return 0;
        }
        _ => {
            eprint!("herdr-app usage: unknown arguments\n\n{HELP}");
            return 2;
        }
    };
    match result {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("herdr-app usage: {error}");
            1
        }
    }
}

/// Shared by every workspace: accounts aren't per workspace. Beside, not in,
/// ~/.local/share/herdr-app: that is the Linux install, which updates replace.
fn data_folder() -> PathBuf {
    let var = |key: &str| std::env::var_os(key).map(PathBuf::from).filter(|p| p.is_absolute());
    var("XDG_DATA_HOME")
        .or_else(|| var("LOCALAPPDATA").filter(|_| cfg!(windows)))
        .unwrap_or_else(|| crate::mods::home().join(if cfg!(windows) { "AppData/Local" } else { ".local/share" }))
        .join("herdr-app-usage")
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn read_capped(from: impl Read, max: u64) -> Result<Vec<u8>, String> {
    let mut body = Vec::new();
    from.take(max + 1).read_to_end(&mut body).map_err(|e| e.to_string())?;
    if body.len() as u64 > max {
        return Err(format!("more than {max} bytes"));
    }
    Ok(body)
}

fn read_stdin(max: u64) -> Result<Vec<u8>, String> {
    let mut stdin = io::stdin().lock();
    let body = read_capped(&mut stdin, max);
    // The writer isn't left with a broken pipe.
    if body.is_err() {
        let _ = io::copy(&mut stdin, &mut io::sink());
    }
    body
}

/// An id names a file: lower case (some disks ignore case), no dots or separators.
fn is_id(text: &str, max: usize) -> bool {
    let plain = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    text.len() <= max && text.bytes().next().is_some_and(plain) && text.bytes().all(|b| plain(b) || b == b'-' || b == b'_')
}

/// Text the window shows: one line, not too long.
fn is_line(text: &str, max: usize) -> bool {
    !text.trim().is_empty() && text.chars().count() <= max && !text.chars().any(char::is_control)
}

fn require(ok: bool, what: &str) -> Result<(), String> {
    if ok { Ok(()) } else { Err(what.to_owned()) }
}

fn key_of(vendor: &str, account: &str) -> Result<String, String> {
    require(is_id(vendor, 32), "vendor: up to 32 of a-z 0-9 - _, starting with a letter or digit")?;
    require(is_id(account, 64), "account: up to 64 of a-z 0-9 - _, starting with a letter or digit")?;
    Ok(format!("{vendor}.{account}"))
}

impl Record {
    fn check(&self) -> Result<(), String> {
        require(self.version == 1, "version must be 1")?;
        key_of(&self.vendor, &self.account)?;
        require(is_line(&self.name, 80), "name: one line of up to 80 characters")?;
        require(self.source.as_ref().is_none_or(|s| is_line(s, 4096)), "source: one line of up to 4096 characters")?;
        require(self.limits.len() <= 16, "limits: at most 16")?;
        for (i, limit) in self.limits.iter().enumerate() {
            require(is_id(&limit.id, 40), "limit id: up to 40 of a-z 0-9 - _, starting with a letter or digit")?;
            require(self.limits[..i].iter().all(|other| other.id != limit.id), "limit ids must differ")?;
            require(is_line(&limit.label, 60), "limit label: one line of up to 60 characters")?;
            require((0.0..=100.0).contains(&limit.used_percent), "used_percent: 0 to 100")?;
            require(limit.resets_at <= MAX_TIME, "resets_at: unix seconds")?;
        }
        require(self.notes.len() <= 8 && self.notes.iter().all(|n| is_line(n, 200)), "notes: up to 8 lines of up to 200 characters")?;
        require(self.at <= MAX_TIME, "at: unix seconds")
    }

    fn file(&self) -> String {
        format!("{}.{}.json", self.vendor, self.account)
    }
}

/// One writer at a time: several sessions of an account report at once. Gives
/// up after a moment rather than hold Claude Code's status line.
fn lock(dir: &Path) -> Result<File, String> {
    let open = || {
        std::fs::create_dir_all(dir)?;
        OpenOptions::new().write(true).create(true).truncate(false).open(dir.join(".lock"))
    };
    let file = open().map_err(|e| format!("{}: {e}", dir.display()))?;
    for _ in 0..100 {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
            Err(TryLockError::Error(e)) => return Err(e.to_string()),
        }
    }
    Err("the records are busy".into())
}

fn write(path: PathBuf, value: &impl Serialize) -> Result<(), String> {
    let body = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    crate::persist::write_atomic(&path, body + "\n").map_err(|e| format!("{}: {e}", path.display()))
}

fn load(path: &Path) -> Option<Record> {
    let body = read_capped(File::open(path).ok()?, MAX_RECORD).ok()?;
    let record: Record = serde_json::from_slice(&body).ok()?;
    record.check().ok()?;
    (path.file_name()?.to_str()? == record.file()).then_some(record)
}

fn put(dir: &Path, body: &[u8], now: u64) -> Result<(), String> {
    let mut record: Record = serde_json::from_slice(body).map_err(|e| e.to_string())?;
    if record.at == 0 {
        record.at = now;
    }
    record.check()?;
    let _lock = lock(dir)?;
    write(dir.join(record.file()), &record)
}

fn names(dir: &Path) -> Names {
    let read = || read_capped(File::open(dir.join("names.json")).ok()?, MAX_INPUT).ok();
    read().and_then(|body| serde_json::from_slice(&body).ok()).unwrap_or_default()
}

/// The records, with what the person chose for each, and their folder (to watch).
fn list(dir: &Path) -> Result<String, String> {
    // The window watches the folder: there before the first record.
    let _ = std::fs::create_dir_all(dir);
    let mut records: Vec<Record> = match std::fs::read_dir(dir) {
        Ok(entries) => entries.flatten().filter_map(|e| load(&e.path())).collect(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("{}: {e}", dir.display())),
    };
    records.sort_by(|a, b| (&a.vendor, &a.account).cmp(&(&b.vendor, &b.account)));
    records.truncate(64);
    let names = names(dir);
    let accounts: Vec<Value> = records
        .iter()
        .map(|record| {
            let mut value = json!(record);
            if let Some(chosen) = names.get(&format!("{}.{}", record.vendor, record.account)) {
                if let Some(name) = &chosen.name {
                    value["custom_name"] = json!(name);
                }
                if chosen.hidden {
                    value["hidden"] = json!(true);
                }
            }
            value
        })
        .collect();
    Ok(json!({ "folder": dir.to_string_lossy(), "accounts": accounts }).to_string())
}

fn choose(dir: &Path, vendor: &str, account: &str, change: impl FnOnce(&mut Chosen)) -> Result<(), String> {
    let key = key_of(vendor, account)?;
    let _lock = lock(dir)?;
    require(dir.join(format!("{key}.json")).is_file(), "no such account")?;
    let mut names = names(dir);
    let chosen = names.entry(key.clone()).or_default();
    change(chosen);
    if chosen.name.is_none() && !chosen.hidden {
        names.remove(&key);
    }
    write(dir.join("names.json"), &names)
}

fn rename(dir: &Path, vendor: &str, account: &str, name: &str) -> Result<(), String> {
    let name = name.trim();
    require(name.is_empty() || is_line(name, 80), "name: one line of up to 80 characters")?;
    choose(dir, vendor, account, |c| c.name = (!name.is_empty()).then(|| name.to_owned()))
}

/// Claude Code runs this after each reply with its state as JSON on stdin.
fn claude_status_line() {
    let Ok(input) = read_stdin(MAX_INPUT) else { return };
    let home = crate::mods::home();
    let config = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()).map_or_else(|| home.join(".claude"), PathBuf::from);
    let _ = record_claude(&data_folder(), &input, &config, &home, now());
}

/// The limits in a status line input; nothing else of it is looked at.
fn claude_limits(input: &[u8], now: u64) -> Vec<Limit> {
    let Ok(input) = serde_json::from_slice::<Value>(input) else { return Vec::new() };
    CLAUDE_WINDOWS
        .iter()
        .filter_map(|&(id, label)| {
            let window = &input["rate_limits"][id];
            let used = window["used_percentage"].as_f64()?;
            let resets = window["resets_at"].as_f64().filter(|t| *t > now as f64 && *t <= MAX_TIME as f64)?;
            let label = match window["period"].as_str() {
                Some("daily") => "Daily spend limit",
                Some("weekly") => "Weekly spend limit",
                Some("monthly") => "Monthly spend limit",
                _ => label,
            };
            // A spend limit goes past 100 once exceeded.
            Some(Limit { id: id.into(), label: label.into(), used_percent: used.clamp(0.0, 100.0), resets_at: resets as u64 })
        })
        .collect()
}

/// The stored limits updated by a report, and whether the report is behind
/// them (a session that sat idle still has old numbers).
fn merge(old: &[Limit], new: &[Limit], now: u64) -> (Vec<Limit>, bool) {
    let mut behind = false;
    let limits = CLAUDE_WINDOWS
        .iter()
        .filter_map(|&(id, _)| match (old.iter().find(|l| l.id == id), new.iter().find(|l| l.id == id)) {
            // The later window wins; within one window, use only grows.
            (Some(old), Some(new)) if (new.resets_at, new.used_percent) < (old.resets_at, old.used_percent) => {
                behind = true;
                Some(old.clone())
            }
            (_, Some(new)) => Some(new.clone()),
            // Not reported: kept until it resets, then 0.
            (Some(old), None) => (old.resets_at.saturating_add(FORGET_AFTER) > now).then(|| {
                let used_percent = if old.resets_at > now { old.used_percent } else { 0.0 };
                Limit { used_percent, ..old.clone() }
            }),
            (None, None) => None,
        })
        .collect();
    (limits, behind)
}

/// A Claude account is its config folder: its id and default name come from
/// the folder's name (`~/.claude-work`: "claude-work", "Claude work").
fn claude_account(folder: &Path, home: &Path) -> (String, String) {
    let file = folder.file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let base = file.trim_start_matches('.');
    let slug: String = base.chars().map(|c| if c.is_ascii_alphanumeric() || c == '_' { c.to_ascii_lowercase() } else { '-' }).take(40).collect();
    let slug = slug.trim_start_matches(['-', '_']);
    let slug = if slug.is_empty() { "claude" } else { slug };
    // Any folder but a plain `~/.name` gets a hash of its path (FNV-1a), so two never share a record.
    let id = if folder.parent() == Some(home) && file == format!(".{slug}") {
        slug.to_owned()
    } else {
        let hash = folder.as_os_str().as_encoded_bytes().iter().fold(0x811c_9dc5u32, |h, &b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193));
        format!("{slug}-{hash:08x}")
    };
    let words: String = base.replace(['-', '_', '.'], " ").chars().filter(|c| !c.is_control()).take(80).collect();
    let mut chars = words.trim().chars();
    let name = chars.next().map_or_else(|| "Claude".into(), |first| first.to_uppercase().chain(chars).take(80).collect());
    (id, name)
}

fn record_claude(dir: &Path, input: &[u8], config: &Path, home: &Path, now: u64) -> Result<(), String> {
    let new = claude_limits(input, now);
    if new.is_empty() {
        return Ok(());
    }
    // Without a trailing slash or `./`: one folder, one account.
    let config: PathBuf = std::path::absolute(config).map_err(|e| e.to_string())?.components().collect();
    let (account, name) = claude_account(&config, home);
    let source = Some(config.to_string_lossy().into_owned());
    let _lock = lock(dir)?;
    let old = load(&dir.join(format!("claude.{account}.json")));
    let (limits, behind) = merge(old.as_ref().map_or(&[], |o| &o.limits), &new, now);
    if let Some(old) = &old
        && old.limits == limits
        && old.name == name
        && old.source == source
        // Unchanged: only the reading's age, once a minute, and never from old numbers.
        && (behind || now <= old.at.saturating_add(60))
    {
        return Ok(());
    }
    let record = Record { version: 1, vendor: "claude".into(), account, name, source, limits, notes: Vec::new(), at: now };
    record.check()?;
    write(dir.join(record.file()), &record)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    const NOW: u64 = 1_800_000_000;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let name = format!("herdr-usage-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
            let path = crate::test_tmp().join(name);
            let _ = std::fs::remove_dir_all(&path);
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn home() -> PathBuf {
        std::env::temp_dir().join("someone")
    }

    fn report(windows: &[(&str, f64, u64)]) -> Vec<u8> {
        let limits: serde_json::Map<String, Value> = windows.iter().map(|&(id, used, resets)| (id.to_owned(), json!({ "used_percentage": used, "resets_at": resets }))).collect();
        json!({ "rate_limits": limits }).to_string().into_bytes()
    }

    fn feed(dir: &Path, windows: &[(&str, f64, u64)], now: u64) {
        record_claude(dir, &report(windows), &home().join(".claude"), &home(), now).unwrap();
    }

    fn stored(dir: &Path) -> Record {
        load(&dir.join("claude.claude.json")).unwrap()
    }

    fn percents(dir: &Path) -> Vec<(String, f64)> {
        stored(dir).limits.into_iter().map(|l| (l.id, l.used_percent)).collect()
    }

    #[test]
    fn claude_records_only_limits_times_and_the_folder() {
        let dir = Scratch::new();
        let input = json!({
            "session_id": "SECRET-session", "transcript_path": "/SECRET/transcript.jsonl", "cwd": "/SECRET/project",
            "model": { "display_name": "SECRET-model" }, "cost": { "total_cost_usd": 12.5 },
            "rate_limits": {
                "five_hour": { "used_percentage": 23.5, "resets_at": NOW + 100 },
                "seven_day": { "used_percentage": 41, "resets_at": NOW + 1000 },
                "spend_limit": { "used_percentage": 130.0, "resets_at": NOW + 2000, "used_usd": 65.0, "limit_usd": 50.0, "period": "monthly" },
                "other_window": { "used_percentage": 1, "resets_at": NOW + 1 }
            }
        });
        record_claude(&dir.0, input.to_string().as_bytes(), &home().join(".claude"), &home(), NOW).unwrap();
        let text = std::fs::read_to_string(dir.0.join("claude.claude.json")).unwrap();
        assert!(!text.contains("SECRET") && !text.contains("usd") && !text.contains("other_window"), "{text}");
        let record = stored(&dir.0);
        assert_eq!((record.vendor.as_str(), record.account.as_str(), record.name.as_str(), record.at), ("claude", "claude", "Claude", NOW));
        assert_eq!(record.source.as_deref(), Some(home().join(".claude").to_str().unwrap()));
        let limits: Vec<_> = record.limits.iter().map(|l| (l.label.as_str(), l.used_percent, l.resets_at - NOW)).collect();
        assert_eq!(limits, [("5-hour limit", 23.5, 100), ("Weekly limit", 41.0, 1000), ("Monthly spend limit", 100.0, 2000)]);
    }

    #[test]
    fn input_without_limits_changes_nothing() {
        let dir = Scratch::new();
        for input in ["", "not json", "[]", "{}", r#"{"rate_limits":{}}"#, r#"{"rate_limits":"no"}"#, r#"{"rate_limits":{"five_hour":{"used_percentage":null,"resets_at":1900000000}}}"#] {
            record_claude(&dir.0, input.as_bytes(), &home().join(".claude"), &home(), NOW).unwrap();
        }
        assert!(!dir.0.exists());
        feed(&dir.0, &[("five_hour", 10.0, NOW + 100)], NOW);
        record_claude(&dir.0, b"{}", &home().join(".claude"), &home(), NOW + 500).unwrap();
        assert_eq!(stored(&dir.0).at, NOW);
    }

    #[test]
    fn an_idle_sessions_older_numbers_lose() {
        let dir = Scratch::new();
        feed(&dir.0, &[("five_hour", 40.0, NOW + 100), ("seven_day", 20.0, NOW + 5000)], NOW);
        // Same window, lower; an earlier window, higher.
        feed(&dir.0, &[("five_hour", 30.0, NOW + 100), ("seven_day", 90.0, NOW + 4000)], NOW + 70);
        assert_eq!(percents(&dir.0), [("five_hour".into(), 40.0), ("seven_day".into(), 20.0)]);
        assert_eq!(stored(&dir.0).at, NOW, "old numbers don't make the reading young");
        // A later window wins, even when lower.
        feed(&dir.0, &[("five_hour", 2.0, NOW + 9000), ("seven_day", 21.0, NOW + 5000)], NOW + 80);
        assert_eq!(percents(&dir.0), [("five_hour".into(), 2.0), ("seven_day".into(), 21.0)]);
        assert_eq!(stored(&dir.0).at, NOW + 80);
    }

    #[test]
    fn an_unchanged_reading_is_rewritten_only_after_a_minute() {
        let dir = Scratch::new();
        let windows = [("five_hour", 40.0, NOW + 1000)];
        feed(&dir.0, &windows, NOW);
        feed(&dir.0, &windows, NOW + 60);
        assert_eq!(stored(&dir.0).at, NOW);
        feed(&dir.0, &windows, NOW + 61);
        assert_eq!(stored(&dir.0).at, NOW + 61);
    }

    #[test]
    fn a_missing_window_stays_until_it_resets() {
        let dir = Scratch::new();
        feed(&dir.0, &[("five_hour", 40.0, NOW + 100), ("seven_day", 20.0, NOW + 5000)], NOW);
        let week = [("seven_day", 22.0, NOW + 5000)];
        feed(&dir.0, &week, NOW + 50);
        assert_eq!(percents(&dir.0), [("five_hour".into(), 40.0), ("seven_day".into(), 22.0)]);
        // Reset: the old number goes, the window stays at 0.
        feed(&dir.0, &week, NOW + 200);
        assert_eq!(percents(&dir.0), [("five_hour".into(), 0.0), ("seven_day".into(), 22.0)]);
        assert_eq!(stored(&dir.0).limits[0].resets_at, NOW + 100);
        // A week later it's gone.
        feed(&dir.0, &[("seven_day", 1.0, NOW + 2 * FORGET_AFTER)], NOW + 100 + FORGET_AFTER);
        assert_eq!(percents(&dir.0), [("seven_day".into(), 1.0)]);
        // A report whose window already reset counts as not having it.
        feed(&dir.0, &[("five_hour", 99.0, NOW), ("seven_day", 2.0, NOW + 2 * FORGET_AFTER)], NOW + 100 + FORGET_AFTER);
        assert_eq!(percents(&dir.0), [("seven_day".into(), 2.0)]);
    }

    #[test]
    fn sessions_writing_at_once_keep_the_highest_number() {
        let dir = Scratch::new();
        std::thread::scope(|scope| {
            for used in 1..=12 {
                let dir = &dir.0;
                scope.spawn(move || feed(dir, &[("five_hour", used as f64, NOW + 100)], NOW));
            }
        });
        assert_eq!(percents(&dir.0), [("five_hour".into(), 12.0)]);
    }

    #[test]
    fn an_account_is_its_config_folder() {
        let account = |path: PathBuf| claude_account(&path, &home());
        assert_eq!(account(home().join(".claude")), ("claude".into(), "Claude".into()));
        assert_eq!(account(home().join(".claude-work")), ("claude-work".into(), "Claude work".into()));
        assert_eq!(account(home().join(".claude_b")), ("claude_b".into(), "Claude b".into()));
        let others = [home().join("claude"), home().join(".Claude"), home().join("x/.claude"), home().join(".claude.work"), home().join("..")];
        let mut ids: Vec<String> = others.into_iter().map(|p| account(p).0).collect();
        assert!(ids.iter().all(|id| is_id(id, 64) && id.len() > 9), "{ids:?}");
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), 5);
        let dir = Scratch::new();
        for folder in [".claude-work", ".claude-work/", "./.claude-work"] {
            record_claude(&dir.0, &report(&[("five_hour", 1.0, NOW + 1)]), &home().join(folder), &home(), NOW).unwrap();
        }
        let listed: Value = serde_json::from_str(&list(&dir.0).unwrap()).unwrap();
        assert_eq!(listed["accounts"].as_array().unwrap().len(), 1, "{listed}");
    }

    fn other() -> Value {
        json!({ "version": 1, "vendor": "ollama", "account": "local", "name": "Local AI", "notes": ["model: tiny"] })
    }

    #[test]
    fn put_stores_only_a_valid_record() {
        let dir = Scratch::new();
        let try_put = |value: &Value| put(&dir.0, value.to_string().as_bytes(), NOW);
        let limit = json!({ "id": "day", "label": "Daily", "used_percent": 5, "resets_at": NOW });
        let bad: [(&str, Value); 14] = [
            ("version", json!(2)),
            ("vendor", json!("../x")),
            ("vendor", json!("a.b")),
            ("account", json!("Local")),
            ("account", json!("")),
            ("account", json!("-x")),
            ("name", json!("two\nlines")),
            ("name", json!("n".repeat(81))),
            ("source", json!("")),
            ("limits", json!([limit, limit])),
            ("limits", json!([{ "id": "d", "label": "D", "used_percent": 101, "resets_at": 1 }])),
            ("limits", json!([{ "id": "d", "label": "D", "used_percent": 1, "resets_at": -1 }])),
            ("notes", json!(vec!["n"; 9])),
            ("unknown", json!(1)),
        ];
        for (field, value) in bad {
            let mut record = other();
            record[field] = value;
            assert!(try_put(&record).is_err(), "{field}: {record}");
        }
        assert!(put(&dir.0, b"{", NOW).is_err());
        assert!(!dir.0.exists());
        try_put(&other()).unwrap();
        let record = load(&dir.0.join("ollama.local.json")).unwrap();
        assert_eq!((record.at, record.notes.len(), record.limits.len()), (NOW, 1, 0));
    }

    #[test]
    fn names_and_hiding_are_kept_beside_the_records() {
        let dir = Scratch::new();
        assert_eq!(serde_json::from_str::<Value>(&list(&dir.0).unwrap()).unwrap()["accounts"], json!([]));
        put(&dir.0, other().to_string().as_bytes(), NOW).unwrap();
        feed(&dir.0, &[("five_hour", 1.0, NOW + 1)], NOW);
        std::fs::write(dir.0.join("claude.broken.json"), "{").unwrap();
        std::fs::write(dir.0.join("claude.claude.json.tmp.1.0"), "{").unwrap();
        assert!(rename(&dir.0, "claude", "nobody", "X").is_err());
        assert!(rename(&dir.0, "claude", "claude", "a\nb").is_err());
        rename(&dir.0, "claude", "claude", "  Mine  ").unwrap();
        choose(&dir.0, "ollama", "local", |c| c.hidden = true).unwrap();
        let listed: Value = serde_json::from_str(&list(&dir.0).unwrap()).unwrap();
        let accounts = listed["accounts"].as_array().unwrap();
        assert_eq!(listed["folder"], json!(dir.0.to_string_lossy()));
        assert_eq!(accounts.len(), 2, "{listed}");
        assert_eq!((&accounts[0]["name"], &accounts[0]["custom_name"], &accounts[0]["hidden"]), (&json!("Claude"), &json!("Mine"), &Value::Null));
        assert_eq!((&accounts[1]["account"], &accounts[1]["hidden"]), (&json!("local"), &json!(true)));
        // A new report keeps the person's choice.
        feed(&dir.0, &[("five_hour", 2.0, NOW + 1)], NOW);
        rename(&dir.0, "claude", "claude", "").unwrap();
        choose(&dir.0, "ollama", "local", |c| c.hidden = false).unwrap();
        assert_eq!(std::fs::read_to_string(dir.0.join("names.json")).unwrap().trim(), "{}");
    }
}
