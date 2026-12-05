# Working on Pear Review

- Keep Git, SQLite, agent execution, and code-host operations in `engine/src/` (Rust). The VS Code and VSCodium client in `extension/` (TypeScript) owns review commands, threads, and publication selection. See [ARCHITECTURE.md](ARCHITECTURE.md).
- Preserve version checks when saving reviews. Terminal feedback stays private, and the reviewer chooses what to publish.
- Run `npm ci` to install dependencies and `npm test` for TypeScript, Rust, and engine checks.
- For editor changes, build the VSIX with `npm run package`, then run `npm run test:codium` and `npm run test:vscode`.
