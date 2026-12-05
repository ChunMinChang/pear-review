# Pear Review architecture

**The Rust engine can run independently of VS Code.** A terminal program, another editor, or a desktop app can invoke the same executable for Git snapshots, agent runs, persistence, and host operations. The extension also owns part of the review workflow. For example, adding a comment means the TypeScript client constructs a thread and calls `save` with the updated review. A second client can use the engine today, but would need that workflow logic to behave like Pear Review’s sidebar.

## Components and ownership

```mermaid
flowchart TB
    Human["Reviewer"] --> UI["VS Code or VSCodium<br/>Diff editors, comments, review sidebar"]
    UI --> Workflow["TypeScript review workflow<br/>Threads, anchors, prompts, publish selection"]
    Workflow --> Client["TypeScript RPC client"]
    Client -->|One request per process| Engine["pear-review-engine<br/>Rust RPC dispatcher"]
    Engine --> Store["Review storage"]
    Engine --> Git["Git operations"]
    Engine --> Agent["Agent execution"]
    Engine --> Host["Hosted review operations"]
    Store --> DB[("reviews.sqlite3")]
    Agent --> Git
    Host --> Git
    Git --> Repo["Git objects, refs and worktrees"]
    Agent --> CLI["Installed Codex or Claude Code CLI"]
    Host --> API["GitHub REST and GraphQL<br/>Phabricator Conduit"]
    Host --> Receipts["Local publication receipts"]
```

| Responsibility | Implementation |
| --- | --- |
| Collect reviewer input, choose a checkout or agent, obtain credentials from editor secret storage, and confirm writes | [Editor commands](extension/extension.ts) and [review views](extension/reviews.ts) |
| Define review records, attach threads to snapshot lines, merge imported discussion, and decide which suggestions qualify for GitHub’s native format | [Review model](extension/model.ts), [review lifecycle](extension/reviews.ts), and [publication workflow](extension/publish.ts) |
| Launch the engine, correlate replies, and dispatch requests to Rust modules | [RPC client](extension/rpc.ts) and [engine entry point](engine/src/main.rs) |
| Capture immutable snapshots, read blobs, check and apply patches, and create suggestion branches | [Git module](engine/src/git.rs) |
| Run agent CLIs and interpret their output | [Agent module](engine/src/agent.rs) |
| Import and publish hosted reviews, synchronize GitHub drafts, check remote revisions, and record completed writes | [Host module](engine/src/host.rs) and [GitHub drafts](engine/src/host/github_draft.rs) |
| Save review JSON through the local `sqlite3` executable and reject saves based on an outdated record version | [Storage module](engine/src/store.rs) |

### Launching from a live agent

The `pear-review review` executable accepts the reviewed source, draft comments, proposed edits, and an optional agent session ID. It creates a private temporary directory containing the request, then opens the repository and a small marker file with the chosen editor CLI. The trusted extension checks the handoff directory and workspace, builds the snapshot through the existing review workflow, and uses the engine’s `draft` method to validate anchors and prepare suggestion patches. After validating all drafts it saves one review, opens it, and acknowledges the ID to the waiting launcher. Patch text and conversation excerpts travel in the private request file. [Launcher](engine/src/launcher.rs) · [Editor handoff](extension/launcher.ts) · [Draft preparation](engine/src/draft.rs)

### A review driven from the original terminal

Terminal-driven reviews add a read path for the original agent and an update path through the editor. The local handle records the owning profile, checkout, and editor. Reading feedback opens that profile’s SQLite database read-only. Updating uses a fresh marker for each delivery and carries the existing review ID as the target. The extension validates the whole revision against a detached copy of the saved record, then saves it with the existing version check. Private feedback and proposed publishable comments have separate message kinds. [Terminal launcher](engine/src/launcher.rs) · [Feedback reader](engine/src/terminal.rs) · [Editor handoff](extension/launcher.ts)

```mermaid
sequenceDiagram
    actor Human as Reviewer
    participant Agent as Original terminal agent
    participant CLI as pear-review
    participant UI as Editor extension
    participant DB as Profile SQLite
    Agent->>CLI: review --terminal with patch and drafts
    CLI->>UI: Open checkout and import proposal
    UI->>DB: Save review, threads and suggestions
    UI-->>CLI: Review ID and owning profile
    Human->>UI: Save several private comments
    UI->>DB: Persist feedback
    Human->>Agent: Read the feedback and revise
    Agent->>CLI: feedback ID
    CLI->>DB: Read one review with editor open or closed
    CLI-->>Agent: Pending IDs, anchors, drafts and patches
    Agent->>CLI: update ID with revisions and addressed IDs
    CLI->>UI: Open or relaunch the owning editor
    UI->>DB: Save the same review with revised proposals
    UI-->>Human: Show updated diff and discussion
```

### Calling the engine from another client

Pass a storage directory as the executable’s first argument. Write one JSON request to stdin and close the stream. The engine writes one JSON response to stdout and exits. The request carries both `jsonrpc: "2.0"` and Pear Review’s own `version: 1`. Check the response for `error` even when the process exits successfully.

