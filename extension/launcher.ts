import * as v from "vscode";
import { lstat, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Anchor, Review, Source, Thread, current, filepath } from "./model";
import { Node, Reviews, showText } from "./reviews";

interface LaunchRequest {
  version: 1 | 2;
  repo: string;
  source?: Source | null;
  terminal?: boolean;
  update?: string | null;
  addressed?: string[];
  expectedVersion?: number | null;
  inheritPatchBase?: boolean;
  title?: string;
  sessions: Thread["sessions"];
  drafts: {
    threadId?: string;
    clearSuggestion?: boolean;
    body: string;
    author?: string;
    path?: string;
    line?: number;
    endLine?: number;
    side?: "LEFT" | "RIGHT";
    patch?: string;
    replacement?: string;
  }[];
}
function validate(req: LaunchRequest) {
  if (
    (req.version !== 1 && req.version !== 2) ||
    (req.terminal !== undefined && typeof req.terminal !== "boolean") ||
    (req.version === 2) !== !!req.terminal ||
    typeof req.repo !== "string" ||
    !Array.isArray(req.drafts) ||
    (req.title != null && typeof req.title !== "string")
  )
    throw Error("Invalid Pear Review launch request");
  const s = req.source;
  if (req.update != null && (!req.terminal || typeof req.update !== "string" || !req.update)) throw Error("Invalid terminal review ID");
  if (req.addressed && (!Array.isArray(req.addressed) || req.addressed.some(id => typeof id !== "string"))) throw Error("Invalid feedback IDs");
  if (req.expectedVersion != null && !Number.isSafeInteger(req.expectedVersion)) throw Error("Invalid review version");
  if (!s && !req.update) throw Error("Expected a review source");
  if (s?.mode === "hosted") {
    if (!req.terminal || req.update || typeof s.url !== "string" || new URL(s.url).protocol !== "https:") throw Error("Expected a hosted review HTTPS URL at launch");
  } else if (s && (
    !["working", "staged", "patch", "compare"].includes(s.mode) ||
    Object.keys(s).some(
      (k) => !["mode", "base", "head", "patch"].includes(k),
    ) ||
    (s.mode === "patch" && typeof s.patch !== "string") ||
    (s.mode === "compare" && typeof s.head !== "string") ||
    (["compare", "patch"].includes(s.mode) && typeof s.base !== "string")
  ))
    throw Error("Expected a local review source");
  for (const [provider, id] of Object.entries(req.sessions)) {
    if (
      !["codex", "claude"].includes(provider) ||
      typeof id !== "string" ||
      !id ||
      id.startsWith("-")
    )
      throw Error("Invalid agent session");
  }
  for (const [i, d] of req.drafts.entries()) {
    if (
      !d ||
      typeof d.body !== "string" ||
      !d.body.trim() ||
      Object.keys(d).some(
        (k) =>
          ![
            "body",
            "author",
            "path",
            "line",
            "endLine",
            "side",
            "patch",
            "replacement", "threadId", "clearSuggestion",
          ].includes(k),
      ) ||
      (d.author !== undefined && typeof d.author !== "string") ||
      (d.threadId !== undefined && (!req.update || typeof d.threadId !== "string" || !d.threadId)) ||
      (d.clearSuggestion !== undefined && (d.clearSuggestion !== true || !d.threadId || d.patch !== undefined || d.replacement !== undefined)) ||
      (d.patch !== undefined &&
        (typeof d.patch !== "string" || !d.patch.trim())) ||
      (d.replacement !== undefined &&
        (typeof d.replacement !== "string" ||
          d.patch !== undefined ||
          !(d.path || d.threadId) ||
          d.side === "LEFT"))
    )
      throw Error("Invalid body or suggestion in draft " + (i + 1));
    if (
      d.path !== undefined ||
      d.line !== undefined ||
      d.endLine !== undefined ||
      d.side !== undefined
    ) {
      if (
        typeof d.path !== "string" ||
        !d.path ||
        !Number.isSafeInteger(d.line) ||
        d.line! < 1 ||
        (d.endLine !== undefined &&
          (!Number.isSafeInteger(d.endLine) || d.endLine < d.line!)) ||
        (d.side !== undefined && d.side !== "LEFT" && d.side !== "RIGHT")
      )
        throw Error(
          "Expected a path and 1-based line range in draft " + (i + 1),
        );
    }
  }
}

