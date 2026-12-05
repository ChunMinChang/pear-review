const fs = require("node:fs");
const assert = require("node:assert/strict");
const prompt = fs.readFileSync(0, "utf8");
const args = process.argv.slice(2);
let answer = "Prepared a suggestion";
let session = "editor-test";
const { dirname, join } = require("node:path");
const roundLog = join(dirname(process.argv[1]), "profile", "round-calls.txt");
if (prompt.startsWith("{") && prompt.includes("Implement the selected requests together")) {
  const round = JSON.parse(prompt.split("\n")[0]);
  assert.equal(args[args.indexOf("-C") + 1], process.cwd());
  assert.ok(args.indexOf("-C") < args.indexOf("resume"));
  const replies = {};
  if (args.includes("round-manager")) {
    assert.equal(round.threads.length, 1);
    const t = round.threads[0];
    assert.deepEqual(t.requests, ["Keep this private draft"]);
    replies[t.id] = "The remaining request needs no code change.";
  } else {
    assert.ok(args.includes("round-seed"));
    assert.deepEqual(Object.keys(round.diffs).sort(), ["retry.js", "sample.txt"]);
    assert.equal(round.threads.length, 2);
    assert.ok(!prompt.includes("Keep this private draft"));
    for (const t of round.threads) {
      assert.deepEqual(t.requests, ["Update " + t.location.path]);
      fs.writeFileSync(t.location.path, "edited " + t.location.path + "\n");
      replies[t.id] = "Updated " + t.location.path;
    }
  }
  const calls = fs.existsSync(roundLog) ? fs.readFileSync(roundLog, "utf8") : "";
  fs.appendFileSync(roundLog, process.cwd() + "\n");
  // A partial response on the first attempt exercises retry before application.
  answer = JSON.stringify(calls ? replies : {});
  session = "round-manager";
} else if (prompt.includes("Did the other file change too?")) {
  assert.ok(args.includes("round-manager"), "another thread resumed the main session");
  assert.equal(fs.readFileSync(roundLog, "utf8").trim().split("\n").at(-1), process.cwd());
  answer = JSON.stringify({ action: "discuss", message: "Both files changed in that round." });
  session = "round-manager";
} else if (prompt.includes("Thread (oldest first):") && prompt.includes("diff --git a/retry.js")) {
  const question = "Could we give `configured` a default parameter?";
  const proposal = "I propose retryLimit(configured = 3) and removing the unused constant.";
  const last = prompt.match(/^You: (.+)$/gm).at(-1);
  assert.match(prompt, /\+export function retryLimit\(configured\)/);
  assert.match(prompt, /retry.js RIGHT lines/);
  if (last === "You: " + question) {
    assert.ok(args.includes("test-session"), "launcher session was resumed");
    answer = JSON.stringify({ action: "discuss", message: proposal });
    // Incidental agent writes during discussion must never reach the review.
    fs.appendFileSync("retry.js", "// scratch\n");
  } else {
    if (last === "You: Yes, let’s use that.") {
      assert.ok(prompt.includes("You: " + question) && prompt.includes("codex: " + proposal));
      assert.ok(args.includes("editor-test"), "follow-up resumed the preceding turn");
    } else {
      assert.equal(last, "You: Change `retryLimit` to default `configured` to 3 and remove the unused constant.");
    }
    fs.writeFileSync("retry.js", "export function retryLimit(configured = 3) {\n  return configured;\n}\n");
    answer = JSON.stringify({ action: "edit", message: "Changed the signature and removed the unused constant." });
  }
} else {
  fs.appendFileSync("sample.txt", "suggestion\n");
}
console.log(JSON.stringify({ type: "thread.started", thread_id: session }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } }));
if (session === "round-manager") {
  console.log(JSON.stringify({ type: "item.completed", thread_id: "worker-session",
    item: { type: "agent_message", text: "Child status update" } }));
}
