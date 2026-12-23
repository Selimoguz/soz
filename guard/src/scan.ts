// scan.ts — Finds unfinished work in what changed: the lines a diff adds, and new files whole.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { type Rule, defaultRules, defaultExclude, ignoreReason, matchesAny, scanMultilineBlocks } from "./rules.ts";
import { defaultRunners } from "./runners.ts";

export type Finding = { file: string; line: number; column: number; rule: string; message: string; text: string };

/** A line the change marked "soz-guard: ignore <reason>": left as it is on the agent's word, so the person is
 * told, whatever the agent says at the end. RULE is what it would have been reported as, if anything. */
export type Deferred = { file: string; line: number; rule: string | null; reason: string; text: string };

/** A check the repository's owner requires, run by soz-guard itself (never taken on the agent's word). */
export type Check = {
  name: string; run: string; when?: string[]; timeoutSeconds?: number;
  /** A check whose tests the agent must not see (kept outside the repository): its output never reaches the
   * agent or the repository's .soz-guard/, only a file in the user's home (see verdict.ts). */
  holdout?: boolean;
};

export type Config = {
  rules: Rule[];
  exclude: string[];
  /** Rule ids to switch off. */
  disable: string[];
  /** How many times the Claude Code hook stops the agent before it lets it finish (and says so). */
  maxBlocks: number;
  /** What must pass before work counts as finished. */
  checks: Check[];
  /** The files that define what "finished" means (tests, CI, this config): an agent may add to them,
   * but deleting them or removing assertions needs a person. */
  criteria: string[];
  /** The test runners' config files (jest.config.*, pytest.ini, conftest.py...): any change to one is a
   * criteria change, since it decides which tests run (see runners.ts). */
  runners: string[];
  /** "block" (default): a change to the criteria keeps the work open until a person accepts it;
   * "report": it is only reported. */
  criteriaChanges: "block" | "report";
  /** "fewer" (default): fewer assertions in a criteria file need a person; "any-change": so does any
   * existing assertion that was changed or removed (moving it unchanged, or adding new ones, is fine). */
  assertions: "fewer" | "any-change";
  /** A change to the code shown by a test that fails on the code before it and passes now (proof.ts). */
  proof: ProofConfig;
  /** Debt does not grow: per-file counts a change may not raise (debt.ts). */
  debt: DebtConfig;
  /** What the change may touch, as the agent declared it before its first edit (scope.ts). */
  scope: ScopeConfig;
};

/** MODE: "off" (default), "report" (said, the verdict unchanged) or "require" (a change outside the declared
 * scope, a scope widened or never declared, an unplanned dependency or a changed signature keeps the work open
 * until a person accepts it). */
export type ScopeConfig = { mode: "off" | "report" | "require" };

/** MODE: "off" (default), "report" (said, the verdict unchanged) or "require" (no proof keeps the work open).
 * RUN runs the given test files and writes a JUnit report: soz-guard puts the files in for {files} and the
 * report's path in for {junit}. LINK: folders the code before the change is given from the working tree
 * (dependencies, which git does not keep). */
export type ProofConfig = {
  mode: "off" | "report" | "require"; run: string; link: string[]; timeoutSeconds: number;
  /** Who may excuse a code change from needing a proof via `soz-guard proof --none`:
   * "agent" (default): the agent declares it and the person is told;
   * "human": the agent's declaration still holds the work until a person accepts it with `soz-guard accept`. */
  allowNone?: "agent" | "human";
  /** When true, mutates changed code lines in a temporary copy and checks that proven tests catch the break. */
  mutate?: boolean;
  /** Maximum number of mutants to test per run (default 6). */
  maxMutants?: number;
  /** Total wall-clock budget in seconds for mutation checks (default 60). Exceeding it never counts as passed. */
  mutateBudgetSeconds?: number;
};

