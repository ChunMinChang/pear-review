import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
const binary = resolve("target/debug/pear-review-engine");
const { locate, replacement, reviewAgent } = createRequire(import.meta.url)("../out/model");
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "pear-review-test-")),
    repo = join(root, "repo"),
    storage = join(root, "storage");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Tester");
  git("config", "user.email", "test@example.test");
  writeFileSync(join(repo, "a"), "alpha\nbeta\ngamma\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const env = { ...process.env };
  const call = (method, params = {}) => {
    const reply = JSON.parse(
      execFileSync(binary, [storage], {
        env,
        input: JSON.stringify({
          jsonrpc: "2.0",
          version: 1,
          id: 1,
          method,
          params: { repo, ...params },
        }),
        encoding: "utf8",
      }),
    );
    if (reply.error) throw Error(reply.error.message);
    return reply.result;
  };
  return { root, repo, git, env, call };
}
test("working, staged and range reviews keep separate immutable content and preserve index", (t) => {
  const { repo, git, call } = setup(t);
  git("mv", "a", "renamed");
  git("commit", "-qm", "rename");
  const compare = call("snapshot", {
    mode: "compare",
    base: "HEAD^",
    head: "HEAD",
  });
  assert.equal(compare.files[0].status, "R100");
  writeFileSync(join(repo, "renamed"), "staged\n");
  git("add", "renamed");
  writeFileSync(join(repo, "renamed"), "working\n");
  writeFileSync(join(repo, "untracked"), "new");
  const before = git("status", "--porcelain"),
    working = call("snapshot", { mode: "working" }),
    staged = call("snapshot", { mode: "staged" });
  writeFileSync(join(repo, "renamed"), "later\n");
  assert.equal(
    call("blob", { rev: working.head, path: "renamed" }),
    "working\n",
  );
  assert.equal(call("blob", { rev: staged.head, path: "renamed" }), "staged\n");
  assert.equal(working.files.length, 2);
  assert.equal(staged.files.length, 1);
  assert.equal(git("status", "--porcelain"), before);
});
test("validate, commit, conflict and apply patches without switching branches", (t) => {
  const { repo, git, call } = setup(t),
    { head } = call("snapshot", { mode: "working" });
  const branch = git("branch", "--show-current");
  const patch =
    "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+better\n gamma\n";
  assert.match(call("patch", { patch, head }).patch, /better/);
  const committed = call("commit", { patch, head });
  assert.equal(git("show", committed.branch + ":a"), "alpha\nbetter\ngamma");
  assert.equal(git("branch", "--show-current"), branch);
  assert.equal(git("status", "--porcelain"), "");
  writeFileSync(join(repo, "a"), "conflict\n");
  assert.throws(() => call("apply", { patch }), /apply/);
  assert.equal(readFileSync(join(repo, "a"), "utf8"), "conflict\n");
  git("restore", "a");
  writeFileSync(join(repo, "new"), "another change");
  assert.throws(() => call("apply", { patch, expectedHead: head }), /working tree changed/);
  assert.equal(readFileSync(join(repo, "a"), "utf8"), "alpha\nbeta\ngamma\n");
  call("apply", { patch });
  assert.match(readFileSync(join(repo, "a"), "utf8"), /better/);
});
test("drafts survive engine restart and stale writers cannot overwrite them", (t) => {
  const { call } = setup(t);
  const r = call("save", {
    review: { id: "review", text: "Ada\n's", version: 0 },
  });
  assert.deepEqual(call("reviews"), [r]);
  assert.equal(call("save", { review: r }).version, 2);
  assert.throws(() => call("save", { review: r }), /another window/);
});

