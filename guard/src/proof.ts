// proof.ts — "I fixed it" is shown, not said. A change to the code counts as shown by a test that fails on the
// code as it was before the change and passes now: the same test case, by name, in both runs. A test that
// passed before too shows nothing about this change; one that could not run before shows nothing either.
//
// The code before is the change's base (the session's start in the hook, HEAD for soz-guard check), checked out
// into a folder of its own with the change's test files brought in, as the gate does for a task's items
// (tasks.ts). The working tree, the real index and the branch are never touched. Dependencies, which git does
// not keep, are linked from the working tree ("link").
//
// A change that does not change behaviour (moving code, renaming) has no such test. The agent says so with
// soz-guard proof --none "<why>": bound to the working tree exactly as it is then, voided by any edit after,
// and told to the person by soz-guard itself, like a line marked "soz-guard: ignore".

import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { type Config, type Diff, OWN_DIR, CONFIG_FILE } from "./scan.ts";
import { CODE, matchesAny } from "./rules.ts";
import { type Outcome, junitCases } from "./tasks.ts";
import { snapshotTree } from "./session.ts";

/** Test files, wherever a project keeps them: the default criteria that are tests (not CI, not the config). */
export const TEST_FILES = ["**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*", "**/test_*.py"];

export type ProofCase = { name: string; before: Outcome | "absent"; now: Outcome | "absent" };
export type ProofState = "proven" | "missing" | "declared" | "unverified" | "not-needed";
export type Proof = {
  state: ProofState;
  /** the code files the change touched, which a test has to show */
  code: string[];
  /** the test files the change added or changed, run before and after */
  tests: string[];
  /** the test cases that failed before and pass now (proven), or what each case did (missing) */
  cases: ProofCase[];
  detail: string;
  /** the agent's reason, when it said the change does not change behaviour */
  declared?: string;
};

const DECLARED = "proof-declared.json";
type Declaration = { tree: string; reason: string; at: string };

const git = (root: string, args: string[], env?: Record<string, string | undefined>) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
                               env: env ? { ...process.env, ...env } : undefined }).trim();

const isTest = (f: string) => matchesAny(f, TEST_FILES);
const isCode = (f: string, config: Config) => f !== CONFIG_FILE && !isTest(f) && !matchesAny(f, config.exclude)
  && CODE.includes(f.slice(f.lastIndexOf(".")).toLowerCase());

/** The agent says this change does not change behaviour: bound to the working tree as it is now. */
export function declareNoBehaviourChange(root: string, config: Config, reason: string): Declaration {
  const d: Declaration = { tree: snapshotTree(root, config.exclude), reason, at: new Date().toISOString() };
  mkdirSync(join(root, OWN_DIR), { recursive: true });
  writeFileSync(join(root, OWN_DIR, DECLARED), JSON.stringify(d, null, 2) + "\n");
  return d;
}

function readDeclaration(root: string): Declaration | null {
  try {
    const p = join(root, OWN_DIR, DECLARED);
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) as Declaration : null;
  } catch { return null; }
}

/** REV (a commit or a tree) checked out into DIR, through an index of its own. */
function checkoutInto(root: string, rev: string, dir: string) {
  const index = join(dir, "..", `index-${process.pid}-${Date.now()}`);
  try {
    git(root, ["read-tree", rev], { GIT_INDEX_FILE: index });
    git(root, ["checkout-index", "-a", "-f", `--prefix=${dir.replace(/\\/g, "/")}/`], { GIT_INDEX_FILE: index });
  } finally {
    rmSync(index, { force: true });
  }
}

