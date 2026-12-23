// verdict.ts — Is the work finished? Not on the agent's word: soz-guard decides from what changed, the
// repository's own rules and the checks its owner requires, which soz-guard runs itself.
//
//   verified     no unfinished work, the criteria untouched (or accepted by a person), and every check
//                that applies ran on exactly this change and passed
//   unchecked    the same, but no check applies (none configured, or none for what changed)
//   unverified   a check could not give an answer: it timed out or could not be started
//   open         unfinished work, a failed check, or criteria changed without a person's acceptance
//
// The same change (its diff and untracked files), the same config and the same check results give the
// same verdict. Each verdict is written to .soz-guard/last.json with what it was based on: the change's
// fingerprint, the config's, and every check's command, exit code and last lines of output.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { type Check, type Config, type Finding, type Deferred, type Range, CONFIG_FILE, OWN_DIR, configAt, parseConfig, readDiff, repoRoot, scanMarked,
         gitShow, gitIgnored, gitTracked } from "./scan.ts";
import { type CriteriaChange, criteriaChanges } from "./criteria.ts";
import { runnerChanges } from "./runners.ts";
import { type GuardState, guardState, guardChanges } from "./guard.ts";
import { matchesAny } from "./rules.ts";
import { type Proof, proveChange, proofReport, activeProofDeclaration } from "./proof.ts";
import { type DebtGrowth, debtGrowth, debtReport } from "./debt.ts";
import { type Scope, scopeOf, scopeReport, commitTime } from "./scope.ts";

export type CheckResult = {
  name: string; run: string; status: "passed" | "failed" | "timeout" | "error";
  exitCode: number | null; seconds: number; tail: string; reused?: boolean;
  /** A holdout check: TAIL is withheld, and the full output is in this file outside the repository. */
  holdout?: string;
};
export type State = "verified" | "unchecked" | "unverified" | "open";
export type Verdict = {
  state: State; change: string; config: string; at: string; range: Range;
  findings: Finding[]; criteria: CriteriaChange[]; criteriaAccepted: string | null; checks: CheckResult[];
  /** Lines the change marked "soz-guard: ignore <reason>": left as they are on the agent's word, told to the
   * person (see deferredReport). They do not keep the work open. */
  deferred: Deferred[];
  /** With several sessions in one folder: files changed since the baseline that this session did not touch,
   * left to the sessions that did (they are not judged here, but the checks run on them too). */
  foreign?: string[];
  /** Whether a test shows the change ("proof" in .soz-guard.json): failed before it, passes now (proof.ts). */
  proof?: Proof;
  /** Debt counts that went up in the files the change touched ("debt" in .soz-guard.json; debt.ts). */
  debt?: DebtGrowth[];
  /** What changed against the scope the agent declared ("scope" in .soz-guard.json; scope.ts). */
  scope?: Scope;
  /** Why the scope (and, in the hook, the debt) could not be checked: no record of where the session began. */
  unstarted?: string;
  /** The agent session this verdict is about, when it is one's. */
  session?: string;
};

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const TAIL_LINES = 30;

/** The checks that apply to what changed: those without "when", and those whose paths changed. */
export function applicableChecks(checks: Check[], changedFiles: string[]): Check[] {
  if (!changedFiles.length) return [];
  return checks.filter(c => !c.when || c.when.length === 0 || changedFiles.some(f => matchesAny(f, c.when!)));
}

/** Where soz-guard keeps what must stay outside the repository: SOZ_GUARD_HOME, else ~/.soz-guard. */
export const guardHome = () => process.env.SOZ_GUARD_HOME || join(homedir(), ".soz-guard");

/** The file outside the repository where a holdout check's full output goes, for the person. */
export const holdoutResultFile = (root: string, check: string) =>
  join(guardHome(), "holdout-results", `${basename(root)}-${sha256(root).slice(0, 8)}`, `${check.replace(/[^\w-]/g, "_")}.txt`);

const WITHHELD = "(output withheld: this is a holdout check)";