Try this from the project root after packaging. It lists reviews in a fresh storage directory, independently of your editor profile.

```sh
pear_review_store=$(mktemp -d)
printf '%s\n' '{"jsonrpc":"2.0","version":1,"id":"demo","method":"reviews","params":{}}' |
  ./bin/pear-review-engine "$pear_review_store"
```

The first response contains `"id":"demo"` and `"result":[]`. Reuse that directory across calls to retain review records and receipts. Git snapshots and suggestion branches live in the reviewed repository. The caller supplies host tokens when needed and decides when to authorize agent edits or remote publication. A browser UI would need a local process capable of launching the executable.

## From a change to a review thread

```mermaid
flowchart LR
    Local["Working tree, index, two refs, or patch file"] -->|snapshot| Snap["Base and head Git objects<br/>Changed paths"]
    Hosted["PR or Differential URL"] -->|import| Importer["Read host metadata and discussion<br/>Use checkout or managed clone"]
    Importer --> Snap
    Snap --> View["Client requests blobs<br/>Displays both sides of diff"]
    View --> Anchor["Reviewer selects lines<br/>Client records side, range and selected text"]
    Anchor --> Save["save the versioned review"]
    Save --> DB[("SQLite")]
```

A snapshot pins its base and head under `refs/pear-review/snapshots/`. That gives a thread a stable target even after the checkout changes. On refresh the client keeps the range when file content is identical, or moves it when the selected text has a unique match. An ambiguous match leaves the thread on its earlier snapshot for manual re-anchoring. [Snapshot implementation](engine/src/git.rs) · [Refresh and re-anchoring](extension/reviews.ts)

### Editing and deleting saved comments

For review-level threads, the virtual Markdown document exposes the overview message body. A wording suggestion records the source message ID, selected text and character offsets alongside a private feedback message. Saving checks the current overview text before appending the request. Both terminal feedback and managed review rounds can deliver it to an agent. Attaching a unified diff uses the engine’s patch validation and stores a suggestion against the reviewed head. [Review views](extension/reviews.ts) · [Editor commands](extension/extension.ts)

Inline threads attach to a `pear-review:` diff. Review-level threads open a `pear-review-discussion:` document identified by the review and thread IDs. Both use the editor’s native comment widget. The extension exposes edit and delete actions for human comments, private feedback and proposed drafts. Submitting a comment in an implementation round, selecting it in a pending publication, or publishing it locks the message. [Comment commands](extension/extension.ts) · [Widget and eligibility checks](extension/reviews.ts)

```mermaid
sequenceDiagram
    actor Reviewer
    participant UI as Editor extension
    participant E as Rust engine
    Reviewer->>UI: Save edited text or confirm deletion
    UI->>E: Read review by ID
    E-->>UI: Current review and version
    UI->>UI: Find message by ID and verify eligibility and original text
    alt Edit
        UI->>UI: Update text in place
    else Delete
        UI->>UI: Remove message and prune thread if empty and unreferenced
    end
    UI->>E: Save with the version read above
    alt Version matches
        E-->>UI: Saved review with new version
        UI-->>Reviewer: Refresh thread and sidebar
    else Concurrent save
        E-->>UI: Reject stale write
    end
```

Canceling an edit discards the widget’s changes. Saving revised private feedback clears its addressed flag and reopens the thread, so the same message ID appears as pending in `pear-review feedback`. Deleting the last message preserves the thread if a suggestion refers to it, including a suggestion shared across threads. [Comment updates](extension/reviews.ts) · [Versioned save](engine/src/store.rs) · [Terminal feedback](engine/src/terminal.rs)

## From an inline reply to a refreshed diff

```mermaid
sequenceDiagram
    actor Reviewer
    participant UI as Extension
    participant E as Rust engine
    participant CLI as Local agent CLI
    Reviewer->>UI: Reply to Agent
    UI->>E: Save message and read the anchored file diff
    UI->>E: agent in reply mode with context and session ID
    E->>E: Create detached worktree at reviewed head
    E->>CLI: Start process in worktree and write prompt to stdin
    CLI-->>E: Session ID and final discuss or edit decision with answer
    alt Discussion
        E-->>UI: Answer
    else Implementation
        E->>E: Capture changes and pin the edited Git snapshot
        E-->>UI: Answer, edited snapshot and patch
        alt Working tree
            UI->>E: Save patch, check expected head, apply and snapshot
        else Staged, compare, patch or hosted
            UI->>UI: Keep original revision and cumulative local patch
        end
        UI->>UI: Map thread onto the updated diff
    end
    UI->>E: Save review and session
    UI-->>Reviewer: Open the diff with the same thread expanded
```

The extension supplies the thread history, reviewed revision, selected lines, and file diff. Rust launches the selected executable from `PATH` or the configured absolute path. The CLI uses its own authentication and model configuration. In reply mode, the engine asks the agent to distinguish a discussion from an agreed or directly requested edit. It collects worktree changes only for an edit decision. The extension uses the original hosted line coordinates when publishing feedback from a locally edited review. [Conversation workflow](extension/conversation.ts) · [Process and response handling](engine/src/agent.rs) · [Publication](extension/publish.ts)

