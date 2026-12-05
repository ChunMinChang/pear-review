use super::*;
use serde_json::Map;

fn reviews_path(h: &Host) -> R<String> {
    let project = h.project.as_ref().ok_or("Pending reviews require GitHub")?;
    Ok(format!("{project}/pulls/{}/reviews", h.number))
}

pub(super) fn status(h: &Host, id: u64) -> R<Value> {
    h.gh(&format!("{}/{id}", reviews_path(h)?), None)
}

pub(super) fn submission_status(h: &Host, id: u64) -> R<Value> {
    let review = status(h, id)?;
    let mut result = json!({"state":field(&review,"state")?, "body":review["body"]});
    if review["state"] != "PENDING" {
        let path = format!("{}/{id}/comments", reviews_path(h)?);
        let mut posted = Map::new();
        for c in h.pages(&path)? {
            posted.insert(field(&c, "node_id")?.into(), c["body"].clone());
        }
        result["comments"] = Value::Object(posted);
    }
    Ok(result)
}
pub(super) fn start(h: &Host, p: &Value, dir: &Path, key: &str) -> R<Value> {
    let path = reviews_path(h)?;
    // Omitting event creates a pending review. A creation receipt lets the
    // editor recover its ID even if it exits before saving the local link.
    let review = once(dir, &format!("{key}/create"), || {
        h.gh(&path, Some(&json!({"commit_id":p["key"],"body":p["body"]})))
    })?;
    Ok(
        json!({"id":number(&review["id"])?,"body":review["body"].as_str().unwrap_or(""),"comments":{}}),
    )
}

