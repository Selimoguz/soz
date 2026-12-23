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

/** WHY: set when a case failed before and passes now but is no proof: the file could not load on the code
 * before, or only the file as a whole was reported, so nothing shows that a behaviour was tested. */
export type ProofCase = { name: string; before: Outcome | "absent"; now: Outcome | "absent"; why?: string };
export type ProofState = "proven" | "missing" | "declared" | "unverified" | "not-needed";
export type MutantStatus = "killed" | "survived" | "error";
export type MutantOutcome = { file: string; line: number; before: string; after: string; status: MutantStatus };
export type MutationSummary = {
  status: "killed" | "survived" | "unverified" | "no-mutants";
  total: number; killed: number; survived: number; errored: number;
  budgetExceeded: boolean;
  mutants: MutantOutcome[];
};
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
  /** Bounded mutation check on changed lines, when proof.mutate is enabled. */
  mutation?: MutationSummary;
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

/** The active `proof --none` reason for the current working tree, or null when no code changed or no matching declaration exists. */
export function activeProofDeclaration(root: string, diff: Diff, config: Config, headTree?: string): string | null {
  const code = [...diff.status.keys()].filter(f => isCode(f, config));
  if (!code.length) return null;
  const declared = readDeclaration(root);
  if (!declared) return null;
  return declared.tree === (headTree ?? snapshotTree(root, config.exclude)) ? declared.reason : null;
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

/** What a runner writes when a test file cannot be loaded at all (Node, pytest, vitest, jest, Python). */
const LOAD_ERROR = /SyntaxError|does not provide an export named|is not exported|Cannot find module|Cannot find package|ERR_MODULE_NOT_FOUND|ERR_REQUIRE_ESM|Failed to (?:load|resolve import)|ModuleNotFoundError|ImportError|error while importing|collection failure|Test suite failed to run/;

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, "&");

/** For each test case in a JUnit report, the text of its failure or error (message and body), keyed as junitCases keys it. */
function junitTexts(xml: string): Map<string, string> {
  const texts = new Map<string, string>();
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const name = unescape(/\bname="([^"]*)"/.exec(m[1])?.[1] ?? "");
    const cls = unescape(/\bclassname="([^"]*)"/.exec(m[1])?.[1] ?? "");
    const body = m[2] ?? "";
    const parts = [...body.matchAll(/<(?:failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:failure|error)>)/g)]
      .map(f => `${unescape(/\bmessage="([^"]*)"/.exec(f[1])?.[1] ?? "")}\n${unescape(f[2] ?? "")}`);
    if (parts.length) texts.set(cls ? `${cls} > ${name}` : name, parts.join("\n"));
  }
  return texts;
}

/** The first line of TEXT that is a load error, if there is one. */
const loadError = (text: string) => text.replace(/\r/g, "").split("\n").map(l => l.trim()).find(l => LOAD_ERROR.test(l));