test("terminal feedback reads only the requested review and reports pending human requests", (t) => {
  const { call, root, repo } = setup(t);
  const id = "0646ff72-7679-4fce-8d7c-3b41f9a7ba81";
  const review = call("save", { review: {
    id, terminal: true, version: 0, snap: { repo }, source: { mode: "working" }, suggestions: [],
    threads: [
      { id: "open", resolved: false, messages: [
        { id: "draft", kind: "draft", body: "Proposed public comment" },
        { id: "read", kind: "feedback", addressed: true },
        { id: "pending", kind: "feedback", body: "Explain why." },
      ] },
      { id: "closed", resolved: true, messages: [{ id: "resolved", kind: "feedback" }] },
    ],
  } });
  call("save", { review: { id: "another-review", version: 0 } });
  const handles = join(root, "pear-review", "reviews");
  mkdirSync(handles, { recursive: true });
  writeFileSync(join(handles, id), JSON.stringify({ repo, editor: "unused-editor", storage: join(root, "storage") }));
  const report = JSON.parse(execFileSync(resolve("target/debug/pear-review"), ["feedback", id], {
    cwd: root, env: { ...process.env, XDG_STATE_HOME: root }, encoding: "utf8",
  }));
  assert.deepEqual(report.pending, ["pending"]);
  assert.equal(report.threads[0].messages[0].body, "Proposed public comment");
  assert.deepEqual(call("review", { id }), review);
});
for (const provider of ["codex", "claude"])
  test(provider + " session produces a local suggestion", (t) => {
    const { root, repo, env, call } = setup(t);
    mkdirSync(join(root, "tools"));
    env.PATH = join(root, "tools") + ":" + env.PATH;
    const output =
      provider === "claude"
        ? [{ result: "Updated line", session_id: "sample-session" }]
        : [
            { type: "thread.started", thread_id: "sample-session" },
            {
              type: "item.completed",
              item: { type: "agent_message", text: "Updated line" },
            },
          ];
    writeFileSync(
      join(root, "tools", provider),
      "#!/bin/sh\ncat >/dev/null\nprintf \"updated\\n\" > a\ncat <<'EOF'\n" +
        output.map((e) => JSON.stringify(e)).join("\n") +
        "\nEOF\n",
      { mode: 0o755 },
    );
    const { head, base } = call("snapshot", { mode: "working" });
    const result = call("agent", {
      mode: "fix",
      provider,
      head,
      session: "sample-session",
      prompt: "Update this line",
    });
    assert.equal(result.session, "sample-session");
    assert.equal(result.answer, "Updated line");
    assert.match(result.patch, /\+updated/);
    const replyParams = { mode: "reply", provider, head, base, sourceHead: head, thread: "review-thread", prompt: "Use the proposed edit" };
    assert.throws(() => call("agent", replyParams), /invalid review reply/);
    const structured = JSON.stringify({ action: "edit", message: "Used the proposed edit." });
    if (provider === "claude") output[0].result = structured;
    else output.at(-1).item.text = structured;
    writeFileSync(
      join(root, "tools", provider),
      "#!/bin/sh\ncat >/dev/null\nprintf 'changed\\n' > a\ncat <<'EOF'\n" +
        output.map(event => JSON.stringify(event)).join("\n") + "\nEOF\n",
    );
    const reply = call("agent", replyParams);
    assert.equal(reply.answer, "Used the proposed edit.");
    assert.equal(reply.patch, reply.sourcePatch);
    assert.equal(call("blob", { rev: reply.snapshot.head, path: "a" }), "changed\n");
    assert.deepEqual(reply.changes, [{ status: "M", old: "a", new: "a" }]);
    assert.equal(readFileSync(join(repo, "a"), "utf8"), "alpha\nbeta\ngamma\n");
  });
test("re-anchor unique text and render eligible right-side GitHub suggestions", () => {
  assert.equal(locate(["x", "a", "b"], "a\nb"), 1);
  assert.equal(locate(["a", "a"], "a"), undefined);
  const a = {
    side: "RIGHT",
    start: 1,
    end: 1,
    selected: "beta",
    file: { new: "a" },
  };
  const patch =
    "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+better\n gamma\n";
  assert.equal(replacement(patch, a), "better");
  assert.equal(replacement(patch, { ...a, side: "LEFT" }), undefined);
});

test("a review adopts an older thread session and retains its route across other threads", () => {
  const a = { id: "old-a", provider: "claude", sessions: { claude: "session-a" } };
  const b = { id: "old-b", provider: "claude", sessions: { claude: "session-b" } };
  const r = { id: "review", provider: "claude", threads: [a, b] };
  assert.deepEqual(reviewAgent(r, "codex", b), { provider: "claude", session: "session-b", worktree: "old-b" });
  r.sessions = { claude: "session-b" };
  r.sessionWorktrees = { claude: "old-b" };
  assert.deepEqual(reviewAgent(r, "codex", a), { provider: "claude", session: "session-b", worktree: "old-b" });
  assert.deepEqual(reviewAgent({ id: "new-review", threads: [] }, "codex"),
    { provider: "codex", session: undefined, worktree: "new-review" });
});

