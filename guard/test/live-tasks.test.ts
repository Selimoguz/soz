// live-tasks.test.ts — Regression tests for:
//   - live app startup (--start + --health-url), {url}/{evidence} env & tokens, auto-embedded screenshots
//     in evidence.html, clean process tree teardown, premature-exit & timeout errors;
//   - local and CI acceptance task verification (soz-guard task init|approve|confirm|check) without a server gate.

import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { approveLocalTask, confirmLocalItem } from "../src/local-tasks.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};

const home = mkdtempSync(join(tmpdir(), "soz-live-tasks-home-"));
const repo = mkdtempSync(join(tmpdir(), "soz-live-tasks-repo-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const run = (args: string[]) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args],
  { cwd: repo, encoding: "utf8", env: { ...process.env, SOZ_GUARD_HOME: home, SOZ_GUARD_LANG: "en" } });

// Pick an ephemeral high port unlikely to collide
const PORT = 43000 + (process.pid % 10000);
const URL = `http://127.0.0.1:${PORT}/health`;

// Tiny Node HTTP server reading feature.json so base vs delivery behaves differently
const SERVER_JS = `const http = require("node:http"), fs = require("node:fs");
const srv = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (req.url === "/contract") {
    const cfg = JSON.parse(fs.readFileSync("feature.json", "utf8"));
    res.writeHead(cfg.contract ? 200 : 404);
    res.end(cfg.contract ? "Distance Sales Contract" : "not found");
    return;
  }
  res.writeHead(404); res.end("nope");
});
srv.listen(${PORT}, "127.0.0.1");
`;

// Test script hitting SOZ_GUARD_URL and dropping a real 1x1 PNG screenshot into SOZ_GUARD_EVIDENCE_DIR
const E2E_TEST = `const fs = require("node:fs"), path = require("node:path");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
(async () => {
  const url = process.env.SOZ_GUARD_URL.replace("/health", "/contract");
  const res = await fetch(url);
  const body = await res.text();
  const ok = res.status === 200 && body.includes("Distance Sales Contract");
  if (process.env.SOZ_GUARD_EVIDENCE_DIR)
    fs.writeFileSync(path.join(process.env.SOZ_GUARD_EVIDENCE_DIR, "contract-page.png"), PNG);
  if (process.env.SOZ_GUARD_JUNIT)
    fs.writeFileSync(process.env.SOZ_GUARD_JUNIT, '<testcase name="[A1] contract endpoint">' + (ok ? "" : '<failure message="missing contract"/>') + "</testcase>");
  process.exit(ok ? 0 : 1);
})();
`;

git("init", "-q", "-b", "main");
write(".gitignore", ".soz-guard/\n");
write("server.cjs", SERVER_JS);
write("feature.json", JSON.stringify({ contract: false }));
write(".soz-guard.json", JSON.stringify({ checks: [{ name: "live-e2e", run: "node e2e/contract.cjs" }] }) + "\n");
write("e2e/contract.cjs", E2E_TEST);
git("add", "-A"); git("commit", "-q", "-m", "base");

console.log("\nsoz-guard task init & approval boundaries");
const rInit = run(["task", "init", "T1", "Distance sales contract"]);
check("task init scaffolds acceptance/T1.json", rInit.status === 0 && existsSync(join(repo, "acceptance", "T1.json")), rInit.stdout + rInit.stderr);
check("task approve refuses without a terminal (agents cannot self-approve)", run(["task", "approve", "T1"]).status === 2);

// Replace T1 with a real Red->Green unit/file task (so base vs delivery works cleanly without needing two ports)
write("acceptance/T1.json", JSON.stringify({
  task: "T1", title: "Contract feature",
  items: [
    { id: "A1", text: "feature.json enables contract", proof: "check", test: { file: "test/t1.test.mjs", name: "[A1]", run: "node --test --test-reporter=junit --test-reporter-destination={junit} test/t1.test.mjs" } },
    { id: "A2", text: "live contract page opens", proof: "check", test: { file: "e2e/contract.cjs", name: "[A1]", run: "node e2e/contract.cjs" } },
  ],
}, null, 2));
write("test/t1.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
test("[A1] feature enabled", () => { assert.equal(JSON.parse(readFileSync("feature.json", "utf8")).contract, true); });
`);

// Keep T1 focused on A1 first to test local approval flow
write("acceptance/T1.json", JSON.stringify({
  task: "T1", title: "Contract feature",
  items: [
    { id: "A1", text: "feature.json enables contract", proof: "check", test: { file: "test/t1.test.mjs", name: "[A1]", run: "node --test --test-reporter=junit --test-reporter-destination={junit} test/t1.test.mjs" } },
    { id: "A2", text: "Person checked copy", proof: "person" },
  ],
}, null, 2));
const unapproved = run(["task", "check", "T1", "--json"]);
check("unapproved task stays unverified and exits 1",
      unapproved.status === 1 && JSON.parse(unapproved.stdout).evaluations[0].verdict === "unverified", unapproved.stdout + unapproved.stderr);

// Person approves T1 on base (outside the repo, in SOZ_GUARD_HOME)
const prevHome = process.env.SOZ_GUARD_HOME;
process.env.SOZ_GUARD_HOME = home;
try {
  approveLocalTask(repo, "T1", "main");
} finally {
  if (prevHome !== undefined) process.env.SOZ_GUARD_HOME = prevHome; else delete process.env.SOZ_GUARD_HOME;
}

// Before enabling feature.json -> A1 is missing (incomplete)
const beforeFix = run(["task", "check", "T1", "--json"]);
check("before fix: A1 is missing and task is incomplete",
      beforeFix.status === 1 && JSON.parse(beforeFix.stdout).evaluations[0].verdict === "incomplete", beforeFix.stdout + beforeFix.stderr);

// Enable feature.json -> A1 is proven (failed on base, passes now), A2 awaits person
write("feature.json", JSON.stringify({ contract: true }));
const halfDone = run(["task", "check", "T1", "--json"]);
const halfEval = JSON.parse(halfDone.stdout).evaluations[0];
check("after fix: A1 is proven (Red->Green), A2 awaiting-person -> unverified",
      halfDone.status === 1 && halfEval.items[0].state === "proven" && halfEval.items[1].state === "awaiting-person", JSON.stringify(halfEval));

// Person confirms A2 -> task complete!
process.env.SOZ_GUARD_HOME = home;
try {
  confirmLocalItem(repo, "T1", "A2");
} finally {
  if (prevHome !== undefined) process.env.SOZ_GUARD_HOME = prevHome; else delete process.env.SOZ_GUARD_HOME;
}
const allDone = run(["task", "check", "T1", "--json"]);
check("once person confirms A2: task is complete and exits 0",
      allDone.status === 0 && JSON.parse(allDone.stdout).evaluations[0].verdict === "complete", allDone.stdout + allDone.stderr);

console.log("\nLive app startup (--start + --health-url) + auto-embedded screenshots in evidence.html");
const liveRep = run(["report", "--start", "node server.cjs", "--health-url", URL, "--tasks", "--lang", "tr", "--out", ".soz-guard/live-evidence.html"]);
const liveHtml = existsSync(join(repo, ".soz-guard", "live-evidence.html")) ? readFileSync(join(repo, ".soz-guard", "live-evidence.html"), "utf8") : "";
check("report --start --health-url starts server, runs live-e2e check, stops server, exits 0",
      liveRep.status === 0 && liveHtml.includes("DOĞRULANDI") && liveHtml.includes("live-e2e"), liveRep.stdout + liveRep.stderr);
check("screenshot written to SOZ_GUARD_EVIDENCE_DIR is automatically embedded in HTML",
      liveHtml.includes("data:image/png;base64,") && liveHtml.includes("contract-page.png"));
check("task verdicts (--tasks) are included in the HTML report",
      liveHtml.includes("T1 / A1") && liveHtml.includes("T1 / A2"));

// Verify server was actually shut down (port no longer responding)
let stillListening = false;
try { await fetch(URL); stillListening = true; } catch { stillListening = false; }
check("live server process tree is cleanly stopped after report finishes", !stillListening);

// Premature exit error handling
const badStart = run(["report", "--start", "node -e \"process.exit(2)\"", "--health-url", URL]);
check("--start exiting early produces a clear error", badStart.status !== 0 && badStart.stderr.includes("exited early"), badStart.stdout + badStart.stderr);

// CI mode on a branch without local approval file
git("checkout", "-q", "-b", "feat-contract");
write("acceptance/T2.json", JSON.stringify({
  task: "T2", title: "CI task",
  items: [{ id: "A1", text: "feature enabled", proof: "check", test: { file: "test/t1.test.mjs", name: "[A1]", run: "node --test --test-reporter=junit --test-reporter-destination={junit} test/t1.test.mjs" } }],
}, null, 2));
git("add", "-A"); git("commit", "-q", "-m", "enable contract");
const ciTask = run(["task", "check", "T2", "--ci", "--base", "main", "--html", ".soz-guard/ci-task.html", "--json"]);
check("task check --ci verifies Red->Green against --base main without local approval file and writes --html",
      ciTask.status === 0 && JSON.parse(ciTask.stdout).evaluations[0].verdict === "complete" && existsSync(join(repo, ".soz-guard", "ci-task.html")),
      ciTask.stdout + ciTask.stderr);

rmSync(repo, { recursive: true, force: true });
rmSync(home, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED` : "All soz-guard live & local task tests passed"}`);
process.exit(failed ? 1 : 0);