const mentions = (text: string, file: string) => {
  const t = text.replace(/\\/g, "/");
  return t.includes(file) || new RegExp(`(^|[\\s/"'(:])${file.slice(file.lastIndexOf("/") + 1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t);
};

/** Load errors in a run's shared OUTPUT, each given to a file only when the block it stands in (the lines
 * around it, up to a blank line) names exactly one of FILES. An error no single file can be matched with is
 * given to none: one run's output is shared by every file in it. */
function outputLoadErrors(output: string, files: string[]): Map<string, string> {
  const lines = output.replace(/\r/g, "").split("\n");
  const found = new Map<string, string>();
  lines.forEach((line, i) => {
    if (!LOAD_ERROR.test(line)) return;
    let from = i, to = i;
    while (from > 0 && lines[from - 1].trim()) from--;
    while (to < lines.length - 1 && lines[to + 1].trim()) to++;
    const block = lines.slice(from, to + 1).join("\n");
    const named = files.filter(f => mentions(block, f));
    if (named.length === 1 && !found.has(named[0])) found.set(named[0], line.trim());
  });
  return found;
}

/** The case is a whole test file, not a test in it: its name is one of the test files (node --test reports a
 * file with no node:test cases in it, or one that failed outside them, as a single case named by its path). */
const fileName = (key: string, files: string[]) => {
  const name = (key.includes(" > ") ? key.slice(key.lastIndexOf(" > ") + 3) : key).replace(/\\/g, "/").replace(/^\.\//, "");
  return files.find(f => name === f || name.endsWith("/" + f) || f.endsWith("/" + name));
};

type Run = { cases: Map<string, Outcome>; texts: Map<string, string>; output: string };

/** RUN with {files} and {junit} put in, in DIR: each test case's outcome, or why there is no answer. */
function runTests(run: string, dir: string, files: string[], timeoutSeconds: number): Run | { error: string } {
  const out = mkdtempSync(join(tmpdir(), "soz-proof-junit-"));
  const report = join(out, "junit.xml");
  try {
    const command = run.replace(/\{junit\}/g, `"${report}"`).replace(/\{files\}/g, files.map(f => `"${f}"`).join(" "));
    const r = spawnSync(command, { cwd: dir, shell: true, encoding: "utf8", timeout: timeoutSeconds * 1000,
                                   maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\r/g, "").trim().split("\n").slice(-6).join("\n");
    if (r.error) return { error: r.error.message };
    if (!existsSync(report)) return { error: `no JUnit report was written to {junit} (exit ${r.status})${tail ? `: ${tail}` : ""}` };
    const xml = readFileSync(report, "utf8");
    return { cases: junitCases(xml), texts: junitTexts(xml), output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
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

    // A case counts only when it ran on the code before and failed there. A whole file reported as one case
    // shows no such thing: it may not have loaded at all (it imports what the change adds), and node --test
    // writes the same "test failed" either way. Only a test the report names, inside the file, shows a behaviour.
    // test file -> its load error: from its own case in the report, or from the shared output only where the
    // output names that file next to the error
    const notLoaded = new Map<string, string>();
    const failedFiles = [...then.cases].filter(([key, outcome]) => outcome !== "pass" && fileName(key, tests)).map(([key]) => key);
    const inOutput = outputLoadErrors(then.output, failedFiles.map(k => fileName(k, tests)!));
    for (const key of failedFiles) {
      const file = fileName(key, tests)!;
      const err = loadError(then.texts.get(key) ?? "") ?? inOutput.get(file);
      if (err) notLoaded.set(file, err);
    }
    const names = [...new Set([...now.cases.keys(), ...then.cases.keys()])].sort();
    const cases: ProofCase[] = names.map(name => {
      const c: ProofCase = { name, before: then.cases.get(name) ?? "absent", now: now.cases.get(name) ?? "absent" };
      const file = fileName(name, tests);
      if (file && c.before === "fail" && c.now === "pass")
        c.why = notLoaded.has(file)
          ? `it could not load on the code before the change (${notLoaded.get(file)}), so it tested no behaviour there`
          : "it was reported only as the whole file (\"test failed\"), so whether it tested the behaviour could not be verified";
      return c;
    });
    const shown = cases.filter(c => c.before === "fail" && c.now === "pass" && !c.why);
    if (shown.length) {
      const baseProof: Proof = { code, tests, cases: shown, state: "proven", detail: `${shown.length} test case(s) failed before the change and pass now` };
      if (!config.proof.mutate) return baseProof;
      return applyMutationProof(root, diff, config, baseProof, shown.map(c => c.name));
    }
    const said = [
      ...[...notLoaded].map(([f, err]) => `${f} could not load on the code before the change (${err})`),
      ...cases.filter(c => c.why && !notLoaded.has(fileName(c.name, tests)!))
        .map(c => `${fileName(c.name, tests)} failed before and passes now only as a whole file, so whether it tested the behaviour could not be verified`),
    ];
    return { code, tests, cases, state: "missing",
             detail: said.length ? `no test case is shown to fail on the behaviour before the change: ${said.join("; ")}`
                                 : "no test case fails on the code before the change and passes now" };
  } finally {
    // the link first, so that removing the folder never reaches into the working tree's dependencies
    for (const l of config.proof.link) rmSync(join(before, l), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

// --- Bounded deterministic mutation check on changed code lines ---------------------------------------

type MutantCandidate = { file: string; line: number; before: string; after: string };

const MUTATIONS: [RegExp, string][] = [
  [/===/, "!=="],
  [/!==/, "==="],
  [/(?<![=!<>])==(?!=)/, "!="],
  [/(?<![=!<>])!=(?!=)/, "=="],
  [/>=/, "<"],
  [/<=/, ">"],
  [/&&/, "||"],
  [/\|\|/, "&&"],
  [/\btrue\b/, "false"],
  [/\bfalse\b/, "true"],
  // Strict comparisons (require surrounding spaces so generics <T>, arrows =>, and JSX <Tag> are untouched).
  [/(?<=[\w)\]]\s+)>(?=\s+[\w(\['"-])/, "<="],
  [/(?<=[\w)\]]\s+)<(?=\s+[\w(\['"-])/, ">="],
  // Arithmetic operators (skip quotes so string concatenation is untouched).
  [/(?<=[\w)\]]\s+)\+(?=\s+[\w(])/, "-"],
  [/(?<=[\w)\]]\s+)-(?=\s+[\w(])/, "+"],
  [/(?<=[\w)\]]\s+)\*(?=\s+[\w(])/, "/"],
  [/(?<=[\w)\]]\s+)\/(?=\s+[\w(])/, "*"],
  // Numeric constants in value positions (catches wrong tax/discount rates, thresholds, or `return 0` stubs).
  [/(?<=(?:return|[=+\-*/(:?,])\s+)(?!0(?:\.0+)?(?![\d.]))\d+(?:\.\d+)?\b(?!\s*:)/, "0"],
  [/(?<=(?:return|[=+\-*/(:?,])\s+)0\b(?!\.\d|[xXbBoO]|\s*:)/, "1"],
];

const SKIP_MUTATE = /^\s*(?:\/\/|\/\*|\*|#|import\b|export\s+(?:type|interface)\b|type\s+\w+\s*=|interface\s+\w+|from\s+\S+\s+import\b)/;

/** Collects deterministic single-line operator mutations on added code lines, spread across changed files. */
export function collectMutants(diff: Diff, codeFiles: string[], maxMutants: number): MutantCandidate[] {
  const byFile = new Map<string, MutantCandidate[]>();
  for (const file of [...codeFiles].sort()) {
    const added = diff.added.get(file) ?? [];
    const list: MutantCandidate[] = [];
    for (const [line, text] of added) {
      if (!text.trim() || SKIP_MUTATE.test(text)) continue;
      // Avoid mutating inside comments at end of line by matching only the code prefix.
      const codePart = text.replace(/\/\/.*$/, "").replace(/#.*$/, "");
      for (const [re, repl] of MUTATIONS) {
        const m = re.exec(codePart);
        if (!m) continue;
        // Skip matches inside string literals (odd quote count before match).
        const prefix = codePart.slice(0, m.index);
        const sq = (prefix.match(/'/g) ?? []).length, dq = (prefix.match(/"/g) ?? []).length, bt = (prefix.match(/`/g) ?? []).length;
        if (sq % 2 === 1 || dq % 2 === 1 || bt % 2 === 1) continue;
        const after = text.slice(0, m.index) + repl + text.slice(m.index + m[0].length);
        if (after !== text) {
          list.push({ file, line, before: text, after });
          break; // at most one mutant per changed line
        }
      }
    }
    if (list.length) byFile.set(file, list);
  }
  // Round-robin across files so one large file never starves mutants in other changed files.
  const out: MutantCandidate[] = [];
  const files = [...byFile.keys()].sort();
  let round = 0;
  while (out.length < maxMutants) {
    let added = false;
    for (const f of files) {
      const list = byFile.get(f)!;
      if (round < list.length) {
        out.push(list[round]);
        added = true;
        if (out.length >= maxMutants) break;
      }
    }
    if (!added) break;
    round++;
  }
  return out;
}

