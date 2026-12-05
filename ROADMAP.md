# Pear Review project status

## Overview suggestions and GitHub drafts

- [x] Select a passage in the overview in `Discussion.md`, suggest replacement wording, and save the request privately for the next review round. The overview also accepts a suggested code patch. [Installed-editor tests](tests/editor.cjs)
- [x] Save selected feedback as a pending review on GitHub, update the same draft on subsequent saves, and open it on github.com for submission. [Host fixture tests](engine/src/host_tests.rs) cover creation, partial retries, edits, removals, and browser conflicts. Live GitHub verification remains open.

## Implemented and verified

| Capability | Current evidence |
| --- | --- |
| Review local working-tree changes, staged changes, revision pairs, and imported patches | [Engine integration tests](tests/engine.test.mjs) exercise snapshots, patch application, conflicts, and saved state. |
| Comment on diffs, follow moved or outdated anchors, and preview and commit suggestions | [Editor smoke test](tests/editor.cjs) exercises the installed Apple Silicon VSIX in VS Code and VSCodium. |
| Launch from a live agent with existing feedback and suggested changes | The [installed-extension test](tests/editor.cjs) runs the bundled launcher, checks both stdin and structured drafts, and verifies the opened review and its saved suggestions. |
| Keep implementation in the original agent terminal and polish proposed review comments in Pear Review | The [editor tests](tests/editor.cjs) exercise private feedback, in-place draft and patch revisions, and stale updates. The [packaged-editor harness](scripts/editor-test.mjs) reads feedback after exit and relaunches the same review. |
| Ask Codex or Claude Code, resume a session, or hand off a prompt manually | [CLI integration tests](tests/engine.test.mjs) exercise both providers with fixture executables. The editor smoke test requests a fixture-agent fix. |
| Implement related saved comments in one round with a review-wide agent session | The [editor test](tests/editor.cjs) exercises multi-file selection, retry, a combined patch and a follow-up from another thread. [Engine tests](tests/engine.test.mjs) check legacy session adoption and Claude subagent tool configuration. |
| Import GitHub and Git-backed Differential reviews, publish feedback, and create companion reviews | [Host tests](engine/src/host_tests.rs) cover publication, stale revisions, retries, and companion creation with fixtures and a local bare Git repository. A public GitHub import was verified live. |

Authenticated agent runs, live Differential import, and remote writes to either host remain verification work. The [README](README.md) describes the build, installation, and test commands.

## Talk to the agent in the review thread

- [x] **Send replies directly to the agent.** Submitting a comment from the thread’s **Reply** box sends it to the review’s agent with the relevant diff and conversation history. The agent answers in the same thread. Follow-up replies continue that conversation in one step, without clicking **Ask Agent**, choosing the provider again, or retyping the question.
- [x] **Update the open review diff from the conversation.** When the reviewer and agent agree on a concrete edit, or the reviewer directly asks the agent to implement one, the agent makes the edit locally. Pear Review automatically refreshes the diff the reviewer is looking at and keeps the conversation available there. The reviewer can see the result without opening **Suggestions**, applying a patch, or refreshing manually. For hosted reviews, publishing remains a separate reviewer action.

### Acceptance checks

1. In the retry example, submit “Could we give `configured` a default parameter?” from **Reply**. The agent discusses the option in the thread and the diff stays as it was while the question is open.
2. Once the agent proposes `retryLimit(configured = 3)`, reply “Yes, let’s use that.” The open diff shows the new signature and removal of the unused constant as soon as the edit succeeds.
3. Starting from the original diff, reply “Change `retryLimit` to default `configured` to 3 and remove the unused constant.” This direct request produces the same visible edit in one turn.

The [installed-editor tests](tests/editor.cjs) exercise all three cases with a fixture CLI. They check the visible Git snapshot, the retained conversation, and the contents of the checkout after each edit.

### Related review tools

- **lrv supports a live conversation.** A listening agent receives review discussions through `lrv --listen`. It submits an answer with `lrv --add-notes` and a discussion ID. The server attaches the answer to the original file and line. [Agent launch and listen loop](https://github.com/padenot/lrv/blob/d30f7c183dc1bd8281c4cfd0039d6d086968dbb7/src/launch.rs#L376-L390) · [Threaded answers](https://github.com/padenot/lrv/blob/d30f7c183dc1bd8281c4cfd0039d6d086968dbb7/src/server.rs#L1718-L1732)
- **Revue hands feedback to an agent through a file.** Submitting a review writes the collected feedback to Markdown in the worktree. The browser displays and copies a prompt for the reviewer to submit in their agent session. The submit flow ends at that handoff. [Feedback writer](https://github.com/alastor0325/revue/blob/6a12a398401e815ee4182701dd41effb3c567a73/src/claude.js#L101-L108) · [Browser submit handler](https://github.com/alastor0325/revue/blob/6a12a398401e815ee4182701dd41effb3c567a73/public/app.js#L77-L98)

## Proposed next steps

These are candidates for future work. The current release ships the VS Code and VSCodium client.

- [ ] **Document and test the v1 engine contract.** Describe method parameters, results, errors, and review-record versions. Run contract examples directly against the packaged executable.
- [ ] **Extract shared review workflow for a second client.** Start with creating a thread, constructing its agent prompt, and saving a suggestion. Demonstrate that a CLI and the extension can reopen the same review without duplicating those rules. See the [current ownership boundary](ARCHITECTURE.md).
- [ ] **Verify credential-dependent integrations.** In designated test repositories, exercise a real session with each agent, import a Differential revision, and publish feedback and companion reviews on both hosts. Record host versions, permissions, and observed results here.
