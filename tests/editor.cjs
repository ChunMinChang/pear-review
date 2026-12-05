const v = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
exports.run = async () => {
  const ext = v.extensions.getExtension("pear-review.pear-review");
  assert.ok(ext, "packaged extension is discoverable");
  const api = await ext.activate();
  await api.ready;
  const repo = v.workspace.workspaceFolders[0].uri.fsPath;
  const global = join(
    process.env.PEAR_REVIEW_TEST_PROFILE,
    "User",
    "globalStorage",
    "pear-review.pear-review",
  );
  const db = join(global, "reviews.sqlite3");
  function latest() {
    return JSON.parse(
      execFileSync(
        "sqlite3",
        [db, "select body from reviews order by rowid desc limit 1"],
        { encoding: "utf8" },
      ),
    );
  }
  const command = (c, ...args) =>
    v.commands.executeCommand("pear-review." + c, ...args);
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  if (process.env.PEAR_REVIEW_TEST_REOPEN) {
    const id = process.env.PEAR_REVIEW_TEST_REOPEN;
    for (let i = 0; i < 150; i++) {
      const tab = v.window.tabGroups.activeTabGroup.activeTab;
      if (tab?.input instanceof v.TabInputTextDiff && tab.input.modified.authority === id) {
        const doc = await v.workspace.openTextDocument(tab.input.modified);
        assert.match(doc.getText(), /return 7/);
        const r = latest();
        assert.equal(r.id, id);
        assert.equal(JSON.parse(doc.uri.query).head, r.snap.head);
        assert.ok(r.snap.files.some(f => f.new === "retry.js"));
        assert.ok(r.threads.some(t => t.messages.some(m => m.kind === "feedback" && m.addressed)));
        if (!fs.existsSync(process.env.PEAR_REVIEW_TEST_ACK)) { await delay(100); continue; }
        fs.writeFileSync(join(process.env.PEAR_REVIEW_TEST_PROFILE, "reopened"), id);
        return;
      }
      await delay(100);
    }
    assert.fail("Cold launch did not display the updated terminal review");
  }
  await v.commands.executeCommand("workbench.view.extension.pear-review");
  const started = command("local");
  await delay(500);
  await v.commands.executeCommand(
    "workbench.action.acceptSelectedQuickOpenItem",
  );
  assert.ok(await started, "Start Local Review returned a review ID");
  let review = latest();
  const file = review.snap.files.find((f) => f.new === "sample.txt");
  assert.ok(file);
  await command("open", { file, review });
  await delay(250);
  const doc = v.workspace.textDocuments.find(
    (d) =>
      d.uri.scheme === "pear-review" && JSON.parse(d.uri.query).side === "RIGHT",
  );
  assert.ok(doc, "right side of native diff opened");
  assert.match(doc.getText(), /second/);
  const w = { uri: doc.uri, range: new v.Range(1, 0, 1, 0), dispose() {} };
  await command("comment", { thread: w, text: "Explain this change." });
  review = latest();
  assert.equal(review.threads[0].messages[0].body, "Explain this change.");
  async function accept() {
    await delay(600);
    await v.commands.executeCommand(
      "workbench.action.acceptSelectedQuickOpenItem",
    );
  }
  const fix = command("fix", { review, thread: review.threads[0] });
  await accept();
  await accept();
  await accept();
  await fix;
  review = latest();
  assert.match(review.suggestions[0].patch, /\+suggestion/);
  const s = review.suggestions[0];
  await command("open", { review, suggestion: s });
  assert.equal(v.window.activeTextEditor.document.uri.scheme, "pear-review-preview");
  const commit = command("suggestion", { review, suggestion: s });
  await delay(600);
  await v.commands.executeCommand("quickInput.last");
  await accept();
  await commit;
  review = latest();
  assert.match(review.suggestions[0].branch, /^pear-review\/suggestion-/);
  assert.equal(
    fs.readFileSync(join(repo, "sample.txt"), "utf8"),
    "first\nsecond\n",
  );
  fs.writeFileSync(join(repo, "sample.txt"), "prefix\nfirst\nsecond\n");
  await command("refresh", { review });
  review = latest();
  assert.equal(review.threads[0].anchor.start, 2);
  fs.writeFileSync(join(repo, "sample.txt"), "second\nsecond\n");
  const earlier = review.threads[0].anchor.head;
  await command("refresh", { review });
  review = latest();
  assert.equal(review.threads[0].anchor.head, earlier);
  assert.notEqual(review.snap.head, earlier);
  await command("resolve", { review, thread: review.threads[0] });
  assert.ok(latest().threads[0].resolved);
  await command("reload");
  // Simulate a live agent calling the installed binary with context and a fix.
  const launch = require("node:util").promisify(
    require("node:child_process").execFile,
  );
  const drafts = join(process.env.PEAR_REVIEW_TEST_PROFILE, "drafts.json");
  const requested = "Use the shared default, as discussed.";
  fs.writeFileSync(
    drafts,
    JSON.stringify([
      {
        path: "sample.txt",
        line: 2,
        body: requested,
        replacement: "shared default",
      },
      {
        path: "sample.txt",
        line: 1,
        author: "Reviewer",
        body: "Keep this line unchanged.",
      },
    ]),
  );
  const original = fs.readFileSync(join(repo, "sample.txt"), "utf8");
  const { stdout } = await launch(
    join(ext.extensionPath, "bin", "pear-review"),
    [
      "review",
      "--editor",
      process.env.PEAR_REVIEW_TEST_EDITOR,
      "--repo",
      repo,
      "--title",
      "Agent handoff",
      "--session",
      "codex:test-session",
      "--drafts",
      drafts,
    ],
    { timeout: 45000 },
  );
  review = latest();
  assert.equal(review.id, stdout.trim());
  assert.equal(review.title, "Agent handoff");
  assert.equal(review.threads.length, 2);
  assert.equal(review.threads[1].messages[0].body, "Keep this line unchanged.");
  assert.equal(review.threads[0].messages[0].body, requested);
  assert.equal(review.threads[0].anchor.start, 1);
  assert.equal(review.threads[0].sessions.codex, "test-session");
  assert.equal(review.suggestions[0].thread, review.threads[0].id);
  assert.match(review.suggestions[0].patch, /\+shared default/);
  assert.equal(v.window.activeTextEditor.document.uri.authority, review.id);
  assert.equal(fs.readFileSync(join(repo, "sample.txt"), "utf8"), original);
  const { threadComments } = require(
    join(ext.extensionPath, "out", "reviews.js"),
  );
  const rendered = threadComments(review, review.threads[0]);
  assert.equal(rendered[0].body, requested);
  assert.match(rendered[1].body.value, /\+shared default/);
  assert.equal(rendered[1].suggestionId, review.suggestions[0].id);

  // A source patch on stdin plus an existing suggestion and copied feedback.
  const feedbackFile = join(process.env.PEAR_REVIEW_TEST_PROFILE, "feedback.txt");
  fs.writeFileSync(
    feedbackFile,
    "Keep the original intent.\nUse a clearer name.",
  );
  const suggestionFile = join(process.env.PEAR_REVIEW_TEST_PROFILE, "fix.diff");
  fs.writeFileSync(
    suggestionFile,
    "--- a/sample.txt\n+++ b/sample.txt\n@@ -1,2 +1,2 @@\n first\n-reviewed\n+suggested\n",
  );
  const args = [
    "review",
    "--editor",
    process.env.PEAR_REVIEW_TEST_EDITOR,
    "--repo",
    repo,
  ];
  const second = launch(
    join(ext.extensionPath, "bin", "pear-review"),
    [
      ...args,
      "--patch",
      "-",
      "--base",
      "HEAD",
      "--comment-file",
      feedbackFile,
      "--suggestion",
      suggestionFile,
    ],
    { timeout: 45000 },
  );
  second.child.stdin.end(
    "--- a/sample.txt\n+++ b/sample.txt\n@@ -1 +1,2 @@\n first\n+reviewed\n",
  );
  assert.equal((await second).stdout.trim(), latest().id);
  review = latest();
  assert.equal(
    review.threads[0].messages[0].body,
    fs.readFileSync(feedbackFile, "utf8"),
  );
  assert.equal(review.threads[0].anchor.selected, "reviewed");
  assert.match(review.suggestions[0].patch, /-reviewed\n\+suggested/);
  fs.writeFileSync(
    drafts,
    JSON.stringify([
      { body: "Valid" },
      { body: "Invalid", path: "sample.txt", line: 900 },
    ]),
  );
  await assert.rejects(
    launch(
      join(ext.extensionPath, "bin", "pear-review"),
      [...args, "--drafts", drafts],
      { timeout: 45000 },
    ),
    /Draft 2.*outside/,
  );
  assert.equal(latest().id, review.id);
  assert.equal(fs.readFileSync(join(repo, "sample.txt"), "utf8"), original);
  console.log(
    "Live launcher opened the saved draft and suggestion:",
    review.id,
  );
  const retryPath = join(repo, "retry.js");
  const initial = "const DEFAULT = 3;\nexport function retryLimit(configured) {\n  return configured ?? DEFAULT;\n}\n";
  const edited = "export function retryLimit(configured = 3) {\n  return configured;\n}\n";
  fs.writeFileSync(retryPath, initial);
  fs.writeFileSync(drafts, JSON.stringify([{ path: "retry.js", line: 2, body: "Review the retry limit." }]));
  async function startRetry(extra = []) {
    await launch(join(ext.extensionPath, "bin", "pear-review"),
      [...args, "--drafts", drafts, "--session", "codex:test-session", ...extra], { timeout: 45000 });
    return latest();
  }
  async function activeDiff(r) {
    const tab = v.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(tab.input instanceof v.TabInputTextDiff);
    const uri = tab.input.modified;
    assert.equal(uri.authority, r.id);
    assert.equal(JSON.parse(uri.query).head, r.snap.head);
    return await v.workspace.openTextDocument(uri);
  }
  async function reply(r, text) {
    const doc = await activeDiff(r);
    const t = r.threads[0];
    await command("reply", { text, thread: { uri: doc.uri, pearReviewId: t.id } });
    return latest();
  }
  review = await startRetry();
  const before = review.snap.head;
  review = await reply(review, "Could we give `configured` a default parameter?");
  assert.equal(review.snap.head, before);
  assert.equal((await activeDiff(review)).getText(), initial);
  assert.equal(fs.readFileSync(retryPath, "utf8"), initial);
  assert.match(review.threads[0].messages.at(-1).body, /I propose retryLimit\(configured = 3\)/);
  review = await reply(review, "Yes, let’s use that.");
  assert.equal((await activeDiff(review)).getText(), edited);
  assert.equal(fs.readFileSync(retryPath, "utf8"), edited);
  assert.equal(review.threads[0].anchor.head, review.snap.head);
  assert.match(review.threads[0].anchor.selected, /retryLimit\(configured = 3\)/);
  assert.equal(review.threads[0].messages.length, 5);

  // Review the original implementation again as a patch, in a checkout
  // whose actual contents differ. The direct request must only advance the review.
  const retryPatch = join(process.env.PEAR_REVIEW_TEST_PROFILE, "retry.patch");
  fs.writeFileSync(retryPatch, "--- a/retry.js\n+++ b/retry.js\n@@ -1 +1,4 @@\n-export function retryLimit() { return 1; }\n" +
    initial.trimEnd().split("\n").map(line => "+" + line + "\n").join(""));
  fs.writeFileSync(retryPath, "// independent working copy\n");
  review = await startRetry(["--patch", retryPatch, "--base", "HEAD"]);
  assert.equal((await activeDiff(review)).getText(), initial);
  const imported = structuredClone(review);
  const sourceHead = review.snap.head;
  const direct = "Change `retryLimit` to default `configured` to 3 and remove the unused constant.";
  review = await reply(review, direct);
  assert.equal((await activeDiff(review)).getText(), edited);
  assert.equal(review.threads[0].anchor.head, review.snap.head);
  assert.equal(review.threads[0].messages.length, 3);
  assert.equal(review.suggestions[0].head, sourceHead);
  assert.match(review.suggestions[0].patch, /-const DEFAULT = 3/);
  assert.equal(fs.readFileSync(retryPath, "utf8"), "// independent working copy\n");
  await command("refresh", { review });
  await command("reload");
  assert.equal(latest().snap.head, review.snap.head);
  assert.equal(latest().threads[0].sourceAnchor.head, sourceHead);
  // Seed a hosted import from the same Git objects. A reply needs only the
  // saved review and local agent, even when the original host is unreachable.
  imported.id = require("node:crypto").randomUUID();
  imported.version = 0;
  imported.source = { mode: "hosted", url: "https://127.0.0.1:1/pear-review/test/pull/1" };
  imported.info = { kind: "github", key: sourceHead, base: imported.snap.base, title: "Hosted fixture" };
  const stored = JSON.parse(execFileSync(join(ext.extensionPath, "bin", "pear-review-engine"), [global], {
    encoding: "utf8",
    input: JSON.stringify({ jsonrpc: "2.0", version: 1, id: 1, method: "save", params: { review: imported } }),
  }));
  assert.ok(stored.result);
  await command("reload");
  await command("open", { review: imported, thread: imported.threads[0] });
  review = await reply(imported, direct);
  assert.equal((await activeDiff(review)).getText(), edited);
  assert.equal(review.threads[0].sourceAnchor.start, 1);
  assert.equal(review.threads[0].anchor.start, 0);
  assert.equal(review.suggestions[0].head, sourceHead);
  assert.equal(review.info.key, sourceHead);
  assert.deepEqual(review.receipts, []);
  assert.equal(review.pending, undefined);
  assert.equal(fs.readFileSync(retryPath, "utf8"), "// independent working copy\n");
  console.log("Discussion, accepted edit and direct implementation passed in the native diff.");
  await launch(join(ext.extensionPath, "bin", "pear-review"),
    [...args, "--session", "codex:round-seed", "--title", "Related edits"], { timeout: 45000 });
  review = latest();
  for (const path of ["retry.js", "sample.txt"]) {
    const file = review.snap.files.find(f => f.new === path);
    await command("open", { review, file });
    const document = await activeDiff(review);
    const widget = { uri: document.uri, range: new v.Range(0, 0, 0, 0), dispose() {} };
    await command("comment", { thread: widget, text: "Update " + path });
    review = latest();
  }
  const lastThread = review.threads.at(-1);
  const sample = await activeDiff(review);
  await command("comment", { thread: { uri: sample.uri, pearReviewId: lastThread.id }, text: "Keep this private draft" });
  review = latest();
  const initialHead = review.snap.head;
  const log = join(process.env.PEAR_REVIEW_TEST_PROFILE, "round-calls.txt");
  assert.ok(!fs.existsSync(log), "saving drafts does not call the agent");
  async function submitRound() {
    const running = command("round", { review });
    await delay(350);
    await v.commands.executeCommand("quickInput.last");
    await v.commands.executeCommand("workbench.action.quickPickManyToggle");
    await accept();
    await running;
    review = latest();
  }
  await submitRound();
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 1);
  assert.equal(review.snap.head, initialHead);
  assert.ok(review.threads.every(t => !t.messages[0].round));
  assert.equal(fs.readFileSync(retryPath, "utf8"), "// independent working copy\n");
  await submitRound();
  assert.equal(fs.readFileSync(log, "utf8").trim().split("\n").length, 2, "one agent invocation per round attempt");
  const roundId = review.threads[0].messages[0].round;
  assert.ok(roundId);
  for (const t of review.threads) {
    assert.equal(t.messages[0].round, roundId);
    assert.equal(threadComments(review, t)[0].contextValue, undefined);
    assert.equal(t.messages.at(-1).body, "Updated " + t.anchor.file.new);
    assert.equal(t.anchor.head, review.snap.head);
    assert.ok(threadComments(review, t).some(c => c.suggestionId === review.suggestions[0].id));
    assert.equal(fs.readFileSync(join(repo, t.anchor.file.new), "utf8"), "edited " + t.anchor.file.new + "\n");
  }
  assert.ok(!review.threads[1].messages.find(m => m.body === "Keep this private draft").round);
  assert.equal(review.suggestions.length, 1);
  assert.match(review.suggestions[0].patch, /diff --git a\/sample.txt/);
  assert.match(review.suggestions[0].patch, /diff --git a\/retry.js/);
  assert.equal(review.sessions.codex, "round-manager");
  await command("reload");
  await command("open", { review, thread: review.threads[1] });
  await command("reply", { thread: { uri: (await activeDiff(review)).uri, pearReviewId: lastThread.id }, text: "Did the other file change too?" });
  assert.equal(latest().threads[1].messages.at(-1).body, "Both files changed in that round.");
  const nextRound = command("round", { review: latest() });
  await accept();
  await nextRound;
  const completed = latest();
  const later = completed.threads[1].messages.at(-1);
  assert.equal(later.body, "The remaining request needs no code change.");
  assert.notEqual(later.round, roundId);
  assert.equal(completed.threads[1].messages.find(m => m.body === "Keep this private draft").round, later.round);
  assert.equal(completed.snap.head, review.snap.head);
  assert.equal(completed.suggestions.length, 1);
  console.log("Multi-file review round, retry and shared session passed.");

  const profile = process.env.PEAR_REVIEW_TEST_PROFILE;
  const binary = join(ext.extensionPath, "bin", "pear-review");
  const terminal = (...argv) => launch(binary, argv, {
    timeout: 45000, env: { ...process.env, XDG_STATE_HOME: join(profile, "state") },
  });
  const generalId = (await terminal(...args, "--terminal", "--comment", "Check the policy in cli.mjs.")).stdout.trim();
  review = latest();
  assert.equal(review.id, generalId);
  assert.ok(!review.threads[0].anchor);
  await command("open", { review, thread: review.threads[0] });
  assert.equal(v.window.activeTextEditor.document.uri.scheme, "pear-review-discussion");
  const general = threadComments(review, review.threads[0])[0];
  const overviewEditor = v.window.activeTextEditor;
  const overview = overviewEditor.document;
  assert.equal(overview.getText(), general.body);
  const offset = overview.getText().indexOf("cli.mjs");
  overviewEditor.selection = new v.Selection(overview.positionAt(offset), overview.positionAt(offset + 7));
  const cancelledWording = command("suggestOverview");
  await delay(400);
  await v.commands.executeCommand("workbench.action.closeQuickOpen");
  await cancelledWording;
  assert.equal(latest().version, review.version);
  await command("suggestOverview", "shipping-policy.mjs");
  const wordingReport = JSON.parse((await terminal("feedback", generalId)).stdout);
  const wording = wordingReport.threads[0].messages[1];
  assert.deepEqual(wordingReport.pending, [wording.id]);
  assert.equal(wording.overview.selected, "cli.mjs");
  assert.equal(wording.overview.messageId, general.messageId);
  assert.match(wording.body, /Replacement:\nshipping-policy\.mjs$/);
  assert.equal(overview.getText(), general.body);
  const { publicationEntries: draftEntries, deliver } = require(join(ext.extensionPath, "out", "publish.js"));
  assert.ok(!draftEntries(latest(), "github").some(e => e.message?.id === wording.id));
  // Drive the same delivery used after the GitHub preview, using a fixture
  // transport. A retry after creation must use the recorded pending review.
  const draftOps = [];
  let storedDraft = structuredClone(latest());
  storedDraft.source.url = "https://github.com/example/demo/pull/7";
  storedDraft.pending = { draft: { summary: general.body, fingerprints: {} }, selected: [general.messageId],
    payload: { url: storedDraft.source.url, operation: "editor-test", body: general.body, comments: [] } };
  let interrupt = true;
  const transport = {
    ctx: { secrets: { async get() { return ""; } } },
    async save(r) { storedDraft = structuredClone(r); return structuredClone(storedDraft); },
    async rpc(method, p) {
      draftOps.push(method);
      if (method === "githubDraftStart") return { id: 42, body: p.body, comments: {} };
      assert.equal(method, "githubDraft");
      assert.equal(p.previous.id, 42);
      if (interrupt) { interrupt = false; throw Error("Interrupted transfer"); }
      return p.previous;
    },
  };
  await assert.rejects(deliver(transport, structuredClone(storedDraft)), /Interrupted transfer/);
  assert.equal(storedDraft.githubDraft.id, 42);
  assert.ok(storedDraft.pending);
  await deliver(transport, structuredClone(storedDraft));
  assert.deepEqual(draftOps, ["githubDraftStart", "githubDraft", "githubDraft"]);
  assert.ok(!storedDraft.pending);
  assert.ok(!storedDraft.threads[0].messages[0].sent);
  await command("editComment", general);
  await command("updateComment", { ...general, body: "Check the policy in shipping-policy.mjs." });
  assert.equal(latest().threads[0].messages[0].body, "Check the policy in shipping-policy.mjs.");
  await command("updateComment", { ...general, body: "Overwrite the editor's change" });
  assert.equal(latest().threads[0].messages[0].body, "Check the policy in shipping-policy.mjs.");
  async function deleteComment(comment) {
    const deleting = command("deleteComment", comment);
    await accept();
    await deleting;
  }
  await deleteComment(general);
  review = latest();
  assert.equal(review.threads[0].messages[0].body, "Check the policy in shipping-policy.mjs.");
  assert.equal(overview.getText(), review.threads[0].messages[0].body);
  await deleteComment(threadComments(review, review.threads[0])[1]);
  review = latest();
  await deleteComment(threadComments(review, review.threads[0])[0]);
  assert.deepEqual(JSON.parse((await terminal("feedback", generalId)).stdout).threads, []);
  const patchReviewId = (await terminal(...args, "--terminal", "--comment", "Discuss the policy.")).stdout.trim();
  review = latest();
  await command("open", { review, thread: review.threads[0] });
  const overviewPatch = join(profile, "overview.patch");
  fs.writeFileSync(overviewPatch, "diff --git a/policy.txt b/policy.txt\nnew file mode 100644\n--- /dev/null\n+++ b/policy.txt\n@@ -0,0 +1 @@\n+Review policy\n");
  await command("attachOverviewPatch", v.Uri.file(overviewPatch));
  const attached = JSON.parse((await terminal("feedback", patchReviewId)).stdout);
  assert.equal(attached.suggestions[0].thread, attached.threads[0].threadId);
  assert.equal(attached.threads[0].anchor, null);
  assert.ok(!fs.existsSync(join(repo, "policy.txt")));
  console.log("Overview wording and code suggestions, private feedback and GitHub draft recovery passed.");
  const proposed = join(profile, "proposed.patch");
  function proposal(limit) {
    fs.writeFileSync(proposed, "--- a/retry.js\n+++ b/retry.js\n@@ -1 +1 @@\n-export function retryLimit() { return 1; }\n" +
      `+export function retryLimit() { return ${limit}; }\n`);
  }
  proposal(4);
  fs.writeFileSync(drafts, JSON.stringify([{ path: "retry.js", line: 1, body: "Use four retries.", replacement: "export function retryLimit() { return 5; }" }]));
  const terminalId = (await terminal(...args, "--terminal", "--patch", proposed, "--drafts", drafts)).stdout.trim();
  fs.writeFileSync(join(profile, "terminal-id"), terminalId);
  fs.writeFileSync(join(profile, "terminal-cli"), binary);
  review = latest();
  assert.equal(review.id, terminalId);
  const t = review.threads[0];
  assert.equal(t.messages[0].kind, "draft");
  const right = (await activeDiff(review)).uri;
  await command("comment", { thread: { uri: right, pearReviewId: t.id }, text: "Explain the backoff in cli.mjs." });
  review = latest();
  const originalComment = threadComments(review, review.threads[0])[1];
  assert.equal(originalComment.contextValue, "pearReviewEditable");
  await command("open", { review, thread: review.threads[0] });
  await command("editComment", originalComment);
  await command("cancelCommentEdit", originalComment);
  assert.equal(latest().version, review.version);
  await command("editComment", originalComment);
  await delay(400);
  await v.commands.executeCommand("editor.action.selectAll");
  const correction = "Explain the backoff in the proposed comment.\nSee shipping-policy.mjs.";
  await v.commands.executeCommand("type", { text: correction });
  await v.commands.executeCommand("editor.action.submitComment");
  for (let i = 0; i < 20 && latest().version === review.version; i++) await delay(100);
  assert.equal(latest().threads[0].messages[1].body, correction);
  await command("comment", { thread: { uri: right, pearReviewId: t.id }, text: "s/cli.mjs/shipping-policy.mjs" });
  review = latest();
  const duplicate = threadComments(review, review.threads[0])[2];
  const cancelled = command("deleteComment", duplicate);
  await delay(400);
  await v.commands.executeCommand("workbench.action.closeQuickOpen");
  await cancelled;
  assert.equal(latest().version, review.version);
  await deleteComment(duplicate);
  // Even an old shortcut bound to Reply must save privately in this mode.
  await command("reply", { thread: { uri: right, range: new v.Range(0, 0, 0, 0), dispose() {} }, text: "Use six attempts." });
  const readFeedback = async () => JSON.parse((await terminal("feedback", terminalId)).stdout);
  const report = await readFeedback();
  assert.equal(report.pending.length, 2);
  assert.ok(!report.pending.includes(duplicate.messageId));
  assert.equal(report.pending[0], originalComment.messageId);
  assert.equal(report.threads[0].messages[1].body, correction);
  assert.equal(report.threads[0].messages.length, 2);
  assert.deepEqual(report.threads.map(t => t.messages.at(-1).kind), ["feedback", "feedback"]);
  assert.equal(report.threads[0].anchor.line, 1);
  assert.match(report.suggestions[0].patch, /return 5/);
  assert.ok(!latest().provider);

  proposal(6);
  const revise = (body, replacement) => fs.writeFileSync(drafts, JSON.stringify([{ threadId: t.id, body, replacement }]));
  revise("Explain the backoff.", "export function retryLimit() { return 8; }");
  const update = ["update", terminalId, "--patch", proposed, "--drafts", drafts, "--if-version", String(report.version), "--addressed", report.pending[0]];
  await assert.rejects(terminal(...update, "--addressed", require("node:crypto").randomUUID()), /Unknown reviewer feedback/);
  assert.equal((await readFeedback()).version, report.version);
  assert.equal((await terminal(...update)).stdout.trim(), terminalId);
  review = latest();
  assert.match((await activeDiff(review)).getText(), /return 6/);
  assert.equal(review.suggestions.length, 1);
  assert.equal(review.suggestions[0].id, report.suggestions[0].id);
  assert.match(review.suggestions[0].patch, /return 8/);
  const after = await readFeedback();
  assert.deepEqual(after.pending, [report.pending[1]]);
  assert.equal(after.threads[0].messages[0].id, t.messages[0].id);
  assert.equal(after.threads[0].messages[0].body, "Explain the backoff.");
  assert.ok(after.threads[0].messages[1].addressed);
  assert.ok(!after.threads[0].resolved);
  const { publicationEntries } = require(join(ext.extensionPath, "out", "publish.js"));
  const entries = publicationEntries(review, "github");
  assert.deepEqual(entries.filter(e => e.message).map(e => e.body), ["Explain the backoff."]);
  assert.equal(entries.filter(e => e.suggestion).length, 1);
  await assert.rejects(terminal(...update), /Review changed/);
  assert.equal((await readFeedback()).version, after.version);
  await command("resolve", { review, thread: review.threads[0] });
  const handled = threadComments(review, review.threads[0])[1];
  await command("updateComment", { ...handled, body: "Please also explain the retry cap." });
  const reopened = await readFeedback();
  assert.ok(!reopened.threads[0].resolved);
  assert.deepEqual(reopened.pending, report.pending);
  await terminal("update", terminalId, "--addressed", handled.messageId);
  review = latest();
  const suggestionThread = review.threads[0];
  for (const message of threadComments(review, suggestionThread).filter(c => c.messageId)) {
    await deleteComment(message);
  }
  const finalReport = await readFeedback();
  assert.deepEqual(finalReport.threads.find(item => item.threadId === suggestionThread.id).messages, []);
  assert.equal(finalReport.suggestions[0].thread, suggestionThread.id);
  assert.deepEqual(finalReport.pending, [report.pending[1]]);
  console.log("Deleting a saved comment preserved sibling feedback and attached suggestions.");
  console.log("Terminal feedback, draft revision and same-window refresh passed.");
  console.log("Pear Review editor smoke passed:", v.version, ext.extensionPath);
};
