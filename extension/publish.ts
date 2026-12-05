import * as v from "vscode";
import { createHash, randomUUID } from "node:crypto";
import {
  Review,
  filepath,
  replacement,
  Anchor,
  Message,
  Suggestion,
  GithubDraft,
} from "./model";
import { Reviews, input, showText, token } from "./reviews";

type RemoteDraft = Pick<GithubDraft, "id" | "body" | "comments">;

interface Entry extends v.QuickPickItem {
  body: string;
  anchor?: Anchor;
  message?: Message;
  suggestion?: Suggestion;
}
const hash = (obj: unknown) =>
  createHash("sha256").update(JSON.stringify(obj)).digest("hex");
function fence(text: string, language: string) {
  const ticks = "`".repeat(
    Math.max(3, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length + 1)),
  );
  return ticks + language + "\n" + text + "\n" + ticks;
}
function inline(a: Anchor, patch: string) {
  // Both endpoints must occur inside a single published diff hunk.
  for (const m of patch.matchAll(
    /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm,
  )) {
    const left = a.side === "LEFT",
      start = Number(m[left ? 1 : 3]),
      length = Number(m[left ? 2 : 4] ?? 1);
    if (a.start + 1 >= start && a.end + 1 < start + length) return true;
  }
  return false;
}
export async function deliver(app: Reviews, r: Review) {
  const pending = r.pending!;
  const params = {
    ...pending.payload,
    token: await token(app.ctx, pending.payload.url),
  };
  if (pending.draft) {
    if (!r.githubDraft) {
      const started = await app.rpc<RemoteDraft>("githubDraftStart", params);
      r.githubDraft = { ...started, summary: pending.draft.summary, fingerprints: {} };
      r = await app.save(r);
    }
    const remote = await app.rpc<RemoteDraft>("githubDraft", {
      ...params, previous: r.githubDraft,
    });
    r.githubDraft = { ...remote, ...pending.draft };
    delete r.pending;
    await app.save(r);
    void v.window.showInformationMessage("Draft saved on GitHub", "Open draft on GitHub").then(choice => {
      if (choice) void openGithubDraft(r);
    });
    return;
  }
  const receipt = await app.rpc("publish", params);
  const selected = new Set(pending.selected);
  for (const t of r.threads)
    for (const m of t.messages) if (selected.has(m.id)) m.sent = true;
  for (const s of r.suggestions) if (selected.has(s.id)) s.sent = true;
  r.receipts.push(JSON.stringify(receipt));
  delete r.pending;
  await app.save(r);
  void v.window.showInformationMessage("Review published");
}
function openGithubDraft(r: Review) {
  const url = new URL(r.source.url!);
  url.pathname = url.pathname.replace(/\/$/, "") + "/files";
  url.search = "";
  url.hash = "pullrequestreview-" + r.githubDraft!.id;
  return v.env.openExternal(v.Uri.parse(url.href));
}
export function publicationEntries(r: Review, kind: "github" | "phabricator"): Entry[] {
  const entries: Entry[] = [];
  for (const t of r.threads) {
    // Only source-revision coordinates may be sent to the host. A thread
    // created on locally edited lines can still be published as general feedback.
    const a = t.sourceAnchor ?? (r.sourceSnapshot && t.anchor?.head === r.snap.head ? undefined : t.anchor);
    for (const m of t.messages) {
      if (m.kind === "host" || m.kind === "feedback" || m.sent) continue;
      entries.push({
        label: m.body.split("\n")[0],
        description: m.author,
        detail: a ? filepath(a) + " · " + (a.start + 1) : "Review discussion",
        picked: m.kind === "human" || m.kind === "draft",
        body: m.body,
        anchor: a,
        message: m,
      });
    }
    for (const s of r.suggestions.filter((s) => s.thread === t.id && !s.sent)) {
      const after =
        kind === "github" && a && s.head === a.head
          ? replacement(s.patch, a)
          : undefined;
      const body =
        after !== undefined
          ? fence(after, "suggestion")
          : fence(s.patch, "diff");
      entries.push({
        label: "Suggestion · " + (s.branch || s.patch.split("\n")[0]),
        picked: false,
        body,
        anchor: a,
        suggestion: s,
      });
    }
  }
  return entries;
}
async function resumeTransfer(app: Reviews, r: Review) {
  if (!r.pending) return;
  const url = r.pending.payload.url;
  await showText(JSON.stringify(r.pending.payload, null, 2), "json");
  const resume = r.pending.draft ? "Resume draft save" : "Resume publication";
  const choice = await v.window.showInformationMessage(
    "Resume the saved operation on " + new URL(url).host + "?",
    resume,
    ...(r.pending.draft && r.githubDraft ? ["Open draft on GitHub"] : []),
    "Return to drafts",
  );
  if (choice === resume) return deliver(app, r);
  if (choice === "Open draft on GitHub") { await openGithubDraft(r); return; }
  if (
    choice === "Return to drafts" &&
    (await v.window.showWarningMessage(
      "Return the selection to drafts?",
      {
        modal: true,
        detail:
          "Inspect the host for feedback already posted before composing another review.",
      },
      "Return to drafts",
    )) === "Return to drafts"
  ) {
    if (r.pending.draft) {
      const remote = await app.rpc<RemoteDraft | null>("githubDraftProgress", {
        ...r.pending.payload, previous: r.githubDraft,
      });
      if (remote) {
        const fingerprints = { ...r.githubDraft?.fingerprints };
        for (const [id, c] of Object.entries(remote.comments)) fingerprints[id] = hash(c.body);
        r.githubDraft = { ...remote, summary: r.pending.draft.summary, fingerprints };
      }
    }
    delete r.pending;
    await app.save(r);
  }
}

