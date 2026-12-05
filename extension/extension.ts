import * as v from "vscode";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { registerLauncher } from "./launcher";
import { backend } from "./rpc";
import { Anchor, Provider, Review, Source, Thread } from "./model";
import { converse, agentPrompt, implementRound, managerFor, runAgent } from "./conversation";
import {
  Reviews,
  ReviewComment,
  Node,
  Widget,
  chooseFolder,
  input,
  lines,
  showText,
  registerPreviews,
  SuggestionComment,
} from "./reviews";
import { companion, finish } from "./publish";

export function activate(ctx: v.ExtensionContext) {
  registerPreviews(ctx);
  const app = new Reviews(ctx, backend(ctx));
  const tree = v.window.createTreeView("pear-review.reviews", {
    treeDataProvider: app,
    showCollapseAll: true,
  });
  ctx.subscriptions.push(
    tree,
    v.workspace.registerTextDocumentContentProvider("pear-review", app),
  );
  const ready = app.load();
  ctx.subscriptions.push(v.workspace.registerTextDocumentContentProvider("pear-review-discussion", {
    onDidChange: app.onDidChangeDiscussion,
    async provideTextDocumentContent(uri) {
      await ready;
      return app.provideTextDocumentContent(uri);
    },
  }));
  registerLauncher(ctx, app, tree, ready);
  let busy = false;
  function register(name: string, fn: (...args: any[]) => Promise<unknown>) {
    ctx.subscriptions.push(
      v.commands.registerCommand("pear-review." + name, async (...args) => {
        try {
          await ready;
          if (!v.workspace.isTrusted)
            throw Error("Trust this workspace to run Pear Review");
          if (busy) throw Error("Another review action is running");
          busy = true;
          try {
            return await v.window.withProgress(
              {
                location: v.ProgressLocation.Window,
                title: "Pear Review · " + name,
              },
              () => fn(...args),
            );
          } catch (e) {
            await app.load();
            throw e;
          } finally {
            busy = false;
          }
        } catch (e) {
          void v.window.showErrorMessage(String(e));
          return undefined;
        }
      }),
    );
  }
  async function checkout() {
    const folders = v.workspace.workspaceFolders;
    if (folders?.length === 1) return folders[0].uri.fsPath;
    if (folders?.length)
      return (await v.window.showWorkspaceFolderPick())?.uri.fsPath;
    return chooseFolder();
  }
  register("local", async () => {
    const kind = await v.window.showQuickPick(
      [
        "Working tree (including staged changes)",
        "Staged changes",
        "Compare two revisions",
        "Import a patch file",
      ],
      { title: "Start local review" },
    );
    if (!kind) return;
    const source: Source = {
      mode: kind.startsWith("Working")
        ? "working"
        : kind.startsWith("Staged")
          ? "staged"
          : kind.startsWith("Import")
            ? "patch"
            : "compare",
    };
    if (source.mode === "compare") {
      source.base = await input("Base branch or commit");
      if (!source.base) return;
      source.head = await input("Reviewed branch or commit", "HEAD");
      if (!source.head) return;
    }
    if (source.mode === "patch") {
      const file = (
        await v.window.showOpenDialog({
          openLabel: "Review patch",
          canSelectMany: false,
        })
      )?.[0];
      if (!file) return;
      source.filename = basename(file.fsPath);
      source.patch = await readFile(file.fsPath, "utf8");
      source.base = await input("Git base for the patch", "HEAD");
      if (!source.base) return;
    }
    const repo = await checkout();
    if (repo) return app.start(source, repo);
  });
  register("hosted", async () => {
    const url = await input(
      "GitHub pull request or Phabricator revision HTTPS URL",
    );
    if (!url) return;
    const mode = await v.window.showQuickPick(
      [
        "Use workspace checkout",
        "Choose another checkout",
        "Clone into Pear Review storage",
      ],
      { title: "Open hosted review" },
    );
    if (!mode) return;
    const repo = mode.startsWith("Use")
      ? await checkout()
      : mode.startsWith("Choose")
        ? await chooseFolder()
        : undefined;
    if (!repo && !mode.startsWith("Clone")) return;
    return app.start({ mode: "hosted", url }, repo);
  });
  register("credential", async () => {
    const host = await input("HTTPS code host origin", "https://github.com");
    if (!host) return;
    const u = new URL(host);
    if (u.protocol !== "https:") throw Error("HTTPS is required");
    const value = await v.window.showInputBox({
      prompt:
        "Access token for " + u.origin + " (empty removes the saved token)",
      password: true,
      ignoreFocusOut: true,
    });
    if (value === undefined) return;
    const key = "pear-review:" + u.origin;
    if (value) await ctx.secrets.store(key, value);
    else await ctx.secrets.delete(key);
  });
  register("launcherPath", async () => {
    await v.env.clipboard.writeText(
      v.Uri.joinPath(ctx.extensionUri, "bin", "pear-review").fsPath,
    );
    void v.window.showInformationMessage(
      "Copied the installed Pear Review launcher path",
    );
  });
  register("reload", () => app.load());
  register("open", (n: Node) => app.open(n));
  register("refresh", (n: Node) => app.refresh(app.review(n.review.id)));
  register("finish", (n: Node) => finish(app, app.review(n.review.id)));
  register("copyFeedback", async (node: Node) => {
    const r = app.review(node.review.id);
    if (r.terminal) await v.env.clipboard.writeText("pear-review feedback " + r.id);
  });
  register("round", async (node?: Node) => {
    const uri = v.window.activeTextEditor?.document.uri;
    const id = node?.review.id ?? (uri?.scheme === "pear-review" ? uri.authority : undefined);
    const review = id ? app.review(id) : (await v.window.showQuickPick(
      app.all.map(review => ({ label: review.title, description: review.snap.repo, review })),
      { title: "Choose a review for this round" },
    ))?.review;
    if (review?.terminal) throw Error("Read this review's saved feedback from the original agent terminal.");
    if (review) await implementRound(app, review);
  });
  function find(target: Widget | Node): [Review, Thread] {
    const r = app.review(
      "uri" in target ? target.uri.authority : target.review.id,
    );
    const id = "uri" in target ? target.pearReviewId : target.thread?.id;
    const t = r.threads.find((t) => t.id === id);
    if (!t) throw Error("Open a saved thread");
    return [r, t];
  }
  async function anchor(uri: v.Uri, range: v.Range): Promise<Anchor> {
    const a = JSON.parse(uri.query) as Anchor;
    const doc = await v.workspace.openTextDocument(uri);
    return {
      ...a,
      start: range.start.line,
      end: range.end.line,
      selected: lines(doc.getText())
        .slice(range.start.line, range.end.line + 1)
        .join("\n"),
    };
  }
  async function comment(reply: v.CommentReply, send: boolean) {
    if (!reply.text.trim()) return;
    const w = reply.thread as Widget,
      r = app.review(w.uri.authority);
    if (r.terminal) send = false;
    let t = r.threads.find((t) => t.id === w.pearReviewId);
    if (!t) {
      if (!w.range) throw Error("Select a line range");
      t = {
        id: randomUUID(),
        anchor: await anchor(w.uri, w.range),
        resolved: false,
        sessions: { ...r.sessions },
        messages: [],
      };
      r.threads.push(t);
    }
    t.messages.push({
      id: randomUUID(),
      author: "You",
      body: reply.text,
      kind: r.terminal ? "feedback" : send ? "prompt" : "human",
    });
    const saved = await app.save(r);
    if (!w.pearReviewId) w.dispose();
    if (send) {
      const thread = saved.threads.find(item => item.id === t.id)!;
      await converse(app, saved, thread);
    }
  }
  register("comment", reply => comment(reply, false));
  register("suggestOverview", (wording?: unknown) => app.suggestOverview(typeof wording === "string" ? wording : undefined));
  register("attachOverviewPatch", async (file?: v.Uri) => {
    const uri = v.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== "pear-review-discussion") throw Error("Open an overview discussion.");
    const r = app.review(uri.authority), t = r.threads.find(t => t.id === uri.query);
    if (!t || t.anchor) throw Error("Reopen the overview discussion.");
    if (await importThreadPatch(r, t, file?.scheme === "file" ? file : undefined)) await app.save(r);
  });
  register("editComment", async (c: ReviewComment) => app.editComment(c, true));
  register("cancelCommentEdit", async (c: ReviewComment) => app.editComment(c, false));
  register("updateComment", (c: ReviewComment) => app.updateComment(c));
  register("deleteComment", async (c: ReviewComment) => {
    const choice = await v.window.showQuickPick([
      { label: "Delete Comment", detail: c.originalBody },
      { label: "Cancel" },
    ], { title: "Delete this saved comment?" });
    if (choice?.label === "Delete Comment") await app.deleteComment(c);
  });
  register("reply", reply => comment(reply, true));
  register("terminalFeedback", async (target: Node) => {
    const [r, t] = find(target);
    if (!r.terminal) return;
    const body = await input("Private feedback for the original agent terminal");
    if (!body?.trim()) return;
    t.messages.push({ id: randomUUID(), author: "You", body, kind: "feedback" });
    await app.save(r);
  });
  register("resolve", async (target: Widget | Node) => {
    const [r, t] = find(target);
    t.resolved = !t.resolved;
    await app.save(r);
  });
  register("reanchor", async (target: Widget | Node) => {
    const [r, t] = find(target),
      ed = v.window.activeTextEditor;
    if (
      ed?.document.uri.scheme !== "pear-review" ||
      ed.document.uri.authority !== r.id
    )
      throw Error("Select replacement lines in the current review diff");
    const a = await anchor(ed.document.uri, ed.selection);
    if (a.head !== r.snap.head || a.base !== r.snap.base)
      throw Error("Choose the latest snapshot");
    t.anchor = a;
    delete t.sourceAnchor;
    await app.save(r);
  });
  async function importThreadPatch(r: Review, t: Thread, supplied?: v.Uri) {
    const file = supplied ?? (await v.window.showOpenDialog({ canSelectMany: false, openLabel: "Attach suggested patch" }))?.[0];
    if (!file) return false;
    const head = t.anchor?.head ?? r.snap.head;
    const { patch } = await app.rpc<{patch: string}>("patch", { repo: r.snap.repo, head, patch: await readFile(file.fsPath, "utf8") });
    r.suggestions.push({ id: randomUUID(), thread: t.id, head, patch });
    return true;
  }
  async function agent(target: Widget | Node, fix: boolean) {
    const [r, t] = find(target),
      a = t.anchor;
    if (r.terminal) throw Error("Continue this review in the original agent terminal.");
    const mode = await v.window.showQuickPick(
      [
        "Codex",
        "Claude Code",
        "Resume Codex session by ID",
        "Resume Claude Code session by ID",
        ...(v.window.terminals.length
          ? ["Hand off to an open agent terminal"]
          : []),
        "Copy prompt for another session",
        "Import reply from clipboard",
        "Import unified diff…",
      ],
      { title: fix ? "Request a fix" : "Discuss this code" },
    );
    if (!mode) return;
    if (mode.startsWith("Import")) {
      if (mode.includes("reply")) {
        const body = await v.env.clipboard.readText();
        if (!body.trim()) return;
        t.messages.push({
          id: randomUUID(),
          author: "Agent (imported)",
          body,
          kind: "agent",
        });
      } else if (!await importThreadPatch(r, t)) return;
      return app.save(r);
    }
    const provider: Provider = mode.toLowerCase().includes("codex") ? "codex" : "claude";
    const manager = managerFor(r, t, provider);
    if (mode.startsWith("Resume")) {
      const id = await input("Existing " + provider + " session ID for this review", manager.session);
      if (!id) return;
      if (id !== manager.session) {
        if (!r.sessionWorktrees?.[provider]) {
          const previous = r.threads.find(thread => thread.provider === provider && thread.sessions[provider] === id);
          manager.worktree = previous?.id ?? r.id;
        }
        manager.session = id;
      }
    }
    const request = await input(
      fix
        ? "What change should the agent make?"
        : "What would you like to ask?",
      fix ? "Address the feedback in this thread." : undefined,
    );
    if (!request) return;
    let action = fix ? "fix" : "ask";
    const handoff = mode.startsWith("Copy") || mode.startsWith("Hand off");
    if (fix && !r.info && !handoff) {
      const option = await v.window.showQuickPick(
        ["Preview a patch", "Edit current checkout"],
        { title: "Apply changes to" },
      );
      if (!option) return;
      if (option.startsWith("Edit")) {
        if (
          (await v.window.showWarningMessage(
            "Let " + provider + " edit the current checkout?",
            { modal: true, detail: r.snap.repo },
            "Edit checkout",
          )) !== "Edit checkout"
        )
          return;
        action = "direct";
      }
    }
    const head = a?.head || r.snap.head;
    const prompt = await agentPrompt(app, r, t, request + "\n" + (fix
      ? "Implement the requested change and summarize it."
      : "Answer the question without editing files."));
    if (handoff) {
      let terminal: v.Terminal | undefined;
      if (mode.startsWith("Hand off")) {
        const selected = await v.window.showQuickPick(
          v.window.terminals.map((terminal) => ({
            label: terminal.name,
            terminal,
          })),
          { title: "Choose the terminal running your agent" },
        );
        if (!selected) return;
        terminal = selected.terminal;
      }
      await v.env.clipboard.writeText(prompt);
      terminal?.show();
      t.messages.push({
        id: randomUUID(),
        author: "You",
        body: request,
        kind: "prompt",
      });
      await app.save(r);
      void v.window.showInformationMessage(
        "Review prompt copied. Paste it into your existing agent session.",
      );
      return;
    }
    const result = await runAgent(app, r, t, manager, action, prompt);
    t.messages.push(
      { id: randomUUID(), author: "You", body: request, kind: "prompt" },
      {
        id: randomUUID(),
        author: provider,
        body: result.answer || "Prepared a suggestion",
        kind: "agent",
      },
    );
    if (result.patch)
      r.suggestions.push({
        id: randomUUID(),
        thread: t.id,
        head,
        patch: result.patch,
      });
    await app.save(r);
    if (action === "direct") {
      const latest = app.review(r.id);
      latest.source = { mode: "working" };
      await app.refresh(latest);
    }
  }
  register("ask", (target) => agent(target, false));
  register("fix", (target) => agent(target, true));
  register("suggestion", async (n: Node | SuggestionComment) => {
    const r = app.review("reviewId" in n ? n.reviewId : n.review.id);
    const id = "suggestionId" in n ? n.suggestionId : n.suggestion?.id;
    const s = r.suggestions.find((s) => s.id === id);
    if (!s) return;
    const choices = ["Preview patch", "Export patch…"];
    if (!s.applied) choices.push("Apply to checkout");
    if (!s.branch) choices.push("Commit on a new local branch");
    else if (r.info) choices.push("Publish companion review");
    const choice = await v.window.showQuickPick(choices, {
      title: "Suggestion actions",
    });
    if (!choice) return;
    if (choice.startsWith("Preview")) return showText(s.patch, "diff");
    if (choice.startsWith("Export")) {
      const uri = await v.window.showSaveDialog({
        filters: { Patch: ["patch", "diff"] },
      });
      if (uri) await writeFile(uri.fsPath, s.patch);
      return;
    }
    if (choice.startsWith("Publish")) return companion(app, r, s);
    if (choice.startsWith("Apply")) {
      if (
        (await v.window.showInformationMessage(
          "Apply suggestion to " + r.snap.repo + "?",
          { modal: true },
          "Apply",
        )) !== "Apply"
      )
        return;
      await app.rpc("apply", { repo: r.snap.repo, patch: s.patch });
      s.applied = true;
    } else {
      s.branch = (
        await app.rpc<{ branch: string }>("commit", {
          repo: r.snap.repo,
          head: s.head,
          patch: s.patch,
        })
      ).branch;
    }
    await app.save(r);
  });
  return { ready };
}
