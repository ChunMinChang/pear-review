//! Local agent entry point. The editor imports the request into its own profile.
mod review_record;
mod terminal;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    io::{self, Read},
    os::unix::fs::DirBuilderExt,
    path::{Path, PathBuf},
    process::{self, Command},
    thread,
    time::{Duration, Instant},
};

const HELP: &str = "\
pear-review review [--repo DIR] [--editor code|codium|PATH] [--title TITLE]
              [--patch FILE|- | --staged | --head REV] [--base REV]
              [--comment TEXT | --comment-file FILE|-] [--suggestion FILE|-]
              [--drafts FILE|-] [--session codex:ID|claude:ID]
              [--terminal] [--url HOSTED_REVIEW_URL]
pear-review feedback REVIEW_ID
pear-review update REVIEW_ID [--working | --patch FILE|- | --staged | --head REV]
              [--base REV] [--drafts FILE|-] [--addressed MESSAGE_ID ...]
              [--if-version N] [--editor code|codium|PATH]

Open the working tree by default. --patch supplies the code under review.
--suggestion supplies a proposed unified diff against that reviewed code.
--drafts is a JSON array. Example:
  [{\"path\":\"app.ts\",\"line\":4,\"body\":\"Use the shared default\",\"replacement\":\"return defaultValue;\"}]
Lines are 1-based. Each draft may instead carry a unified diff in its patch field.
Use '-' for one input on stdin. Returns the review ID after the editor opens it.
--terminal keeps reviewer feedback local for the original agent. feedback reads
the saved threads, pending message IDs and suggestions as JSON, including offline.
update refreshes or reopens that same review. By default it refreshes its original
source. Supply a fresh --patch for revised patch content, or --working for checkout edits.
In --drafts include threadId to revise a proposed comment in place, with an optional
patch or replacement. clearSuggestion removes its draft patch. Repeat --addressed
for each feedback message handled. --if-version uses the version from feedback.
Use --url with --terminal to draft comments for a GitHub or Differential review.";

type Result<T> = std::result::Result<T, String>;
fn input(path: &str, stdin_used: &mut bool) -> Result<String> {
    if path != "-" {
        return fs::read_to_string(path).map_err(|e| format!("{path}: {e}"));
    }
    if *stdin_used {
        return Err("Only one input may read stdin".into());
    }
    *stdin_used = true;
    let mut text = String::new();
    io::stdin()
        .read_to_string(&mut text)
        .map_err(|e| e.to_string())?;
    Ok(text)
}
struct Delivery(PathBuf);
impl Drop for Delivery {
    fn drop(&mut self) {
        for file in [
            "open.pear-review",
            "request.json",
            "reply.json",
            "reply.tmp",
        ] {
            let _ = fs::remove_file(self.0.join(file));
        }
        let _ = fs::remove_dir(&self.0);
    }
}
fn launch() -> Result<()> {
    let mut args = env::args().skip(1);
    let command = args.next();
    if command.as_deref() == Some("--help") || command.as_deref() == Some("-h") {
        println!("{HELP}");
        return Ok(());
    }
    let update = command.as_deref() == Some("update");
    let feedback = command.as_deref() == Some("feedback");
    if !update && !feedback && command.as_deref() != Some("review") {
        return Err(HELP.into());
    }
    let review_id = if update || feedback {
        let id = args.next().ok_or("Supply the terminal review ID")?;
        if matches!(id.as_str(), "-h" | "--help") {
            println!("{HELP}");
            return Ok(());
        }
        terminal::validate_id(&id)?;
        if feedback {
            if args.next().is_some() {
                return Err("Usage: pear-review feedback REVIEW_ID".into());
            }
            return terminal::feedback(&id);
        }
        Some(id)
    } else {
        None
    };
    let handle = review_id.as_deref().map(terminal::handle).transpose()?;
    let mut addressed = Vec::new();
    let mut opts = HashMap::new();
    while let Some(key) = args.next() {
        let value = match key.as_str() {
            "-h" | "--help" => {
                println!("{HELP}");
                return Ok(());
            }
            "--addressed" if update => {
                let id = args.next().ok_or("Missing value for --addressed")?;
                terminal::validate_id(&id)
                    .map_err(|_| "Expected a feedback message ID from pear-review feedback")?;
                addressed.push(id);
                continue;
            }
            "--terminal" if !update => String::new(),
            "--working" if update => String::new(),
            "--if-version" if update => args.next().ok_or("Missing version")?,
            "--url" if !update => args.next().ok_or("Missing hosted review URL")?,
            "--staged" => String::new(),
            "--repo" | "--editor" | "--title" | "--patch" | "--base" | "--head" | "--comment"
            | "--comment-file" | "--suggestion" | "--drafts" | "--session" => args
                .next()
                .ok_or_else(|| format!("Missing value for {key}"))?,
            _ => {
                return Err(format!(
                    "Unknown option {key}. Run pear-review review --help."
                ))
            }
        };
        if opts.insert(key.clone(), value).is_some() {
            return Err(format!("Repeated option {key}"));
        }
    }
    let get = |key: &str| opts.get(key).map(String::as_str);
    let terminal = get("--terminal").is_some() || update;
    if update && (get("--session").is_some() || get("--title").is_some()) {
        return Err("Set the title and session at launch.".into());
    }
    if get("--url").is_some() && !terminal {
        return Err("--url requires --terminal".into());
    }
    if ["--patch", "--head", "--staged", "--working", "--url"]
        .iter()
        .filter(|k| get(k).is_some())
        .count()
        > 1
    {
        return Err("Choose a single review source".into());
    }
    if get("--base").is_some()
        && ["--working", "--staged", "--url"]
            .iter()
            .any(|key| get(key).is_some())
    {
        return Err("This review source does not accept --base".into());
    }
    if get("--comment").is_some() && get("--comment-file").is_some() {
        return Err("Choose --comment or --comment-file".into());
    }
    let output = Command::new("git")
        .args([
            "-C",
            get("--repo")
                .or_else(|| handle.as_ref()?.get("repo")?.as_str())
                .unwrap_or("."),
            "rev-parse",
            "--show-toplevel",
        ])
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().into());
    }
    let repo = fs::canonicalize(
        String::from_utf8(output.stdout)
            .map_err(|e| e.to_string())?
            .trim_end_matches('\n'),
    )
    .map_err(|e| e.to_string())?;
    let mut stdin_used = false;
    let base = get("--base").unwrap_or("HEAD");
    if let Some(h) = &handle {
        if Some(repo.as_path()) != h["repo"].as_str().map(Path::new) {
            return Err("Review belongs to another repository".into());
        }
    }
    let source = if let Some(url) = get("--url") {
        json!({"mode":"hosted","url":url})
    } else if let Some(file) = get("--patch") {
        json!({"mode":"patch","base":base,"patch":input(file,&mut stdin_used)?})
    } else if let Some(head) = get("--head") {
        json!({"mode":"compare","base":base,"head":head})
    } else if get("--base").is_some() {
        json!({"mode":"compare","base":base,"head":base})
    } else if get("--staged").is_some() {
        json!({"mode":"staged"})
    } else if update && get("--working").is_none() {
        Value::Null
    } else {
        json!({"mode":"working"})
    };
    let mut drafts: Vec<Value> = if let Some(path) = get("--drafts") {
        serde_json::from_str(&input(path, &mut stdin_used)?)
            .map_err(|e| format!("Invalid --drafts JSON: {e}"))?
    } else {
        Vec::new()
    };
    let comment = match get("--comment-file") {
        Some(file) => Some(input(file, &mut stdin_used)?),
        None => get("--comment").map(str::to_owned),
    };
    if comment.is_some() || get("--suggestion").is_some() {
        let mut draft = json!({"body":comment.unwrap_or_else(||"Suggested change".into())});
        if let Some(file) = get("--suggestion") {
            draft["patch"] = json!(input(file, &mut stdin_used)?)
        }
        drafts.insert(0, draft);
    }
    let session = if let Some(raw) = get("--session") {
        let (provider, id) = raw
            .split_once(':')
            .ok_or("Expected --session codex:ID or claude:ID")?;
        if !["codex", "claude"].contains(&provider) || id.is_empty() || id.starts_with('-') {
            return Err("Invalid agent session".into());
        }
        json!({provider:id})
    } else {
        json!({})
    };
    // A private temporary directory keeps conversation and patch text out of the
    // editor's argv. The visible document contains only the opening message.
    let temp = Path::new("/tmp")
        .canonicalize()
        .map_err(|e| e.to_string())?;
    let uuid = Command::new("uuidgen")
        .output()
        .map_err(|e| e.to_string())?;
    if !uuid.status.success() {
        return Err("uuidgen failed".into());
    }
    let id = String::from_utf8_lossy(&uuid.stdout)
        .trim()
        .to_ascii_lowercase();
    let path = temp.join(format!("pear-review-launch-{id}"));
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&path)
        .map_err(|e| e.to_string())?;
    let delivery = Delivery(path);
    let write =
        |name: &str, data: &[u8]| fs::write(delivery.0.join(name), data).map_err(|e| e.to_string());
    let expected = get("--if-version")
        .map(str::parse::<u64>)
        .transpose()
        .map_err(|_| "Expected a nonnegative review version")?;
    write("request.json",&serde_json::to_vec(&json!({"version":if terminal {2} else {1},"repo":repo,"title":get("--title"),"source":source,
        "terminal":terminal,"update":review_id,"addressed":addressed,"expectedVersion":expected,
        "inheritPatchBase":update && get("--patch").is_some() && get("--base").is_none(),
        "drafts":drafts,"sessions":session})).unwrap())?;
    write("open.pear-review", b"Opening your local review...\n")?;
    let editor = get("--editor")
        .map(str::to_owned)
        .or_else(|| handle.as_ref()?.get("editor")?.as_str().map(str::to_owned))
        .or_else(|| env::var("PEAR_REVIEW_EDITOR").ok());
    let editors: Vec<&str> = editor
        .as_deref()
        .map_or_else(|| vec!["codium", "code"], |e| vec![e]);
    let mut opened = None;
    for name in editors {
        let status = Command::new(name)
            .arg(&repo)
            .arg(delivery.0.join("open.pear-review"))
            .stdin(process::Stdio::null())
            .stdout(process::Stdio::null())
            .status();
        match status {
            Ok(status) if status.success() => {
                opened = Some(name);
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Ok(s) => return Err(format!("{name} exited with {s}")),
            Err(e) => return Err(format!("{name}: {e}")),
        }
    }
    let opened =
        opened.ok_or("Editor CLI unavailable. Use --editor with the path to code or codium.")?;
    let start = Instant::now();
    loop {
        match fs::read(delivery.0.join(Path::new("reply.json"))) {
            Ok(data) => {
                let result: Value = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
                if let Some(message) = result["error"].as_str() {
                    return Err(message.into());
                }
                let target = review_id.as_deref().unwrap_or(&id);
                if result["id"] != target {
                    return Err("Unexpected editor response".into());
                }
                if terminal {
                    let storage = result["storage"].as_str().ok_or(
                        "Upgrade the Pear Review extension in this editor to use terminal reviews",
                    )?;
                    let command = Path::new(opened);
                    let absolute;
                    let editor = if command.is_relative() && command.components().count() > 1 {
                        absolute = fs::canonicalize(command).map_err(|e| e.to_string())?;
                        absolute.to_str().ok_or("Editor path requires UTF-8")?
                    } else {
                        opened
                    };
                    terminal::remember(target, &repo, editor, storage)?;
                    if !update {
                        eprintln!("Read saved feedback with pear-review feedback {target}. After editing, run pear-review update {target} to show the next revision.");
                    }
                }
                println!("{target}");
                return Ok(());
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        if start.elapsed() > Duration::from_secs(120) {
            return Err("Editor did not acknowledge the review. Check that Pear Review is installed and the repository is trusted in that editor.".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
}
fn main() {
    if let Err(e) = launch() {
        eprintln!("pear-review: {e}");
        process::exit(1)
    }
}