/** What debt.ts counts per file. */
export const DEBT_MEASURES = [
  "duplicate", "large-file", "large-function", "deep-nesting", "type-escape",
  "unfinished", "untested", "circular-import", "orphan-module", "unused-dependency",
] as const;
export type Measure = typeof DEBT_MEASURES[number];
/** MODE: "off" (default), "report" (counted and said, the verdict unchanged) or "require" (a count that goes up
 * in a file the change touched keeps the work open until it comes down or a person accepts it). */
export type DebtConfig = {
  mode: "off" | "report" | "require";
  maxFileLines: number; maxFunctionLines: number; maxNesting: number; duplicateLines: number;
  disable: Measure[]; exclude: string[];
};

export const CONFIG_FILE = ".soz-guard.json";

export const defaultCriteria = [
  CONFIG_FILE, "**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*_test.*",
  "**/test_*.py", ".github/workflows/**", ".gitlab-ci.yml", "**/Jenkinsfile",
];

/** The defaults, changed by the repository's .soz-guard.json if there is one. */
export function loadConfig(root: string): Config {
  const path = join(root, CONFIG_FILE);
  return parseConfig(existsSync(path) ? readFileSync(path, "utf8") : null);
}

/** The config as it is at REV (a commit or a tree): the rules a change is judged by come from before it, so
 * a change cannot loosen the rules it is judged by (see verdict.ts). */
export function configAt(root: string, rev: string): { config: Config; text: string } {
  const text = gitShow(root, rev, CONFIG_FILE);
  return { config: parseConfig(text), text: text ?? "" };
}