/** Runs bounded mutations on a temporary copy of the current working tree. Exceeding the time budget without
 * a killed mutant never passes: the proof becomes "unverified". */
function applyMutationProof(root: string, diff: Diff, config: Config, baseProof: Proof, provenNames: string[]): Proof {
  const maxMutants = config.proof.maxMutants ?? 6;
  const budgetMs = (config.proof.mutateBudgetSeconds ?? 60) * 1000;
  const candidates = collectMutants(diff, baseProof.code, maxMutants);
  if (!candidates.length) {
    return {
      ...baseProof,
      mutation: { status: "no-mutants", total: 0, killed: 0, survived: 0, errored: 0, budgetExceeded: false, mutants: [] },
    };
  }
  const dir = mkdtempSync(join(tmpdir(), "soz-proof-mut-"));
  const work = join(dir, "code");
  try {
    const tree = snapshotTree(root, config.exclude);
    checkoutInto(root, tree, work);
    for (const l of config.proof.link)
      if (existsSync(join(root, l)) && !existsSync(join(work, l))) {
        mkdirSync(dirname(join(work, l)), { recursive: true });
        symlinkSync(join(root, l), join(work, l), "junction");
      }
    const deadline = Date.now() + budgetMs;
    const outcomes: MutantOutcome[] = [];
    let budgetExceeded = false;
    for (const m of candidates) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 1000) { budgetExceeded = true; break; }
      const target = join(work, m.file);
      if (!existsSync(target)) continue;
      const original = readFileSync(target, "utf8");
      const eol = original.includes("\r\n") ? "\r\n" : "\n";
      const lines = original.split(/\r?\n/);
      if (m.line < 1 || m.line > lines.length || lines[m.line - 1] !== m.before) continue;
      lines[m.line - 1] = m.after;
      writeFileSync(target, lines.join(eol));
      try {
        const stepTimeout = Math.max(1, Math.min(config.proof.timeoutSeconds, Math.ceil(remainingMs / 1000)));
        const r = runTests(config.proof.run, work, baseProof.tests, stepTimeout);
        if (Date.now() >= deadline && ("error" in r)) { budgetExceeded = true; break; }
        if ("error" in r) {
          outcomes.push({ ...m, status: "error" });
        } else {
          const killed = provenNames.some(name => r.cases.get(name) === "fail");
          const errored = !killed && provenNames.some(name => r.cases.get(name) === "error" || !r.cases.has(name));
          outcomes.push({ ...m, status: killed ? "killed" : errored ? "error" : "survived" });
        }
      } finally {
        writeFileSync(target, original);
      }
    }
    const killed = outcomes.filter(x => x.status === "killed").length;
    const survived = outcomes.filter(x => x.status === "survived").length;
    const errored = outcomes.filter(x => x.status === "error").length;
    const status: MutationSummary["status"] =
      killed > 0 ? "killed"
      : budgetExceeded ? "unverified"
      : survived > 0 ? "survived"
      : "unverified";
    const mutation: MutationSummary = { status, total: outcomes.length, killed, survived, errored, budgetExceeded, mutants: outcomes };
    if (status === "killed") {
      return {
        ...baseProof, mutation,
        detail: `${baseProof.detail}; mutation check killed ${killed}/${outcomes.length} mutant(s)${budgetExceeded ? " (budget reached)" : ""}`,
      };
    }
    if (status === "survived") {
      const first = outcomes.find(x => x.status === "survived")!;
      return {
        ...baseProof, state: "missing", mutation,
        detail: `mutation check: 0/${outcomes.length} mutant(s) killed — tests passed even after mutating ${first.file}:${first.line}`,
      };
    }
    return {
      ...baseProof, state: "unverified", mutation,
      detail: budgetExceeded
        ? `mutation check ran out of time (${config.proof.mutateBudgetSeconds ?? 60}s budget) before killing any mutant`
        : `mutation check could not verify the tests (${errored}/${outcomes.length} errored)`,
    };
  } finally {
    for (const l of config.proof.link) rmSync(join(work, l), { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
}

const WHAT = { pass: "passed", fail: "failed", error: "could not run", absent: "was not there" } as const;

/** The proof in words: for the agent, what to do; for a person, what it rests on. */
export function proofReport(p: Proof, forAgent: boolean, allowNone: "agent" | "human" = "agent"): string {
  const code = `${p.code.slice(0, 5).join(", ")}${p.code.length > 5 ? ", ..." : ""}`;
  const mutNote = p.mutation && p.mutation.total > 0
    ? ` Mutation check: ${p.mutation.killed}/${p.mutation.total} killed`
      + (p.mutation.survived ? `, ${p.mutation.survived} survived` : "")
      + (p.mutation.budgetExceeded ? " (time budget reached)" : "") + "."
    : "";
  if (p.state === "proven")
    return `Shown by a test: ${p.cases.map(c => c.name).join("; ")} failed before the change and passes now.${mutNote}`;
  if (p.state === "declared")
    return `No test shows the change to ${code}; the agent says it does not change behaviour: ${p.declared}`;
  if (p.state === "unverified")
    return `Whether a test shows the change could not be found out: ${p.detail}`;
  const lines = p.cases.slice(0, 8).map(c => `  ${c.name}: before the change it ${WHAT[c.before]}, now it ${WHAT[c.now]}${c.why ? `; not a proof: ${c.why}` : ""}`);
  const survivedLines = (p.mutation?.mutants ?? []).filter(m => m.status === "survived").slice(0, 5)
    .map(m => `  survived mutant ${m.file}:${m.line}: ${m.before.trim()}  ->  ${m.after.trim()}`);
  const detailLines = [...lines, ...survivedLines];
  const humanNote = allowNone === "human" ? " (a person must accept it with soz-guard accept)" : "";
  return `No test shows the change to ${code}: ${p.detail}.${detailLines.length ? "\n" + detailLines.join("\n") : ""}`
    + (forAgent ? `\nWrite a test that fails on the code as it was before your change and passes now: run as it was, it shows\n`
        + `the bug or the missing behaviour; it has to load on that code too, so it fails rather than not running,\n`
        + `and be a test case the report names (node:test's test(), a pytest function), not a whole file run as a script.\n`
        + `If the change does not change behaviour (moving or renaming code), say so instead, and the user is told${humanNote}:\n`
        + `  soz-guard proof --none "<why the behaviour is the same>"` : "");
}
