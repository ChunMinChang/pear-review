use super::*;
use crate::git::{commit_ref, git, line, snapshot, Worktree};
use reqwest::{
    blocking::{Client, RequestBuilder},
    Url,
};
use sha2::{Digest, Sha256};
use std::fs::OpenOptions;
mod github_draft;

struct Host<'a> {
    http: Client,
    #[cfg(test)]
    fixture: Option<Box<dyn Fn(reqwest::blocking::Request) -> R<Value> + 'a>>,
    origin: String,
    project: Option<String>,
    number: u64,
    token: &'a str,
}
fn number(v: &Value) -> R<u64> {
    v.as_u64()
        .or_else(|| v.as_str()?.parse().ok())
        .ok_or_else(|| "Invalid remote identifier".into())
}
fn list(v: &Value) -> R<&Vec<Value>> {
    v.as_array()
        .ok_or_else(|| "Expected a list from code host".into())
}
fn web_url(s: &str) -> R<Url> {
    let url = Url::parse(s).map_err(|e| e.to_string())?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("Enter an HTTPS URL without embedded credentials".into());
    }
    Ok(url)
}
impl<'a> Host<'a> {
    fn new(p: &'a Value) -> R<Self> {
        let url = web_url(field(p, "url")?)?;
        let parts: Vec<_> = url.path().trim_matches('/').split('/').collect();
        let (project, id) = match parts.as_slice() {
            [o, r, "pull", id]
                if url.host_str() == Some("github.com")
                    && [o, r].iter().all(|s| {
                        s.chars()
                            .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
                    }) =>
            {
                (Some(format!("{o}/{r}")), *id)
            }
            [d] if d.starts_with('D') => (None, &d[1..]),
            _ => {
                return Err(
                    "Enter a github.com pull request URL or an HTTPS Differential D-number URL"
                        .into(),
                )
            }
        };
        Ok(Self {
            #[cfg(test)]
            fixture: None,
            http: Client::builder()
                .user_agent(concat!("PearReview/", env!("CARGO_PKG_VERSION")))
                .timeout(std::time::Duration::from_secs(90))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .map_err(|e| e.to_string())?,
            origin: url.origin().ascii_serialization(),
            project,
            number: id.parse().map_err(|_| "Invalid review number")?,
            token: p["token"].as_str().unwrap_or(""),
        })
    }
    fn request(&self, req: RequestBuilder) -> R<Value> {
        #[cfg(test)]
        if let Some(f) = &self.fixture {
            return f(req.build().map_err(|e| e.to_string())?);
        }
        let res = req.send().map_err(|e| e.without_url().to_string())?;
        let status = res.status();
        let value: Value = res
            .json()
            .map_err(|_| format!("Host returned {status} without a JSON response"))?;
        if !status.is_success() {
            return Err(format!("Host returned {status}: {}", value["message"]));
        }
        Ok(value)
    }
    fn gh(&self, path: &str, body: Option<&Value>) -> R<Value> {
        let url = format!("https://api.github.com/repos/{path}");
        let mut req = match body {
            Some(v) => self.http.post(url).json(v),
            None => self.http.get(url),
        };
        if !self.token.is_empty() {
            req = req.bearer_auth(self.token)
        }
        self.request(req)
    }
    fn pages(&self, path: &str) -> R<Vec<Value>> {
        let mut all = vec![];
        for page in 1.. {
            let res = self.gh(&format!("{path}?per_page=100&page={page}"), None)?;
            let items = list(&res)?;
            all.extend(items.iter().cloned());
            if items.len() < 100 {
                break;
            }
        }
        Ok(all)
    }
    fn conduit(&self, name: &str, mut params: Value) -> R<Value> {
        params["__conduit__"] = json!({"token":self.token});
        let res = self.request(
            self.http
                .post(format!("{}/api/{name}", self.origin))
                .form(&[("params", params.to_string()), ("output", "json".into())]),
        )?;
        if !res["error_code"].is_null() {
            return Err(format!("Conduit {name}: {}", res["error_info"]));
        }
        Ok(res["result"].clone())
    }
    fn info(&self) -> R<Value> {
        if let Some(project) = &self.project {
            let pr = self.gh(&format!("{project}/pulls/{}", self.number), None)?;
            Ok(
                json!({"kind":"github","title":pr["title"],"clone":pr["base"]["repo"]["clone_url"],"base":pr["base"]["sha"],"key":pr["head"]["sha"],"headRepo":pr["head"]["repo"]["full_name"],"headRef":pr["head"]["ref"]}),
            )
        } else {
            let result = self.conduit(
                "differential.revision.search",
                json!({"constraints":{"ids":[self.number]}}),
            )?;
            let rev = &result["data"][0];
            let phid = field(&rev["fields"], "diffPHID")?;
            let diff = self.conduit(
                "differential.diff.search",
                json!({"constraints":{"phids":[phid]}}),
            )?;
            let id = number(&diff["data"][0]["id"])?;
            let dict = self.conduit("differential.querydiffs", json!({"ids":[id]}))?;
            let detail = &dict[id.to_string()];
            if detail["sourceControlSystem"] != "git" {
                return Err("This revision requires a Git-backed repository".into());
            }
            let repo = field(&rev["fields"], "repositoryPHID")?;
            let repos = self.conduit(
                "diffusion.repository.search",
                json!({"constraints":{"phids":[repo]},"attachments":{"uris":true}}),
            )?;
            let uris = repos["data"][0]["attachments"]["uris"]["uris"]
                .as_array()
                .into_iter()
                .flatten();
            let clone = uris
                .filter_map(|u| u["fields"]["uri"]["effective"].as_str())
                .find(|s| s.starts_with("https://"));
            Ok(
                json!({"kind":"phabricator","title":rev["fields"]["title"],"clone":clone,"base":detail["sourceControlBaseRevision"],"key":id.to_string(),"repositoryPHID":repo,"revisionPHID":rev["phid"]}),
            )
        }
    }
    fn discussions(&self, info: &Value) -> R<Vec<Value>> {
        let mut items = vec![];
        if let Some(project) = &self.project {
            for c in self.pages(&format!("{project}/pulls/{}/comments", self.number))? {
                items.push(json!({"id":format!("inline-{}",c["id"]),"parent":c["in_reply_to_id"],"author":c["user"]["login"],"body":c["body"],"path":c["path"],"side":c["side"],"line":c["line"],"start":c["start_line"],"url":c["html_url"]}));
            }
            for (kind, path) in [
                (
                    "issue",
                    format!("{project}/issues/{}/comments", self.number),
                ),
                ("review", format!("{project}/pulls/{}/reviews", self.number)),
            ] {
                for c in self.pages(&path)? {
                    if c["body"].as_str().is_some_and(|s| !s.is_empty()) {
                        items.push(json!({"id":format!("{kind}-{}",c["id"]),"author":c["user"]["login"],"body":c["body"],"url":c["html_url"]}))
                    }
                }
            }
        } else {
            let mut after = Value::Null;
            loop {
                let mut q = json!({"objectIdentifier":info["revisionPHID"]});
                if !after.is_null() {
                    q["after"] = after
                }
                let page = self.conduit("transaction.search", q)?;
                for tx in list(&page["data"])? {
                    for c in tx["comments"].as_array().into_iter().flatten() {
                        let f = &tx["fields"];
                        let same = number(&f["diff"]["id"]).ok()
                            == info["key"].as_str().and_then(|s| s.parse().ok());
                        let start = f["line"].as_u64();
                        let end =
                            start.map(|n| n + f["length"].as_u64().unwrap_or(1).saturating_sub(1));
                        let side = f["isNewFile"]
                            .as_bool()
                            .map(|new| if new { "RIGHT" } else { "LEFT" });
                        items.push(json!({
                            "id":c["phid"], "numericID":c["id"], "author":c["authorPHID"], "body":c["content"]["raw"],
                            "path":f["path"], "line":if same{end}else{None}, "start":start,"side":side,
                            "parentKey":f["replyToCommentPHID"],"resolved":f["isDone"]
                        }));
                    }
                }
                after = page["cursor"]["after"].clone();
                if after.is_null() {
                    break;
                }
            }
        }
        Ok(items)
    }
}
fn fetch(repo: &Path, url: &str, r: &str) -> R<()> {
    web_url(url)?;
    git(repo, &["fetch", "--no-tags", "--", url, r], &[])?;
    Ok(())
}
fn import(h: &Host, p: &Value, info: &Value, dir: &Path) -> R<Value> {
    let repo = if let Some(s) = p["repo"].as_str() {
        PathBuf::from(line(Path::new(s), &["rev-parse", "--show-toplevel"])?)
    } else {
        let url = field(info, "clone")
            .map_err(|_| "Host has no HTTPS clone URL. Choose an existing Git checkout.")?;
        web_url(url)?;
        let repo = dir.join(format!("clone-{}", unique()));
        let mut cmd = crate::git::command(dir);
        cmd.args(["clone", "--no-checkout", "--", url]).arg(&repo);
        run(cmd, &[])?;
        repo
    };
    let base = field(info, "base")?;
    if base.len() < 7 || !base.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Missing a usable Git base revision".into());
    }
    if commit_ref(&repo, base).is_err() {
        let url = field(info, "clone")?;
        if p["repo"].is_string() {
            let expected = url.trim_end_matches(".git").trim_start_matches("https://");
            let remotes = line(&repo, &["remote", "-v"])?;
            let matches = remotes
                .lines()
                .filter_map(|row| row.split_whitespace().nth(1))
                .any(|remote| {
                    let normalized = remote
                        .trim_end_matches(".git")
                        .trim_start_matches("https://")
                        .trim_start_matches("ssh://git@")
                        .trim_start_matches("git@")
                        .replacen(':', "/", 1);
                    normalized == expected
                });
            if !matches {
                return Err("The selected checkout has neither the reviewed base nor a matching remote. Choose its repository or clone from the review URL.".into());
            }
        }
        fetch(&repo, url, base)?;
    }
    let base = commit_ref(&repo, base)?;
    let (base, head) = if h.project.is_some() {
        let head = field(info, "key")?;
        if commit_ref(&repo, head).is_err() {
            fetch(
                &repo,
                field(info, "clone")?,
                &format!("refs/pull/{}/head", h.number),
            )?
        }
        let head = commit_ref(&repo, head)?;
        (line(&repo, &["merge-base", &base, &head])?, head)
    } else {
        let raw = h.conduit(
            "differential.getrawdiff",
            json!({"diffID":number(&info["key"])?}),
        )?;
        let w = Worktree::new(&repo, &base, dir)?;
        git(
            &w.path,
            &["apply", "--index", "-"],
            raw.as_str().ok_or("Missing diff")?.as_bytes(),
        )?;
        let head = crate::git::work_commit(&w.path, &base, dir)?;
        (base, head)
    };
    if p["repo"].as_str().is_none() {
        line(&repo, &["checkout", "--detach", &head])?;
    }
    Ok(
        json!({"snapshot":snapshot(&repo,&base,&head)?,"info":info,"discussions":h.discussions(info)?}),
    )
}
// Persist each successful remote operation. A lost HTTP response is ambiguous and
// must be reconciled by the reviewer before replaying that particular operation.
fn receipt_path(dir: &Path, key: &str) -> PathBuf {
    dir.join(format!("op-{:x}", Sha256::digest(key.as_bytes())))
}
fn once<F: FnOnce() -> R<Value>>(dir: &Path, key: &str, op: F) -> R<Value> {
    let path = receipt_path(dir, key);
    let pending = path.with_extension("pending");
    if path.exists() {
        return serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string());
    }
    let file=OpenOptions::new().create_new(true).write(true).open(&pending).map_err(|_|format!("An operation may already have reached the host. Check the review before retrying. Receipt: {}",pending.display()))?;
    drop(file);
    if path.exists() {
        let _ = fs::remove_file(&pending);
        return serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string());
    }
    let result = op();
    match result {
        Ok(v) => {
            fs::write(&pending, v.to_string()).map_err(|e| e.to_string())?;
            fs::rename(pending, path).map_err(|e| e.to_string())?;
            Ok(v)
        }
        Err(e) => {
            if e.starts_with("Conduit ")
                || e.starts_with("Host returned 4")
                || e.starts_with("GitHub rejected draft mutation:")
            {
                let _ = fs::remove_file(pending);
            }
            Err(e)
        }
    }
}
pub fn call(m: &str, p: &Value, dir: &Path) -> R<Value> {
    let h = Host::new(p)?;
    handle(&h, m, p, dir)
}
fn handle(h: &Host, m: &str, p: &Value, dir: &Path) -> R<Value> {
    if m == "githubDraftProgress" {
        return github_draft::progress(p, dir);
    }
    if m == "githubDraftStatus" {
        // Separate a missing draft from losing access to its repository.
        h.info()?;
        return match github_draft::submission_status(h, number(&p["id"])?) {
            Err(e) if e.starts_with("Host returned 404") => Ok(json!({"state":"MISSING"})),
            result => result,
        };
    }
    let info = h.info()?;
    if m == "hostInfo" {
        return Ok(info);
    }
    if m == "import" {
        return import(h, p, &info, dir);
    }
    if info["key"] != p["key"] || info["base"] != p["remoteBase"] {
        return Err("The remote revision changed. Refresh the review before publishing.".into());
    }
    let url = field(p, "url")?;
    let event = field(p, "operation")?;
    let key = format!("{url}|{event}");
    if m == "githubDraftStart" {
        return github_draft::start(h, p, dir, &key);
    }
    if m == "githubDraft" {
        return github_draft::save(h, p, dir, &key);
    }
    if m == "publish" {
        let comments = list(&p["comments"])?;
        if let Some(project) = &h.project {
            return once(dir, &key, || {
                h.gh(&format!("{project}/pulls/{}/reviews",h.number),Some(&json!({"commit_id":info["key"],"event":p["verdict"],"body":p["body"],"comments":comments})))
            });
        }
        let mut inline_ids = Vec::new();
        for (i, c) in comments.iter().enumerate() {
            let start = c["start_line"].as_u64().unwrap_or(number(&c["line"])?);
            let inline = once(dir, &format!("{key}-inline-{i}"), || {
                h.conduit("differential.createinline",json!({"revisionID":h.number,"diffID":number(&info["key"])?,"filePath":c["path"],"isNewFile":c["side"]=="RIGHT","lineNumber":start,"lineLength":number(&c["line"])?.checked_sub(start).ok_or("Invalid line range")?,"content":c["body"]}))
            })?;
            inline_ids.push(number(&inline["id"])?);
        }
        let action = match p["verdict"].as_str() {
            Some("APPROVE") => "accept",
            Some("REQUEST_CHANGES") => "reject",
            _ => "comment",
        };
        let receipt = once(dir, &key, || {
            h.conduit("differential.createcomment",json!({"revision_id":h.number,"action":action,"attach_inlines":!comments.is_empty(),"message":p["body"]}))
        })?;
        if !inline_ids.is_empty() {
            let published: std::collections::HashSet<_> = h
                .discussions(&info)?
                .iter()
                .filter_map(|c| number(&c["numericID"]).ok())
                .collect();
            if inline_ids.iter().any(|id| !published.contains(id)) {
                return Err(format!("The host accepted the review but has outstanding inline drafts. Submit the drafts at {url}, then resume this publication to verify them."));
            }
        }
        Ok(receipt)
    } else {
        let repo = Path::new(field(p, "repo")?);
        let branch = field(p, "branch")?;
        if !branch.starts_with("pear-review/suggestion-") {
            return Err("Choose a committed Pear Review suggestion".into());
        }
        let sha = commit_ref(repo, &format!("refs/heads/{branch}"))?;
        let reviewed_head = commit_ref(repo, field(p, "head")?)?;
        let patch = crate::git::diff(repo, &reviewed_head, &sha)?;
        if patch != field(p, "patch")? || commit_ref(repo, &format!("{sha}^"))? != reviewed_head {
            return Err("The suggestion branch changed after preview. Commit the reviewed patch on a fresh suggestion branch before publishing.".into());
        }
        let title = format!("Suggested changes for {}", field(&info, "title")?);
        let body = format!("Review suggestions for {url}");
        if h.project.is_some() {
            let dest = field(p, "destination")?;
            if dest.split('/').count() != 2
                || !dest
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-._/".contains(c))
            {
                return Err("Expected a GitHub owner/repository".into());
            }
            let remote = format!("https://github.com/{dest}.git");
            once(dir, &format!("{key}-push"), || {
                git(
                    repo,
                    &["push", "--", &remote, &format!("{sha}:refs/heads/{branch}")],
                    &[],
                )?;
                Ok(json!(sha))
            })?;
            once(dir, &key, || {
                h.gh(&format!("{}/pulls",field(&info,"headRepo")?),Some(&json!({"head":format!("{}:{branch}",dest.split('/').next().unwrap()),"head_repo":dest.split('/').nth(1),"base":info["headRef"],"title":title,"body":body})))
            })
        } else {
            let diff = once(dir, &format!("{key}-diff"), || {
                h.conduit(
                    "differential.createrawdiff",
                    json!({"diff":patch,"repositoryPHID":info["repositoryPHID"]}),
                )
            })?;
            let diff_phid = field(&diff, "phid")?;
            once(dir, &key, || {
                h.conduit("differential.revision.edit",json!({"transactions":[{"type":"title","value":title},{"type":"summary","value":body},{"type":"testPlan","value":"See original review."},{"type":"update","value":diff_phid}]}))
            })
        }
    }
}

#[cfg(test)]
#[path = "host_tests.rs"]
mod tests;