async function githubAction(app: Reviews, r: Review, entries: Entry[]) {
  if (!r.githubDraft) {
    const action = await v.window.showQuickPick(["Save as draft on GitHub", "Publish review"], { title: "Finish GitHub review" });
    if (action) return action === "Publish review" ? "publish" : "draft";
    return;
  }
  const url = r.source.url!;
  const action = await v.window.showQuickPick(["Update draft on GitHub", "Open draft on GitHub"], { title: "GitHub review draft" });
  if (!action) return;
  if (action === "Open draft on GitHub") { await openGithubDraft(r); return; }
  const remote = await app.rpc<{state: string; body?: string; comments?: Record<string, string>}>(
    "githubDraftStatus", { url, id: r.githubDraft.id, token: await token(app.ctx, url) },
  );
  if (remote.state !== "PENDING") {
    if (remote.state === "MISSING") {
      if (await v.window.showWarningMessage("The draft is unavailable on GitHub. Unlink it from this local review?", "Unlink draft") !== "Unlink draft") return;
    } else {
      for (const e of entries) {
        const item = (e.message || e.suggestion)!;
        const inline = r.githubDraft.comments[item.id];
        const posted = inline ? remote.comments?.[inline.id] === inline.body : remote.body === r.githubDraft.body;
        if (posted && r.githubDraft.fingerprints[item.id] === hash(e.body)) item.sent = true;
      }
      r.receipts.push(JSON.stringify({ id: r.githubDraft.id, state: remote.state }));
    }
    delete r.githubDraft;
    await app.save(r);
    void v.window.showInformationMessage("GitHub draft status refreshed. Use Finish Review to start another review.");
    return;
  }
  for (const e of entries) e.picked = (e.message || e.suggestion)!.id in r.githubDraft.fingerprints;
  return "draft";
}