/** The defaults, changed by TEXT, a .soz-guard.json (null: there is none). */
export function parseConfig(text: string | null): Config {
  const config: Config = { rules: [...defaultRules], exclude: [...defaultExclude], disable: [], maxBlocks: 3,
                           checks: [], criteria: [...defaultCriteria], runners: [...defaultRunners], criteriaChanges: "block", assertions: "fewer",
                           proof: { mode: "off", run: "", link: ["node_modules"], timeoutSeconds: 300, allowNone: "agent", mutate: false, maxMutants: 6, mutateBudgetSeconds: 60 },
                           debt: { mode: "off", maxFileLines: 400, maxFunctionLines: 80, maxNesting: 4, duplicateLines: 8, disable: [], exclude: [] },
                           scope: { mode: "off" } };
  if (text === null) return config;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch (e) { throw new Error(`${CONFIG_FILE} is not valid JSON: ${(e as Error).message}`); }
  const j = parsed as Partial<{
    rules: Rule[]; exclude: string[]; disable: string[]; maxBlocks: number;
    checks: Check[]; criteria: string[]; runners: string[]; criteriaChanges: string; assertions: string;
    proof: Partial<ProofConfig>;
    debt: Partial<DebtConfig>;
    scope: Partial<ScopeConfig>;
  }>;
  if (j.debt !== undefined) {
    const d = j.debt;
    if (!d || typeof d !== "object") throw new Error(`${CONFIG_FILE}: "debt" is an object: ${JSON.stringify(d)}`);
    if (d.mode !== undefined && !["off", "report", "require"].includes(d.mode))
      throw new Error(`${CONFIG_FILE}: "debt.mode" is "off", "report" or "require", not ${JSON.stringify(d.mode)}`);
    for (const k of ["maxFileLines", "maxFunctionLines", "maxNesting", "duplicateLines"] as const)
      if (d[k] !== undefined && !(Number.isInteger(d[k]) && (d[k] as number) > 0))
        throw new Error(`${CONFIG_FILE}: "debt.${k}" is a whole number above 0: ${JSON.stringify(d[k])}`);
    if (d.disable !== undefined && (!Array.isArray(d.disable) || d.disable.some(m => !(DEBT_MEASURES as readonly string[]).includes(m))))
      throw new Error(`${CONFIG_FILE}: "debt.disable" lists measures among ${DEBT_MEASURES.join(", ")}: ${JSON.stringify(d.disable)}`);
    if (d.exclude !== undefined && (!Array.isArray(d.exclude) || d.exclude.some(g => typeof g !== "string")))
      throw new Error(`${CONFIG_FILE}: "debt.exclude" is a list of glob patterns: ${JSON.stringify(d.exclude)}`);
    config.debt = { ...config.debt, ...d } as DebtConfig;
  }
  if (j.scope !== undefined) {
    const sc = j.scope;
    if (!sc || typeof sc !== "object") throw new Error(`${CONFIG_FILE}: "scope" is an object: ${JSON.stringify(sc)}`);
    if (sc.mode !== undefined && !["off", "report", "require"].includes(sc.mode))
      throw new Error(`${CONFIG_FILE}: "scope.mode" is "off", "report" or "require", not ${JSON.stringify(sc.mode)}`);
    const unknown = Object.keys(sc).filter(k => k !== "mode");
    if (unknown.length) throw new Error(`${CONFIG_FILE}: "scope" has only "mode", not ${unknown.join(", ")}`);
    config.scope = { ...config.scope, ...sc } as ScopeConfig;
  }
  if (j.proof !== undefined) {
    const p = j.proof;
    if (!p || typeof p !== "object") throw new Error(`${CONFIG_FILE}: "proof" is an object: ${JSON.stringify(p)}`);
    if (p.mode !== undefined && !["off", "report", "require"].includes(p.mode))
      throw new Error(`${CONFIG_FILE}: "proof.mode" is "off", "report" or "require", not ${JSON.stringify(p.mode)}`);
    if (p.run !== undefined && typeof p.run !== "string") throw new Error(`${CONFIG_FILE}: "proof.run" is a command: ${JSON.stringify(p.run)}`);
    if (p.link !== undefined && (!Array.isArray(p.link) || p.link.some(l => typeof l !== "string")))
      throw new Error(`${CONFIG_FILE}: "proof.link" is a list of folders: ${JSON.stringify(p.link)}`);
    if (p.timeoutSeconds !== undefined && !(typeof p.timeoutSeconds === "number" && p.timeoutSeconds > 0))
      throw new Error(`${CONFIG_FILE}: "proof.timeoutSeconds" is a number of seconds: ${JSON.stringify(p.timeoutSeconds)}`);
    if (p.allowNone !== undefined && p.allowNone !== "agent" && p.allowNone !== "human")
      throw new Error(`${CONFIG_FILE}: "proof.allowNone" is "agent" or "human", not ${JSON.stringify(p.allowNone)}`);
    if (p.mutate !== undefined && typeof p.mutate !== "boolean")
      throw new Error(`${CONFIG_FILE}: "proof.mutate" is true or false: ${JSON.stringify(p.mutate)}`);
    if (p.maxMutants !== undefined && !(Number.isInteger(p.maxMutants) && p.maxMutants > 0))
      throw new Error(`${CONFIG_FILE}: "proof.maxMutants" is a whole number above 0: ${JSON.stringify(p.maxMutants)}`);
    if (p.mutateBudgetSeconds !== undefined && !(typeof p.mutateBudgetSeconds === "number" && p.mutateBudgetSeconds > 0))
      throw new Error(`${CONFIG_FILE}: "proof.mutateBudgetSeconds" is a number of seconds: ${JSON.stringify(p.mutateBudgetSeconds)}`);
    config.proof = { ...config.proof, ...p } as ProofConfig;
    // without {junit} a run gives no report, and an exit code cannot tell a failing test from one that never ran
    if (config.proof.mode !== "off" && !(config.proof.run.includes("{junit}") && config.proof.run.includes("{files}")))
      throw new Error(`${CONFIG_FILE}: "proof.run" runs {files} and writes a JUnit report to {junit}, for example `
        + `"node --test --test-reporter=junit --test-reporter-destination={junit} {files}"`);
  }
  if (j.assertions !== undefined && j.assertions !== "fewer" && j.assertions !== "any-change")
    throw new Error(`${CONFIG_FILE}: "assertions" is "fewer" or "any-change", not ${JSON.stringify(j.assertions)}`);
  if (j.assertions) config.assertions = j.assertions;
  for (const c of j.checks ?? []) {
    if (!c || typeof c.name !== "string" || typeof c.run !== "string" || !c.run.trim())
      throw new Error(`${CONFIG_FILE}: a check needs a name and a command to run: ${JSON.stringify(c)}`);
    if (c.holdout !== undefined && typeof c.holdout !== "boolean")
      throw new Error(`${CONFIG_FILE}: "holdout" is true or false: ${JSON.stringify(c)}`);
    config.checks.push(c);
  }
  config.criteria.push(...(j.criteria ?? []));
  config.runners.push(...(j.runners ?? []));
  if (j.criteriaChanges === "report" || j.criteriaChanges === "block") config.criteriaChanges = j.criteriaChanges;
  for (const r of j.rules ?? []) {
    new RegExp(r.pattern, r.flags);                          // a bad pattern fails here, not silently later
    config.rules = [...config.rules.filter(x => x.id !== r.id), r];
  }
  config.exclude.push(...(j.exclude ?? []));
  config.disable.push(...(j.disable ?? []));
  if (typeof j.maxBlocks === "number") config.maxBlocks = j.maxBlocks;
  return config;
}

