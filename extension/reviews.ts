import * as v from "vscode";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  Anchor,
  Call,
  FileChange,
  Import,
  Message,
  Review,
  Snapshot,
  Source,
  Suggestion,
  Thread,
  current,
  editedLine,
  filepath,
  locate,
} from "./model";

export type Node = {
  label: string;
  icon: string;
  review: Review;
  file?: FileChange;
  thread?: Thread;
  suggestion?: Suggestion;
  group?: "Files" | "Threads" | "Suggestions";
  description?: string;
};
export const lines = (s: string) => s.replace(/\r\n/g, "\n").split("\n");
export async function token(ctx: v.ExtensionContext, url: string) {
  return (await ctx.secrets.get("pear-review:" + new URL(url).origin)) || "";
}
export async function input(prompt: string, value?: string) {
  return v.window.showInputBox({ prompt, value, ignoreFocusOut: true });
}
export async function chooseFolder() {
  return (
    await v.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      openLabel: "Choose Git checkout",
    })
  )?.[0].fsPath;
}
export type SuggestionComment = v.Comment & {
  reviewId: string;
  suggestionId: string;
};
export type ReviewComment = v.Comment & {
  reviewId: string;
  threadId: string;
  messageId: string;
  originalBody: string;
  body: string;
};
function canEdit(review: Review, message: Message) {
  return ["feedback", "human", "draft"].includes(message.kind) &&
    !message.round && !message.sent && !review.pending?.selected.includes(message.id);
}
function discussionUri(review: Review, thread: Thread) {
  return v.Uri.from({ scheme: "pear-review-discussion", authority: review.id, path: "/Discussion.md", query: thread.id });
}
function overviewMessage(thread?: Thread) {
  return thread?.messages.find(m => m.kind === "draft") ?? thread?.messages.find(m => m.kind !== "feedback");
}
export function threadComments(review: Review, thread: Thread): v.Comment[] {
  const feedback: ReviewComment[] = thread.messages.map((m) => ({
    reviewId: review.id, threadId: thread.id, messageId: m.id, originalBody: m.body,
    contextValue: canEdit(review, m) ? "pearReviewEditable" : undefined,
    author: { name: m.author },
    body: m.body,
    label: m.kind === "feedback" ? (m.addressed ? "Addressed · private feedback" : "Private feedback")
      : m.kind === "draft" ? "Proposed review comment"
      : m.round ? (m.kind === "agent" ? "Review round reply" : "Sent in review round") : undefined,
    mode: v.CommentMode.Preview,
  }));
  const edits: SuggestionComment[] = review.suggestions
    .filter((s) => s.thread === thread.id || s.relatedThreads?.includes(thread.id))
    .map((s) => ({
      author: { name: "Suggested change" },
      body: new v.MarkdownString().appendCodeblock(s.patch, "diff"),
      mode: v.CommentMode.Preview,
      contextValue: "pearReviewSuggestion",
      reviewId: review.id,
      suggestionId: s.id,
    }));
  return [...feedback, ...edits];
}
export class Reviews
  implements v.TreeDataProvider<Node>, v.TextDocumentContentProvider
{
  all: Review[] = [];
  private events = new v.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.events.event;
  private discussionChanges = new v.EventEmitter<v.Uri>();
  readonly onDidChangeDiscussion = this.discussionChanges.event;
  readonly controller = v.comments.createCommentController(
    "pear-review",
    "Pear Review",
  );
  private terminalController = v.comments.createCommentController("pear-review-terminal", "Pear Review Drafts");
  private widgets = new Map<string, Widget>();
  constructor(
    readonly ctx: v.ExtensionContext,
    readonly rpc: Call,
  ) {
    ctx.subscriptions.push(this.events, this.discussionChanges, this.controller, this.terminalController);
    for (const controller of [this.controller, this.terminalController]) controller.commentingRangeProvider = {
      provideCommentingRanges: (doc) => {
        if (
          doc.uri.scheme !== "pear-review" ||
          !this.all.some((r) => r.id === doc.uri.authority && !!r.terminal === (controller === this.terminalController))
        )
          return undefined;
        return [
          new v.Range(
            0,
            0,
            doc.lineCount - 1,
            doc.lineAt(doc.lineCount - 1).text.length,
          ),
        ];
      },
    };
  }
  async load() {
    this.all = await this.rpc("reviews", {});
    this.render();
  }
  async save(r: Review) {
    const saved = await this.rpc<Review>("save", { review: r });
    this.all = [saved, ...this.all.filter((x) => x.id !== r.id)];
    this.render();
    return saved;
  }
  uri(r: Review, a: Anchor) {
    return v.Uri.from({
      scheme: "pear-review",
      authority: r.id,
      path: "/" + filepath(a),
      query: JSON.stringify({
        base: a.base,
        head: a.head,
        file: a.file,
        side: a.side,
      }),
    });
  }
  async provideTextDocumentContent(uri: v.Uri) {
    if (uri.scheme === "pear-review-discussion") {
      const review = this.all.find(r => r.id === uri.authority);
      const thread = review?.threads.find(t => t.id === uri.query);
      return overviewMessage(thread)?.body ?? thread?.location ?? review?.title ?? "";
    }
    const r = this.review(uri.authority);
    const a = JSON.parse(uri.query) as Anchor;
    if (
      (a.side === "LEFT" && a.file.status === "A") ||
      (a.side === "RIGHT" && a.file.status === "D")
    )
      return "";
    return this.rpc<string>("blob", {
      repo: r.snap.repo,
      rev: a.side === "LEFT" ? a.base : a.head,
      path: filepath(a),
    });
  }
  review(id: string) {
    const r = this.all.find((x) => x.id === id);
    if (!r) throw Error("Review is unavailable");
    return r;
  }
  editComment(c: ReviewComment, editing: boolean) {
    const review = this.review(c.reviewId);
    const message = review.threads.find(t => t.id === c.threadId)?.messages.find(m => m.id === c.messageId);
    const widget = this.widgets.get(c.reviewId + "/" + c.threadId);
    if (!message || !widget || !canEdit(review, message)) throw Error("This comment is no longer editable.");
    const item = widget.comments.find((v): v is ReviewComment => "messageId" in v && v.messageId === c.messageId);
    if (!item) throw Error("Reopen the thread to edit this comment.");
    item.originalBody = message.body;
    item.body = message.body;
    item.mode = editing ? v.CommentMode.Editing : v.CommentMode.Preview;
    widget.comments = [...widget.comments];
  }
  private async savedComment(c: ReviewComment) {
    const review = await this.rpc<Review>("review", { id: c.reviewId });
    const thread = review.threads.find(t => t.id === c.threadId);
    const message = thread?.messages.find(m => m.id === c.messageId);
    if (!thread || !message || !canEdit(review, message)) throw Error("This comment is no longer editable.");
    if (message.body !== c.originalBody) throw Error("This comment has changed. Reopen it to see the latest text.");
    return { review, thread, message };
  }
  async deleteComment(c: ReviewComment) {
    const { review, thread, message } = await this.savedComment(c);
    thread.messages = thread.messages.filter(m => m.id !== message.id);
    if (!thread.messages.length && !review.suggestions.some(s => s.thread === thread.id || s.relatedThreads?.includes(thread.id))) {
      review.threads = review.threads.filter(t => t.id !== thread.id);
    }
    await this.save(review);
  }
  async updateComment(c: ReviewComment) {
    if (!c.body.trim()) throw Error("Enter comment text before saving.");
    const { review, thread, message } = await this.savedComment(c);
    if (message.body === c.body) {
      this.editComment(c, false);
      return;
    }
    message.body = c.body;
    if (message.kind === "feedback") {
      delete message.addressed;
      thread.resolved = false;
    }
    await this.save(review);
    this.editComment(c, false);
  }
  async suggestOverview(replacement?: string) {
    const editor = v.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== "pear-review-discussion" || editor.selection.isEmpty)
      throw Error("Select the overview wording to revise in Discussion.md.");
    const { document, selection } = editor;
    const text = document.getText();
    const selected = document.getText(selection);
    const id = document.uri.authority;
    const threadId = document.uri.query;
    const sourceId = overviewMessage(this.review(id).threads.find(t => t.id === threadId))?.id;
    if (!sourceId) throw Error("This thread has no overview comment to revise.");
    const start = document.offsetAt(selection.start), end = document.offsetAt(selection.end);
    const wording = replacement ?? await input("Suggested overview wording (leave empty to remove the selection)", selected);
    if (wording === undefined || wording === selected) return;
    const review = await this.rpc<Review>("review", { id });
    const thread = review.threads.find(t => t.id === threadId);
    const source = thread && overviewMessage(thread);
    if (!thread || thread.anchor || !source || source.id !== sourceId || lines(source.body).join("\n") !== lines(text).join("\n"))
      throw Error("The overview has changed. Reopen it and select the passage again.");
    thread.messages.push({
      id: randomUUID(), author: "You", kind: "feedback",
      body: wording ? `Suggested overview wording\n\nOriginal:\n${selected}\n\nReplacement:\n${wording}`
        : `Remove this passage from the overview:\n\n${selected}`,
      overview: { messageId: source.id, start, end, selected },
    });
    thread.resolved = false;
    await this.save(review);
  }
  render() {
    const previous = this.widgets;
    this.widgets = new Map();
    for (const r of this.all)
      for (const t of r.threads) {
        const a = t.anchor;
        const key = r.id + "/" + t.id;
        const uri = a ? this.uri(r, a) : discussionUri(r, t);
        const range = new v.Range(a?.start ?? 0, 0, a?.end ?? 0, 0);
        let w = previous.get(key);
        if (w && w.uri.toString() === uri.toString()) {
          previous.delete(key);
          w.range = range;
          const editing = new Map(w.comments.filter((c): c is ReviewComment =>
            c.mode === v.CommentMode.Editing && "messageId" in c).map(c => [c.messageId, c]));
          w.comments = threadComments(r, t).map(c => {
            const prior = "messageId" in c ? editing.get(String(c.messageId)) : undefined;
            return prior && c.contextValue === "pearReviewEditable" ? prior : c;
          });
        } else {
          const controller = r.terminal ? this.terminalController : this.controller;
          w = controller.createCommentThread(uri, range, threadComments(r, t));
          w.collapsibleState = v.CommentThreadCollapsibleState.Collapsed;
          w.pearReviewId = t.id;
        }
        w.label = t.resolved
          ? "Resolved"
          : !a || current(r, a)
            ? "Review thread"
            : "Earlier snapshot";
        w.contextValue = "pearReviewThread";
        w.state = t.resolved
          ? v.CommentThreadState.Resolved
          : v.CommentThreadState.Unresolved;
        this.widgets.set(key, w);
      }
    previous.forEach(w => w.dispose());
    for (const doc of v.workspace.textDocuments)
      if (doc.uri.scheme === "pear-review-discussion") this.discussionChanges.fire(doc.uri);
    this.events.fire(undefined);
  }
  getParent(n: Node): Node | undefined {
    if (n.group)
      return this.getChildren().find((root) => root.review.id === n.review.id);
    const group = n.file
      ? "Files"
      : n.thread
        ? "Threads"
        : n.suggestion
          ? "Suggestions"
          : undefined;
    if (group)
      return this.getChildren({
        review: n.review,
        label: n.review.title,
        icon: "git-pull-request",
      }).find((node) => node.group === group);
  }
  getTreeItem(n: Node) {
    const leaf = !!(n.file || n.thread || n.suggestion);
    const item = new v.TreeItem(
      n.label,
      leaf
        ? v.TreeItemCollapsibleState.None
        : v.TreeItemCollapsibleState.Collapsed,
    );
    if (!leaf && !n.group) {
      item.id = n.review.id;
      const provider = n.review.provider;
      const session = provider && n.review.sessions?.[provider];
      if (session) item.tooltip = `${n.review.title}\nReview agent: ${provider}\nSession: ${session}`;
      if (n.review.terminal) item.tooltip = `${n.review.title}\nRead private feedback in the original terminal with pear-review feedback ${n.review.id}`;
    }
    item.description = n.description;
    item.iconPath = new v.ThemeIcon(n.icon);
    item.contextValue = n.file
      ? "file"
      : n.thread
        ? (n.review.terminal ? "terminalThread" : "thread")
        : n.suggestion
          ? "suggestion"
          : n.group
            ? "group"
            : n.review.terminal
              ? (n.review.info ? "terminalHostedReview" : "terminalReview")
            : n.review.info
              ? "hostedReview"
              : "review";
    if (leaf)
      item.command = { command: "pear-review.open", title: "Open", arguments: [n] };
    return item;
  }
  getChildren(n?: Node): Node[] {
    if (!n)
      return this.all.map((review) => ({
        review,
        label: review.title,
        icon: "git-pull-request",
        description: basename(review.snap.repo),
      }));
    const r = n.review;
    if (n.group === "Files")
      return r.snap.files.map((file) => ({
        review: r,
        file,
        label: file.new,
        icon: "file",
        description: file.status,
      }));
    if (n.group === "Threads")
      return r.threads.map((thread) => ({
        review: r,
        thread,
        label: thread.messages[0]?.body.split("\n")[0] || "Thread",
        icon: thread.resolved ? "pass" : "comment",
        description: thread.anchor
          ? current(r, thread.anchor)
            ? filepath(thread.anchor)
            : "Earlier snapshot"
          : thread.location || "Review discussion",
      }));
    if (n.group === "Suggestions")
      return r.suggestions.map((suggestion) => ({
        review: r,
        suggestion,
        label: suggestion.branch || suggestion.patch.split("\n")[0],
        icon: "diff",
        description: suggestion.applied
          ? "Applied"
          : suggestion.sent
            ? "Published"
            : "Saved locally",
      }));
    if (n.file || n.thread || n.suggestion) return [];
    return (["Files", "Threads", "Suggestions"] as const).map((group, i) => ({
      review: r,
      group,
      label: group,
      icon: ["files", "comment-discussion", "diff"][i],
      description: String(
        [r.snap.files.length, r.threads.length, r.suggestions.length][i],
      ),
    }));
  }
  async open(n: Node) {
    const r = n.review;
    if (n.suggestion) {
      await showText(n.suggestion.patch, "diff");
      return;
    }
    if (n.thread && !n.thread.anchor) {
      await v.window.showTextDocument(await v.workspace.openTextDocument(discussionUri(r, n.thread)), { preview: true });
      const widget = this.widgets.get(r.id + "/" + n.thread.id);
      if (widget) widget.collapsibleState = v.CommentThreadCollapsibleState.Expanded;
      return;
    }
    const a = n.thread?.anchor || {
      ...r.snap,
      file: n.file!,
      start: 0,
      end: 0,
      selected: "",
      side: "RIGHT" as const,
    };
    const left = this.uri(r, { ...a, side: "LEFT" }),
      right = this.uri(r, { ...a, side: "RIGHT" });
    await v.commands.executeCommand(
      "vscode.diff",
      left,
      right,
      basename(a.file.new) + " · " + r.title,
      { preview: true, selection: new v.Range(a.start, 0, a.end, 0) },
    );
    if (n.thread) {
      const widget = this.widgets.get(r.id + "/" + n.thread.id);
      if (widget)
        widget.collapsibleState = v.CommentThreadCollapsibleState.Expanded;
    }
  }
  async host(url: string, repo?: string) {
    return this.rpc<Import>("import", {
      url,
      repo,
      token: await token(this.ctx, url),
    });
  }
  async mergeRemote(r: Review, data: Import) {
    const imported = new Map<string, Thread>();
    const blobs = new Map<string, string>();
    const comments = [...data.discussions].sort(
      (a, b) =>
        Number(!!(a.parentKey || a.parent)) -
        Number(!!(b.parentKey || b.parent)),
    );
    for (const c of comments) {
      if (!c.body) continue;
      const id = "host-" + c.id;
      let t =
        r.threads.find((t) => t.messages.some((m) => m.id === id)) ||
        imported.get(c.parentKey || "inline-" + c.parent);
      const file = data.snapshot.files.find(
        (f) => f.new === c.path || f.old === c.path,
      );
      if (!t) {
        t = {
          id,
          anchor: undefined,
          resolved: false,
          sessions: {},
          messages: [],
        };
        r.threads.push(t);
      }
      imported.set(c.id, t);
      if (c.path)
        t.location =
          c.path + (c.start || c.line ? " line " + (c.start || c.line) : "");
      if (c.resolved !== undefined && c.resolved !== null)
        t.resolved = c.resolved;
      if (file && c.line && c.side && !c.parent && !c.parentKey) {
        const a: Anchor = {
          base: data.snapshot.base,
          head: data.snapshot.head,
          file,
          side: c.side || "RIGHT",
          start: (c.start || c.line) - 1,
          end: c.line - 1,
          selected: "",
        };
        const key = a.side + " " + filepath(a);
        if (!blobs.has(key)) blobs.set(key, await this.provideBlob(r, a));
        a.selected = lines(blobs.get(key)!)
          .slice(a.start, a.end + 1)
          .join("\n");
        if (r.sourceSnapshot) {
          t.sourceAnchor = a;
          if (!t.anchor || !current(r, t.anchor))
            t.anchor = await this.moveAnchor(r, a, r.snap, true);
        } else t.anchor = a;
      }
      const existing = t.messages.find((m) => m.id === id);
      if (existing) existing.body = c.body;
      else
        t.messages.push({
          id,
          author: c.author || "Reviewer",
          body: c.body,
          kind: "host",
        });
    }
  }
  provideBlob(r: Review, a: Anchor) {
    return this.rpc<string>("blob", {
      repo: r.snap.repo,
      rev: a.side === "LEFT" ? a.base : a.head,
      path: filepath(a),
    });
  }
  async prepare(source: Source, repo?: string) {
    const data = source.url ? await this.host(source.url, repo) : undefined;
    const snap =
      data?.snapshot ||
      (await this.rpc<Snapshot>("snapshot", { ...source, repo }));
    const r: Review = {
      id: randomUUID(),
      title:
        data?.info.title ||
        source.filename ||
        basename(snap.repo) +
          " · " +
          (source.mode === "compare"
            ? source.base + " → " + source.head
            : source.mode),
      version: 0,
      source,
      snap,
      info: data?.info,
      threads: [],
      suggestions: [],
      receipts: [],
    };
    if (data) await this.mergeRemote(r, data);
    return r;
  }
  async start(source: Source, repo?: string) {
    const r = await this.prepare(source, repo);
    await this.save(r);
    return r.id;
  }
  async refresh(r: Review) {
    await this.refreshSource(r);
    await this.save(r);
  }
  async refreshSource(r: Review, follow?: Set<string>) {
    const data = r.source.url
      ? await this.host(r.source.url, r.snap.repo)
      : undefined;
    const snap =
      data?.snapshot ||
      (await this.rpc<Snapshot>("snapshot", {
        ...r.source,
        base: r.terminal && (r.source.mode === "working" || r.source.mode === "staged")
          ? r.snap.base : r.source.base,
        repo: r.snap.repo,
      }));
    if (r.terminal && r.source.mode === "patch") r.source.base = snap.base;
    const source = r.sourceSnapshot ?? r.snap;
    if (source.base !== snap.base || source.head !== snap.head) {
      delete r.sourceSnapshot;
      for (const t of r.threads) delete t.sourceAnchor;
      await this.advance(r, snap, follow);
    }
    if (data) {
      r.info = data.info;
      await this.mergeRemote(r, data);
    }
  }
  private async moveAnchor(r: Review, a: Anchor, snap: Snapshot, follow: boolean, changes?: FileChange[], blobs = new Map<string, Promise<string>>()) {
    const rename = changes?.find(f => f.old === a.file.new && f.status.startsWith("R"));
    const path = rename?.new ?? a.file.new;
    const file = snap.files.find(f => f.new === path) || snap.files.find(f => f.old === path);
    if (!file && !follow) return a;
    const next = { ...a, base: snap.base, head: snap.head, file: file ?? { status: "M", old: path, new: path } };
    const text = (anchor: Anchor) => {
      const key = JSON.stringify([anchor.side === "LEFT" ? anchor.base : anchor.head, filepath(anchor)]);
      if (!blobs.has(key)) blobs.set(key, this.provideBlob(r, anchor));
      return blobs.get(key)!;
    };
    const [content, original] = await Promise.all([text(next), text(a)]);
    if (content === original) return next;
    const updated = lines(content);
    const start = a.selected.trim() ? locate(updated, a.selected) : undefined;
    if (start !== undefined) return { ...next, start, end: start + a.end - a.start };
    if (!follow) return a;
    const patch = await this.rpc<string>("filePatch", {
      repo: r.snap.repo, base: a.side === "LEFT" ? a.base : a.head,
      head: a.side === "LEFT" ? snap.base : snap.head, old: filepath(a), new: filepath(next), zeroContext: true,
    });
    const previous = lines(original);
    next.start = editedLine(a.start, patch, previous[a.start] ?? "", updated);
    next.end = Math.max(next.start, editedLine(a.end, patch, previous[a.end] ?? "", updated));
    next.selected = updated.slice(next.start, next.end + 1).join("\n");
    return next;
  }
  async advance(r: Review, snap: Snapshot, focus?: Set<string>, changes?: FileChange[]) {
    const blobs = new Map<string, Promise<string>>();
    for (const t of r.threads) {
      if (t.anchor && current(r, t.anchor)) {
        if (r.sourceSnapshot && !t.sourceAnchor && r.snap.head === r.sourceSnapshot.head)
          t.sourceAnchor = t.anchor;
        t.anchor = await this.moveAnchor(r, t.anchor, snap, focus?.has(t.id) ?? false, changes, blobs);
      }
    }
    r.snap = snap;
  }
}
export type Widget = v.CommentThread & { pearReviewId?: string };
const previews = new Map<string, string>();
export function registerPreviews(ctx: v.ExtensionContext) {
  ctx.subscriptions.push(
    v.workspace.registerTextDocumentContentProvider("pear-review-preview", {
      provideTextDocumentContent(uri) {
        return previews.get(uri.toString()) ?? "";
      },
    }),
    v.workspace.onDidCloseTextDocument((doc) =>
      previews.delete(doc.uri.toString()),
    ),
  );
}
export async function showText(
  content: string,
  language: "diff" | "markdown" | "json",
) {
  const ext = { diff: "patch", markdown: "md", json: "json" }[language];
  const uri = v.Uri.from({
    scheme: "pear-review-preview",
    authority: randomUUID(),
    path: "/Review." + ext,
  });
  previews.set(uri.toString(), content);
  return v.window.showTextDocument(await v.workspace.openTextDocument(uri), {
    preview: true,
  });
}
