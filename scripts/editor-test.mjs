import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import {
  downloadAndUnzipVSCode,
  resolveCliPathFromVSCodeExecutablePath,
  runTests,
} from "@vscode/test-electron";
const codium = process.argv.includes("--codium");
const exe = codium
  ? "/Applications/VSCodium.app/Contents/MacOS/VSCodium"
  : await downloadAndUnzipVSCode("1.96.4");
const cli = codium ? "codium" : resolveCliPathFromVSCodeExecutablePath(exe);
// macOS limits the length of the editor's IPC socket under the test profile.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "pear-")));
const repo = join(tmp, "repo"),
  profile = join(tmp, "profile"),
  extensions = join(tmp, "extensions"),
  harness = join(tmp, "harness");
mkdirSync(repo);
mkdirSync(harness);
const agent = join(tmp, "fixture-codex");
writeFileSync(
  agent,
  "#!" + process.execPath + "\nrequire(" + JSON.stringify(resolve("tests/fixtures/reply-agent.cjs")) + ");\n",
  { mode: 0o755 },
);
mkdirSync(join(profile, "User"), { recursive: true });
writeFileSync(
  join(profile, "User", "settings.json"),
  JSON.stringify({
    "workbench.startupEditor": "none",
    "workbench.quickOpen.closeOnFocusLost": false,
    "security.workspace.trust.enabled": false,
    "extensions.autoUpdate": false,
    "pear-review.codexExecutable": agent,
  }),
);
writeFileSync(
  join(harness, "package.json"),
  JSON.stringify({
    name: "pear-review-smoke",
    version: "0.0.1",
    publisher: "tests",
    engines: { vscode: "^1.96.0" },
  }),
);
const git = (...args) => execFileSync("git", ["-C", repo, ...args]);
git("init", "-q");
writeFileSync(join(repo, "sample.txt"), "first\n");
writeFileSync(join(repo, "retry.js"), "export function retryLimit() { return 1; }\n");
git("add", ".");
git(
  "-c",
  "user.name=Test",
  "-c",
  "user.email=test@example.test",
  "commit",
  "-qm",
  "initial",
);
writeFileSync(join(repo, "sample.txt"), "first\nsecond\n");
const args = ["--user-data-dir", profile, "--extensions-dir", extensions];
const launcherEditor = join(tmp, "launch-editor.cjs");
writeFileSync(
  launcherEditor,
  "#!" +
    process.execPath +
    "\nconst cp=require('node:child_process');cp.execFileSync(" +
    JSON.stringify(cli) +
    ", [..." +
    JSON.stringify(args) +
    ", ...process.argv.slice(2)],{stdio:'inherit'});\n",
  { mode: 0o755 },
);
execFileSync(
  cli,
  [
    ...args,
    "--install-extension",
    resolve("dist/pear-review-darwin-arm64.vsix"),
  ],
  { stdio: "inherit" },
);
const testOptions = {
  vscodeExecutablePath: exe,
  extensionDevelopmentPath: harness,
  extensionTestsPath: resolve("tests/editor.cjs"),
  extensionTestsEnv: {
    PEAR_REVIEW_TEST_PROFILE: profile,
    PEAR_REVIEW_TEST_EDITOR: launcherEditor,
  },
  launchArgs: [
    "--user-data-dir=" + profile,
    "--extensions-dir=" + extensions,
    "--disable-workspace-trust",
    "--disable-updates",
    "--skip-welcome",
    "--skip-release-notes",
  ],
};
await runTests({ ...testOptions, launchArgs: [repo, ...testOptions.launchArgs] });

// The first editor has exited. Read its SQLite record with the launcher only,
// then let the stored editor command cold-start a second isolated window.
const id = readFileSync(join(profile, "terminal-id"), "utf8");
const env = { ...process.env, XDG_STATE_HOME: join(profile, "state") };
const binary = readFileSync(join(profile, "terminal-cli"), "utf8");
const offline = JSON.parse(execFileSync(binary, ["feedback", id], { env, encoding: "utf8" }));
assert.equal(offline.pending.length, 1);
const runner = createRequire(import.meta.url).resolve("@vscode/test-electron");
const coldOptions = { ...testOptions, extensionTestsEnv: { ...testOptions.extensionTestsEnv, PEAR_REVIEW_TEST_REOPEN: id } };
writeFileSync(launcherEditor, `#!${process.execPath}
const { runTests } = require(${JSON.stringify(runner)});
const options = ${JSON.stringify(coldOptions)};
options.launchArgs.push(...process.argv.slice(2));
options.extensionTestsEnv.PEAR_REVIEW_TEST_ACK = require('node:path').resolve(process.argv.at(-1), '..', 'reply.json');
runTests(options).catch(error => { console.error(error); process.exitCode = 1; });
`);
writeFileSync(join(repo, "retry.js"), "export function retryLimit() { return 7; }\n");
git("add", "--", "retry.js", "sample.txt");
git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-qm", "Address terminal review feedback");
assert.equal(git("status", "--porcelain").toString().trim(), "");
const refreshed = execFileSync(binary, ["update", id, "--working", "--addressed", offline.pending[0]], {
  cwd: tmp, env, encoding: "utf8", timeout: 60000,
});
assert.equal(refreshed.trim(), id);
assert.equal(readFileSync(join(profile, "reopened"), "utf8"), id);
assert.deepEqual(JSON.parse(execFileSync(binary, ["feedback", id], { env, encoding: "utf8" })).pending, []);
console.log("Closed-editor feedback read and cold relaunch passed in", codium ? "VSCodium" : "VS Code");