// git's own messages are captured (stdio "pipe"), not printed: soz-guard says what went wrong itself.
const git = (root: string, args: string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

const hasHead = (root: string): boolean => {
  try { git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]); return true; } catch { return false; }
};

/** The repository's top folder, or null if ROOT is not in a git repository. Once it is known, the git commands
 * soz-guard runs can read its own objects too (ownObjects). */
export function repoRoot(dir: string): string | null {
  let root: string;
  try { root = git(dir, ["rev-parse", "--show-toplevel"]).trim(); } catch { return null; }
  readOwnObjects(root);
  return root;
}

const PATH_SEP = process.platform === "win32" ? ";" : ":";

/** Where soz-guard writes the git objects of its snapshots of the working tree (session.ts): under its own
 * folder, never in the repository's .git, which an agent's sandbox may not let it write (Codex's does not). */
export const ownObjects = (root: string) => join(root, ".soz-guard", "objects");

/** Lets every git command this process runs read soz-guard's own objects, as alternates of the repository's. */
export function readOwnObjects(root: string) {
  const dir = ownObjects(root);
  if (!existsSync(dir)) return;
  const now = (process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES ?? "").split(PATH_SEP).filter(Boolean);
  if (!now.includes(dir)) process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [...now, dir].join(PATH_SEP);
}

/** The repository's own object folder, as an absolute path. */
export function repoObjects(root: string): string {
  const p = git(root, ["rev-parse", "--git-path", "objects"]).trim();
  return /^([a-zA-Z]:)?[\\/]/.test(p) ? p : join(root, p);
}

export { PATH_SEP };

/** FILE's text at REV (a commit or a tree), or null if it is not there. */
export function gitShow(root: string, rev: string, file: string): string | null {
  try { return git(root, ["show", `${rev}:${file}`]); } catch { return null; }
}

/** Whether FILE is tracked in git's index (committed, or staged to be). */
export function gitTracked(root: string, file: string): boolean {
  try { return git(root, ["ls-files", "--", file]).trim() !== ""; } catch { return false; }
}

/** Whether git ignores FILE (.gitignore and the like). */
export function gitIgnored(root: string, file: string): boolean {
  try { git(root, ["check-ignore", "-q", file]); return true; } catch { return false; }
}

/** soz-guard's own folder (verdicts, caches, acceptances): never a change of the project. */
export const OWN_DIR = ".soz-guard";

/** An exclude pattern that would hide soz-guard's own config is not applied: a change to it is always seen. */
export const excludesConfig = (glob: string) => matchesAny(CONFIG_FILE, [glob]);
const own = (file: string) => file === OWN_DIR || file.startsWith(OWN_DIR + "/");

/** What is compared: BASE against HEAD (a commit), or, without HEAD, against the working tree and its
 * untracked files (what an agent has changed and not committed). */
