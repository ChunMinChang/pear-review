//! A terminal review remembers the editor profile that owns its SQLite record.
use super::*;
use std::os::unix::fs::OpenOptionsExt;

pub fn validate_id(id: &str) -> Result<()> {
    if id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        Ok(())
    } else {
        Err("Expected the review ID printed by pear-review review --terminal".into())
    }
}

fn registry() -> Result<PathBuf> {
    let state = env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/state")))
        .ok_or("Cannot locate Pear Review's local state directory")?;
    Ok(state.join("pear-review/reviews"))
}

pub fn remember(id: &str, repo: &Path, editor: &str, storage: &str) -> Result<()> {
    validate_id(id)?;
    let root = registry()?;
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&root)
        .map_err(|e| e.to_string())?;
    let temp = root.join(format!(".{id}-{}", process::id()));
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&temp)
        .map_err(|e| e.to_string())?;
    let result = serde_json::to_writer(
        &mut file,
        &json!({"repo":repo,"editor":editor,"storage":storage}),
    )
    .map_err(|e| e.to_string())
    .and_then(|_| fs::rename(&temp, root.join(id)).map_err(|e| e.to_string()));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

pub fn handle(id: &str) -> Result<Value> {
    validate_id(id)?;
    let data = fs::read(registry()?.join(id))
        .map_err(|e| format!("Cannot find terminal review {id}: {e}"))?;
    let handle: Value = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
    if !["repo", "editor", "storage"]
        .iter()
        .all(|key| handle[key].as_str().is_some_and(|s| !s.is_empty()))
    {
        return Err("Invalid terminal review handle".into());
    }
    Ok(handle)
}

pub fn feedback(id: &str) -> Result<()> {
    let h = handle(id)?;
    let r = review_record::read(Path::new(h["storage"].as_str().unwrap()), id)?;
    if r["id"] != id || r["terminal"] != true || r["snap"]["repo"] != h["repo"] {
        return Err("Terminal review does not match the saved handle".into());
    }
    let mut pending = Vec::new();
    let mut threads = Vec::new();
    for t in r["threads"].as_array().ok_or("Invalid review threads")? {
        let a = &t["anchor"];
        let anchor = if a.is_null() {
            Value::Null
        } else {
            let path = if a["side"] == "LEFT" {
                &a["file"]["old"]
            } else {
                &a["file"]["new"]
            };
            json!({"path":path,"side":a["side"],"line":a["start"].as_u64().ok_or("Invalid anchor")?+1,
                "endLine":a["end"].as_u64().ok_or("Invalid anchor")?+1,"selected":a["selected"],"base":a["base"],"head":a["head"]})
        };
        for m in t["messages"].as_array().ok_or("Invalid review messages")? {
            if m["kind"] == "feedback" && m["addressed"] != true && t["resolved"] != true {
                pending.push(&m["id"]);
            }
        }
        threads.push(json!({"threadId":t["id"],"resolved":t["resolved"],"anchor":anchor,"location":t["location"],"messages":t["messages"]}));
    }
    let report = json!({"reviewId":id,"version":r["version"],"title":r["title"],"repository":h["repo"],
        "afterEditing":format!("Run pear-review update {id} to refresh or reopen this review. Pass --addressed for each handled feedback ID. Use --working for checkout edits, --patch FILE for revised patch content, or --drafts FILE for revised proposals."),
        "base":r["snap"]["base"],"head":r["snap"]["head"],"files":r["snap"]["files"],"source":r["source"]["mode"],
        "pending":pending,"threads":threads,"suggestions":r["suggestions"]});
    println!(
        "{}",
        serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
    );
    Ok(())
}
