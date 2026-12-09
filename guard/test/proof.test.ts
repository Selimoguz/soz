// proof.test.ts — "I fixed it" is shown, not said: a change to the code counts as shown by a test case that
// fails on the code before the change and passes now, both runs made by soz-guard itself (proof.ts).

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};

const repo = mkdtempSync(join(tmpdir(), "soz-guard-proof-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const run = (args: string[], input?: string, env: Record<string, string> = {}) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args],
  { cwd: repo, encoding: "utf8", input, env: { ...process.env, SOZ_GUARD_LANG: "en", ...env } });
type Case = { name: string; before: string; now: string };
type V = { state: string; proof?: { state: string; code: string[]; tests: string[]; cases: Case[]; detail: string; declared?: string } };
const verdict = () => { const r = run(["check", "--json"]); try { return JSON.parse(r.stdout) as V; } catch { return { state: `unreadable: ${r.stdout}${r.stderr}` } as V; } };
const RUN = "node --test --test-reporter=junit --test-reporter-destination={junit} {files}";
const config = (mode: string, run = RUN) => JSON.stringify({ proof: { mode, run } }, null, 2) + "\n";
const reset = () => { git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", "src", "test"); };

git("init", "-q", "-b", "main");
write(".gitignore", ".soz-guard/\nnode_modules/\n");
write("package.json", JSON.stringify({ name: "shop", private: true, type: "module" }) + "\n");
// a dependency, which git does not keep: the code before the change is given it from the working tree
write("node_modules/money/package.json", JSON.stringify({ name: "money", type: "module", main: "index.js" }) + "\n");
write("node_modules/money/index.js", "export const round = (n) => Math.round(n * 100) / 100;\n");
// the bug: the quantity is left out of the total
write("src/cart.js", "import { round } from \"money\";\nexport const total = (lines) => round(lines.reduce((s, l) => s + l.price, 0));\n");
write("test/smoke.test.js", "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport { total } from \"../src/cart.js\";\ntest(\"an empty cart costs nothing\", () => assert.equal(total([]), 0));\n");
write(".soz-guard.json", config("require"));
git("add", "-A"); git("commit", "-q", "-m", "base");

const FIX = "import { round } from \"money\";\nexport const total = (lines) => round(lines.reduce((s, l) => s + l.price * l.qty, 0));\n";
const BUG_TEST = "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport { total } from \"../src/cart.js\";\n"
  + "test(\"the total counts the quantity\", () => assert.equal(total([{ price: 2.5, qty: 3 }]), 7.5));\n";

console.log("\nA fix with a test that fails before it and passes now: shown");
write("src/cart.js", FIX);
write("test/cart.test.js", BUG_TEST);
const statusBefore = git("status", "--porcelain");
let v = verdict();
check("not open, and the proof is the test case that failed before and passes now", v.state !== "open" && v.proof?.state === "proven"
      && v.proof.cases.length === 1 && v.proof.cases[0].name.includes("the total counts the quantity")
      && v.proof.cases[0].before === "fail" && v.proof.cases[0].now === "pass", JSON.stringify(v));
check("... the code before ran with the dependency linked from the working tree (it failed on the total, not on a missing package)",
      v.proof?.state === "proven");
check("the working tree, the index and the dependencies are as they were", git("status", "--porcelain") === statusBefore
      && existsSync(join(repo, "node_modules", "money", "index.js")), git("status", "--porcelain"));
const human = run(["check"]);
check("soz-guard check tells a person what it rests on", human.stdout.includes("Shown by a test") && human.stdout.includes("the total counts the quantity"), human.stdout);
check("the log has it", run(["log"]).stdout.includes("proof proven"), run(["log"]).stdout);
reset();

console.log("\nA change to the code with no test: open");
write("src/cart.js", FIX);
v = verdict();
check("open: no test was added or changed with it", v.state === "open" && v.proof?.state === "missing"
      && v.proof.code.includes("src/cart.js") && v.proof.detail.includes("no test"), JSON.stringify(v));
reset();

console.log("\nA test that passes on the code before too shows nothing about the change");
write("src/cart.js", FIX);
write("test/cart.test.js", "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport { total } from \"../src/cart.js\";\n"
  + "test(\"one item at full price\", () => assert.equal(total([{ price: 4, qty: 1 }]), 4));\n");
v = verdict();
check("open, and the case is listed as having passed before too", v.state === "open" && v.proof?.state === "missing"
      && v.proof.cases.some(c => c.name.includes("one item at full price") && c.before === "pass" && c.now === "pass"), JSON.stringify(v));
const told = run(["hook"], JSON.stringify({ cwd: repo, hook_event_name: "Stop" }));
check("the agent is stopped and told to write a test that fails on the code before its change", told.status === 2
      && told.stderr.includes("fails on the code as it was before your change") && told.stderr.includes("soz-guard proof --none"), told.stderr);
reset();

console.log("\nA test that cannot load on the code before shows nothing either");
write("src/cart.js", FIX + "export const count = (lines) => lines.length;\n");
write("test/count.test.js", "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport { count } from \"../src/cart.js\";\n"
  + "test(\"counts the lines\", () => assert.equal(count([1, 2]), 2));\n");
v = verdict();
check("open: before the change the file failed to load, which is not this case failing", v.state === "open" && v.proof?.state === "missing"
      && v.proof.cases.some(c => c.name.includes("counts the lines") && c.before === "absent" && c.now === "pass"), JSON.stringify(v));
reset();

console.log("\nA change that does not change behaviour: said, with why, and told to the person");
write("src/cart.js", "import { round } from \"money\";\nconst sum = (lines) => lines.reduce((s, l) => s + l.price, 0);\nexport const total = (lines) => round(sum(lines));\n");
check("open before it is said", verdict().proof?.state === "missing");
const bare = run(["proof", "--none"]);
check("soz-guard proof --none without a reason is refused", bare.status !== 0 && bare.stderr.includes("why"), bare.stderr);
const said = run(["proof", "--none", "the sum moved into a function of its own"]);
check("soz-guard proof --none \"<why>\" is noted", said.status === 0 && said.stdout.includes("Noted"), said.stdout + said.stderr);
v = verdict();
check("not open: declared, with the reason", v.state !== "open" && v.proof?.state === "declared" && v.proof.declared === "the sum moved into a function of its own", JSON.stringify(v));
const session = `proof-${Date.now()}`;
const h = run(["hook"], JSON.stringify({ cwd: repo, hook_event_name: "Stop", session_id: session }));
const msg = (() => { try { return (JSON.parse(h.stdout) as { systemMessage?: string }).systemMessage ?? ""; } catch { return ""; } })();
check("the hook lets the agent stop and tells the person itself why no test shows the change", h.status === 0
      && msg.includes("does not change behaviour") && msg.includes("the sum moved into a function of its own"), h.stdout + h.stderr);
check("... in the log too", run(["log"]).stdout.includes("the sum moved into a function of its own"));
write("src/cart.js", readFileSync(join(repo, "src/cart.js"), "utf8") + "export const first = (lines) => lines[0];\n");
check("any edit after it voids it", verdict().proof?.state === "missing");
reset();
rmSync(join(repo, ".soz-guard", "proof-declared.json"), { force: true });

console.log("\nIn the hook, the code before is the session's start");
write("src/cart.js", FIX);                                     // uncommitted before the session: not this session's
const s2 = `proof-start-${Date.now()}`;
run(["session-start"], JSON.stringify({ cwd: repo, hook_event_name: "SessionStart", session_id: s2, source: "startup" }));
write("test/cart.test.js", BUG_TEST);                          // the session only adds a test of what was already there
const h2 = run(["hook"], JSON.stringify({ cwd: repo, hook_event_name: "Stop", session_id: s2 }));
check("a session that changed no code needs no proof (the fix before it is not its own)", h2.status === 0, h2.stdout + h2.stderr);
reset();
const s3 = `proof-fix-${Date.now()}`;
run(["session-start"], JSON.stringify({ cwd: repo, hook_event_name: "SessionStart", session_id: s3, source: "startup" }));
write("src/cart.js", FIX);
const h3 = run(["hook"], JSON.stringify({ cwd: repo, hook_event_name: "Stop", session_id: s3 }));
check("a session's fix with no test: the agent is stopped", h3.status === 2 && h3.stderr.includes("No test shows the change to src/cart.js"), h3.stderr);
write("test/cart.test.js", BUG_TEST);
const h4 = run(["hook"], JSON.stringify({ cwd: repo, hook_event_name: "Stop", session_id: s3 }));
check("... with a test that fails on the session's start and passes now: let stop", h4.status === 0, h4.stdout + h4.stderr);
reset();

console.log("\nOnly the file as a whole failed before: whether the behaviour was tested cannot be verified");
// a test file that is a plain script (no node:test cases): node's JUnit report has one case, the file, with
// only "test failed" in it, whether the file did not load or an assertion failed. Here it did not load: it
// imports a function the change adds (the shape of a real delivery that was let through on this).
write("src/cart.js", FIX + "export const count = (lines) => lines.length;\n");
write("test/plain-count.test.js", "import assert from \"node:assert\";\nimport { count } from \"../src/cart.js\";\nassert.equal(count([1, 2]), 2);\n");
v = verdict();
check("open, not proven: the file failed before and passes now, but nothing shows a behaviour was tested",
      v.state === "open" && v.proof?.state === "missing" && v.proof.detail.includes("could not be verified"), JSON.stringify(v));
check("... the case says why it is not a proof: reported only as the whole file",
      !!v.proof?.cases.some(c => c.name.includes("plain-count.test.js") && c.before === "fail" && c.now === "pass"
                                 && (c as Case & { why?: string }).why?.includes("only as the whole file")), JSON.stringify(v.proof?.cases));
const plain = run(["check"]);
check("a person reading the report is told the behaviour was not shown to be tested",
      !plain.stdout.includes("Shown by a test") && plain.stdout.includes("whether it tested the behaviour could not be verified"), plain.stdout);
reset();

console.log("\nA test that runs on the code before and fails on the behaviour, then passes: shown");
// the same new function, tested so that the file loads on the code before: the case runs and fails there
write("src/cart.js", FIX + "export const count = (lines) => lines.length;\n");
write("test/count-runs.test.js", "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport * as cart from \"../src/cart.js\";\n"
  + "test(\"counts the lines\", () => assert.equal(cart.count?.([1, 2]), 2));\n");
v = verdict();
check("proven: the named case ran and failed before, passes now", v.state !== "open" && v.proof?.state === "proven"
      && v.proof.cases.length === 1 && v.proof.cases[0].name.includes("counts the lines")
      && v.proof.cases[0].before === "fail" && v.proof.cases[0].now === "pass", JSON.stringify(v));
reset();

console.log("\nA load error the report shows is named, as the reason");
// a project's own runner that writes the load error into the report, as pytest and vitest do
const RUNNER = "import { writeFileSync } from \"node:fs\";\nimport { pathToFileURL } from \"node:url\";\nimport { resolve } from \"node:path\";\n"
  + "const [junit, ...files] = process.argv.slice(2);\n"
  + "const esc = (s) => String(s).replace(/&/g, \"&amp;\").replace(/</g, \"&lt;\").replace(/>/g, \"&gt;\").replace(/\"/g, \"&quot;\");\n"
  + "const out = [];\n"
  + "for (const f of files) {\n"
  + "  let mod;\n"
  + "  try { mod = await import(pathToFileURL(resolve(f)).href); }\n"
  + "  catch (e) { out.push(\"<testcase classname=\\\"\" + esc(f) + \"\\\" name=\\\"\" + esc(f) + \"\\\"><error message=\\\"\" + esc(e.message) + \"\\\">\" + esc(e.stack) + \"</error></testcase>\"); continue; }\n"
  + "  for (const [name, fn] of Object.entries(mod.tests ?? {})) {\n"
  + "    try { await fn(); out.push(\"<testcase classname=\\\"\" + esc(f) + \"\\\" name=\\\"\" + esc(name) + \"\\\"/>\"); }\n"
  + "    catch (e) { out.push(\"<testcase classname=\\\"\" + esc(f) + \"\\\" name=\\\"\" + esc(name) + \"\\\"><failure message=\\\"\" + esc(e.message) + \"\\\"/></testcase>\"); }\n"
  + "  }\n"
  + "}\n"
  + "writeFileSync(junit, \"<testsuites>\" + out.join(\"\") + \"</testsuites>\\n\");\n";
write("run-tests.mjs", RUNNER);
write(".soz-guard.json", config("require", "node run-tests.mjs {junit} {files}"));
git("add", "-A"); git("commit", "-q", "-m", "the project's own runner");
write("src/cart.js", FIX + "export const count = (lines) => lines.length;\n");
write("test/load.test.js", "import assert from \"node:assert\";\nimport { count } from \"../src/cart.js\";\n"
  + "export const tests = { \"counts the lines\": () => assert.equal(count([1, 2]), 2) };\n");
v = verdict();
check("open, and the reason is the load error itself, from the report", v.state === "open" && v.proof?.state === "missing"
      && v.proof.detail.includes("could not load on the code before the change") && v.proof.detail.includes("does not provide an export named 'count'"),
      JSON.stringify(v));
const loadTold = run(["check"]);
check("... said to a person in those words", loadTold.stdout.includes("could not load on the code before the change")
      && loadTold.stdout.includes("does not provide an export named 'count'"), loadTold.stdout);
reset();

console.log("\nTwo files fail before in one run: a load error in the shared output is the reason only for the file it names");
// a runner that reports each file as one case with only "test failed" in the report, and writes the error to the
// shared output: "named" puts the file's name above it (as vitest and jest do), "bare" does not
const FILES_RUNNER = "import { writeFileSync } from \"node:fs\";\nimport { pathToFileURL } from \"node:url\";\nimport { resolve } from \"node:path\";\n"
  + "const [mode, junit, ...files] = process.argv.slice(2);\n"
  + "const out = [];\n"
  + "for (const f of files) {\n"
  + "  try { await import(pathToFileURL(resolve(f)).href); out.push(\"<testcase classname=\\\"test\\\" name=\\\"\" + f + \"\\\"/>\"); }\n"
  + "  catch (e) {\n"
  + "    out.push(\"<testcase classname=\\\"test\\\" name=\\\"\" + f + \"\\\"><failure message=\\\"test failed\\\"/></testcase>\");\n"
  + "    console.error((mode === \"named\" ? \"FAIL \" + f + \"\\n\" : \"\") + e.name + \": \" + e.message + \"\\n\");\n"
  + "  }\n"
  + "}\n"
  + "writeFileSync(junit, \"<testsuites>\" + out.join(\"\") + \"</testsuites>\\n\");\n";
write("run-files.mjs", FILES_RUNNER);
// one file that does not load on the code before (it imports what the change adds), one that loads and fails on the bug
const twoFiles = () => {
  write("src/cart.js", FIX + "export const count = (lines) => lines.length;\n");
  write("test/a-load.test.js", "import assert from \"node:assert\";\nimport { count } from \"../src/cart.js\";\nassert.equal(count([1, 2]), 2);\n");
  write("test/b-assert.test.js", "import assert from \"node:assert\";\nimport { total } from \"../src/cart.js\";\nassert.equal(total([{ price: 2.5, qty: 3 }]), 7.5);\n");
};
type WhyCase = Case & { why?: string };
const caseOf = (vv: V, file: string) => vv.proof?.cases.find(c => c.name.includes(file)) as WhyCase | undefined;
write(".soz-guard.json", config("require", "node run-files.mjs named {junit} {files}"));
git("add", "-A"); git("commit", "-q", "-m", "a runner that names the file above its error");
twoFiles();
v = verdict();
const a1 = caseOf(v, "a-load.test.js"), b1 = caseOf(v, "b-assert.test.js");
check("open: neither file is a proof", v.state === "open" && v.proof?.state === "missing", JSON.stringify(v));
check("the file the output names above the SyntaxError: its load error is its reason", !!a1?.why?.includes("could not load")
      && a1.why.includes("does not provide an export named 'count'"), JSON.stringify(a1));
check("the other file is not given that SyntaxError: whether it tested the behaviour could not be verified",
      !!b1?.why?.includes("could not be verified") && !b1.why.includes("SyntaxError") && !b1.why.includes("export named"), JSON.stringify(b1));
check("... and the summary says each file's own reason", !!v.proof?.detail.includes("test/a-load.test.js could not load")
      && v.proof.detail.includes("test/b-assert.test.js failed before and passes now only as a whole file"), v.proof?.detail);
reset();
write(".soz-guard.json", config("require", "node run-files.mjs bare {junit} {files}"));
git("commit", "-q", "-am", "the same runner, the file not named");
twoFiles();
v = verdict();
const a2 = caseOf(v, "a-load.test.js"), b2 = caseOf(v, "b-assert.test.js");
check("a SyntaxError in the output that names no file is given to neither: both could not be verified",
      v.state === "open" && !!a2?.why?.includes("could not be verified") && !!b2?.why?.includes("could not be verified")
      && !a2.why.includes("SyntaxError") && !b2.why.includes("SyntaxError") && !v.proof!.detail.includes("SyntaxError"), JSON.stringify(v.proof));
reset();
write(".soz-guard.json", config("require"));
git("commit", "-q", "-am", "back to node --test");

console.log("\nWhen the tests cannot give an answer: unverified, never proven");
write(".soz-guard.json", config("require", "node -e \"process.exit(0)\" {files} {junit}"));
git("commit", "-q", "-am", "a run that writes no report");
write("src/cart.js", FIX);
write("test/cart.test.js", BUG_TEST);
v = verdict();
check("no JUnit report: unverified, and why", v.state === "unverified" && v.proof?.state === "unverified" && v.proof.detail.includes("no JUnit report"), JSON.stringify(v));
reset();

console.log("\nreport: said, the work not kept open");
write(".soz-guard.json", config("report"));
git("commit", "-q", "-am", "report only");
write("src/cart.js", FIX);
v = verdict();
check("no test, but not open; the proof is in the verdict", v.state !== "open" && v.proof?.state === "missing", JSON.stringify(v));
reset();

console.log("\noff (the default): no proof");
write(".soz-guard.json", "{}\n");
git("commit", "-q", "-am", "off");
write("src/cart.js", FIX);
v = verdict();
check("no proof in the verdict, nothing run", v.state !== "open" && v.proof === undefined, JSON.stringify(v));
reset();

console.log("\nThe setting");
write(".soz-guard.json", JSON.stringify({ proof: { mode: "require", run: "npm test" } }));
const bad = run(["check"]);
check("a run without {files} and {junit} is refused, with an example", bad.status !== 0 && bad.stderr.includes("{junit}") && bad.stderr.includes("--test-reporter=junit"), bad.stderr);
write(".soz-guard.json", JSON.stringify({ proof: { mode: "always", run: RUN } }));
check("an unknown mode is refused", run(["check"]).stderr.includes("\"proof.mode\""));
write(".soz-guard.json", config("require"));
const doc = run(["doctor"]);
check("soz-guard doctor says the proof is required", doc.stdout.includes("A test showing the change") && doc.stdout.includes("Required"), doc.stdout);
const start = run(["session-start"], JSON.stringify({ cwd: repo, hook_event_name: "SessionStart", session_id: `proof-ctx-${Date.now()}` }));
check("the agent is told at the start how to show a change, and how to say a change needs no test",
      start.stdout.includes("fails on the code before your change") && start.stdout.includes("soz-guard proof --none"), start.stdout);
check("... and the session line says it", start.stdout.includes("A change to the code is shown by a test"), start.stdout);
reset();

rmSync(repo, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nAll proof checks passed");
process.exit(failed ? 1 : 0);