export async function finish(app: Reviews, r: Review) {
  const info = r.info, url = r.source.url;
  if (!info || !url) throw Error("Choose a hosted review");
  if (r.pending) return resumeTransfer(app, r);
  const source = r.sourceSnapshot ?? r.snap;
  const entries = publicationEntries(r, info.kind);
  const action = info.kind === "github" ? await githubAction(app, r, entries) : "publish";
  if (!action) return;
  const draft = action === "draft";
  const selected = entries.length
    ? await v.window.showQuickPick(entries, {
        canPickMany: true,
        title: draft ? "Select comments and suggestions for the GitHub draft" : "Select exactly what to publish",
        ignoreFocusOut: true,
      })
    : [];
  if (!selected) return;
  const verdict = draft ? "PENDING" : await v.window.showQuickPick(
    ["COMMENT", "APPROVE", "REQUEST_CHANGES"],
    { title: "Review verdict" },
  );
  if (!verdict) return;
  const summary = await input("Review summary (optional)", r.githubDraft?.summary);
  if (summary === undefined) return;
  const comments: Record<string, unknown>[] = [],
    general: string[] = [summary];
  for (const e of selected) {
    const a = e.anchor;
    if (a && (a.base !== source.base || a.head !== source.head))
      throw Error(
        "A selected thread belongs to an earlier snapshot. Re-anchor it or deselect it.",
      );
    if (e.suggestion && e.suggestion.head !== source.head)
      throw Error("Generate a fresh suggestion against this revision.");
    if (!a) {
      general.push(e.body);
      continue;
    }
    const patch = await app.rpc<string>("filePatch", {
      repo: r.snap.repo,
      ...a,
      ...a.file,
    });
    if (info.kind === "github" && !inline(a, patch)) {
      general.push(
        filepath(a) +
          " line " +
          (a.start + 1) +
          "\n" +
          (e.suggestion ? fence(e.suggestion.patch, "diff") : e.body),
      );
      continue;
    }
    const c: Record<string, unknown> = {
      path: a.file.new,
      side: a.side,
      line: a.end + 1,
      body: e.body,
    };
    if (a.end !== a.start) {
      c.start_line = a.start + 1;
      c.start_side = a.side;
    }
    comments.push(c);
    if (draft) c.localId = (e.message || e.suggestion)!.id;
  }
  const body = general.filter(Boolean).join("\n\n");
  if (!body && !comments.length && (verdict === "COMMENT" || (draft && !r.githubDraft)))
    throw Error("Select feedback or enter a summary");
  const payload = {
    url,
    verdict,
    key: info.key,
    remoteBase: info.base,
    comments,
    body,
  };
  const notice =
    info.kind === "phabricator" && comments.length
      ? "Differential also submits any outstanding server-side inline drafts on this revision. Verify those on the host before publishing."
      : "";
  await showText(
    [
      url,
      verdict,
      notice,
      body,
      ...comments.map((c) =>
        [
          c.path,
          c.side,
          String(c.start_line || c.line) + "–" + c.line,
          "\n" + c.body,
        ].join(" "),
      ),
    ]
      .filter(Boolean)
      .join("\n\n"),
    "markdown",
  );
  const confirm = draft ? "Save draft" : "Publish";
  if (
    (await v.window.showInformationMessage(
      draft ? "Save this selection as a pending review on GitHub?" : "Publish this review to " + new URL(url).host + "?",
      confirm,
      "Keep local",
    )) !== confirm
  )
    return;
  const ids = selected.map((e) => (e.message || e.suggestion)!.id);
  r.pending = {
    payload: { ...payload, operation: draft ? randomUUID() : hash([r.id, payload, ids]) },
    selected: ids,
    draft: draft ? { summary, fingerprints: Object.fromEntries(selected.map((e, i) => [ids[i], hash(e.body)])) } : undefined,
  };
  await app.save(r);
  await deliver(app, app.review(r.id));
}
export async function companion(app: Reviews, r: Review, s: Suggestion) {
  const info = r.info,
    url = r.source.url;
  if (!info || !url || !s.branch)
    throw Error("Commit a hosted suggestion locally first");
  if (s.companion) {
    await showText(s.companion, "json");
    return;
  }
  if (s.head !== (r.sourceSnapshot ?? r.snap).head)
    throw Error("Suggestion belongs to an earlier revision");
  const github = info.kind === "github";
  const destination = github
    ? await input(
        "Writable GitHub owner/repository for the suggestion branch",
        info.headRepo,
      )
    : undefined;
  if (github && !destination) return;
  const detail = github
    ? s.branch +
      " → " +
      destination +
      "; pull request against " +
      info.headRepo +
      "/" +
      info.headRef
    : url + " · new dependent suggestion revision";
  if (
    (await v.window.showInformationMessage(
      "Publish companion " +
        (github ? "pull request" : "Differential revision") +
        "?",
      { modal: true, detail },
      "Publish",
    )) !== "Publish"
  )
    return;
  const result = await app.rpc("companion", {
    url,
    token: await token(app.ctx, url),
    key: info.key,
    remoteBase: info.base,
    operation: hash([r.id, s.id, destination || url]),
    repo: r.snap.repo,
    head: s.head,
    branch: s.branch,
    patch:s.patch,
    destination,
  });
  s.companion = JSON.stringify(result, null, 2);
  await app.save(r);
  await showText(s.companion, "json");
}