/** Runs a check. A holdout check's output is written outside the repository and left out of the result,
 * which goes to the agent, .soz-guard/last.json and the cache: an agent shown what a hidden test expected
 * could write code to fit it, which is what holding the test out is meant to prevent. */
export function runCheck(root: string, c: Check): CheckResult {
  const r = runCheckOpen(root, c);
  if (!c.holdout) return r;
  const file = holdoutResultFile(root, c.name);
  try {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${new Date().toISOString()}  ${c.name}: ${r.status}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ""}\n$ ${c.run}\n\n${r.tail}\n`);
  } catch { /* the verdict does not depend on the person's copy */ }
  return { ...r, tail: WITHHELD, holdout: file };
}

function runCheckOpen(root: string, c: Check): CheckResult {
  const started = Date.now();
  const timeout = (c.timeoutSeconds ?? 600) * 1000;
  let command = c.run;
  if (command.includes("{package}")) {
    const pkg = process.env.SOZ_GUARD_PACKAGE;
    if (!pkg) return { name: c.name, run: c.run, status: "error", exitCode: null, seconds: 0, tail: "the check uses {package}, but SOZ_GUARD_PACKAGE is not set" };
    command = command.replace(/"\{package\}"|\{package\}/g, () => `"${pkg}"`);
  }
  if (command.includes("{url}")) {
    const url = process.env.SOZ_GUARD_URL;
    if (!url) return { name: c.name, run: c.run, status: "error", exitCode: null, seconds: 0, tail: "the check uses {url}, but SOZ_GUARD_URL is not set" };
    command = command.replace(/"\{url\}"|\{url\}/g, () => `"${url}"`);
  }
  if (command.includes("{evidence}") && process.env.SOZ_GUARD_EVIDENCE_DIR) {
    const ev = process.env.SOZ_GUARD_EVIDENCE_DIR;
    command = command.replace(/"\{evidence\}"|\{evidence\}/g, () => `"${ev}"`);
  }
  const r = spawnSync(command, { cwd: root, encoding: "utf8", shell: true, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\r/g, "").split("\n");
  // a holdout check's output goes only to the person's file, which can hold more of it
  const tail = output.slice(-(c.holdout ? 400 : TAIL_LINES)).join("\n").trim();
  if (r.error && r.error.code === "ETIMEDOUT" || (r.status === null && r.signal))
    return { name: c.name, run: c.run, status: "timeout", exitCode: null, seconds, tail };
  if (r.error) return { name: c.name, run: c.run, status: "error", exitCode: null, seconds, tail: r.error.message };
  // 127: the shell could not find the command; it never ran
  if (r.status === 127) return { name: c.name, run: c.run, status: "error", exitCode: 127, seconds, tail };
  return { name: c.name, run: c.run, status: r.status === 0 ? "passed" : "failed", exitCode: r.status, seconds, tail };
}

type Accepted = { criteria: string; reason: string; at: string; session?: string | null };

/** The fingerprint of a set of criteria changes, which a person's acceptance is bound to. */
export const criteriaFingerprint = (changes: CriteriaChange[]) => sha256(JSON.stringify(changes.map(c => [c.file, c.kind, c.evidence])));

/** A person's acceptances, newest last: each is bound to exactly one set of criteria changes (and a session's
 * scope findings carry the session in their evidence, so one session's acceptance never covers another's). */
export function readAccepted(root: string): Accepted[] {
  const p = join(root, OWN_DIR, "accepted.json");
  try {
    if (!existsSync(p)) return [];
    const j = JSON.parse(readFileSync(p, "utf8")) as Accepted | { acceptances: Accepted[] };
    return "acceptances" in j ? j.acceptances : [j];         // the one-acceptance file of earlier versions
  } catch { return []; }
}

/** Adds an acceptance, keeping the last ones (several sessions may each wait for one). */
export function addAccepted(root: string, a: Accepted) {
  writeOwn(root, "accepted.json", { acceptances: [...readAccepted(root), a].slice(-50) });
}

export const ACCEPTED = `${OWN_DIR}/accepted.json`;

/** A person accepts on their own machine, and .soz-guard/ stays out of git. An acceptance that is in git, or
 * in the commit being judged, came with the change: an agent can write one and commit it (git add -f), so it
 * accepts nothing, and is itself a change to what counts as finished. Its text, or null if there is none. */
function committedAcceptance(root: string, range: Range): string | null {
  const atHead = range.head ? gitShow(root, range.head, ACCEPTED) : null;
  if (atHead !== null) return atHead;
  if (!gitTracked(root, ACCEPTED)) return null;
  return gitShow(root, "HEAD", ACCEPTED) ?? (existsSync(join(root, ACCEPTED)) ? readFileSync(join(root, ACCEPTED), "utf8") : "");
}

export function writeOwn(root: string, file: string, data: unknown) {
  mkdirSync(join(root, OWN_DIR), { recursive: true });
  writeFileSync(join(root, OWN_DIR, file), JSON.stringify(data, null, 2) + "\n");
}

export type EvaluateOptions = {
  range?: Range;
  /** Run the checks (the hook does once the static part is clean; CI may leave tests to itself). */
  checks?: boolean;
  /** Reuse results of checks already run on exactly this change (the hook's cache). */
  reuse?: boolean;
  /** Write the verdict to .soz-guard/last.json and append it to the log. */
  record?: boolean;
  /** The hooks and instructions as they were at the session's start (see guard.ts); without it, as they
   * are at the range's base in git. */
  guardBase?: GuardState;
  /** Judge only these files (the ones this session touched); the rest of the change is another session's. */
  only?: Set<string>;
  /** How a criteria change counts, instead of the config's "criteriaChanges": ci --criteria, for a team that
   * reviews such changes in the pull request. With "report" the checks still run. */
  criteriaChanges?: "block" | "report";
  /** When the change began (the session's start), for which scope declarations are this change's; without it,
   * when the range's base was committed. */
  since?: string | null;
  /** Judge the declared scope (scope.ts). CI, replay and pre-commit leave it out: declarations live in the
   * local log and belong to an agent's session. */
  scope?: boolean;
  /** There is no record of where the session began ("hook": the hook ran without one; "check": no session began
   * here since the base). What changed cannot be told apart from what was already changed, so nothing is
   * charged to the agent as past the scope (nor, in the hook, as debt): one finding says it could not be checked. */
  unstarted?: "hook" | "check";
  /** For the log: which session, and what asked for the verdict. */
  session?: string;
  source?: string;
};

// --- The log: every verdict and acceptance, appended, each line chained to the one before ---------------

const LOG = "log.jsonl";
const ZERO = "0".repeat(64);

/** The version of this soz-guard, from its own package.json (src/ and dist/ sit beside it), so that every log
 * entry says which soz-guard wrote it; "unknown" only if that file cannot be read. */
export const GUARD_VERSION: string = (() => {
  try { return (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version?: string }).version ?? "unknown"; }
  catch { return "unknown"; }
})();
let build: string | undefined;
/** Which build of this version wrote an entry, since a development build and a release can share a version:
 * "git:<commit>", with "-dirty" when soz-guard's files had uncommitted changes. A built package reads it from the
 * build.json that npm run build writes beside it; run from the TypeScript sources, it asks git; otherwise (a
 * package built without it, such as 0.7.1) it is "unknown". Never git where the package is installed: that is
 * the user's repository, not soz-guard's. */
export function guardBuild(): string {
  if (build !== undefined) return build;
  const self = fileURLToPath(import.meta.url);
  const here = dirname(self);
  const file = join(here, "build.json");
  const id = (commit: string | null | undefined, dirty: unknown) => commit ? `git:${commit.slice(0, 12)}${dirty ? "-dirty" : ""}` : "unknown";
  if (existsSync(file)) {
    try { const b = JSON.parse(readFileSync(file, "utf8")) as { commit?: string | null; dirty?: boolean }; return build = id(b.commit, b.dirty); }
    catch { return build = "unknown"; }
  }
  if (!self.endsWith(".ts")) return build = "unknown";
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: here, encoding: "utf8" });
  if (head.status !== 0) return build = "unknown";
  const dirty = spawnSync("git", ["status", "--porcelain", "--", ".."], { cwd: here, encoding: "utf8" }).stdout.trim() !== "";
  return build = id(head.stdout.trim(), dirty);
}
/** The shape of a log entry. 1: entries without it, written by soz-guard 0.7.1 and earlier; their version is unknown.
 * 2: every entry has guardVersion and guardBuild; a verdict has its base and head resolved, and each check's command. */
export const LOG_SCHEMA = 2;

/** Appends ENTRY to .soz-guard/log.jsonl with its sequence number and the SHA-256 of the line before,
 * so that a line removed or edited afterwards breaks the chain (soz-guard log --verify). */
export function appendLog(root: string, entry: Record<string, unknown>) {
  mkdirSync(join(root, OWN_DIR), { recursive: true });
  const path = join(root, OWN_DIR, LOG);
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(l => l.trim()) : [];
  const prevLine = lines[lines.length - 1];
  let seq = 1;
  try { if (prevLine) seq = (JSON.parse(prevLine) as { seq: number }).seq + 1; } catch { seq = lines.length + 1; }
  appendFileSync(path, JSON.stringify({ seq, prev: prevLine ? sha256(prevLine) : ZERO, at: new Date().toISOString(),
                                       schemaVersion: LOG_SCHEMA, guardVersion: GUARD_VERSION, guardBuild: guardBuild(), ...entry }) + "\n", "utf8");
}

/** Checks the log's chain: { ok, lines } or the first line where it breaks. */
export function verifyLog(root: string): { ok: boolean; lines: number; brokenAt?: number; why?: string } {
  const path = join(root, OWN_DIR, LOG);
  if (!existsSync(path)) return { ok: true, lines: 0 };
  const lines = readFileSync(path, "utf8").split("\n").filter(l => l.trim());
  let prev = ZERO;
  for (let i = 0; i < lines.length; i++) {
    let e: { seq?: number; prev?: string };
    try { e = JSON.parse(lines[i]); } catch { return { ok: false, lines: lines.length, brokenAt: i + 1, why: "not JSON" }; }
    if (e.seq !== i + 1) return { ok: false, lines: lines.length, brokenAt: i + 1, why: `sequence ${e.seq}, expected ${i + 1} (a line was removed or added)` };
    if (e.prev !== prev) return { ok: false, lines: lines.length, brokenAt: i + 1, why: "the line before was changed or removed" };
    prev = sha256(lines[i]);
  }
  return { ok: true, lines: lines.length };
}

export function evaluate(dir: string, o: EvaluateOptions = {}): { root: string; config: Config; verdict: Verdict } {
  const root = repoRoot(dir);
  if (!root) throw new Error(`${dir} is not in a git repository; soz-guard looks at what changed, so it needs git`);
  const range = o.range ?? { base: "HEAD" };
  // The rules come from before the change: a change that loosens them (criteriaChanges "report", maxBlocks 0,
  // a rule switched off, a check removed) is itself a criteria change, and is judged by the rules it would
  // replace. Once a person accepts it, the new rules apply.
  const before = configAt(root, range.base);
  const currentText = range.head ? (gitShow(root, range.head, CONFIG_FILE) ?? "")
    : existsSync(join(root, CONFIG_FILE)) ? readFileSync(join(root, CONFIG_FILE), "utf8") : "";
  const diff = readDiff(root, range, before.config.exclude);
  let foreign: string[] | undefined;
  if (o.only) {
    const only = o.only;
    foreign = [...diff.status.keys()].filter(f => !only.has(f)).sort();
    for (const m of [diff.added, diff.removed, diff.status, diff.renamed] as Map<string, unknown>[])
      for (const f of [...m.keys()]) if (!only.has(f)) m.delete(f);
  }
  const change = sha256(diff.fingerprint);
  // the hooks and soz-guard's instructions: against the session's start if known, else against the base in
  // git (where a file git ignores, such as settings.local.json, cannot be compared and is left out)
  const worktree = (f: string) => existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : null;
  const atRev = (rev: string) => (f: string) => gitShow(root, rev, f);
  const guard = o.guardBase
    ? guardChanges(o.guardBase, guardState(worktree), root)
    : guardChanges(guardState(atRev(range.base)), guardState(range.head ? atRev(range.head) : worktree), root)
        .filter(c => range.head || !gitIgnored(root, c.file));
  const after = range.head ? atRev(range.head) : worktree;
  const criteria = [...criteriaChanges(diff, before.config), ...runnerChanges(diff, before.config, atRev(range.base), after), ...guard];
  // Debt that went up in what changed (debt.ts), by the rules from before the change. With "require" it is the
  // person's to accept, like a change to the tests: the agent brings it down, or stops and hands it over.
  const unstartedDebt = o.unstarted === "hook" && before.config.debt.mode !== "off";
  const debt = before.config.debt.mode !== "off" && !unstartedDebt ? debtGrowth(root, range, diff, before.config) : undefined;
  if (debt && before.config.debt.mode === "require")
    for (const g of debt) criteria.push({ file: g.file, kind: "debt", evidence: sha256(JSON.stringify([g.file, g.measure, g.before, g.now, g.detail])),
                                          detail: `${g.measure} ${g.before} -> ${g.now}${g.detail ? ` (${g.detail})` : ""}` });
  // The declared scope (scope.ts): with "require", what goes past it is the person's to accept, never the agent's.
  // The range is the session's (from where it began) in the hook, and in check and accept run for a session: the
  // declarations are that session's own, and so is a person's acceptance of what goes past them.
  const unstartedScope = !!o.unstarted && o.scope !== false && before.config.scope.mode !== "off";
  const scope = o.scope !== false && !unstartedScope
    ? scopeOf(root, range, o.since !== undefined ? o.since : commitTime(root, range.base), diff, before.config, o.session ?? null) ?? undefined
    : undefined;
  if (scope && before.config.scope.mode === "require")
    for (const f of scope.findings) criteria.push({ file: f.file, kind: "scope", evidence: sha256(JSON.stringify([o.session ?? null, f.kind, f.file, f.detail])), detail: `${f.kind}: ${f.detail}` });
  // No record of the session's start: one finding, not findings that would charge what was there before to the agent.
  const unstarted = (unstartedScope || unstartedDebt) && diff.status.size > 0
    ? `the session's start was not recorded, so the ${[unstartedScope ? "scope" : "", unstartedDebt ? "debt" : ""].filter(Boolean).join(" and ")} of the changes could not be checked; nothing here is charged to the agent`
    : undefined;
  if (unstarted && ((unstartedScope && before.config.scope.mode === "require") || (unstartedDebt && before.config.debt.mode === "require")))
    criteria.push({ file: "-", kind: "session", evidence: sha256(JSON.stringify([o.session ?? null, unstarted, diff.fingerprint])), detail: unstarted });
  const committed = committedAcceptance(root, range);
  if (committed !== null)
    criteria.push({ file: ACCEPTED, kind: "guard", evidence: sha256(`${ACCEPTED}\n${committed}`),
                    detail: "an acceptance is in git: a person accepts on their own machine, and an acceptance never travels with the change (git rm --cached it)" });
  // When proof.allowNone is "human", an agent's `proof --none` declaration does not close the work on its own:
  // a person accepts that declaration with `soz-guard accept "<why>"`, bound to exactly this change.
  if (!range.head && before.config.proof.mode === "require" && before.config.proof.allowNone === "human") {
    const declaredReason = activeProofDeclaration(root, diff, before.config);
    if (declaredReason !== null)
      criteria.push({ file: "-", kind: "proof", evidence: sha256(JSON.stringify(["proof-none", change, declaredReason])),
                      detail: `agent declared no behaviour change (proof --none), which a person has to accept: ${declaredReason}` });
  }
  const fingerprint = criteriaFingerprint(criteria);
  const accepted = committed === null ? readAccepted(root).find(a => a.criteria === fingerprint) ?? null : null;
  const criteriaAccepted = criteria.length > 0 && accepted !== null ? accepted.reason : null;
  const criteriaOpen = criteria.length > 0 && (o.criteriaChanges ?? before.config.criteriaChanges) === "block" && !criteriaAccepted;
  // a changed config, accepted by a person: from now on it is the rules
  // (a proposed config is read all the same, so that a mistake in it is said at once, not after accepting)
  const proposed = currentText !== before.text ? parseConfig(currentText || null) : before.config;
  const config = criteriaAccepted !== null ? proposed : before.config;
  const configText = config === before.config ? before.text : currentText;
  const configHash = sha256(configText);
  const { findings, deferred } = scanMarked(diff.added, config);

  // Checks run only when nothing static is open: unfinished work has to be finished first anyway.
  let checks: CheckResult[] = [];
  const todo = applicableChecks(config.checks, [...diff.status.keys()]);
  if (o.checks !== false && !findings.length && !criteriaOpen && todo.length) {
    const cachePath = join(root, OWN_DIR, "checks.json");
    let cache: { change: string; config: string; results: CheckResult[] } | null = null;
    try { if (o.reuse !== false && existsSync(cachePath)) cache = JSON.parse(readFileSync(cachePath, "utf8")); } catch { cache = null; }
    checks = todo.map(c => {
      // a holdout check always runs again: its tests live outside the repository and can change unseen
      const hit = !c.holdout && cache && cache.change === change && cache.config === configHash
        ? cache.results.find(r => r.name === c.name && r.run === c.run && (r.status === "passed" || r.status === "failed")) : undefined;
      return hit ? { ...hit, reused: true } : runCheck(root, c);
    });
    writeOwn(root, "checks.json", { change, config: configHash, results: checks.map(({ reused, ...r }) => r) });
  }

  // The proof runs tests twice, so only once everything else holds, and once per change: what it found for
  // exactly this change, these rules and this base is kept (a declaration is read again, it is cheap).
  let proof: Proof | undefined;
  if (config.proof.mode !== "off" && o.checks !== false && !findings.length && !criteriaOpen && !checks.some(c => c.status !== "passed")) {
    const cachePath = join(root, OWN_DIR, "proof.json");
    let cached: { change: string; config: string; base: string; proof: Proof } | null = null;
    try { if (o.reuse !== false && existsSync(cachePath)) cached = JSON.parse(readFileSync(cachePath, "utf8")); } catch { cached = null; }
    const hit = cached && cached.change === change && cached.config === configHash && cached.base === range.base
      && (cached.proof.state === "proven" || cached.proof.state === "not-needed") ? cached.proof : undefined;
    proof = hit ?? proveChange(root, range.base, diff, config, range.head);
    if (!hit && (proof.state === "proven" || proof.state === "not-needed")) writeOwn(root, "proof.json", { change, config: configHash, base: range.base, proof });
  }
  const unproven = config.proof.mode === "require" && proof !== undefined;

  const state: State =
    findings.length || criteriaOpen || checks.some(c => c.status === "failed") || (unproven && proof!.state === "missing") ? "open"
    : checks.some(c => c.status === "timeout" || c.status === "error") || (unproven && proof!.state === "unverified") ? "unverified"
    : todo.length && o.checks !== false ? "verified"
    : "unchecked";

  const verdict: Verdict = { state, change, config: configHash, at: new Date().toISOString(), range, findings, criteria, criteriaAccepted, checks, deferred,
                            ...(foreign ? { foreign } : {}), ...(proof ? { proof } : {}), ...(debt ? { debt } : {}), ...(scope ? { scope } : {}),
                            ...(unstarted ? { unstarted } : {}), ...(o.session ? { session: o.session } : {}) };
  if (o.record !== false) {
    writeOwn(root, "last.json", verdict);
    const base = resolved(root, range.base);
    appendLog(root, {
      event: "verdict", source: o.source ?? "check", session: o.session ?? null, state, change, config: configHash,
      // what was judged, so the same change can be judged again: the base and head as objects, not names
      // ("HEAD" moves); without a head, the working tree as it was, which only its HEAD commit can point to
      base, ...(base !== range.base ? { baseRef: range.base } : {}),
      head: range.head ? resolved(root, range.head) : null, ...(range.head ? {} : { worktreeOf: resolved(root, "HEAD") }),
      findings: findings.map(f => `${f.file}:${f.line} ${f.rule}`),
      criteria: criteria.map(c => `${c.file} ${c.kind}`), criteriaAccepted,
      deferred: deferred.map(d => `${d.file}:${d.line} ${d.reason.slice(0, 100)}`), ...(foreign ? { foreign: foreign.length } : {}),
      checks: checks.map(c => ({ name: c.name, run: c.run, status: c.status, exitCode: c.exitCode, seconds: c.seconds, reused: !!c.reused })),
      ...(proof ? { proof: { state: proof.state, cases: proof.cases.filter(c => c.before === "fail" && c.now === "pass").map(c => c.name),
                             ...(proof.declared ? { declared: proof.declared.slice(0, 200) } : {}) } } : {}),
      ...(debt ? { debt: debt.map(g => `${g.file} ${g.measure} ${g.before}->${g.now}`) } : {}),
      ...(scope ? { scope: scope.findings.map(f => `${f.kind} ${f.file}`) } : {}),
      ...(unstarted ? { unstarted: true } : {}),
    });
  }
  return { root, config, verdict };
}

