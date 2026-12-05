use super::*;
use crate::git::{commit_ref, diff, git};

fn text_file(repo: &Path, rev: &str, path: &str) -> R<(String, String)> {
    let entry = string(git(
        repo,
        &["--literal-pathspecs", "ls-tree", "-z", rev, "--", path],
        &[],
    )?)?;
    let (meta, name) = entry
        .trim_end_matches('\0')
        .split_once('\t')
        .ok_or_else(|| format!("Missing file {path} in reviewed snapshot"))?;
    let fields: Vec<_> = meta.split_whitespace().collect();
    if fields.len() != 3 || name != path || !matches!(fields[0], "100644" | "100755") {
        return Err(format!("Expected a regular text file: {path}"));
    }
    let text = string(git(repo, &["cat-file", "blob", fields[2]], &[])?)?;
    if text.contains('\0') {
        return Err(format!("Binary file: {path}"));
    }
    Ok((fields[0].into(), text))
}

// Only a single changed range has an unambiguous automatic location.
fn single_range(
    repo: &Path,
    before: &str,
    after: &str,
    old: bool,
) -> R<Option<(String, usize, usize)>> {
    let names = string(git(
        repo,
        &[
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            before,
            after,
            "--",
        ],
        &[],
    )?)?;
    let mut files = names.split_terminator('\0');
    let Some(path) = files.next() else {
        return Ok(None);
    };
    if files.next().is_some() {
        return Ok(None);
    }
    let patch = string(git(
        repo,
        &[
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--unified=0",
            before,
            after,
            "--",
        ],
        &[],
    )?)?;
    let mut hunks = patch.lines().filter(|s| s.starts_with("@@ "));
    let Some(header) = hunks.next() else {
        return Ok(None);
    };
    if hunks.next().is_some() {
        return Ok(None);
    }
    let token = header
        .split_whitespace()
        .nth(if old { 1 } else { 2 })
        .ok_or("Invalid Git hunk")?;
    let (start, len) = token[1..].split_once(',').unwrap_or((&token[1..], "1"));
    let start: usize = start.parse().map_err(|_| "Invalid Git range")?;
    let len: usize = len.parse().map_err(|_| "Invalid Git length")?;
    Ok((len > 0).then(|| (path.to_owned(), start, start + len - 1)))
}

pub fn call(p: &Value, dir: &Path) -> R<Value> {
    let repo = Path::new(field(p, "repo")?);
    let base = commit_ref(repo, field(p, "base")?)?;
    let head = commit_ref(repo, field(p, "head")?)?;
    let draft = &p["draft"];
    let side = match draft.get("side") {
        None => "RIGHT",
        Some(value) => value
            .as_str()
            .filter(|s| matches!(*s, "LEFT" | "RIGHT"))
            .ok_or("Expected LEFT or RIGHT")?,
    };
    if draft.get("replacement").is_some()
        && (side != "RIGHT" || draft["path"].as_str().is_none() || draft.get("patch").is_some())
    {
        return Err(
            "A replacement requires a reviewed-side anchor and cannot also contain a patch".into(),
        );
    }
    let mut patch = Value::Null;
    let mut proposed = None;
    if let Some(value) = draft.get("patch") {
        let raw = value.as_str().ok_or("Expected unified diff text")?;
        let normalized =
            crate::git::call("patch", &json!({"repo":repo,"head":head,"patch":raw}), dir)?;
        patch = normalized["patch"].clone();
        proposed = Some(field(&normalized, "head")?.to_owned());
    }
    let range = if let Some(path) = draft["path"].as_str() {
        let start = draft["line"].as_u64().ok_or("Expected a 1-based line")? as usize;
        let end = draft["endLine"].as_u64().map_or(start, |n| n as usize);
        Some((path.to_owned(), start, end))
    } else if let Some(after) = proposed {
        single_range(repo, &head, &after, true)?
    } else {
        single_range(repo, &base, &head, false)?
    };
    let Some((path, start, end)) = range else {
        return Ok(json!({"patch":patch}));
    };
    let rev = if side == "LEFT" { &base } else { &head };
    let (mode, text) = match text_file(repo, rev, &path) {
        Ok(file) => file,
        // Git may show a hunk for a symlink or gitlink. An inferred anchor
        // on one of these keeps the draft at review level.
        Err(_) if draft.get("path").is_none() => return Ok(json!({"patch":patch})),
        Err(error) => return Err(error),
    };
    let lines: Vec<_> = text.split_inclusive('\n').collect();
    if start == 0 || end < start || end > lines.len() {
        return Err(format!("Range {start}–{end} outside {path}"));
    }
    let selected = lines[start - 1..end]
        .iter()
        .map(|l| {
            l.strip_suffix("\r\n")
                .or_else(|| l.strip_suffix('\n'))
                .unwrap_or(l)
        })
        .collect::<Vec<_>>()
        .join("\n");
    if let Some(value) = draft.get("replacement") {
        let replacement = value.as_str().ok_or("Expected replacement text")?;
        let mut contents = lines[..start - 1].concat();
        let ending = if lines[start - 1..end].iter().any(|s| s.ends_with("\r\n")) {
            "\r\n"
        } else {
            "\n"
        };
        if !replacement.is_empty() {
            contents.push_str(&replacement.replace("\r\n", "\n").replace('\n', ending));
            if lines[end - 1].ends_with('\n') {
                contents.push_str(ending)
            }
        }
        contents.push_str(&lines[end..].concat());
        if contents == text {
            return Err("Replacement is identical to the selected lines".into());
        }
        let blob = string(git(
            repo,
            &["hash-object", "-w", "--stdin"],
            contents.as_bytes(),
        )?)?;
        let index = dir.join(unique());
        let build = || -> R<String> {
            for args in [
                vec!["read-tree", &head],
                vec!["update-index", "--cacheinfo", &mode, blob.trim(), &path],
            ] {
                let mut cmd = crate::git::command(repo);
                cmd.env("GIT_INDEX_FILE", &index).args(args);
                run(cmd, &[])?;
            }
            let mut cmd = crate::git::command(repo);
            cmd.env("GIT_INDEX_FILE", &index).arg("write-tree");
            let tree = string(run(cmd, &[])?)?;
            diff(repo, &head, tree.trim())
        };
        let result = build();
        let _ = fs::remove_file(index);
        patch = json!(result?);
    }
    Ok(
        json!({"path":path,"start":start-1,"end":end-1,"side":side,"selected":selected,"patch":patch}),
    )
}