fn mutation(h: &Host, id: u64, query: &str, input: Value) -> R<Value> {
    // A reviewer can submit from the browser while a large transfer is running.
    let review = status(h, id).map_err(|e| format!("GitHub rejected draft mutation: {e}"))?;
    if review["state"] != "PENDING" {
        return Err(
            "GitHub rejected draft mutation: the review has already been submitted.".into(),
        );
    }
    let result = h.request(
        h.http
            .post("https://api.github.com/graphql")
            .bearer_auth(h.token)
            .json(&json!({"query":query,"variables":{"input":input}})),
    )?;
    if let Some(errors) = result["errors"].as_array() {
        let definitive = errors.iter().all(|e| {
            matches!(
                e["type"].as_str(),
                Some("UNPROCESSABLE" | "FORBIDDEN" | "NOT_FOUND")
            )
        });
        return Err(format!(
            "{}: {}",
            if definitive {
                "GitHub rejected draft mutation"
            } else {
                "GitHub draft update failed"
            },
            errors
                .iter()
                .map(|e| e["message"].as_str().unwrap_or("Unknown error"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    let data = result["data"]
        .as_object()
        .filter(|data| data.values().any(Value::is_object))
        .ok_or("GitHub did not confirm the draft change")?;
    Ok(Value::Object(data.clone()))
}

const ADD: &str = "mutation($input:AddPullRequestReviewThreadInput!) { addPullRequestReviewThread(input:$input) { thread { comments(first:1) { nodes { id } } } } }";
const EDIT: &str = "mutation($input:UpdatePullRequestReviewCommentInput!) { updatePullRequestReviewComment(input:$input) { pullRequestReviewComment { id } } }";
const REMOVE: &str = "mutation($input:DeletePullRequestReviewCommentInput!) { deletePullRequestReviewComment(input:$input) { clientMutationId } }";
const SUMMARY: &str = "mutation($input:UpdatePullRequestReviewInput!) { updatePullRequestReview(input:$input) { pullRequestReview { id } } }";

// Reconstruct a stopped save from confirmed mutations. This keeps the mapping
// to inline comments when the reviewer recomposes after a partial transfer.
pub(super) fn progress(p: &Value, dir: &Path) -> R<Value> {
    let key = format!("{}|{}", field(p, "url")?, field(p, "operation")?);
    let receipt = |step: &str| -> R<Option<Value>> {
        let path = receipt_path(dir, &format!("{key}/{step}"));
        if path.with_extension("pending").exists() {
            return Err(format!(
                "Check the uncertain GitHub operation before recomposing: {}",
                path.with_extension("pending").display()
            ));
        }
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|e| e.to_string()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    };
    let mut draft = p["previous"].clone();
    if draft.is_null() {
        let Some(created) = receipt("create")? else {
            return Ok(Value::Null);
        };
        draft =
            json!({"id":created["id"],"body":created["body"].as_str().unwrap_or(""),"comments":{}});
    }
    let original = draft["comments"].clone();
    let comments = draft["comments"]
        .as_object_mut()
        .ok_or("Invalid draft comments")?;
    for c in list(&p["comments"])? {
        let local = field(c, "localId")?;
        if let Some(id) = receipt(&format!("add/{local}"))? {
            if let Some(old) = comments.remove(local) {
                // A moved comment can temporarily exist at both locations.
                comments.insert(format!("moved-{local}"), old);
            }
            comments.insert(
                local.into(),
                json!({"id":id,"anchor":anchor(c),"body":c["body"]}),
            );
        }
        if receipt(&format!("edit/{local}"))?.is_some() {
            if let Some(entry) = comments.get_mut(local) {
                entry["body"] = c["body"].clone();
            }
        }
    }
    for (local, old) in original.as_object().ok_or("Invalid draft comments")? {
        if receipt(&format!("remove/{local}"))?.is_some() {
            comments.retain(|_, current| current["id"] != old["id"]);
        }
    }
    if receipt("summary")?.is_some() {
        draft["body"] = p["body"].clone();
    }
    Ok(draft)
}

fn anchor(c: &Value) -> Value {
    let mut fields = Map::new();
    for (source, dest) in [
        ("path", "path"),
        ("line", "line"),
        ("side", "side"),
        ("start_line", "startLine"),
        ("start_side", "startSide"),
    ] {
        if let Some(value) = c.get(source) {
            fields.insert(dest.into(), value.clone());
        }
    }
    Value::Object(fields)
}

pub(super) fn save(h: &Host, p: &Value, dir: &Path, key: &str) -> R<Value> {
    let path = reviews_path(h)?;
    let previous = &p["previous"];
    let desired_body = field(p, "body")?;
    let desired = list(&p["comments"])?;
    let mut entries = std::collections::BTreeMap::new();
    for c in desired {
        let local = field(c, "localId")?;
        field(c, "body")?;
        if entries.insert(local, c).is_some() {
            return Err("Duplicate inline comment in draft".into());
        }
    }
    let id = number(&previous["id"])?;
    let review = status(h, id)?;
    if review["state"] != "PENDING" {
        return Err("This GitHub review has already been submitted. Open it on GitHub.".into());
    }
    if review["commit_id"] != p["key"] {
        return Err("The pending review belongs to an earlier commit. Finish it on GitHub.".into());
    }
    let node = field(&review, "node_id")?;
    let body = review["body"].as_str().unwrap_or("");
    if body != desired_body && previous["body"] != body {
        return Err("The summary was edited on GitHub. Inspect the draft before saving.".into());
    }
    let empty = Map::new();
    let old = previous["comments"].as_object().unwrap_or(&empty);
    let actual = h.pages(&format!("{path}/{id}/comments"))?;
    // Only touch comments Pear Review put in this review. Browser-authored threads
    // remain independent. Check remote edits before making any changes.
    for (local, saved) in old {
        let current = actual.iter().find(|c| c["node_id"] == saved["id"]);
        if let Some(c) = current {
            if c["body"] != saved["body"]
                && !entries
                    .get(local.as_str())
                    .is_some_and(|next| next["body"] == c["body"])
            {
                return Err(
                    "A draft comment was edited on GitHub. Inspect it before saving.".into(),
                );
            }
        } else if entries
            .get(local.as_str())
            .is_some_and(|next| anchor(next) == saved["anchor"])
        {
            return Err(
                "A selected comment was removed on GitHub. Deselect it before saving.".into(),
            );
        }
    }
    let mut saved_comments = Map::new();
    for (local, c) in entries {
        let position = anchor(c);
        let old_comment = &previous["comments"][local];
        let same_position = old_comment["anchor"] == position;
        let comment_id = if same_position {
            let existing_id = field(old_comment, "id")?;
            if actual
                .iter()
                .any(|a| a["node_id"] == existing_id && a["body"] != c["body"])
            {
                once(dir, &format!("{key}/edit/{local}"), || {
                    mutation(
                        h,
                        id,
                        EDIT,
                        json!({"pullRequestReviewCommentId":existing_id,"body":c["body"]}),
                    )
                })?;
            }
            existing_id.to_owned()
        } else {
            let mut input = position.clone();
            input["pullRequestReviewId"] = json!(node);
            input["body"] = c["body"].clone();
            let added = once(dir, &format!("{key}/add/{local}"), || {
                let data = mutation(h, id, ADD, input)?;
                Ok(json!(field(
                    &data["addPullRequestReviewThread"]["thread"]["comments"]["nodes"][0],
                    "id"
                )?))
            })?;
            added.as_str().ok_or("Missing draft comment ID")?.to_owned()
        };
        saved_comments.insert(
            local.into(),
            json!({"id":comment_id,"anchor":position,"body":c["body"]}),
        );
    }
    for (local, saved) in old {
        if saved_comments
            .get(local)
            .is_some_and(|c| c["id"] == saved["id"])
        {
            continue;
        }
        if actual.iter().any(|c| c["node_id"] == saved["id"]) {
            once(dir, &format!("{key}/remove/{local}"), || {
                mutation(h, id, REMOVE, json!({"id":saved["id"]}))
            })?;
        }
    }
    if body != desired_body {
        once(dir, &format!("{key}/summary"), || {
            mutation(
                h,
                id,
                SUMMARY,
                json!({"pullRequestReviewId":node,"body":desired_body}),
            )
        })?;
    }
    Ok(json!({"id":id,"body":desired_body,"comments":saved_comments}))
}
