export interface FileChange {
  status: string;
  old: string;
  new: string;
}
export interface Snapshot {
  repo: string;
  base: string;
  head: string;
  files: FileChange[];
}
export type Source = {
  mode: "working" | "staged" | "compare" | "hosted" | "patch";
  base?: string;
  head?: string;
  url?: string;
  patch?: string;
  filename?: string;
};
export interface Info {
  kind: "github" | "phabricator";
  key: string;
  base: string;
  title: string;
  clone?: string;
  headRepo?: string;
  headRef?: string;
}
export interface Anchor {
  base: string;
  head: string;
  file: FileChange;
  side: "LEFT" | "RIGHT";
  start: number;
  end: number;
  selected: string;
}
export interface Message {
  id: string;
  author: string;
  body: string;
  kind: "human" | "agent" | "host" | "prompt" | "draft" | "feedback";
  addressed?: boolean;
  overview?: { messageId: string; start: number; end: number; selected: string };
  sent?: boolean;
  round?: string;
}
export interface Thread {
  id: string;
  location?: string;
  anchor?: Anchor;
  sourceAnchor?: Anchor;
  provider?: Provider;
  messages: Message[];
  resolved: boolean;
  sessions: Partial<Record<"codex" | "claude", string>>;
}
export interface Suggestion {
  id: string;
  thread: string;
  relatedThreads?: string[];
  head: string;
  patch: string;
  branch?: string;
  applied?: boolean;
  sent?: boolean;
  companion?: string;
  conversationEdits?: boolean;
  terminalDraft?: boolean;
}
export interface RemoteComment {
  id: string;
  parent?: number;
  parentKey?: string;
  resolved?: boolean;
  author: string;
  body: string;
  path?: string;
  line?: number;
  start?: number;
  side?: "LEFT" | "RIGHT";
  url?: string;
}
export interface Import {
  info: Info;
  snapshot: Snapshot;
  discussions: RemoteComment[];
}
export interface GithubDraft {
  id: number;
  body: string;
  comments: Record<string, { id: string; body: string; anchor: Record<string, unknown> }>;
  summary: string;
  fingerprints: Record<string, string>;
}
export interface Review {
  terminal?: boolean;
  provider?: Provider;
  sessionWorktrees?: Partial<Record<Provider, string>>;
  sourceSnapshot?: Snapshot;
  sessions?: Thread["sessions"];
  id: string;
  title: string;
  version: number;
  source: Source;
  snap: Snapshot;
  info?: Info;
  threads: Thread[];
  suggestions: Suggestion[];
  receipts: string[];
  githubDraft?: GithubDraft;
  pending?: {
    draft?: { summary: string; fingerprints: Record<string, string> };
    payload: {
      url: string;
      verdict: string;
      key: string;
      remoteBase: string;
      body: string;
      comments: Record<string, unknown>[];
      operation: string;
    };
    selected: string[];
  };
}
export type Call = <T>(method: string, params: object) => Promise<T>;
export type Provider = "codex" | "claude";

export function reviewAgent(r: Review, fallback: Provider, thread?: Thread, choice?: Provider) {
  const providers: Provider[] = ["codex", "claude"];
  const provider = choice ?? r.provider ?? providers.find(p => r.sessions?.[p]) ?? thread?.provider ?? fallback;
  const key = r.sessionWorktrees?.[provider];
  if (key) return { provider, session: r.sessions?.[provider], worktree: key };

  // Older versions resumed each conversation in a worktree named for its
  // thread. Keep that directory when adopting an existing conversation.
  const previous = [thread, ...r.threads].find(t => t?.provider === provider && t.sessions[provider]);
  return {
    provider,
    session: previous?.sessions[provider] ?? r.sessions?.[provider],
    worktree: previous?.id ?? r.id,
  };
}
// Map a line across a zero-context Git diff, including replaced or deleted ranges.
export function editedLine(line: number, patch: string, oldText: string, updated: string[]) {
  const last = updated.length - 1;
  let offset = 0;
  for (const h of patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const removed = Number(h[2] ?? 1), added = Number(h[4] ?? 1);
    const before = Number(h[1]) - (removed ? 1 : 0);
    const after = Number(h[3]) - (added ? 1 : 0);
    if (line < before) break;
    if (line < before + removed) {
      let best = Math.min(last, after + Math.min(line - before, Math.max(0, added - 1)));
      // A single replacement hunk can remove a constant and change the
      // following signature. Prefer the line retaining the selected code.
      let score = 2;
      const original = oldText.trim();
      for (let i = after; i < after + added && i <= last; i++) {
        const candidate = updated[i].trim();
        let prefix = 0, suffix = 0;
        const limit = Math.min(original.length, candidate.length);
        while (prefix < limit && original[prefix] === candidate[prefix]) prefix++;
        while (suffix < limit - prefix && original.at(-1 - suffix) === candidate.at(-1 - suffix)) suffix++;
        if (prefix + suffix > score) {
          best = i;
          score = prefix + suffix;
        }
      }
      return best;
    }
    offset += added - removed;
  }
  return Math.max(0, Math.min(last, line + offset));
}
export function current(r: Review, a: Anchor) {
  return a.base === r.snap.base && a.head === r.snap.head;
}
export function filepath(a: Anchor) {
  return a.side === "LEFT" ? a.file.old : a.file.new;
}
export function locate(lines: string[], selected: string): number | undefined {
  const needle = selected.split("\n");
  let found: number | undefined;
  for (let i = 0; i + needle.length <= lines.length; i++) {
    if (needle.every((s, j) => s === lines[i + j])) {
      if (found !== undefined) return undefined;
      found = i;
    }
  }
  return found;
}
// A GitHub suggestion replaces one contiguous range on the right side.
export function replacement(patch: string, a: Anchor): string | undefined {
  if (a.side !== "RIGHT" || a.file.new.includes("\n")) return;
  const lines = patch.split("\n");
  if (
    lines.filter((l) => l.startsWith("diff --git ")).length !== 1 ||
    !lines.includes("+++ b/" + a.file.new)
  )
    return;
  const hunks = lines.filter((l) => l.startsWith("@@ "));
  if (hunks.length !== 1) return;
  const match = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/.exec(hunks[0]);
  if (!match) return;
  let n = Number(match[1]),
    started = false,
    finished = false;
  const removed: string[] = [],
    added: string[] = [];
  for (const l of lines.slice(lines.indexOf(hunks[0]) + 1)) {
    if (l.startsWith(" ")) {
      n++;
      if (started) finished = true;
    }
    if (l.startsWith("-") || l.startsWith("+")) {
      if (finished || (!started && n !== a.start + 1)) return;
      started = true;
      if (l.startsWith("-")) {
        removed.push(l.slice(1));
        n++;
      } else added.push(l.slice(1));
    }
  }
  if (
    !removed.length ||
    removed.join("\n") !== a.selected ||
    removed.length !== a.end - a.start + 1
  )
    return;
  return added.join("\n");
}