export type Range = { base: string; head?: string };

/** What a diff says: added lines (new numbering), removed lines (old numbering), each file's status
 * (A added, M modified, D deleted, R renamed), and a fingerprint of all of it (the diff's text and the
 * untracked files' contents) that a verdict is bound to. */
export type Diff = {
  added: Map<string, [number, string][]>;
  removed: Map<string, [number, string][]>;
  status: Map<string, string>;
  /** A renamed file's path before (keyed by its path now): a test moved out of the tests is a test gone. */
  renamed: Map<string, string>;
  fingerprint: string;
};

/** Untracked files larger than this are not read: they are data (caches, databases, archives), not
 * code to scan; the fingerprint takes their size and modification time instead. */
const LARGE = 2 * 1024 * 1024;

/** EXCLUDE (glob patterns) is left out of the diff altogether, in git itself: a project that committed
 * node_modules does not make soz-guard read every package's every line. soz-guard's config file is never
 * left out, whatever EXCLUDE says, so a change to it is always seen. */
export function readDiff(root: string, range: Range = { base: "HEAD" }, exclude: string[] = []): Diff {
  const added = new Map<string, [number, string][]>(), removed = new Map<string, [number, string][]>(), status = new Map<string, string>();
  const renamed = new Map<string, string>();
  const push = (m: Map<string, [number, string][]>, file: string, n: number, text: string) => {
    if (own(file)) return;
    if (!m.has(file)) m.set(file, []);
    m.get(file)!.push([n, text]);
  };
  const hash = createHash("sha256");
  const paths = ["--", ".", ...exclude.filter(g => !excludesConfig(g)).map(g => `:(exclude,glob)${g}`)];
  const whole = (file: string) => {
    if (own(file)) return;
    const path = join(root, file);
    if (!existsSync(path)) return;
    status.set(file, "A");
    const st = statSync(path);
    if (st.size > LARGE) { hash.update(`\nuntracked ${file} size ${st.size} modified ${st.mtimeMs}\n`, "utf8"); return; }
    const text = readFileSync(path, "utf8");
    hash.update(`\nuntracked ${file}\n`, "utf8").update(text, "utf8");
    if (text.includes("\u0000")) return;                     // binary
    text.split(/\r?\n/).forEach((l, i) => push(added, file, i + 1, l));
  };
  const untracked = (extra: string[]) =>
    git(root, ["-c", "core.quotepath=false", "ls-files", ...extra, "--others", "--exclude-standard", ...paths]).split("\n").filter(Boolean);
  if (!range.head && range.base === "HEAD" && !hasHead(root)) {
    for (const f of untracked(["--cached"])) whole(f);
    return { added, removed, status, renamed, fingerprint: hash.digest("hex") };
  }
  const span = range.head ? [range.base, range.head] : [range.base];
  const nameStatus = git(root, ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "--name-status", "-M", ...span, ...paths]);
  for (const line of nameStatus.split("\n")) {
    const parts = line.split("\t");
    if (parts.length >= 2 && !own(parts[parts.length - 1])) {
      status.set(parts[parts.length - 1], parts[0][0]);
      if (parts[0][0] === "R" && parts.length >= 3) renamed.set(parts[2], parts[1]);
    }
  }
  // a line whose only change is its ending (LF and CRLF, as Windows and other machines check files out) has
  // not changed: it is neither added code to scan nor an assertion removed
  const diffText = git(root, ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-U0", "-M", "--ignore-cr-at-eol", ...span, ...paths]);
  // the fingerprint takes the diff as it is, line endings included: the checks run on the files as they are
  const rawText = git(root, ["-c", "core.quotepath=false", "diff", "--no-color", "--no-ext-diff", "-U0", "-M", ...span, ...paths]);
  hash.update(nameStatus, "utf8").update(rawText, "utf8");
  let oldFile: string | null = null, newFile: string | null = null, o = 0, n = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("--- ")) { oldFile = line === "--- /dev/null" ? null : line.slice(6); continue; }
    if (line.startsWith("+++ ")) { newFile = line === "+++ /dev/null" ? null : line.slice(6); continue; }
    if (line.startsWith("diff ") || line.startsWith("index ")) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { o = Number(hunk[1]); n = Number(hunk[2]); continue; }
    if (line.startsWith("+") && newFile) push(added, newFile, n++, line.slice(1).replace(/\r$/, ""));
    else if (line.startsWith("-") && (newFile ?? oldFile)) push(removed, newFile ?? oldFile!, o++, line.slice(1).replace(/\r$/, ""));
  }
  if (!range.head) for (const f of untracked([])) whole(f);
  return { added, removed, status, renamed, fingerprint: hash.digest("hex") };
}