test("Claude delegation is opt-in for isolated edits and a stale review cannot start a round", (t) => {
  const { root, call, env } = setup(t);
  const snap = call("snapshot", { mode: "working" });
  const review = call("save", { review: { id: "r", version: 0 } });
  const executable = join(root, "fixture-claude"), log = join(root, "argv");
  env.ARGV_LOG = log;
  writeFileSync(executable, "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' \"$@\" > \"$ARGV_LOG\"\nprintf '%s\\n' '{\"session_id\":\"main\",\"result\":\"{\\\"t\\\":\\\"Addressed together\\\"}\"}'\n", { mode: 0o755 });
  const params = { repo: snap.repo, head: snap.head, base: snap.base, mode: "round", provider: "claude",
    executable, session: "main", prompt: "Review round", roundThreads: ["t"], reviewId: "r", reviewVersion: review.version };
  assert.deepEqual(call("agent", params).replies, { t: "Addressed together" });
  assert.doesNotMatch(readFileSync(log, "utf8"), /Agent/);
  call("agent", { ...params, allowClaudeSubagents: true });
  assert.match(readFileSync(log, "utf8"), /--allowedTools\nAgent\n--resume\nmain/);
  call("agent", { ...params, mode: "ask", allowClaudeSubagents: true });
  assert.doesNotMatch(readFileSync(log, "utf8"), /Agent/);
  call("save", { review });
  writeFileSync(log, "");
  assert.throws(() => call("agent", params), /another window/);
  assert.equal(readFileSync(log, "utf8"), "");
});

test("reviewing a standalone patch preserves the working tree", (t) => {
  const {repo,git,call}=setup(t);
  const patch="--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+reviewed\n gamma\n";
  const snap=call("snapshot",{mode:"patch",base:"HEAD",patch});
  assert.equal(snap.files[0].new,"a");
  assert.match(call("blob",{rev:snap.head,path:"a"}),/reviewed/);
  assert.equal(git("status","--porcelain"),"");
  assert.match(readFileSync(join(repo,"a"),"utf8"),/beta/);
});

test("draft suggestion against a reviewed patch uses the reviewed side and leaves the checkout intact", (t) => {
  const { call, git } = setup(t);
  const { head, base } = call("snapshot", {
    mode: "patch",
    base: "HEAD",
    patch:
      "--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+reviewed\n gamma\n",
  });
  const patch =
    "--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n alpha\n-reviewed\n+suggested\n gamma\n";
  const draft = call("draft", { head, base, draft: { patch } });
  assert.deepEqual(
    [draft.path, draft.start, draft.end, draft.side, draft.selected],
    ["a", 1, 1, "RIGHT", "reviewed"],
  );
  assert.match(draft.patch, /-reviewed\n\+suggested/);
  assert.equal(
    call("draft", { head, base, draft: { path: "a", line: 2, side: "LEFT" } })
      .selected,
    "beta",
  );
  assert.equal(git("status", "--porcelain"), "");
});
test("range replacements preserve line endings and executable mode; invalid anchors fail", (t) => {
  const { repo, call, git } = setup(t);
  writeFileSync(join(repo, ".gitattributes"), "a -text\n");
  git("add", ".gitattributes");
  writeFileSync(join(repo, "a"), "one\r\ntwo\r\nthree");
  git("add", "a");
  git("update-index", "--chmod=+x", "a");
  const { head, base } = call("snapshot", { mode: "staged" });
  const draft = call("draft", {
    head,
    base,
    draft: { path: "a", line: 2, endLine: 3, replacement: "new\nlines" },
  });
  assert.equal(draft.selected, "two\nthree");
  const commit = call("commit", { head, patch: draft.patch });
  assert.equal(
    call("blob", { rev: commit.head, path: "a" }),
    "one\r\nnew\r\nlines",
  );
  assert.match(git("ls-tree", commit.head, "a"), /^100755/);
  assert.throws(
    () => call("draft", { head, base, draft: { path: "a", line: 8 } }),
    /outside/,
  );
});
