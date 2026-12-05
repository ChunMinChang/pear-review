import { copyFileSync, mkdirSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const target = process.platform + "-" + process.arch;
mkdirSync("bin", { recursive: true });
mkdirSync("dist", { recursive: true });
for (const name of ["pear-review", "pear-review-engine"]) {
  copyFileSync("target/release/" + name, "bin/" + name);
  chmodSync("bin/" + name, 0o755);
}
execFileSync(
  process.execPath,
  [
    require.resolve("@vscode/vsce/vsce"),
    "package",
    "--no-dependencies",
    "--githubBranch",
    "main",
    "--target",
    target,
    "-o",
    "dist/pear-review-" + target + ".vsix",
  ],
  { stdio: "inherit" },
);
