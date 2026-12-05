use super::*;
pub fn command(repo: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(repo)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "commit.gpgSign=false",
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env_remove("GIT_INDEX_FILE");
    cmd
}
pub fn git(repo: &Path, args: &[&str], input: &[u8]) -> R<Vec<u8>> {
    let mut cmd = command(repo);
    cmd.args(args);
    run(cmd, input)
}
pub fn line(repo: &Path, args: &[&str]) -> R<String> {
    Ok(string(git(repo, args, &[])?)?.trim_end().into())
}
pub fn commit_ref(repo: &Path, r: &str) -> R<String> {
    line(
        repo,
        &[
            "rev-parse",
            "--verify",
            "--end-of-options",
            &format!("{r}^{{commit}}"),
        ],
    )
}
pub fn pin(repo: &Path, commit: &str) -> R<()> {
    line(
        repo,
        &[
            "update-ref",
            &format!("refs/pear-review/snapshots/{commit}"),
            commit,
        ],
    )?;
    Ok(())
}
pub struct TempIndex(PathBuf);
impl Drop for TempIndex {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
fn tree_commit(repo: &Path, tree: &str, parent: Option<&str>) -> R<String> {
    let mut cmd = command(repo);
    // Use stable metadata so refreshing an unchanged tree preserves its revision ID.
    cmd.env("GIT_AUTHOR_DATE", "2000-01-01T00:00:00Z")
        .env("GIT_COMMITTER_DATE", "2000-01-01T00:00:00Z");
    cmd.args([
        "-c",
        "user.name=Pear Review",
        "-c",
        "user.email=pear-review@localhost",
        "commit-tree",
        tree,
        "-m",
        "Pear Review snapshot",
    ]);
    if let Some(id) = parent {
        cmd.args(["-p", id]);
    }
    Ok(string(run(cmd, &[])?)?.trim_end().into())
}
pub fn work_commit(repo: &Path, parent: &str, dir: &Path) -> R<String> {
    let index = TempIndex(dir.join(unique()));
    let index_tree = line(repo, &["write-tree"])?;
    for args in [vec!["read-tree", &index_tree], vec!["add", "-A", "--", "."]] {
        let mut cmd = command(repo);
        cmd.env("GIT_INDEX_FILE", &index.0).args(args);
        run(cmd, &[])?;
    }
    let mut cmd = command(repo);
    cmd.env("GIT_INDEX_FILE", &index.0).arg("write-tree");
    tree_commit(repo, string(run(cmd, &[])?)?.trim(), Some(parent))
}
pub fn changed_files(repo: &Path, base: &str, head: &str) -> R<Vec<Value>> {
    let data = string(git(
        repo,
        &["diff", "--name-status", "-z", "-M", base, head, "--"],
        &[],
    )?)?;
    let mut it = data.split_terminator('\0');
    let mut files = vec![];
    while let Some(status) = it.next() {
        let old = it.next().ok_or("Invalid git diff")?;
        let new = if status.starts_with('R') {
            it.next().ok_or("Invalid rename")?
        } else {
            old
        };
        files.push(json!({"status":status,"old":old,"new":new}));
    }
    Ok(files)
}
pub fn snapshot(repo: &Path, base: &str, head: &str) -> R<Value> {
    let files = changed_files(repo, base, head)?;
    pin(repo, head)?;
    pin(repo, base)?;
    Ok(json!({"repo":repo,"base":base,"head":head,"files":files}))
}
pub struct Worktree<'a> {
    repo: &'a Path,
    pub path: PathBuf,
}
impl<'a> Worktree<'a> {
    pub fn new(repo: &'a Path, rev: &str, dir: &Path) -> R<Self> {
        Self::at(repo, rev, dir.join(format!("work-{}", unique())))
    }
    pub fn at(repo: &'a Path, rev: &str, path: PathBuf) -> R<Self> {
        let mut cmd = command(repo);
        cmd.args(["worktree", "add", "--detach"])
            .arg(&path)
            .arg(commit_ref(repo, rev)?);
        run(cmd, &[])?;
        Ok(Self { repo, path })
    }
}
impl Drop for Worktree<'_> {
    fn drop(&mut self) {
        let mut cmd = command(self.repo);
        cmd.args(["worktree", "remove", "--force"]).arg(&self.path);
        let _ = run(cmd, &[]);
    }
}
pub fn diff(repo: &Path, base: &str, head: &str) -> R<String> {
    string(git(
        repo,
        &[
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            base,
            head,
            "--",
        ],
        &[],
    )?)
}
pub fn call(m: &str, p: &Value, dir: &Path) -> R<Value> {
    let root = line(
        Path::new(field(p, "repo")?),
        &["rev-parse", "--show-toplevel"],
    )?;
    let repo = Path::new(&root);
    match m {
        "localRepo" => Ok(json!(root)),
        "snapshot" => {
            let mode = field(p, "mode")?;
            let base = if mode == "compare" || mode == "patch" || p["base"].is_string() {
                commit_ref(repo, field(p, "base")?)?
            } else {
                match commit_ref(repo, "HEAD") {
                    Ok(v) => v,
                    Err(_) => {
                        let tree = string(git(repo, &["mktree"], &[])?)?;
                        tree_commit(repo, tree.trim(), None)?
                    }
                }
            };
            let head = match mode {
                "patch" => {
                    let work = Worktree::new(repo, &base, dir)?;
                    git(
                        &work.path,
                        &["apply", "--index", "-"],
                        field(p, "patch")?.as_bytes(),
                    )?;
                    tree_commit(repo, &line(&work.path, &["write-tree"])?, Some(&base))?
                }
                "working" => work_commit(repo, &base, dir)?,
                "staged" => tree_commit(repo, &line(repo, &["write-tree"])?, Some(&base))?,
                "compare" => commit_ref(repo, field(p, "head")?)?,
                _ => return Err("Unknown snapshot mode".into()),
            };
            snapshot(repo, &base, &head)
        }
        "blob" => {
            let rev = commit_ref(repo, field(p, "rev")?)?;
            let name = field(p, "path")?;
            let entries = git(
                repo,
                &["--literal-pathspecs", "ls-tree", "-z", &rev, "--", name],
                &[],
            )?;
            if entries.is_empty() {
                return Ok(json!(""));
            }
            let entry = string(entries)?;
            let meta = entry.split('\t').next().unwrap_or("");
            if !meta.contains(" blob ") {
                return Ok(json!(meta));
            }
            let bytes = git(
                repo,
                &[
                    "cat-file",
                    "blob",
                    meta.split_whitespace().last().ok_or("Invalid tree entry")?,
                ],
                &[],
            )?;
            if bytes.contains(&0) || std::str::from_utf8(&bytes).is_err() {
                return Ok(json!("[Binary file]"));
            }
            Ok(json!(string(bytes)?))
        }
        "filePatch" => {
            let base = commit_ref(repo, field(p, "base")?)?;
            let head = commit_ref(repo, field(p, "head")?)?;
            Ok(json!(string(git(
                repo,
                &[
                    "--literal-pathspecs",
                    "diff",
                    if p["zeroContext"] == true {
                        "-U0"
                    } else {
                        "-U3"
                    },
                    "--no-ext-diff",
                    "--no-textconv",
                    &base,
                    &head,
                    "--",
                    field(p, "old")?,
                    field(p, "new")?
                ],
                &[]
            )?)?))
        }
        "apply" => {
            let patch = field(p, "patch")?.as_bytes();
            if let Some(expected) = p["expectedHead"].as_str() {
                let current = call("snapshot", &json!({"repo":root,"mode":"working"}), dir)?;
                if current["head"] != expected {
                    return Err("The working tree changed during review. The agent patch is saved in Suggestions.".into());
                }
            }
            git(repo, &["apply", "--check", "-"], patch)?;
            git(repo, &["apply", "-"], patch)?;
            Ok(Value::Null)
        }
        "patch" | "commit" => {
            let base = commit_ref(repo, field(p, "head")?)?;
            let w = Worktree::new(repo, &base, dir)?;
            git(
                &w.path,
                &["apply", "--index", "-"],
                field(p, "patch")?.as_bytes(),
            )?;
            let tree = line(&w.path, &["write-tree"])?;
            let head = tree_commit(repo, &tree, Some(&base))?;
            let patch = diff(repo, &base, &head)?;
            let mut value = json!({"patch":patch,"head":head});
            if m == "commit" {
                let branch = format!("pear-review/suggestion-{}", unique());
                line(repo, &["branch", &branch, &head])?;
                value["branch"] = json!(branch)
            }
            Ok(value)
        }
        _ => Err("Unknown Git operation".into()),
    }
}