/** RUN with {files} and {junit} put in, in DIR: each test case's outcome, or why there is no answer. */
function runTests(run: string, dir: string, files: string[], timeoutSeconds: number): { cases: Map<string, Outcome> } | { error: string } {
  const out = mkdtempSync(join(tmpdir(), "soz-proof-junit-"));
  const report = join(out, "junit.xml");
  try {
    const command = run.replace(/\{junit\}/g, `"${report}"`).replace(/\{files\}/g, files.map(f => `"${f}"`).join(" "));
    const r = spawnSync(command, { cwd: dir, shell: true, encoding: "utf8", timeout: timeoutSeconds * 1000,
                                   maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\r/g, "").trim().split("\n").slice(-6).join("\n");
    if (r.error) return { error: r.error.message };
    if (!existsSync(report)) return { error: `no JUnit report was written to {junit} (exit ${r.status})${tail ? `: ${tail}` : ""}` };
    return { cases: junitCases(readFileSync(report, "utf8")) };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** Whether the change in DIFF (from BASE, the working tree in ROOT now) is shown by a test. HEAD_TREE: the
 * working tree as a git tree, when the caller has it (the hook's snapshot); otherwise it is made here. */
export function proveChange(root: string, base: string, diff: Diff, config: Config, headTree?: string): Proof {
  const changed = [...diff.status.entries()];
  const code = changed.map(([f]) => f).filter(f => isCode(f, config)).sort();
  const tests = changed.filter(([f, s]) => s !== "D" && isTest(f) && !matchesAny(f, config.exclude)).map(([f]) => f).sort();
  const none = { code, tests, cases: [] as ProofCase[] };
  if (!code.length) return { ...none, state: "not-needed", detail: "no code changed" };

  const declared = readDeclaration(root);
  if (declared && declared.tree === (headTree ?? snapshotTree(root, config.exclude)))
    return { ...none, state: "declared", declared: declared.reason, detail: `the agent says the change does not change behaviour: ${declared.reason}` };

  if (!tests.length) return { ...none, state: "missing", detail: "no test was added or changed with it" };

  const now = runTests(config.proof.run, root, tests, config.proof.timeoutSeconds);
  if ("error" in now) return { ...none, state: "unverified", detail: `the tests could not be run on the code now: ${now.error}` };

  const dir = mkdtempSync(join(tmpdir(), "soz-proof-base-"));
  const before = join(dir, "code");
  try {
    try { checkoutInto(root, base, before); }
    catch (e) { return { ...none, state: "unverified", detail: `the code before the change could not be checked out: ${(e as Error).message.split("\n")[0]}` }; }
    for (const f of tests) {
      mkdirSync(dirname(join(before, f)), { recursive: true });
      writeFileSync(join(before, f), readFileSync(join(root, f), "utf8"));
    }
    for (const l of config.proof.link)
      if (existsSync(join(root, l)) && !existsSync(join(before, l))) {
        mkdirSync(dirname(join(before, l)), { recursive: true });
        symlinkSync(join(root, l), join(before, l), "junction");
      }
    const then = runTests(config.proof.run, before, tests, config.proof.timeoutSeconds);
    if ("error" in then) return { ...none, state: "unverified", detail: `the tests could not be run on the code before the change: ${then.error}` };

    const names = [...new Set([...now.cases.keys(), ...then.cases.keys()])].sort();
    const cases: ProofCase[] = names.map(name => ({ name, before: then.cases.get(name) ?? "absent", now: now.cases.get(name) ?? "absent" }));
    const shown = cases.filter(c => c.before === "fail" && c.now === "pass");
    if (shown.length) return { code, tests, cases: shown, state: "proven", detail: `${shown.length} test case(s) failed before the change and pass now` };
    return { code, tests, cases, state: "missing", detail: "no test case fails on the code before the change and passes now" };
  } finally {
    // the link first, so that removing the folder never reaches into the working tree's dependencies
    for (const l of config.proof.link) rmSync(join(before, l), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

const WHAT = { pass: "passed", fail: "failed", error: "could not run", absent: "was not there" } as const;

/** The proof in words: for the agent, what to do; for a person, what it rests on. */
export function proofReport(p: Proof, forAgent: boolean): string {
  const code = `${p.code.slice(0, 5).join(", ")}${p.code.length > 5 ? ", ..." : ""}`;
  if (p.state === "proven")
    return `Shown by a test: ${p.cases.map(c => c.name).join("; ")} failed before the change and passes now.`;
  if (p.state === "declared")
    return `No test shows the change to ${code}; the agent says it does not change behaviour: ${p.declared}`;
  if (p.state === "unverified")
    return `Whether a test shows the change could not be found out: ${p.detail}`;
  const lines = p.cases.slice(0, 8).map(c => `  ${c.name}: before the change it ${WHAT[c.before]}, now it ${WHAT[c.now]}`);
  return `No test shows the change to ${code}: ${p.detail}.${lines.length ? "\n" + lines.join("\n") : ""}`
    + (forAgent ? `\nWrite a test that fails on the code as it was before your change and passes now: run as it was, it shows\n`
        + `the bug or the missing behaviour; it has to load on that code too, so it fails rather than not running.\n`
        + `If the change does not change behaviour (moving or renaming code), say so instead, and the user is told:\n`
        + `  soz-guard proof --none "<why the behaviour is the same>"` : "");
}