/** REV as the object it names now; REV itself when git cannot resolve it (an empty repository's HEAD). */
function resolved(root: string, rev: string): string {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${rev}^{object}`], { cwd: root, encoding: "utf8" });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : rev;
}

/** What the agent left as it is, on its own word, for the person: never only in the agent's final message. */
export function deferredReport(v: Pick<Verdict, "deferred">): string {
  if (!v.deferred?.length) return "";
  return `Left as it is, on the agent's word (soz-guard: ignore), ${v.deferred.length} line(s):\n`
    + v.deferred.map(d => `  ${d.file}:${d.line}${d.rule ? `  [${d.rule}]` : ""}  ${d.reason}`).join("\n");
}

/** The verdict in words, for the agent (in the hook) or a person (in a terminal or CI log). */
export function verdictReport(v: Verdict, forAgent: boolean): string {
  const parts: string[] = [];
  if (v.findings.length)
    parts.push(`Unfinished work in what changed:\n${v.findings.map(f => `  ${f.file}:${f.line}  [${f.rule}] ${f.text}`).join("\n")}`
      + (forAgent ? `\nFinish these. If one really has to stay unfinished, keep it, add "soz-guard: ignore <why>" to that line,\nand tell the user what is left and why. Do not hide it.` : ""));
  const rules = v.criteria.filter(c => c.kind !== "debt" && c.kind !== "scope" && c.kind !== "session");
  if (rules.length)
    parts.push(`${v.criteriaAccepted ? "Changes to what counts as finished (accepted by a person: " + v.criteriaAccepted + ")" : "Changes to what counts as finished, which a person has to accept"}:\n`
      + rules.map(c => `  ${c.file}  [${c.kind}] ${c.detail}`).join("\n")
      + (forAgent && !v.criteriaAccepted ? `\nDo not weaken the tests, the CI or soz-guard's rules to get your work accepted. Undo this change, or, if it is\nright (a test that no longer applies), stop and ask the user: they accept it with  soz-guard accept "<why>"  in a terminal.` : ""));
  // scope: as debt is, a hold with "require" (unless accepted), else only said
  if (v.scope && (v.scope.findings.length || v.scope.uses.length)) {
    const held = v.criteria.some(c => c.kind === "scope");
    const holds = held && !v.criteriaAccepted;
    if (forAgent ? holds : true)
      parts.push(`${!v.scope.findings.length ? "Within the declared scope" : holds ? "Past the declared scope, which a person has to accept"
          : held ? `Past the declared scope (accepted by a person: ${v.criteriaAccepted})` : "Past the declared scope (reported, not held)"}:\n`
        + scopeReport(v.scope, forAgent, holds));
  }
  // no record of the session's start: one finding, held with "require" (unless accepted), else only said
  if (v.unstarted) {
    const held = v.criteria.some(c => c.kind === "session");
    const holds = held && !v.criteriaAccepted;
    parts.push(`${holds ? "Not checked, which a person has to accept" : held ? `Not checked (accepted by a person: ${v.criteriaAccepted})` : "Not checked (reported, not held)"}:\n`
      + `  ${v.unstarted}.\n`
      + (forAgent ? "  This is not yours to fix: stop and tell the user that the session's start was not recorded.\n"
        : "  To have the next session checked: make sure soz-guard's hooks run (soz-guard doctor; in Codex, trust the folder and\n"
          + "  approve them in /hooks), then open a new session: its start is recorded before the first edit.\n")
      + (holds && !forAgent ? '  A person accepts it with  soz-guard accept "<why>"  if the changes are as they should be.' : "").trimEnd());
  }
  // debt: as a hold ("require", unless accepted) or, with "report" or once accepted, only said
  if (v.debt?.length) {
    const holds = v.criteria.some(c => c.kind === "debt") && !v.criteriaAccepted;
    if (forAgent ? holds : true)
      parts.push(`${holds ? "Debt went up in what changed, which a person has to accept" : v.criteriaAccepted && v.criteria.some(c => c.kind === "debt")
          ? `Debt went up in what changed (accepted by a person: ${v.criteriaAccepted})` : "Debt went up in what changed (reported, not held)"}:\n`
        + debtReport(v.debt, forAgent && holds));
  }
  for (const c of v.checks.filter(c => c.status !== "passed" && c.holdout))
    parts.push(forAgent
      ? `Hidden check "${c.name}" ${c.status === "failed" ? "failed" : c.status === "timeout" ? "did not finish in time" : "could not run"}. Its tests and output are kept from you on purpose:\n`
        + `the owner holds them out so the work is judged against the requirement, not against what a test expects.\n`
        + `Do not look for them. Re-read the requirement and check your work against it, edge cases included; if it is\n`
        + `unclear, stop and ask the user. The user can see the details.`
      : `Holdout check "${c.name}" ${c.status === "failed" ? `failed (exit ${c.exitCode})` : c.status === "timeout" ? "did not finish in time" : "could not run"}; its output is kept out of the repository, in:\n    ${c.holdout}`);
  for (const c of v.checks.filter(c => c.status !== "passed" && !c.holdout))
    parts.push(`Check "${c.name}" (${c.run}) ${c.status === "failed" ? `failed (exit ${c.exitCode})` : c.status === "timeout" ? "did not finish in time" : "could not run"}${c.reused ? ", on this same change before" : ""}:\n`
      + c.tail.split("\n").map(l => "    " + l).join("\n")
      + (forAgent && c.status === "failed" ? "\nMake it pass by fixing the code, not the check." : ""));
  if (v.foreign?.length && v.checks.some(c => c.status !== "passed"))
    parts.push(`Other sessions in this folder have changed ${v.foreign.length} file(s) you did not touch (${v.foreign.slice(0, 5).join(", ")}${v.foreign.length > 5 ? ", ..." : ""}).\n`
      + `The checks ran on the whole folder, their work included.`
      + (forAgent ? ` If the failure is in their files, do not edit them: say so in your final message\nand stop; fix only what is yours.` : ""));
  if (v.proof && v.proof.state !== "not-needed" && (!forAgent || v.proof.state === "missing" || v.proof.state === "unverified"))
    parts.push(proofReport(v.proof, forAgent));
  if (!forAgent && v.deferred?.length) parts.push(deferredReport(v));
  const passed = v.checks.filter(c => c.status === "passed");
  if (passed.length) parts.push(`Passed: ${passed.map(c => `${c.name} (${c.seconds}s${c.reused ? ", same change as before" : ""})`).join(", ")}`);
  const head = { verified: "Verified: the checks ran on this change and passed.", unchecked: "Nothing open; no check applies to this change.",
                 unverified: v.checks.some(c => c.status === "timeout" || c.status === "error") ? "Not verified: a check could not give an answer."
                   : "Not verified: whether a test shows the change could not be found out.", open: "Not finished." }[v.state];
  return `${head}\n${parts.join("\n\n")}`.trim();
}
