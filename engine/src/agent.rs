use super::*;
use crate::git::{diff, work_commit, Worktree};
use sha2::{Digest, Sha256};
pub fn call(p: &Value, dir: &Path) -> R<Value> {
    let repo = Path::new(field(p, "repo")?);
    let head = field(p, "head")?;
    let mode = field(p, "mode")?;
    if !["ask", "fix", "direct", "reply", "round"].contains(&mode) {
        return Err("Invalid agent mode".into());
    }
    let tree = if mode == "direct" {
        None
    } else {
        // Claude associates sessions with their working directory. Recreate
        // the client's review worktree at the same path on each managed turn.
        let key = format!(
            "{}|{}",
            repo.display(),
            p["thread"].as_str().unwrap_or(head)
        );
        Some(Worktree::at(
            repo,
            head,
            dir.join(format!("agent-{:x}", Sha256::digest(key))),
        )?)
    };
    let cwd = tree.as_ref().map_or(repo, |w| w.path.as_path());
    if let Some(id) = p["reviewId"].as_str() {
        store::check_version(
            dir,
            id,
            p["reviewVersion"]
                .as_u64()
                .ok_or("Missing review version")?,
        )?;
    }
    let provider = field(p, "provider")?;
    let session = p["session"].as_str().filter(|s| !s.is_empty());
    if session.is_some_and(|s| s.starts_with('-')) {
        return Err("Invalid session ID".into());
    }
    let executable = p["executable"].as_str().filter(|s| !s.is_empty());
    if executable.is_some_and(|s| !Path::new(s).is_absolute()) {
        return Err("Configure an absolute agent executable path in Pear Review settings".into());
    }
    let mut cmd = Command::new(executable.unwrap_or(provider));
    cmd.current_dir(cwd);
    let delegates = p["allowClaudeSubagents"] == true && matches!(mode, "reply" | "fix" | "round");
    match provider {
        "codex" => {
            cmd.args([
                "exec",
                "--json",
                "--sandbox",
                if mode == "ask" {
                    "read-only"
                } else {
                    "workspace-write"
                },
            ]);
            // A resumed Codex session can restore the launching terminal's
            // original cwd. Select the reviewed worktree explicitly.
            cmd.arg("-C").arg(cwd);
            if let Some(s) = session {
                cmd.args(["resume", s]);
            }
            cmd.arg("-");
        }
        "claude" => {
            cmd.args([
                "-p",
                "--output-format",
                "json",
                "--tools",
                if mode == "ask" {
                    "Read,Grep,Glob"
                } else if delegates {
                    "Read,Grep,Glob,Edit,Write,Agent"
                } else {
                    "Read,Grep,Glob,Edit,Write"
                },
                "--permission-mode",
                if mode == "ask" {
                    "dontAsk"
                } else {
                    "acceptEdits"
                },
            ]);
            if delegates {
                cmd.args(["--allowedTools", "Agent"]);
            }
            if let Some(s) = session {
                cmd.args(["--resume", s]);
            }
        }
        _ => return Err("Unsupported agent".into()),
    }
    let mut prompt = field(p, "prompt")?.to_owned();
    if mode == "reply" {
        prompt.push_str(concat!(
            "\n\nRespond to the last reviewer message in the thread. ",
            "For an exploratory question, discuss the option and leave files unchanged. ",
            "If the reviewer directly requests an implementation or accepts a concrete edit ",
            "proposed earlier in this thread, make that edit in this worktree and leave it uncommitted. ",
            "Return a JSON object as your final answer. Set action to discuss or edit, and message ",
            "to your reply to the reviewer. Pear Review only collects changes for an edit."
        ));
    } else if mode == "round" {
        prompt.push_str(concat!(
            "\n\nImplement the selected requests together as one coherent change in this worktree. ",
            "Only the requests field contains tasks for this round. Use history and diffs as context. ",
            "Return a JSON object whose keys are the supplied thread IDs and whose values are ",
            "nonempty replies explaining the result for each thread, including any unresolved requests. ",
            "Leave changes uncommitted."
        ));
    }
    if matches!(mode, "round" | "reply" | "fix") {
        prompt.push_str("\nIf you delegate work, wait for it and integrate the results in this worktree before answering.");
    }
    let output = string(run(cmd, prompt.as_bytes())?)?;
    let mut answer = String::new();
    let mut reported_id = None;
    for event in serde_json::Deserializer::from_str(&output).into_iter::<Value>() {
        let event = event.map_err(|e| format!("Invalid agent response: {e}"))?;
        if provider == "codex" && event["type"] == "thread.started" && reported_id.is_none() {
            reported_id = event["thread_id"].as_str().map(str::to_owned);
        } else if provider == "claude" && event["result"].is_string() {
            reported_id = event["session_id"].as_str().map(str::to_owned);
        }
        if provider == "codex"
            && event["thread_id"]
                .as_str()
                .is_some_and(|id| reported_id.as_deref().is_some_and(|main| main != id))
        {
            continue;
        }
        if event["is_error"] == true || event["type"] == "turn.failed" {
            return Err(event.to_string());
        }
        if let Some(s) = event["result"].as_str().or_else(|| {
            (event["type"] == "item.completed" && event["item"]["type"] == "agent_message")
                .then(|| event["item"]["text"].as_str())
                .flatten()
        }) {
            if matches!(mode, "reply" | "round") {
                answer.clear(); // Codex may emit progress messages before the final answer.
            } else if !answer.is_empty() {
                answer.push_str("\n\n")
            }
            answer.push_str(s)
        }
    }
    let mut replies = Value::Null;
    let capture = if matches!(mode, "reply" | "round") {
        let raw = answer.trim();
        let raw = raw
            .strip_prefix("```json")
            .or_else(|| raw.strip_prefix("```"))
            .and_then(|s| s.strip_suffix("```"))
            .unwrap_or(raw);
        let reply: Value = serde_json::from_str(raw.trim())
            .map_err(|_| "Agent returned an invalid review reply. The checkout was left intact.")?;
        if mode == "round" {
            let ids = p["roundThreads"]
                .as_array()
                .ok_or("Missing review round threads")?;
            let responses = reply
                .as_object()
                .ok_or("Expected a reply for each review thread")?;
            if ids.is_empty()
                || responses.len() != ids.len()
                || !ids.iter().all(|id| {
                    id.as_str()
                        .and_then(|key| responses.get(key))
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                })
            {
                return Err("The agent did not return a reply for each selected thread. The round can be retried.".into());
            }
            replies = reply;
            answer.clear();
            true
        } else {
            let action = field(&reply, "action")?;
            if !matches!(action, "edit" | "discuss") {
                return Err("Unknown agent reply action".into());
            }
            answer = field(&reply, "message")?.to_string();
            action == "edit"
        }
    } else {
        mode == "fix"
    };
    let id = reported_id.as_deref().or(session).unwrap_or("");
    let mut result = json!({"answer":answer,"session":id,"patch":""});
    if mode == "round" {
        result["replies"] = replies;
    }
    if capture {
        let edited = work_commit(cwd, head, dir)?;
        let patch = diff(cwd, head, &edited)?;
        if matches!(mode, "reply" | "round") && !patch.is_empty() {
            result["snapshot"] = git::snapshot(repo, field(p, "base")?, &edited)?;
            result["changes"] = json!(git::changed_files(repo, head, &edited)?);
            if let Some(source) = p["sourceHead"].as_str() {
                result["sourcePatch"] = json!(diff(cwd, source, &edited)?);
            }
        }
        result["patch"] = json!(patch);
    }
    if answer.is_empty() && result["patch"] == "" && mode != "round" {
        return Err("Agent returned no reply".into());
    }
    Ok(result)
}
