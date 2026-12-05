import * as v from "vscode";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { FileChange, Message, Provider, Review, Snapshot, Thread, current, filepath, reviewAgent } from "./model";
import { Reviews } from "./reviews";

export async function agentPrompt(app: Reviews, r: Review, t: Thread, instructions?: string) {
  const a = t.anchor;
  const fileContext = a && await app.rpc<string>("filePatch", { repo: r.snap.repo, ...a, ...a.file });
  return [
    "Review: " + r.title,
    "Reviewed Git snapshot: " + (a?.head ?? r.snap.head),
    a && `${filepath(a)} ${a.side} lines ${a.start + 1}–${a.end + 1}\n${a.selected}`,
    fileContext,
    "Thread (oldest first):",
    ...t.messages.map(m => m.author + ": " + m.body),
    instructions,
  ].filter(Boolean).join("\n\n");
}

interface Answer {
  session: string;
  answer: string;
  patch: string;
  snapshot?: Snapshot;
  sourcePatch?: string;
  changes?: FileChange[];
  replies?: Record<string, string>;
}
export function managerFor(r: Review, thread?: Thread, provider?: Provider) {
  return reviewAgent(r, v.workspace.getConfiguration("pear-review").get<Provider>("defaultAgent", "codex"), thread, provider);
}
export async function runAgent(app: Reviews, r: Review, t: Thread | undefined,
  manager: ReturnType<typeof reviewAgent>, mode: string, prompt: string, roundThreads?: string[]) {
  const { provider, session, worktree } = manager;
  const config = v.workspace.getConfiguration("pear-review");
  const result = await app.rpc<Answer>("agent", {
    repo: r.snap.repo, base: t?.anchor?.base ?? r.snap.base, head: t?.anchor?.head ?? r.snap.head,
    sourceHead: (mode === "reply" || mode === "round") && r.source.mode !== "working" ? (r.sourceSnapshot ?? r.snap).head : undefined,
    mode, thread: worktree, provider, session, prompt, roundThreads,
    reviewId: r.id, reviewVersion: r.version,
    executable: config.get<string>(provider + "Executable"),
    allowClaudeSubagents: config.get<boolean>("allowClaudeSubagents", false),
  });
  if (!result.session) throw Error("The agent CLI did not return a session ID for this review.");
  r.provider = provider;
  (r.sessions ??= {})[provider] = result.session;
  (r.sessionWorktrees ??= {})[provider] = worktree;
  if (t) {
    t.provider = provider;
    t.sessions[provider] = result.session;
  }
  return result;
}

export async function converse(app: Reviews, r: Review, t: Thread) {
  const manager = managerFor(r, t);
  const prompt = await agentPrompt(app, r, t);
  const result = await runAgent(app, r, t, manager, "reply", prompt);
  t.messages.push({
    id: randomUUID(), kind: "agent", author: manager.provider,
    body: result.answer || "Prepared the requested edit.",
  });
  await finishTurn(app, r, [t], result);
}

interface RoundItem extends v.QuickPickItem {
  thread: Thread;
  message: Message;
}