| Agent | Invocation and response |
| --- | --- |
| Codex | Runs `codex exec --json` with a read-only sandbox for questions or workspace-write for edits. Reads the prompt from stdin, extracts the thread ID and completed agent messages, and uses `resume` for subsequent turns. |
| Claude Code | Runs `claude -p --output-format json`. Questions enable read and search tools. Edits also enable the edit and write tools. Pear Review reads `result` and `session_id` and passes `--resume` to continue a session. |

Pear Review stores the active provider, its returned session ID, and its worktree key on the review. Managed turns for different threads reuse that session and recreate the same working directory. On first use of an older review, Pear Review can adopt an existing thread session and retain its directory. The thread transcripts stay in the review record. **Edit current checkout** runs the CLI in the reviewer’s checkout after confirmation. Handoff copies the prompt and focuses an interactive terminal where the reviewer can submit it.

### From draft comments to one implementation round

```mermaid
flowchart LR
    Drafts["Save comments across files"] --> Pick["Select pending requests"]
    Pick --> Context["Group by thread and include each file diff once"]
    Context --> Manager["Resume review session in a local worktree"]
    Manager -->|Optional delegation| Workers["Provider subagents"]
    Workers -->|Return work| Manager
    Manager --> Result["Validate one reply per selected thread and capture one patch"]
    Result --> Store["Save replies and mark selected comments as submitted"]
    Store --> Diff["Update the local review diff and participating anchors"]
```

The engine checks the review version before starting the CLI. A failed agent call or an incomplete reply leaves the selected requests available for retry. A round ID records which comments were submitted together independently of the host publication receipts. Checkout conflicts keep the agent’s combined patch in **Suggestions**. [Review rounds](extension/conversation.ts) · [Agent adapter](engine/src/agent.rs)

## From local feedback to a hosted review

### Saving a pending review on GitHub

The extension filters private feedback out of the selection and previews the overview, inline comments and patches the reviewer chose. It obtains the API token from editor secret storage using the PR’s HTTPS origin and passes it to the engine for the request. The saved transfer contains the selection and operation ID. [Token lookup](extension/reviews.ts) · [Selection and delivery](extension/publish.ts)

```mermaid
sequenceDiagram
    actor Human as Reviewer
    participant UI as Pear Review extension
    participant E as Rust engine
    participant GH as GitHub
    Human->>UI: Confirm Save draft after preview
    UI->>UI: Save selected payload and operation ID
    opt First save
        UI->>E: githubDraftStart
        E->>GH: Create review via REST with no submission event
        GH-->>E: Pending review ID
        E-->>UI: Return ID for local storage
    end
    UI->>E: githubDraft with saved review ID
    E->>GH: Read current revision, review state and comments
    E->>GH: Synchronize selected content via GraphQL
    E-->>UI: Return mapping of local to remote comment IDs
    UI-->>Human: Open draft on GitHub
    Human->>GH: Inspect and submit when ready
```

The engine checks the review is still pending before each mutation and records confirmed writes. Resuming a transfer uses those receipts. Returning to local drafts after a partial save reconstructs the comment IDs already uploaded. On a later update, Pear Review checks for browser edits before replacing or removing its comments. [Draft synchronization](engine/src/host/github_draft.rs) · [Transfer recovery](extension/publish.ts)

### Publishing directly to a host

```mermaid
flowchart TD
    Select["Reviewer selects comments, suggestions and verdict"] --> Preview["Extension previews outgoing review"]
    Preview -->|Confirm| Pending["Save pending payload and operation ID locally"]
    Pending --> Check{"Remote base and revision still match?"}
    Check -->|No| Refresh["Keep drafts and refresh before publishing"]
    Check -->|Yes| Provider{"Review host"}
    Provider -->|GitHub| GH["Submit grouped PR review"]
    Provider -->|Phabricator| PH["Create inline drafts, submit review<br/>and verify published inlines"]
    GH --> Done["Return receipt, mark selection sent and save review"]
    PH --> Done
```

The client saves the selected payload before dispatching `publish`. Rust records successful remote operations so resuming the same submission can reuse their receipts. An uncertain write leaves a pending receipt for reconciliation against the host. Differential may also submit the reviewer’s pre-existing inline drafts, which the client calls out in its preview. [Client publication workflow](extension/publish.ts) · [Host operations and receipts](engine/src/host.rs)

Publishing a committed suggestion as a **companion review** uses a separate `companion` call. Rust checks the local branch’s parent and patch against the reviewed suggestion. For GitHub it pushes the branch and opens a PR targeting the contributor’s reviewed branch. For Differential it uploads the patch and creates a revision linked to the original.

For installation and daily use, see the [README](README.md). For implementation status and proposed next steps, see the [project roadmap](ROADMAP.md).