/** Added lines per file: changes against BASE (default HEAD), plus untracked files whole. */
export function changedLines(root: string, base = "HEAD", exclude: string[] = []): Map<string, [number, string][]> {
  return readDiff(root, { base }, exclude).added;
}

export function scanLines(lines: Map<string, [number, string][]>, config: Config): Finding[] {
  return scanMarked(lines, config).findings;
}

/** The scan, and the lines the change marked to stay as they are (with a reason). */
export function scanMarked(lines: Map<string, [number, string][]>, config: Config): { findings: Finding[]; deferred: Deferred[] } {
  const rules = config.rules.filter(r => !config.disable.includes(r.id)).map(r => ({ r, re: new RegExp(r.pattern, r.flags) }));
  const findings: Finding[] = [], deferred: Deferred[] = [];
  for (const [file, ls] of lines) {
    if (matchesAny(file, config.exclude)) continue;
    const ext = file.slice(file.lastIndexOf(".")).toLowerCase();
    const applicable = rules.filter(({ r }) => (!r.extensions || r.extensions.includes(ext)) && !(r.exclude && matchesAny(file, r.exclude)));
    const reportedLines = new Set<number>();
    const deferredByLine = new Map<number, Deferred>();
    for (const [line, text] of ls) {
      const reason = ignoreReason(text);
      const hit = applicable.map(({ r, re }) => ({ r, m: re.exec(text) })).find(x => x.m);
      if (reason) {
        const d: Deferred = { file, line, rule: hit?.r.id ?? null, reason, text: text.trim().slice(0, 160) };
        deferred.push(d);
        deferredByLine.set(line, d);
        continue;
      }
      if (hit) {
        reportedLines.add(line);
        findings.push({ file, line, column: hit.m!.index + 1, rule: hit.r.id, text: text.trim().slice(0, 160),
                        message: hit.r.message + (reason === "" ? `; "soz-guard: ignore" needs its reason after it` : "") });
      }
    }
    const applicableById = new Map(applicable.map(({ r }) => [r.id, r]));
    for (const b of scanMultilineBlocks(ls, ext, applicableById)) {
      if (b.ignoredLine !== undefined) {
        const d = deferredByLine.get(b.ignoredLine);
        if (d && d.rule === null) d.rule = b.rule;
        continue;
      }
      if (reportedLines.has(b.line)) continue;
      reportedLines.add(b.line);
      findings.push({
        file, line: b.line, column: b.column, rule: b.rule, text: b.text,
        message: b.message + (b.missingReason ? `; "soz-guard: ignore" needs its reason after it` : ""),
      });
    }
  }
  return { findings, deferred };
}

/** Everything that changed in the repository at DIR, scanned. */
export function scan(dir: string, base = "HEAD"): { root: string; findings: Finding[]; config: Config } {
  const root = repoRoot(dir);
  if (!root) throw new Error(`${dir} is not in a git repository; soz-guard looks at what changed, so it needs git`);
  const config = loadConfig(root);
  return { root, findings: scanLines(changedLines(root, base, config.exclude), config), config };
}

export function report(findings: Finding[]): string {
  return findings.map(f => `  ${f.file}:${f.line}  [${f.rule}] ${f.text}`).join("\n");
}