type PreparedDraft = { patch?: string } & (
  | ({ path: string } & Pick<Anchor, "side" | "start" | "end" | "selected">)
  | { path?: never }
);

async function addDrafts(app: Reviews, r: Review, req: LaunchRequest) {
  const revised = new Set<string>();
  for (const [i, d] of req.drafts.entries()) {
    const previous = d.threadId ? r.threads.find(t => t.id === d.threadId) : undefined;
    const t: Thread = previous ?? {
      id: randomUUID(),
      sessions: { ...req.sessions },
      resolved: false,
      messages: [],
    };
    try {
      if (d.threadId && (!previous || revised.has(d.threadId))) throw Error("Unknown or repeated threadId");
      revised.add(t.id);
      const message = t.messages.find(m => m.kind === "draft");
      if (message?.sent) throw Error("This proposed comment has already been published");
      if (message) {
        message.body = d.body;
        if (d.author) message.author = d.author;
      } else {
        t.messages.push({ id: randomUUID(), author: d.author || (r.terminal ? "Terminal agent" : "Reviewer"),
          kind: r.terminal ? "draft" : "human", body: d.body });
      }
      let draft = d;
      if (d.replacement !== undefined && !d.path && previous) {
        const a = t.anchor;
        if (!a || !current(r, a)) throw Error("Supply current lines for this replacement");
        draft = { ...d, path: filepath(a), side: a.side, line: a.start + 1, endLine: a.end + 1 };
      }
      const result = previous && !draft.path && !draft.patch ? undefined : await app.rpc<PreparedDraft>("draft", {
        repo: r.snap.repo,
        base: r.snap.base,
        head: r.snap.head,
        draft,
      });
      if (result?.path) {
        const side = result.side;
        const file = r.snap.files.find(
          (f) => (side === "LEFT" ? f.old : f.new) === result.path,
        ) || { status: "M", old: result.path, new: result.path };
        t.anchor = {
          side,
          base: r.snap.base,
          head: r.snap.head,
          file,
          start: result.start,
          end: result.end,
          selected: result.selected,
        };
      }
      if (!previous) r.threads.push(t);
      const existing = r.suggestions.find(s => s.thread === t.id && s.terminalDraft);
      if (existing && (result?.patch || d.clearSuggestion)) {
        if (existing.sent || existing.applied || existing.branch) throw Error("This suggestion has already been used. Create a new draft.");
        r.suggestions = r.suggestions.filter(s => s.id !== existing.id);
      }
      if (result?.patch)
        r.suggestions.push({
          id: existing?.id ?? randomUUID(),
          terminalDraft: r.terminal,
          head: r.snap.head,
          thread: t.id,
          patch: result.patch,
        });
    } catch (e) {
      throw Error(
        "Draft " + (i + 1) + ": " + (e instanceof Error ? e.message : e),
      );
    }
  }
}