export async function implementRound(app: Reviews, r: Review) {
  const candidates: RoundItem[] = [];
  for (const thread of r.threads) {
    if (thread.resolved) continue;
    const a = thread.anchor;
    for (const message of thread.messages) {
      if ((message.kind !== "human" && !message.overview) || message.round) continue;
      candidates.push({
        label: message.body.split("\n")[0], detail: message.body,
        description: a ? `${filepath(a)}:${a.start + 1}${current(r, a) ? "" : " · earlier snapshot"}` : "Review discussion",
        picked: !a || current(r, a), thread, message,
      });
    }
  }
  if (!candidates.length) {
    void v.window.showInformationMessage("No pending comments. Use Save Comment on an open thread to collect requests for a round.");
    return;
  }
  const selected = await v.window.showQuickPick(candidates, {
    title: "Implement review round", placeHolder: "Choose the comments to implement together",
    canPickMany: true, ignoreFocusOut: true,
  });
  if (!selected?.length) return;
  const threads = [...new Set(selected.map(item => item.thread))];
  if (threads.some(t => t.anchor && !current(r, t.anchor)))
    throw Error("Re-anchor comments on earlier snapshots or deselect them before submitting this round.");

  const selectedIds = new Set(selected.map(item => item.message.id));
  const diffs = new Map<string, string>();
  const files = threads.some(t => !t.anchor) ? r.snap.files : threads.map(t => t.anchor!.file);
  for (const file of files) {
    if (!diffs.has(file.new))
      diffs.set(file.new, await app.rpc<string>("filePatch", {
        repo: r.snap.repo, base: r.snap.base, head: r.snap.head, ...file,
      }));
  }
  const prompt = JSON.stringify({
    review: r.title, base: r.snap.base, head: r.snap.head, diffs: Object.fromEntries(diffs),
    threads: threads.map(t => ({
      id: t.id,
      location: t.anchor ? {
        path: filepath(t.anchor), side: t.anchor.side, start: t.anchor.start + 1,
        end: t.anchor.end + 1, selected: t.anchor.selected,
      } : t.location,
      history: t.messages.filter(m => m.kind !== "human" || m.round).map(m => ({ author: m.author, body: m.body })),
      requests: t.messages.filter(m => selectedIds.has(m.id)).map(m => m.body),
    })),
  });
  const manager = managerFor(r, threads[0]);
  const ids = threads.map(t => t.id);
  const result = await runAgent(app, r, undefined, manager, "round", prompt, ids);
  const round = randomUUID();
  for (const t of threads) {
    for (const m of t.messages) if (selectedIds.has(m.id)) m.round = round;
    t.messages.push({ id: randomUUID(), kind: "agent", round, author: manager.provider, body: result.replies![t.id] });
  }
  await finishTurn(app, r, threads, result);
}

async function finishTurn(app: Reviews, r: Review, threads: Thread[], result: Answer) {
  const t = threads.find(thread => thread.anchor) ?? threads[0];
  const relatedThreads = threads.filter(thread => thread !== t).map(thread => thread.id);
  const ids = new Set(threads.map(thread => thread.id));
  if (result.snapshot && result.patch) {
    if (r.source.mode === "working" || (t.anchor && !current(r, t.anchor))) {
      const suggestion = { id: randomUUID(), thread: t.id, relatedThreads, head: t.anchor?.head ?? r.snap.head, patch: result.patch };
      r.suggestions.push(suggestion);
      r = await app.save(r); // Retain the answer and recoverable patch before touching the checkout.
      if (t.anchor && !current(r, t.anchor))
        throw Error("This thread refers to an earlier snapshot. The edit is saved in Suggestions.");
      const affected = new Set((result.changes ?? []).flatMap(f =>
        [resolve(r.snap.repo, f.old), resolve(r.snap.repo, f.new)]));
      if (v.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === "file" && affected.has(doc.uri.fsPath)))
        throw Error("An affected file has unsaved edits. The agent patch is saved in Suggestions.");
      await app.rpc("apply", { repo: r.snap.repo, expectedHead: r.snap.head, patch: result.patch });
      r.suggestions.find(s => s.id === suggestion.id)!.applied = true;
      const snap = await app.rpc<Snapshot>("snapshot", { repo: r.snap.repo, mode: "working" });
      await app.advance(r, snap, ids, result.changes);
    } else {
      // A patch, staged tree or hosted revision has its own immutable source.
      // Keep a single exportable diff from that source through the latest reply.
      r.sourceSnapshot ??= r.snap;
      const source = r.sourceSnapshot;
      r.suggestions = r.suggestions.filter(s =>
        !s.conversationEdits || s.head !== source.head || s.branch || s.applied || s.sent);
      if (result.sourcePatch)
        r.suggestions.push({ id: randomUUID(), thread: t.id, relatedThreads, head: source.head, patch: result.sourcePatch, conversationEdits: true });
      await app.advance(r, result.sourcePatch ? result.snapshot : source, ids, result.changes);
      if (!result.sourcePatch) {
        delete r.sourceSnapshot;
        for (const thread of r.threads) delete thread.sourceAnchor;
      }
    }
  }
  const saved = await app.save(r);
  await app.open({ review: saved, thread: saved.threads.find(thread => thread.id === t.id), label: saved.title, icon: "comment" });
}