export function registerLauncher(
  ctx: v.ExtensionContext,
  app: Reviews,
  tree: v.TreeView<Node>,
  ready: Promise<void>,
) {
  const seen = new Set<string>();
  let tail = Promise.resolve();
  async function consume(uri: v.Uri, id: string) {
    const dir = dirname(uri.fsPath);
    if ((await realpath(dirname(dir))) !== (await realpath("/tmp"))) return;
    const stat = await lstat(dir);
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0
    )
      return;
    let result: { id: string; storage?: string } | { error: string };
    try {
      await ready;
      if (!v.workspace.isTrusted)
        throw Error("Pear Review requires a trusted workspace");
      const req: LaunchRequest = JSON.parse(
        await readFile(join(dir, "request.json"), "utf8"),
      );
      validate(req);
      const folders = await Promise.all(
        (v.workspace.workspaceFolders || [])
          .filter((f) => f.uri.scheme === "file")
          .map((f) => realpath(f.uri.fsPath)),
      );
      if (!folders.includes(await realpath(req.repo)))
        throw Error("Launch request belongs to another workspace");
      const target = req.update ?? id;
      let review = app.all.find((r) => r.id === target);
      const focus = new Set<string>();
      if (req.update) {
        // Work on a fresh detached record. Validation failures cannot change
        // the live widgets, and save checks for concurrent reviewer edits.
        const r = await app.rpc<Review>("review", { id: target });
        if (!r.terminal || (await realpath(r.snap.repo)) !== await realpath(req.repo))
          throw Error("Terminal review not found in this editor profile and repository");
        if (req.expectedVersion != null && req.expectedVersion !== r.version)
          throw Error("Review changed. Read the saved feedback again before updating.");
        if (r.pending) throw Error("Finish or return the pending publication to drafts before revising it.");
        const addressed = new Set(req.addressed);
        for (const t of r.threads) {
          for (const m of t.messages) {
            if (m.kind === "feedback" && addressed.delete(m.id)) {
              focus.add(t.id);
              m.addressed = true;
            }
          }
        }
        if (addressed.size) throw Error("Unknown reviewer feedback ID");
        for (const d of req.drafts) if (d.threadId) focus.add(d.threadId);
        if (req.source) {
          if (r.info) throw Error("Update hosted proposals with --drafts against their imported revision.");
          if (req.inheritPatchBase && req.source.mode === "patch") req.source.base = r.snap.base;
          r.source = req.source;
        }
        await app.refreshSource(r, focus);
        const before = r.threads.length;
        await addDrafts(app, r, req);
        for (const t of r.threads.slice(before)) focus.add(t.id);
        review = await app.save(r);
      } else if (!review) {
        const r = await app.prepare(req.source!, req.repo);
        r.id = id;
        if (req.terminal) r.terminal = true;
        if (r.terminal && r.source.mode === "patch") r.source.base = r.snap.base;
        if (req.title) r.title = req.title;
        r.sessions = req.sessions;
        await addDrafts(app, r, req);
        await app.save(r);
        review = app.review(id);
      }
      const root = app.getChildren().find((n) => n.review.id === target)!;
      await v.commands.executeCommand("workbench.view.extension.pear-review");
      await tree.reveal(root, { select: true, expand: true });
      const latest = (t: Thread) => !!t.anchor && current(review!, t.anchor);
      const thread = !req.update ? review.threads.find(t => t.anchor) || review.threads[0] :
        review.threads.find(t => focus.has(t.id) && latest(t)) ||
        review.threads.find(latest) || review.threads.find(t => focus.has(t.id) && !t.anchor) ||
        (!review.snap.files.length ? review.threads.find(t => !t.anchor) : undefined);
      if (thread || review.snap.files.length)
        await app.open({ ...root, thread, file: review.snap.files[0] });
      else if (req.update)
        await showText(`${review.title}\n\nThere are no file changes in the updated review.\n\nBase ${review.snap.base}\nHead ${review.snap.head}`, "markdown");
      result = { id: target, storage: review.terminal ? ctx.globalStorageUri.fsPath : undefined };
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      void v.window.showErrorMessage("Pear Review: " + error);
      result = { error };
    }
    const markerTabs = v.window.tabGroups.all.flatMap(g => g.tabs).filter(tab =>
      tab.input instanceof v.TabInputText && tab.input.uri.toString() === uri.toString());
    if (markerTabs.length)
      await Promise.resolve(v.window.tabGroups.close(markerTabs, true)).catch(e => console.error("Pear Review marker:", e));
    await writeFile(join(dir, "reply.tmp"), JSON.stringify(result), {
      flag: "wx",
      mode: 0o600,
    });
    await rename(join(dir, "reply.tmp"), join(dir, "reply.json"));
  }
  function opened(doc: v.TextDocument) {
    const uri = doc.uri;
    if (uri.scheme !== "file" || basename(uri.fsPath) !== "open.pear-review")
      return;
    const match =
      /^pear-review-launch-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.exec(
        basename(dirname(uri.fsPath)),
      );
    if (!match || seen.has(match[1])) return;
    seen.add(match[1]);
    tail = tail
      .then(() => consume(uri, match[1]))
      .catch((e) => console.error("Pear Review launch:", e));
  }
  ctx.subscriptions.push(v.workspace.onDidOpenTextDocument(opened));
  v.workspace.textDocuments.forEach(opened);
}
