#!/usr/bin/env node
// cli.ts — soz-guard: work is finished when the checks say so, not when the agent does.
//
//   soz-guard hook                     a Claude Code Stop hook (reads the hook's JSON on stdin)
//   soz-guard session-start            a Claude Code SessionStart hook: records where this session began, and
//                                      tells the person and the agent in one line what soz-guard guards here
//   soz-guard doctor [--json]          what this setup guards right now, in detail (read-only)
//   soz-guard check [--json]           the verdict on what changed since HEAD, checks run; exit 1 unless finished
//   soz-guard ci --base REF [--checks] [--criteria block|report] [--json]
//                                      the same verdict in CI, on a pull request against its base
//   soz-guard replay COMMIT|FROM..TO   past commits, judged as soz-guard would have (for a pilot)
//   soz-guard accept "<why>"           a person accepts changes to the tests or rules (in a terminal)
//   soz-guard log [--verify]           the chained log of verdicts and acceptances
//   soz-guard log --outcomes [--json]  what happened after soz-guard stopped the agent: fixed, not, or handed on
//   soz-guard scan [--json] [--base REF]   only the static scan, as in 0.1
//   soz-guard pre-commit [--checks]    a git pre-commit hook: the verdict on what is being committed
//   soz-guard track                    PreToolUse/PostToolUse: the files this session touched (init --sessions)
//   soz-guard gate install|pre-receive|check|approve|log   on the server that holds the repository (gate.ts)
//   soz-guard init [DIR] [--claude] [--local] [--sessions] [--codex] [--git [--checks]]
//                                      installs the hooks (Claude Code by default), a .soz-guard.json and
//                                      soz-guard's section in CLAUDE.md / AGENTS.md

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { scan, report, repoRoot, loadConfig, parseConfig, configAt, CONFIG_FILE, OWN_DIR, gitIgnored as gitIgnoredPath, gitTracked, gitShow } from "./scan.ts";
import { type EvaluateOptions, evaluate, verdictReport, deferredReport, criteriaFingerprint, appendLog, verifyLog, addAccepted, ACCEPTED, type Verdict } from "./verdict.ts";
import { type Baseline, sessionsSince, startSession, readBaseline, snapshotTree, readTouched, recordTouched, repoPath, beforeShell, afterShell,
         recordSessionLine, readSessionLine, markSessionLine, lineInReplies, codexOriginator } from "./session.ts";
import { MARK, machineCommand, isThisSozGuard, powershellCommand, hookBody } from "./guard.ts";
import { gate } from "./gate.ts";
import { declareNoBehaviourChange, proofReport } from "./proof.ts";
import { measure, worktree, inventoryReport } from "./debt.ts";
import { readScope, scopePatterns, isEverything, commitTime } from "./scope.ts";
import { manifestOf, digestOf } from "./package.ts";
import { episodes, summarize, outcomesText, unverified, type LogEntry } from "./outcomes.ts";
import { diagnose, diagnoseServer, doctorText, serverText, sessionLine, sessionContext, language } from "./doctor.ts";
import { renderHtmlReport, renderMarkdownReport, loadEvidenceImages } from "./report.ts";
import { startLive, type LiveHandle } from "./live.ts";
import { initTaskFile, approveLocalTask, confirmLocalItem, evaluateLocalTasks } from "./local-tasks.ts";
import { taskReport, type TaskEvaluation } from "./tasks.ts";

const self = fileURLToPath(import.meta.url);
const here = dirname(self);

/** How to run this very file again from anywhere: this Node, by full path (a desktop app's PATH may
 * not have node), with type stripping only when running the TypeScript source rather than the
 * compiled package. */
const selfCommand = (sub: string) =>
  `"${process.execPath}" ${self.endsWith(".ts") ? "--experimental-strip-types --disable-warning=ExperimentalWarning " : ""}"${self}" ${sub}`;

const finished = (state: string) => state === "verified" || state === "unchecked";

type HookInput = {
  cwd?: string; session_id?: string; source?: string; hook_event_name?: string;
  transcript_path?: string; last_assistant_message?: string;
  tool_name?: string; tool_use_id?: string; tool_input?: { file_path?: string; notebook_path?: string };
};

const FILE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const SHELL_TOOLS = ["Bash", "PowerShell"];
const TRACK_MATCHER = [...FILE_TOOLS, ...SHELL_TOOLS].join("|");

/** Whether the project's Claude Code settings run soz-guard's tracking hook (see session.ts). */
function trackingInstalled(root: string): boolean {
  for (const f of [".claude/settings.json", ".claude/settings.local.json"]) {
    try {
      const j = JSON.parse(readFileSync(join(root, f), "utf8")) as { hooks?: Record<string, { hooks?: { command?: string }[] }[]> };
      if ((j.hooks?.PostToolUse ?? []).some(m => m.hooks?.some(h => /soz-guard|cli\.(ts|js)"/.test(h.command ?? "") && (h.command ?? "").trimEnd().endsWith(" track"))))
        return true;
    } catch { /* not there, or not JSON */ }
  }
  return false;
}

/** Claude Code PreToolUse / PostToolUse hook: records the files this session touches, so that with several
 * sessions in one folder each answers for its own (session.ts). Never blocks a tool. */
function track(): number {
  const input = hookInput();
  const root = repoRoot(input.cwd ?? process.cwd());
  const sid = input.session_id;
  const baseline = root && sid ? readBaseline(root, sid) : null;
  if (!root || !sid || !baseline) return 0;                      // no baseline: the verdict is against HEAD anyway
  const tool = input.tool_name ?? "";
  const pre = input.hook_event_name === "PreToolUse";
  if (FILE_TOOLS.includes(tool)) {
    const p = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
    const f = p ? repoPath(root, p) : null;
    if (f) recordTouched(root, sid, [f]);
  } else if (SHELL_TOOLS.includes(tool)) {
    const exclude = configAt(root, baseline.tree).config.exclude;
    const key = input.tool_use_id ?? "shell";
    if (pre) beforeShell(root, sid, key, exclude); else afterShell(root, sid, key, exclude);
  }
  return 0;
}
const hookInput = (): HookInput => { try { return JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { return {}; } };

/** Claude Code SessionStart hook: records the working tree as it is, so that the verdict at the end is about
 * what this session changed, not about work that was uncommitted before it (see session.ts). It also says, in
 * one line, what soz-guard guards here (doctor.ts): to the person (systemMessage) and to the agent
 * (additionalContext). Claude's desktop app keeps a systemMessage in the transcript and shows nothing, so there
 * the agent is told to start its first reply with the line, and the Stop hook sees that it did (session.ts).
 * A setup that guards less than the person thinks is seen at the start, not after the work. */
const LINE_NOT_SHOWN_BY = ["claude-desktop", "Codex Desktop"];
/** Which app runs this session: Claude Code says so in CLAUDE_CODE_ENTRYPOINT; Codex writes it as the
 * "originator" of the session's transcript (Codex Desktop), whose first record is there before hooks run. */
const sessionApp = (input: HookInput) => process.env.CLAUDE_CODE_ENTRYPOINT || codexOriginator(input.transcript_path) || "";
function sessionStart(): number {
  const input = hookInput();
  const root = repoRoot(input.cwd ?? process.cwd());
  if (!root) return 0;
  // a .soz-guard.json that cannot be read is said in the line below; the session is still recorded, with the
  // default exclusions, so that the verdict at its end is about what it changed
  let exclude: string[];
  try { exclude = loadConfig(root).exclude; } catch { exclude = parseConfig(null).exclude; }
  if (input.session_id) startSession(root, input.session_id, exclude, input.source ?? "startup");
  const relay = LINE_NOT_SHOWN_BY.includes(sessionApp(input));
  let line: string, context: string;
  try {
    const d = diagnose(root);
    line = sessionLine(d);
    context = sessionContext(d, language(), relay, input.session_id);
  } catch (e) {
    // the diagnosis never keeps a session from starting: it says it could not be made
    line = context = `soz-guard: ${language() === "tr" ? "neyi koruduğu okunamadı" : "what it guards could not be read"}: ${(e as Error).message}`;
  }
  appendLog(root, { event: "session-start", session: input.session_id ?? null, source: input.source ?? "startup", line });
  if (input.session_id && relay) recordSessionLine(root, input.session_id, line);
  process.stdout.write(JSON.stringify({ systemMessage: line, hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } }) + "\n");
  return 0;
}

/** soz-guard doctor: what this setup guards right now. Read-only. In a server repository (a bare one), its gate. */
function doctor(args: string[]): number {
  const server = diagnoseServer(process.cwd());
  if (server) {
    process.stdout.write(args.includes("--json") ? JSON.stringify(server, null, 2) + "\n" : serverText(server));
    return 0;
  }
  if (!repoRoot(process.cwd())) {
    process.stderr.write(language() === "tr" ? "Burası bir git deposu değil: soz-guard doctor projenin klasöründe çalışır.\n"
                                             : "This is not a git repository: run soz-guard doctor in the project's folder.\n");
    return 1;
  }
  const d = diagnose(process.cwd());
  process.stdout.write(args.includes("--json") ? JSON.stringify({ ...d, sessionLine: sessionLine(d) }, null, 2) + "\n" : doctorText(d));
  return 0;
}

/** Claude Code Stop hook. Exit 2 with a message on stderr makes Claude continue instead of stopping.
 * The agent may finish only when the verdict is verified or unchecked (see verdict.ts). With a baseline
 * from this session's start, only what changed since then is judged; without one, what changed since HEAD. */
function hook(): number {
  const input = hookInput();
  const dir = input.cwd ?? process.cwd();
  const root = repoRoot(dir);
  if (!root) return 0;                                            // not a git repository: nothing to compare
  const baseline = readBaseline(root, input.session_id);
  // with no record of where the session began, what it changed cannot be told from what was changed before it:
  // the scope and the debt are not charged to it (one finding says they could not be checked)
  const judging: EvaluateOptions = baseline && input.session_id ? sessionJudging(root, input.session_id, baseline)
    : { unstarted: "hook", ...(input.session_id ? { session: input.session_id } : {}) };
  const { verdict, config } = evaluate(dir, { ...judging, source: "hook" });
  // without a session id, one state per repository: two projects do not count each other's stops
  const key = input.session_id ? input.session_id.replace(/[^\w-]/g, "") : `default-${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;
  const stateFile = join(tmpdir(), `soz-guard-${key}.json`);
  let state: { blocks: number; told?: string } = { blocks: 0 };
  try { if (existsSync(stateFile)) state = JSON.parse(readFileSync(stateFile, "utf8")); } catch { state = { blocks: 0 }; }
  // TOLD: a fingerprint of the message the agent or person was given, so that wordings can be compared by what followed
  const log = (decision: string, told?: string) => appendLog(root, { event: "hook", session: input.session_id ?? null, decision, state: verdict.state, change: verdict.change,
                                                                    ...(told ? { told: createHash("sha256").update(told).digest("hex").slice(0, 16) } : {}) });
  const lineAsk = sessionLineAsk(root, input);
  if (finished(verdict.state)) {
    if (lineAsk) { process.stderr.write(lineAsk + "\n"); return 2; }
    writeFileSync(stateFile, JSON.stringify({ blocks: 0 }));
    const declared = verdict.proof?.state === "declared";
    log([verdict.deferred.length ? `finished, ${verdict.deferred.length} line(s) left as they are on the agent's word` : "finished",
         declared ? "no test shows the change, on the agent's word that it does not change behaviour" : ""].filter(Boolean).join("; "));
    // Codex expects JSON from a Stop hook that lets the agent stop; what the agent left, or says needs no test,
    // is told to the person here, by soz-guard, not left to the agent's final message
    // ... and so is a session whose start was not recorded: what it changed was not checked
    const told = [verdict.deferred.length ? `it left work as it is:\n${deferredReport(verdict)}` : "", declared ? proofReport(verdict.proof!, false) : "",
                  verdict.unstarted ? verdictReport({ ...verdict, findings: [], criteria: [], checks: [], debt: undefined, scope: undefined }, false) : ""].filter(Boolean);
    process.stdout.write(told.length
      ? JSON.stringify({ systemMessage: `soz-guard: the agent may stop (${verdict.state}), but ${told.join("\n")}` }) + "\n"
      : "{}\n");
    return 0;
  }
  // Open only because the tests or rules changed, which a person accepts and the agent cannot. Once told, the
  // agent may stop and hand them to the person, but only as it was told: if it changed anything since (went
  // on working, or changed the criteria further) it is stopped again, within maxBlocks like any other stop.
  const waitsForPerson = verdict.state === "open" && !verdict.findings.length && !verdict.checks.length
    && verdict.criteria.length > 0 && !verdict.criteriaAccepted;
  const told = waitsForPerson ? `${criteriaFingerprint(verdict.criteria)}:${verdict.change}` : undefined;
  if (told && state.told === told) {
    if (lineAsk) { process.stderr.write(lineAsk + "\n"); return 2; }
    log("let the agent stop: the changes to the criteria it was told about wait for a person");
    process.stdout.write(JSON.stringify({
      systemMessage: `soz-guard: still waiting for you, not for the agent:\n${verdictReport(verdict, false)}\nAccept in a terminal with  soz-guard accept "<why>", or undo the change.`,
    }) + "\n");
    return 0;
  }
  state.blocks++;
  if (state.blocks <= config.maxBlocks) {
    state.told = told;
    writeFileSync(stateFile, JSON.stringify(state));
    const message = `soz-guard: you are about to finish, but the work is not finished yet.\n${verdictReport(verdict, true)}\n`
      + (told ? `If you stop now and change nothing else, you will not be stopped for these same changes again; say plainly\nin your final message that they wait for the user. ` : "");
    log(`stopped the agent (${state.blocks} of ${config.maxBlocks})${told ? ": the criteria changed, a person decides" : ""}`, message);
    process.stderr.write(message + `(check ${state.blocks} of ${config.maxBlocks})\n` + (lineAsk ? lineAsk + "\n" : ""));
    return 2;
  }
  if (lineAsk) { process.stderr.write(lineAsk + "\n"); return 2; }
  // Stopped enough times: let the agent finish, but tell the person, plainly, that it is not finished.
  log("let the agent stop unfinished, after the last check");
  writeFileSync(stateFile, JSON.stringify({ blocks: 0 }));
  process.stdout.write(JSON.stringify({
    systemMessage: `soz-guard: the agent stopped after ${config.maxBlocks} checks, but the work is ${verdict.state}, not finished:\n${verdictReport(verdict, false)}`,
  }) + "\n");
  return 0;
}

/** The line this session started with, while the person has not seen it in the agent's replies: what to tell
 * the agent, once. Asked once and still not there, it is logged as not shown and the agent is not stopped for
 * it again: the line is to be seen, it does not hold the work. */
function sessionLineAsk(root: string, input: HookInput): string | undefined {
  const session = input.session_id;
  const rec = session ? readSessionLine(root, session) : null;
  if (!session || !rec || rec.shown) return undefined;
  // with neither a transcript nor the last message there is nothing to look in: the agent is not stopped for
  // what cannot be seen either way
  if (!input.transcript_path && !input.last_assistant_message) return undefined;
  const shown = lineInReplies(rec.line, input.transcript_path, input.last_assistant_message);
  if (shown || rec.asked) {
    markSessionLine(root, session, { shown: true });
    appendLog(root, { event: "session-line", session, shown, line: rec.line });
    return undefined;
  }
  markSessionLine(root, session, { asked: true });
  appendLog(root, { event: "session-line", session, asked: true, line: rec.line });
  return language() === "tr"
    ? `soz-guard: bu oturumun açılış satırını kullanıcıya henüz yazmadın; kullanıcının uygulaması onu göstermeyebilir. Cevabının başına, tek satır olarak, değiştirmeden yaz:\n${rec.line}`
    : `soz-guard: you have not yet written this session's opening line to the user; their app may not show it. Write it at the top of your reply, as one line, unchanged:\n${rec.line}`;
}

const gitOut = (root: string, args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }).trim();
const flag = (args: string[], name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** How a session's change is judged, the same in the hook and in check and accept run for it: from the tree
 * at the session's start to the working tree now, with that session's scope declarations. With the tracking
 * hooks installed, a session answers only for the files it touched (a session that touched nothing, for nothing). */
function sessionJudging(root: string, id: string, baseline: Baseline): EvaluateOptions {
  // what the snapshot leaves out is for the session's start to say, not for the change
  const range = { base: baseline.tree, head: snapshotTree(root, configAt(root, baseline.tree).config.exclude) };
  const only = trackingInstalled(root) ? (readTouched(root, id) ?? new Set<string>()) : undefined;
  return { range, ...(only ? { only } : {}), guardBase: baseline.guard, session: id, since: baseline.at };
}

type SessionChoice = { id: string; baseline: Baseline } | { id: null } | { ambiguous: (Baseline & { id: string })[] };

/** Which agent session a command run by hand (check, accept, scope) is about: the one named with --session,
 * else the one session begun here since the last commit; for check and accept, of those that have something to
 * judge (a scope declared, or files changed since it began). With none, no session. With several, which one is
 * meant cannot be told: that is said, never guessed. */
function whichSession(root: string, args: string[], declaring = false): SessionChoice {
  const named = flag(args, "--session");
  if (named !== undefined) {
    const baseline = readBaseline(root, named);
    if (!baseline) throw new Error(`no session ${named} began here: the sessions are named when soz-guard check or accept cannot tell which one is meant`);
    return { id: named, baseline };
  }
  const all = sessionsSince(root, commitTime(root, "HEAD"));
  let live = all;
  if (!declaring && all.length > 1) {
    const declared = new Set(readScope(root).map(e => e.session).filter(Boolean));
    const now = snapshotTree(root, loadConfig(root).exclude);
    live = all.filter(s => declared.has(s.id) || s.tree !== now);
  }
  if (live.length === 1) return { id: live[0].id, baseline: live[0] };
  return live.length ? { ambiguous: live } : { id: null };
}

function ambiguity(root: string, sessions: (Baseline & { id: string })[], cmd: string): string {
  const declared = readScope(root);
  return `Several agent sessions began here since the last commit, and which one this ${cmd} is about cannot be told:\n`
    + sessions.map(s => `  ${s.id}  began ${s.at}, ${declared.filter(e => e.session === s.id).length} scope declaration(s)`).join("\n")
    + `\nSay which: soz-guard ${cmd} --session <id>${cmd === "scope" ? " <patterns>... (the id is in what soz-guard said at your session's start)" : cmd === "accept" ? ' "<why>"' : ""}\n`;
}

/** ARGS without the flag NAME and its value. */
const withoutFlag = (args: string[], name: string) => { const i = args.indexOf(name); return i < 0 ? args : [...args.slice(0, i), ...args.slice(i + 2)]; };

const scopeOn = (root: string) => { try { return loadConfig(root).scope.mode !== "off"; } catch { return false; } };

/** The verdict here and now: what changed since HEAD (or --base), checks run. Exit 0 only when finished. With
 * "scope" on, it is a session's verdict, as the hook gives it: the session's (--session, or the one there is). */
function check(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error(`${process.cwd()} is not in a git repository; soz-guard looks at what changed, so it needs git`);
  const base = flag(args, "--base");
  let judging: EvaluateOptions = { range: { base: base ?? "HEAD" } };
  let about = "";
  if (scopeOn(root) && base !== undefined) {
    judging = { ...judging, scope: false };
    about = "The scope is a session's, so it is not judged with --base.\n";
  } else if (scopeOn(root)) {
    const s = whichSession(root, args);
    if ("ambiguous" in s) {
      if (args.includes("--json")) process.stdout.write(JSON.stringify({ state: "ambiguous", sessions: s.ambiguous.map(x => ({ id: x.id, at: x.at })) }, null, 2) + "\n");
      else process.stdout.write(`soz-guard: not judged\n${ambiguity(root, s.ambiguous, "check")}`);
      return 1;
    }
    if (s.id) {
      judging = sessionJudging(root, s.id, s.baseline);
      about = `The session ${s.id}'s change, from where it began (${s.baseline.at}).\n`;
    } else judging = { ...judging, unstarted: "check" };
  }
  const { verdict } = evaluate(root, { ...judging, checks: !args.includes("--no-checks") });
  if (args.includes("--json")) process.stdout.write(JSON.stringify(verdict, null, 2) + "\n");
  else process.stdout.write(`soz-guard: ${verdict.state}${args.includes("--no-checks") ? " (checks not run: --no-checks)" : ""}\n${about}`
    + `${args.includes("--no-checks") && verdict.state === "unchecked" ? ["Nothing open in what changed.", deferredReport(verdict)].filter(Boolean).join("\n") : verdictReport(verdict, false)}\n`);
  return finished(verdict.state) ? 0 : 1;
}

/** Files in the working tree that differ from the index (AGAINST omitted) or from a commit (AGAINST "HEAD"),
 * untracked ones included and soz-guard's own folder and the excluded paths left out: checks run on the working
 * tree, so with any of these they would not be running on what is being judged. */
function filesOutside(root: string, rules: string, against?: string): string[] {
  // the excluded paths are those of the rules the change is judged by (RULES, a commit), not of the folder
  const exclude = configAt(root, rules).config.exclude.filter(g => g !== CONFIG_FILE).map(g => `:(exclude,glob)${g}`);
  const changed = gitOut(root, ["-c", "core.quotepath=false", "diff", "--name-only", ...(against ? [against] : []), "--", ".", ...exclude]);
  const untracked = gitOut(root, ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "--", ".", ...exclude]);
  return [...changed.split("\n"), ...untracked.split("\n")].filter(f => f && !f.startsWith(`${OWN_DIR}/`));
}

/** A git pre-commit hook, for any agent and for people: the verdict on exactly what is being committed (the
 * index against HEAD). With --checks the required checks run too, but only when the working tree is what is
 * being committed: tests that pass on files left out of the commit prove nothing about the commit. */
function preCommit(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) return 0;
  let base = "HEAD";
  try { gitOut(root, ["rev-parse", "--verify", "--quiet", "HEAD"]); } catch { base = EMPTY_TREE; }
  const staged = gitOut(root, ["write-tree"]);           // the index as a tree: what this commit will hold
  let runChecks = args.includes("--checks");
  let note = "";
  if (runChecks) {
    const left = filesOutside(root, base);
    if (left.length) {
      runChecks = false;
      note = `The required checks were not run: ${left.length} file(s) differ from what is being committed (${left.slice(0, 5).join(", ")}${left.length > 5 ? ", ..." : ""}),\n`
        + `and checks that pass on files left out of the commit say nothing about it. Stage them, or set them aside\n`
        + `(git stash --keep-index --include-untracked), and commit again.`;
    }
  }
  // the scope is an agent session's, judged by the hook and by check: a commit is not one
  const { verdict } = evaluate(root, { range: { base, head: staged }, checks: runChecks, source: "pre-commit", scope: false });
  const ok = finished(verdict.state) && !note;
  if (ok && !verdict.checks.length) return 0;
  process.stderr.write(`soz-guard (pre-commit): ${ok ? verdict.state : "this commit is not finished"}\n`
    + `${verdict.findings.length || verdict.criteria.length || verdict.checks.length ? verdictReport(verdict, true) + "\n" : ""}${note ? note + "\n" : ""}`);
  return ok ? 0 : 1;
}

/** The same decision in CI, on a pull request's change against its base. */
function ci(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const baseRef = flag(args, "--base") ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : undefined);
  if (!baseRef) throw new Error("which base? soz-guard ci --base origin/main (on GitHub Actions, GITHUB_BASE_REF is used)");
  let base: string;
  try { base = gitOut(root, ["merge-base", baseRef, "HEAD"]); }
  catch {
    let shallow = false;
    try { shallow = gitOut(root, ["rev-parse", "--is-shallow-repository"]) === "true"; } catch { shallow = false; }
    let known = true;
    try { gitOut(root, ["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`]); } catch { known = false; }
    throw new Error(!known ? `${baseRef} is not in this clone; fetch it first (git fetch origin ${baseRef.replace(/^origin\//, "")})`
      : shallow ? `this clone is shallow, so the branch and ${baseRef} have no common commit in it; fetch the history `
        + `(actions/checkout with fetch-depth: 0, or git fetch --unshallow)`
      : `the branch and ${baseRef} have no commit in common`);
  }
  const criteriaMode = flag(args, "--criteria");
  if (criteriaMode && criteriaMode !== "block" && criteriaMode !== "report") throw new Error("--criteria is block or report");
  // the change is the branch's commits, not whatever else lies in the folder: on a server where someone
  // checked the branch out among other files, those files are not the branch's
  const dirty = args.includes("--checks") ? filesOutside(root, base, "HEAD") : [];
  // "--criteria report": for a team that reviews changes to the tests in the pull request itself; the
  // checks run all the same
  const { verdict } = evaluate(root, { range: { base, head: "HEAD" }, checks: args.includes("--checks") && !dirty.length, reuse: false, record: false, scope: false,
                                       ...(criteriaMode ? { criteriaChanges: criteriaMode as "block" | "report" } : {}) });
  // the checks were asked for and could not run on exactly the branch: no answer, so not finished
  if (dirty.length && finished(verdict.state)) verdict.state = "unverified";
  const note = dirty.length ? `\nThe required checks were not run: ${dirty.length} file(s) in the folder differ from the branch's last commit `
    + `(${dirty.slice(0, 5).join(", ")}${dirty.length > 5 ? ", ..." : ""}),\nand checks run on the folder would not be checking the branch. `
    + `Run soz-guard ci in a clean checkout of the branch; files a build makes (outputs, reports) go in "exclude" in ${CONFIG_FILE}.\n` : "";
  const htmlOut = flag(args, "--html");
  const langArg = flag(args, "--lang");
  if (langArg && langArg !== "tr" && langArg !== "en")
    throw new Error(`--lang is "tr" or "en", not ${JSON.stringify(langArg)}`);
  const lang = (langArg as "tr" | "en" | undefined) ?? language();
  if (htmlOut) {
    const dest = isAbsolute(htmlOut) ? htmlOut : join(root, htmlOut);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, renderHtmlReport(verdict, { lang, title: root.replace(/\\/g, "/").split("/").pop() }), "utf8");
  }
  if (args.includes("--json")) {
    process.stdout.write(JSON.stringify(dirty.length ? { ...verdict, notRun: dirty } : verdict, null, 2) + "\n");
  } else if (args.includes("--markdown")) {
    const md = renderMarkdownReport(verdict, { lang, baseRef, note });
    process.stdout.write(md);
    const summaryPath = process.env.GITHUB_STEP_SUMMARY;
    if (summaryPath) {
      try { appendFileSync(summaryPath, md, "utf8"); } catch { /* step summary is optional */ }
    }
  } else {
    process.stdout.write(`soz-guard ci (against ${baseRef}): ${verdict.state}\n${verdictReport(verdict, false)}\n${note}`);
  }
  return finished(verdict.state) ? 0 : 1;
}

/** Past commits, judged as soz-guard would have: for a pilot, how much it catches, and how often it would
 * have stopped a change that was fine. Static rules and criteria only; checks are not run on the past. */
function replay(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const spec = args.find(a => !a.startsWith("--"));
  if (!spec) throw new Error("usage: soz-guard replay COMMIT | FROM..TO [--json]");
  const commits = spec.includes("..") ? gitOut(root, ["rev-list", "--reverse", spec]).split("\n").filter(Boolean) : [gitOut(root, ["rev-parse", spec])];
  const rows = commits.map(c => {
    let parent: string;
    try { parent = gitOut(root, ["rev-parse", "--verify", "--quiet", `${c}^`]); } catch { parent = EMPTY_TREE; }
    const { verdict } = evaluate(root, { range: { base: parent, head: c }, checks: false, record: false, scope: false });
    return { commit: c.slice(0, 10), subject: gitOut(root, ["log", "-1", "--format=%s", c]), state: verdict.state,
             unfinished: verdict.findings.length, criteria: verdict.criteria.length, findings: verdict.findings, criteriaChanges: verdict.criteria };
  });
  if (args.includes("--json")) { process.stdout.write(JSON.stringify(rows, null, 2) + "\n"); return 0; }
  for (const r of rows)
    process.stdout.write(`${r.commit}  ${r.state.padEnd(9)}  ${String(r.unfinished).padStart(3)} unfinished  ${String(r.criteria).padStart(2)} criteria  ${r.subject.slice(0, 60)}\n`);
  const stopped = rows.filter(r => r.state === "open").length;
  process.stdout.write(`\n${rows.length} commit(s); soz-guard would have stopped ${stopped}. For each: a real gap it caught, or a change it stopped for nothing?\n`);
  return 0;
}

/** The log of verdicts and acceptances: the last ones, or (--verify) whether its chain is intact. */
function logCommand(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const v = verifyLog(root);
  if (args.includes("--verify")) {
    process.stdout.write(v.ok ? `The log is intact: ${v.lines} entries, each chained to the one before.\n`
                              : `The log is broken at entry ${v.brokenAt} of ${v.lines}: ${v.why}.\n`);
    return v.ok ? 0 : 1;
  }
  const path = join(root, OWN_DIR, "log.jsonl");
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(l => l.trim()) : [];
  if (args.includes("--outcomes")) {
    const entries: LogEntry[] = lines.flatMap(l => { try { return [JSON.parse(l) as LogEntry]; } catch { return []; } });
    const read = episodes(entries);
    // a log whose chain does not hold cannot be verified: nothing in it is counted as fixed. (The chain shows a line
    // changed or removed before the last one; it cannot show a changed or removed last line: see README.)
    const eps = v.ok ? read.episodes : unverified(read.episodes, `at entry ${v.brokenAt}: ${v.why}`);
    const summary = summarize(eps, read.notStopped);
    const log = v.ok ? { intact: true, entries: v.lines } : { intact: false, entries: v.lines, brokenAt: v.brokenAt, why: v.why };
    // stdout is the report alone (one JSON document with --json); what is wrong with the log is said on stderr
    process.stdout.write(args.includes("--json") ? JSON.stringify({ log, summary, episodes: eps }, null, 2) + "\n" : outcomesText(eps, summary));
    if (!v.ok) process.stderr.write(`The log is broken at entry ${v.brokenAt}: ${v.why}; what it says may have been changed, so nothing in it is counted as fixed.\n`);
    return 0;
  }
  for (const l of lines.slice(-Number(flag(args, "--last") ?? 20))) {
    try {
      const e = JSON.parse(l) as { seq: number; at: string; event: string; state?: string; decision?: string; reason?: string; source?: string; findings?: unknown[]; criteria?: unknown[]; deferred?: unknown[]; checks?: { name: string; status: string }[]; proof?: { state: string }; debt?: unknown[]; scope?: unknown[]; patterns?: string[]; why?: string; session?: string | null; unstarted?: boolean };
      const what = e.event === "verdict" ? `${e.state} (${e.source}): ${e.findings?.length ?? 0} unfinished, ${e.criteria?.length ?? 0} criteria${e.deferred?.length ? `, ${e.deferred.length} left on the agent's word` : ""}${e.checks?.length ? ", " + e.checks.map(c => `${c.name} ${c.status}`).join(", ") : ""}${e.proof ? `, proof ${e.proof.state}` : ""}${e.debt?.length ? `, debt up in ${e.debt.length}` : ""}${e.scope?.length ? `, ${e.scope.length} past the scope` : ""}${e.unstarted ? ", the session's start not recorded" : ""}`
        : e.event === "hook" ? e.decision : e.event === "accept" ? `accepted: ${e.reason}`
        : e.event === "proof-none" ? `the agent says its change does not change behaviour: ${e.reason}`
        : e.event === "scope" ? `${e.session ? `[${e.session}]  ` : e.session === null ? "[no session]  " : ""}${(e.patterns ?? []).join(" ")}${e.why ? `  (why: ${e.why})` : ""}` : e.event;
      process.stdout.write(`${String(e.seq).padStart(4)}  ${e.at}  ${e.event.padEnd(7)}  ${what}\n`);
    } catch { process.stdout.write(`      (unreadable line)\n`); }
  }
  if (!v.ok) process.stdout.write(`\nThe log is broken at entry ${v.brokenAt}: ${v.why}.\n`);
  return 0;
}

/** The agent says its change does not change behaviour, so no test can fail before it and pass after: the work
 * may then finish without one, bound to the working tree as it is now, and the person is told why. */
function proof(args: string[]): number {
  const reason = flag(args, "--none")?.trim();
  if (!reason)
    throw new Error('usage: soz-guard proof --none "<why the behaviour is the same>" (a change that does change behaviour is shown by a test instead)');
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const d = declareNoBehaviourChange(root, loadConfig(root), reason);
  appendLog(root, { event: "proof-none", reason, tree: d.tree });
  process.stdout.write(`Noted for the working tree as it is now: ${reason}\n`
    + `The user is told when you finish. Any further edit voids it; a change that does change behaviour needs a test.\n`);
  return 0;
}

/** soz-guard debt: the whole project's debt, counted as the verdict counts it in what a change touches (debt.ts).
 * Works whatever debt.mode is: it is how a person sees where the project stands before turning the ratchet on. */
function debt(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const top = flag(args, "--top");
  if (top !== undefined && !/^[1-9][0-9]*$/.test(top)) throw new Error("--top is a whole number above 0");
  const counts = measure(worktree(root), loadConfig(root));
  if (args.includes("--json")) {
    process.stdout.write(JSON.stringify(Object.fromEntries(counts), null, 2) + "\n");
    return 0;
  }
  process.stdout.write(inventoryReport(counts, top ? Number(top) : 10));
  return 0;
}

/** soz-guard scope PATTERN... [--why "<why>"]: the agent says what it will change (scope.ts). Recorded in the
 * chained log with the working tree as it is, which is what makes it the scope (nothing changed yet) or a
 * widening (declared after a change, for a person to accept). With no pattern: the declarations so far. */
function scope(args: string[]): number {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const wi = args.indexOf("--why");
  if (wi >= 0 && (args[wi + 1] === undefined || !args[wi + 1].trim())) throw new Error('--why needs the reason: --why "<why these files too>"');
  const why = wi >= 0 ? args[wi + 1].trim() : "";
  const si = args.indexOf("--session");
  const patterns = scopePatterns(args.filter((a, i) => (wi < 0 || (i !== wi && i !== wi + 1)) && (si < 0 || (i !== si && i !== si + 1)) && !a.startsWith("--")));
  if (!patterns.length) {
    const entries = readScope(root).slice(-10);
    process.stdout.write(entries.length ? `Scope declarations (the last ${entries.length}):\n${entries.map(e => `  ${e.at}  ${e.session ? `[${e.session}]  ` : ""}${e.patterns.join(" ")}${e.why ? `  (why: ${e.why})` : ""}`).join("\n")}\n`
      : 'No scope declared. Before your first edit: soz-guard scope "<path or glob>"... [dep:<package>]\n');
    return 0;
  }
  // a declaration is one session's: the one named, or the one there is; with several, the agent says which
  const s = whichSession(root, args, true);
  if ("ambiguous" in s) { process.stderr.write(`Not recorded. ${ambiguity(root, s.ambiguous, "scope")}`); return 1; }
  const tree = snapshotTree(root, loadConfig(root).exclude);
  appendLog(root, { event: "scope", session: s.id, tree, patterns, ...(why ? { why } : {}) });
  // whether this is before the first edit: the tree is still the one the session began with (with no session, HEAD's)
  let head = "";
  try { head = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch { head = ""; }
  const first = s.id ? tree === s.baseline.tree : tree === head;
  process.stdout.write(`Recorded: ${patterns.join(" ")}${why ? `  (why: ${why})` : ""}\n`
    + (!s.id ? "No session's start is recorded here, so this scope cannot be checked against what you change: soz-guard's hooks did\nnot run when this session began (soz-guard doctor shows why). Tell the user.\n"
      : first ? "Nothing has changed yet, so this is the scope: a change outside it is held for the user.\n"
      : "Files have already changed, so this widens the scope: it is recorded for the user, who accepts it; it does not clear\nwhat it covers by itself. Say why in your final message.\n")
    + (patterns.some(isEverything) ? "This covers every file, so it says nothing about what will change: the user is told, and accepts it or not.\n" : ""));
  return 0;
}

/** A person accepts the current changes to what counts as finished. Typed in a terminal, never piped:
 * an agent runs commands without one. (On one machine this slows an agent down rather than stops it;
 * CI is where the rule is enforced.) */
async function accept(args: string[]): Promise<number> {
  const reason = withoutFlag(args, "--session").filter(a => !a.startsWith("--")).join(" ").trim();
  if (!reason) throw new Error('why? soz-guard accept "<why these changes to the tests or rules are right>"');
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  // an acceptance in git is never honoured (verdict.ts): saying "Accepted" here would be untrue
  if (gitTracked(root, ACCEPTED) || gitShow(root, "HEAD", ACCEPTED) !== null) {
    process.stderr.write(`${ACCEPTED} is in git, and an acceptance that travels with the change accepts nothing.\n`
      + `Take it out of git first (git rm --cached ${ACCEPTED}, and commit that), then accept again.\n`);
    return 1;
  }
  // What is accepted: with "scope" on, a session's change, judged as the hook judges it (--session, or the one
  // session there is; with several, it says so and accepts nothing). Otherwise what the last verdict stopped
  // on: the hook judges a session's change, which only the hook's own record knows.
  let criteria: { file: string; kind: string; detail: string; evidence: string }[];
  let what: string;
  let session: string | null = null;
  if (scopeOn(root)) {
    const s = whichSession(root, args);
    if ("ambiguous" in s) { process.stderr.write(`Nothing accepted. ${ambiguity(root, s.ambiguous, "accept")}`); return 1; }
    session = s.id;
    const { verdict } = evaluate(root, { ...(s.id ? sessionJudging(root, s.id, s.baseline) : { range: { base: "HEAD" }, unstarted: "check" as const }), checks: false, record: false });
    criteria = verdict.criteria;
    what = s.id ? `The session ${s.id}'s change (from ${s.baseline.at}) has` : "What changed since the last commit has";
  } else {
    const lastPath = join(root, OWN_DIR, "last.json");
    const last = existsSync(lastPath) ? JSON.parse(readFileSync(lastPath, "utf8")) as { criteria: typeof criteria; at: string } : null;
    criteria = last?.criteria ?? [];
    what = `The last verdict (${last?.at}) stopped on`;
  }
  if (!criteria.length) { process.stdout.write("Nothing to accept: no change to what counts as finished is waiting.\n"); return 0; }
  process.stdout.write(`${what} these ${criteria.length} change(s) to what counts as finished${criteria.some(c => c.kind === "debt") ? " (debt: counts that went up)" : ""}:\n`
    + `${criteria.map(c => `  ${c.file}  [${c.kind}] ${c.detail}`).join("\n")}\n`
    + `They are accepted together, as one set: if any of them changes or another one appears, the whole set needs accepting again.\n`);
  if (!process.stdin.isTTY) {
    process.stderr.write("soz-guard accept needs a terminal: a person types it, an agent cannot.\n");
    return 2;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>(res => rl.question("Accept them? Type the whole word yes: ", a => { rl.close(); res(a); }));
  if (answer.trim().toLowerCase() !== "yes") {
    process.stdout.write(`Not accepted: only the whole word "yes" accepts${answer.trim() ? ` (you typed "${answer.trim()}")` : ""}. Run it again to accept.\n`);
    return 1;
  }
  addAccepted(root, { criteria: criteriaFingerprint(criteria as never), reason, at: new Date().toISOString(), session });
  appendLog(root, { event: "accept", session, reason, criteria: criteria.map(c => `${c.file} ${c.kind}`), fingerprint: criteriaFingerprint(criteria as never) });
  process.stdout.write("Accepted, for exactly these changes; any further change to the tests or rules, or debt that goes up again, needs accepting again.\n");
  return 0;
}

/** The checks a project most likely wants: its own test script, if package.json has one. */
function suggestedChecks(root: string): { name: string; run: string; timeoutSeconds: number }[] {
  try {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    const t = pkg.scripts?.test;
    if (t && !/no test specified/.test(t)) return [{ name: "tests", run: "npm test", timeoutSeconds: 600 }];
  } catch { /* no package.json, or not JSON: no suggestion */ }
  return [];
}

/** Node flags that take their value as the next word: with one of these, which words are files is not certain. */
const NODE_VALUE_FLAGS = ["--import", "--require", "--loader", "--experimental-loader", "--env-file", "--conditions", "--test-name-pattern",
                          "--test-skip-pattern", "--test-reporter", "--test-reporter-destination", "--test-concurrency", "--test-timeout"];
const READ = (root: string, f: string) => { try { return readFileSync(join(root, f), "utf8"); } catch { return null; } };

/** proof.run for the project's test runner, when init recognises it for certain; null otherwise (no guess).
 * node --test from the "test" script (its own flags kept, its files and reporters replaced), or pytest from its
 * own settings file. Other runners (jest, mocha, vitest...) are not filled in: each needs its own reporter set up. */
function suggestedProof(root: string): { run: string; from: string } | null {
  let script: string | undefined;
  try { script = (JSON.parse(READ(root, "package.json") ?? "") as { scripts?: Record<string, string> }).scripts?.test; } catch { script = undefined; }
  if (script && !/[;&|<>`$()]/.test(script)) {
    const words = script.trim().split(/\s+/);
    const flags = words.slice(1).filter(w => w.startsWith("--"));
    const valueTaken = words.slice(1).some((w, i, all) => NODE_VALUE_FLAGS.includes(w) && all[i + 1] !== undefined);
    const shortFlag = words.slice(1).some(w => /^-[^-]/.test(w));
    if (words[0] === "node" && flags.includes("--test") && !valueTaken && !shortFlag) {
      const kept = flags.filter(f => f !== "--test" && !f.startsWith("--test-reporter"));
      return { from: "package.json (node --test)",
               run: ["node", ...kept, "--test", "--test-reporter=junit", "--test-reporter-destination={junit}", "{files}"].join(" ") };
    }
    const bin = (name: string) =>
      existsSync(join(root, "node_modules", ".bin", name)) || existsSync(join(root, "node_modules", ".bin", `${name}.cmd`));
    if (words[0] === "vitest" && bin("vitest")) {
      return { from: "package.json (vitest)",
               run: "npx --no-install vitest run --reporter=junit --outputFile={junit} {files}" };
    }
    if (words[0] === "jest" && bin("jest") && existsSync(join(root, "node_modules", "jest-junit"))) {
      return { from: "package.json (jest + jest-junit)",
               run: "npx --no-install jest --reporters=jest-junit --outputFile={junit} {files}" };
    }
  }
  const pytest = READ(root, "pytest.ini") !== null ? "pytest.ini"
    : /^\[tool\.pytest/m.test(READ(root, "pyproject.toml") ?? "") ? "pyproject.toml"
    : /^\[tool:pytest\]/m.test(READ(root, "setup.cfg") ?? "") ? "setup.cfg"
    : /^\[pytest\]/m.test(READ(root, "tox.ini") ?? "") ? "tox.ini" : null;
  if (!pytest) return null;
  // how pytest is started on this machine is found out, not assumed: the first way that answers
  const start = ["pytest", "python -m pytest", "python3 -m pytest", "py -m pytest"].find(c =>
    spawnSync(`${c} --version`, { cwd: root, shell: true, encoding: "utf8", timeout: 30000, windowsHide: true }).status === 0);
  return start ? { from: `${pytest} (pytest, started here as "${start}")`, run: `${start} --junitxml={junit} {files}` } : null;
}

/** The same command for a POSIX shell (git runs its hooks with sh, Git for Windows too): forward slashes. */
const shellCommand = (sub: string) => selfCommand(sub).replace(/\\/g, "/");

/** A git pre-commit hook that runs soz-guard. Never overwrites a hook that is not soz-guard's own. */
function installGitHook(root: string, checks: boolean): string {
  const hooksDir = gitOut(root, ["rev-parse", "--git-path", "hooks"]);
  const dir = isAbsolute(hooksDir) ? hooksDir : join(root, hooksDir);
  const path = join(dir, "pre-commit");
  const line = `${shellCommand(`pre-commit${checks ? " --checks" : ""}`)} || exit 1`;
  if (existsSync(path)) {
    const text = readFileSync(path, "utf8");
    if (text.includes("soz-guard") || text.includes(self.replace(/\\/g, "/"))) return "git pre-commit hook: already there";
    return `git pre-commit hook: there is one already, left as it is; to add soz-guard, put this line in ${path}:\n      ${line}`;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `#!/bin/sh\n# soz-guard: judges what is being committed\n${line}\n`, { mode: 0o755 });
  return `git pre-commit hook added${checks ? ", with the required checks" : " (static rules and criteria; add --checks to run the checks too)"}\n`
    + `      soz-guard's own setup changes the criteria: commit it yourself with  git commit --no-verify`;
}

type HookList = { matcher?: string; hooks: { type: string; command: string }[] }[];

/** Puts soz-guard's SUB hook in LIST with this machine's command: adds it, or updates one of soz-guard's that
 * runs it from somewhere else (another machine, or Node or soz-guard moved since). OURS tells soz-guard's
 * own command for SUB from the others, which are never touched. */
function upsertHook(list: HookList, sub: string, ours: (command: string) => boolean, matcher?: string,
                    command = selfCommand(sub)): "added" | "updated" | "there" {
  for (const m of list) for (const h of m.hooks ?? []) {
    if (!ours(h.command ?? "")) continue;
    // a command written by hand that finds soz-guard itself (npx soz-guard hook, soz-guard hook) works on any
    // machine: it is left as it is. Only init's own commands, with one machine's paths, are brought up to date.
    if (h.command === command || !machineCommand(h.command)) return "there";
    h.command = command;
    return "updated";
  }
  list.push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command }] });
  return "added";
}
/** The hook commands in the project's shared .claude/settings.json. */
function sharedHooks(root: string): string[] {
  try {
    const shared = JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8")) as { hooks?: Record<string, HookList> };
    return Object.values(shared.hooks ?? {}).flat().flatMap(m => (m.hooks ?? []).map(h => h.command ?? ""));
  } catch { return []; }                                         // no shared settings, or not JSON: none
}
const ourCommand = (sub: string) => (c: string) =>
  (c.includes(self) || /soz-guard/.test(c) || /cli\.(ts|js)"/.test(c)) && hookBody(c).endsWith(` ${sub}`);
const upsertNote = (r: "added" | "updated" | "there", what: string, where: string) =>
  r === "there" ? `${where}: the ${what} is already there` : r === "added" ? `${where}: ${what} added` : `${where}: ${what} updated to this machine's Node and soz-guard`;

/** The command Codex runs for SUB: on Windows Codex runs hooks with PowerShell (see powershellCommand). */
const codexCommand = (sub: string) => process.platform === "win32" ? powershellCommand(selfCommand(sub)) : selfCommand(sub);

/** What a person does in Codex before its hooks run, and again after init changes them. */
const CODEX_STEPS = [
  "trust the project in Codex (a folder Codex does not trust runs none of its hooks)",
  "approve the hooks in Codex's /hooks (and again whenever init changes them: a changed hook needs a new approval)",
  "open a new Codex session (hooks are read when a session starts)",
];

/** Codex: SessionStart and Stop hooks in the project's .codex/hooks.json, the same subcommands as for Claude
 * Code (Codex sends the same fields and reads exit code 2 with stderr as "continue"). */
function installCodexHooks(root: string): string {
  const path = join(root, ".codex", "hooks.json");
  const j: { hooks?: Record<string, HookList> } = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  j.hooks ??= {};
  const notes: string[] = [];
  for (const [event, sub] of [["SessionStart", "session-start"], ["Stop", "hook"]] as const) {
    const r = upsertHook(j.hooks[event] ??= [], sub, ourCommand(sub), undefined, codexCommand(sub));
    if (r !== "there") notes.push(upsertNote(r, `${event} hook`, ".codex/hooks.json"));
  }
  if (!notes.length) return ".codex/hooks.json: the hooks are already there";
  mkdirSync(join(root, ".codex"), { recursive: true });
  writeFileSync(path, JSON.stringify(j, null, 2) + "\n");
  return `${notes.join("\n  ")}\n  For Codex to run them:\n${CODEX_STEPS.map((s, i) => `    ${i + 1}. ${s}`).join("\n")}`;
}

/** soz-guard's section in an instructions file (CLAUDE.md for Claude Code, AGENTS.md for Codex and others). */
function addSection(root: string, name: string): string {
  const path = join(root, name);
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  if (current.includes(MARK)) return `${name}: the soz-guard section is already there`;
  const section = readFileSync(join(here, "..", "templates", "CLAUDE.md"), "utf8");
  writeFileSync(path, (current ? current.replace(/\s*$/, "\n\n") : "") + section);
  return current ? `${name}: soz-guard section appended` : `${name}: created`;
}

/** A ready-to-run GitHub Actions workflow that runs soz-guard ci on pull requests, writes the Markdown
 * summary to GITHUB_STEP_SUMMARY, and uploads the single-file HTML evidence report as an artifact. */
function installGithubWorkflow(root: string): string {
  const rel = ".github/workflows/soz-guard.yml";
  const path = join(root, rel);
  if (existsSync(path)) return `${rel}: already there (left untouched)`;
  const hasPkg = existsSync(join(root, "package.json"));
  const hasLock = existsSync(join(root, "package-lock.json"));
  const installStep = hasPkg
    ? `      - name: Install dependencies\n        run: ${hasLock ? "npm ci" : "npm install"}\n`
    : "";
  const yml = `name: soz-guard

on:
  pull_request:

permissions:
  contents: read

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout full history
        uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "22"
${installStep}      - name: Run soz-guard CI gate
        run: npx @sezeren/soz-guard ci --checks --markdown --html .soz-guard/evidence.html
      - name: Upload decision & evidence report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: soz-guard-evidence
          path: .soz-guard/evidence.html
`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, yml, "utf8");
  return `${rel}: created (pull_request gate + step summary + evidence.html artifact)`;
}

type Preset = "vibe" | "team" | "strict";

function init(dir: string, args: string[] = []): number {
  const presetRaw = flag(args, "--preset");
  if (presetRaw !== undefined && !["vibe", "team", "strict"].includes(presetRaw))
    throw new Error(`--preset is "vibe", "team" or "strict", not ${JSON.stringify(presetRaw)}`);
  const preset = presetRaw as Preset | undefined;
  const codex = args.includes("--codex"), gitHook = args.includes("--git"), github = args.includes("--github");
  const claude = args.includes("--claude") || args.includes("--sessions") || (!codex && !gitHook && !github);
  const root = repoRoot(dir);
  if (!root) {
    process.stderr.write(`${dir} is not a git repository.\n`
      + `soz-guard is set up per project and looks at what changed, so run init inside your project's folder:\n`
      + `  cd path/to/your/project\n  ${selfCommand("init")}\n`
      + `(A project that is not under git yet: git init there first.)\n`);
    return 1;
  }
  const done: string[] = [];

  if (claude) {
  // --local: the hooks go to settings.local.json, which stays on this machine. In a team each person runs
  // init --local on their own machine, and no machine's paths are committed for the others.
  const local = args.includes("--local");
  const settingsName = local ? ".claude/settings.local.json" : ".claude/settings.json";
  const settingsPath = join(root, settingsName);
  let settings: { hooks?: Record<string, HookList> } = {};
  if (existsSync(settingsPath)) settings = JSON.parse(readFileSync(settingsPath, "utf8"));   // a broken file stops here, untouched
  settings.hooks ??= {};
  let changed = false;
  // SessionStart records where the session began; Stop judges what changed since then
  // with --local, a hook the shared settings.json already runs on this machine is not added again: Claude Code
  // would run both, and the two would count the same stops
  const shared = local ? sharedHooks(root) : [];
  const runsHere = (sub: string) => shared.some(c => ourCommand(sub)(c) && (!machineCommand(c) || isThisSozGuard(machineCommand(c)!.script)));
  for (const [event, sub] of [["SessionStart", "session-start"], ["Stop", "hook"]] as const) {
    if (runsHere(sub)) { done.push(`${settingsName}: the ${event} hook is left out, .claude/settings.json already runs it on this machine`); continue; }
    const r = upsertHook(settings.hooks[event] ??= [], sub, ourCommand(sub));
    changed ||= r !== "there";
    done.push(upsertNote(r, `${event} hook`, settingsName));
  }
  // several sessions in one folder: each answers for the files it touched (opt-in: a shell command costs two
  // snapshots, and a change made some way the hooks do not see is then nobody's)
  if (args.includes("--sessions")) {
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      if (runsHere("track")) { done.push(`${settingsName}: the ${event} tracking hook is left out, .claude/settings.json already runs it on this machine`); continue; }
      const r = upsertHook(settings.hooks[event] ??= [], "track", ourCommand("track"), event === "PreToolUse" ? SHELL_TOOLS.join("|") : TRACK_MATCHER);
      changed ||= r !== "there";
      done.push(upsertNote(r, `${event} tracking hook`, settingsName) + (r === "added" ? " (each session answers for the files it touched)" : ""));
    }
  }
  if (changed) {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
  }
  if (local) {
    const ignorePath = join(root, ".gitignore");
    const ignore = existsSync(ignorePath) ? readFileSync(ignorePath, "utf8") : "";
    if (!gitIgnoredPath(root, settingsName) && !ignore.split(/\r?\n/).some(l => l.trim() === settingsName)) {
      writeFileSync(ignorePath, (ignore ? ignore.replace(/\s*$/, "\n") : "") + `${settingsName}\n`);
      done.push(`.gitignore: ${settingsName} added (it holds this machine's paths)`);
    }
    // .gitignore does not take a file out of git that is already in it
    if (gitTracked(root, settingsName))
      done.push(`${settingsName} is in git already, so .gitignore does not keep it out: take it out once with\n`
        + `      git rm --cached ${settingsName}   (the file stays on this machine) and commit that`);
    const stale = ["session-start", "hook", "track"].some(sub => shared.some(c => ourCommand(sub)(c) && machineCommand(c) && !isThisSozGuard(machineCommand(c)!.script)));
    if (stale)
      done.push(`.claude/settings.json also runs soz-guard, with the paths of the machine that committed it; on other machines\n`
        + `      that one fails. The repository's owner removes it from there, once everyone has run init --local.`);
  }
  }
  if (codex) done.push(installCodexHooks(root));
  if (gitHook) done.push(installGitHook(root, args.includes("--checks")));
  if (github) done.push(installGithubWorkflow(root));

  const configPath = join(root, CONFIG_FILE);
  const proof = suggestedProof(root);
  if (existsSync(configPath)) {
    done.push(`${CONFIG_FILE}: already there`);
    // a change to the config is the owner's to make (and is itself a change to the criteria): said, not written
    let has = true;
    try { has = (JSON.parse(readFileSync(configPath, "utf8")) as { proof?: unknown }).proof !== undefined; } catch { has = true; }
    if (!has && proof)
      done.push(`${CONFIG_FILE}: to have a change shown by a test that fails before it (README, "Proof"), add\n`
        + `      "proof": ${JSON.stringify({ mode: "require", run: proof.run })}   (from ${proof.from})`);
  } else {
    const checks = suggestedChecks(root);
    const assertions = preset === "team" || preset === "strict" ? "any-change" : "fewer";
    const proofCfg = !proof ? undefined
      : preset === "strict" ? { mode: "require", run: proof.run, mutate: true, allowNone: "human" }
      : preset === "team" ? { mode: "require", run: proof.run }
      : preset === "vibe" ? { mode: "report", run: proof.run }
      : { mode: "off", run: proof.run };
    const debtCfg = preset ? { mode: "require" } : undefined;
    writeFileSync(configPath, JSON.stringify({
      checks, criteria: [], runners: [], criteriaChanges: "block", assertions, disable: [], exclude: [], maxBlocks: 3, rules: [],
      ...(proofCfg ? { proof: proofCfg } : {}),
      ...(debtCfg ? { debt: debtCfg } : {}),
    }, null, 2) + "\n");
    done.push(`${CONFIG_FILE}: created${preset ? ` (preset: ${preset})` : ""}` + (checks.length ? ` with the check "${checks[0].run}": work is finished only when it passes`
      : `; add the checks that must pass ("checks": [{"name": "tests", "run": "..."}])`));
    done.push(proof
      ? `${CONFIG_FILE}: "proof" is ${proofCfg!.mode}; its command is filled in from ${proof.from}.${proofCfg!.mode === "off" ? ' To have a change shown by a test that fails before it, set "mode": "require"' : ""}`
      : `${CONFIG_FILE}: "proof" is not set up: no test runner was recognised for certain (node --test, pytest), so no command was guessed.\n`
        + `      To use it, add "proof": {"mode": "require", "run": "<runs {files}, writes a JUnit report to {junit}>"} (README, "Proof")`);
  }

  const ignorePath = join(root, ".gitignore");
  const ignore = existsSync(ignorePath) ? readFileSync(ignorePath, "utf8") : "";
  if (ignore.split(/\r?\n/).some(l => l.trim() === `${OWN_DIR}/` || l.trim() === OWN_DIR)) done.push(`.gitignore: ${OWN_DIR}/ is already there`);
  else {
    writeFileSync(ignorePath, (ignore ? ignore.replace(/\s*$/, "\n") : "") + `${OWN_DIR}/\n`);
    done.push(`.gitignore: ${OWN_DIR}/ added (verdicts and caches stay local)`);
  }

  if (claude) done.push(addSection(root, "CLAUDE.md"));
  if (codex || gitHook) done.push(addSection(root, "AGENTS.md"));
  process.stdout.write(`soz-guard set up in ${root}\n${done.map(d => "  " + d).join("\n")}\n`);
  return 0;
}

/** Single-file HTML decision & evidence report: what you can trust, what lacks proof, what needs a decision. */
async function reportHtml(args: string[]): Promise<number> {
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const langArg = flag(args, "--lang");
  if (langArg && langArg !== "tr" && langArg !== "en")
    throw new Error(`--lang is "tr" or "en", not ${JSON.stringify(langArg)}`);
  const lang = (langArg as "tr" | "en" | undefined) ?? language();
  const startCmd = flag(args, "--start");
  const healthUrl = flag(args, "--health-url");
  if (Boolean(startCmd) !== Boolean(healthUrl))
    throw new Error("--start and --health-url are used together");
  const startTimeoutRaw = flag(args, "--start-timeout");
  const startTimeout = startTimeoutRaw ? Number(startTimeoutRaw) : 30;
  if (!(Number.isFinite(startTimeout) && startTimeout > 0))
    throw new Error(`--start-timeout is a positive number of seconds, not ${JSON.stringify(startTimeoutRaw)}`);

  let live: LiveHandle | undefined;
  const prevUrl = process.env.SOZ_GUARD_URL, prevEv = process.env.SOZ_GUARD_EVIDENCE_DIR;
  try {
    if (startCmd && healthUrl) {
      live = await startLive({ start: startCmd, healthUrl, cwd: root, timeoutSeconds: startTimeout });
      process.env.SOZ_GUARD_URL = live.url;
      process.env.SOZ_GUARD_EVIDENCE_DIR = live.evidenceDir;
    }
    let verdict: Verdict;
    if (args.includes("--from-last")) {
      const p = join(root, OWN_DIR, "last.json");
      if (!existsSync(p)) throw new Error(`no last verdict at ${OWN_DIR}/last.json: run soz-guard check first`);
      verdict = JSON.parse(readFileSync(p, "utf8")) as Verdict;
    } else {
      const base = flag(args, "--base") ?? "HEAD";
      const runChecks = !args.includes("--no-checks");
      verdict = evaluate(root, { range: { base }, checks: runChecks, source: "report" }).verdict;
    }
    let tasks: TaskEvaluation[] | undefined;
    if (args.includes("--tasks")) {
      const res = evaluateLocalTasks(root, { base: flag(args, "--base"), ci: args.includes("--ci"), live });
      tasks = res.evaluations;
    }
    const evidencePath = flag(args, "--evidence");
    const images = [
      ...(evidencePath ? loadEvidenceImages(isAbsolute(evidencePath) ? evidencePath : join(root, evidencePath)) : []),
      ...(live ? live.images() : []),
    ];
    const title = flag(args, "--title") ?? root.replace(/\\/g, "/").split("/").pop();
    const html = renderHtmlReport(verdict, { lang, title, images, tasks });
    const outArg = flag(args, "--out");
    if (outArg === "-") {
      process.stdout.write(html);
    } else {
      const dest = outArg ? (isAbsolute(outArg) ? outArg : join(root, outArg)) : join(root, OWN_DIR, "evidence.html");
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, html, "utf8");
      process.stdout.write(`soz-guard report: ${verdict.state} -> ${dest}\n`);
    }
    return finished(verdict.state) ? 0 : 1;
  } finally {
    if (prevUrl !== undefined) process.env.SOZ_GUARD_URL = prevUrl; else delete process.env.SOZ_GUARD_URL;
    if (prevEv !== undefined) process.env.SOZ_GUARD_EVIDENCE_DIR = prevEv; else delete process.env.SOZ_GUARD_EVIDENCE_DIR;
    live?.stop();
  }
}

/** Local and CI acceptance task management: init, approve, confirm, check (no bare server needed). */
async function taskCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const root = repoRoot(process.cwd());
  if (!root) throw new Error("not in a git repository");
  const askYes = async (prompt: string): Promise<boolean> => {
    if (!process.stdin.isTTY) return false;
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await new Promise<string>(res => rl.question(prompt, a => { rl.close(); res(a); }));
    return answer.trim().toLowerCase() === "yes";
  };
  if (sub === "init") {
    const id = rest[0];
    const title = rest.slice(1).join(" ");
    if (!id || id.startsWith("--")) throw new Error('usage: soz-guard task init <TASK-ID> ["<title>"]');
    const rel = initTaskFile(root, id, title);
    process.stdout.write(`Created ${rel}. Edit its items, then approve with: soz-guard task approve ${id}\n`);
    return 0;
  }
  if (sub === "approve") {
    const id = rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--base");
    if (!id) throw new Error("usage: soz-guard task approve <TASK-ID> [--base REF]");
    if (!process.stdin.isTTY) {
      process.stderr.write("soz-guard task approve must be run by a person in a terminal (agents cannot approve tasks).\n");
      return 2;
    }
    if (!(await askYes(`Approve task ${id} items & bound tests? Type "yes": `))) {
      process.stdout.write("Not approved.\n");
      return 1;
    }
    const r = approveLocalTask(root, id, flag(rest, "--base") ?? "HEAD");
    process.stdout.write(`Approved task ${r.task.task} (base ${r.base.slice(0, 10)}) -> ${r.path}\n`);
    return 0;
  }
  if (sub === "confirm") {
    const pos = rest.filter(a => !a.startsWith("--"));
    const [id, itemId] = pos;
    if (!id || !itemId) throw new Error("usage: soz-guard task confirm <TASK-ID> <ITEM-ID>");
    if (!process.stdin.isTTY) {
      process.stderr.write("soz-guard task confirm must be run by a person in a terminal.\n");
      return 2;
    }
    if (!(await askYes(`Confirm item ${id}/${itemId}? Type "yes": `))) {
      process.stdout.write("Not confirmed.\n");
      return 1;
    }
    const r = confirmLocalItem(root, id, itemId);
    process.stdout.write(`Confirmed ${id}/${itemId} -> ${r.path}\n`);
    return 0;
  }
  if (sub === "check") {
    const valueFlags = new Set(["--base", "--start", "--health-url", "--start-timeout", "--html", "--lang"]);
    const taskId = rest.find((a, i) => !a.startsWith("--") && !valueFlags.has(rest[i - 1] ?? ""));
    const startCmd = flag(rest, "--start");
    const healthUrl = flag(rest, "--health-url");
    if (Boolean(startCmd) !== Boolean(healthUrl))
      throw new Error("--start and --health-url are used together");
    const startTimeoutRaw = flag(rest, "--start-timeout");
    const startTimeout = startTimeoutRaw ? Number(startTimeoutRaw) : 30;
    const langArg = flag(rest, "--lang");
    if (langArg && langArg !== "tr" && langArg !== "en")
      throw new Error(`--lang is "tr" or "en", not ${JSON.stringify(langArg)}`);
    const lang = (langArg as "tr" | "en" | undefined) ?? language();
    let live: LiveHandle | undefined;
    try {
      if (startCmd && healthUrl) live = await startLive({ start: startCmd, healthUrl, cwd: root, timeoutSeconds: startTimeout });
      const { evaluations, problems } = evaluateLocalTasks(root, { taskId, base: flag(rest, "--base"), ci: rest.includes("--ci"), live });
      const ok = problems.length === 0 && evaluations.length > 0 && evaluations.every(e => e.verdict === "complete");
      const htmlOut = flag(rest, "--html");
      if (htmlOut) {
        const baseVerdict = evaluate(root, { range: { base: flag(rest, "--base") ?? "HEAD" }, checks: false, record: false }).verdict;
        if (!ok) baseVerdict.state = evaluations.some(e => e.verdict === "incomplete") ? "open" : "unverified";
        else if (baseVerdict.state === "unchecked") baseVerdict.state = "verified";
        const dest = isAbsolute(htmlOut) ? htmlOut : join(root, htmlOut);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, renderHtmlReport(baseVerdict, { lang, title: root.replace(/\\/g, "/").split("/").pop(), images: live ? live.images() : [], tasks: evaluations }), "utf8");
      }
      if (rest.includes("--json")) {
        process.stdout.write(JSON.stringify({ ok, evaluations, problems }, null, 2) + "\n");
      } else {
        for (const p of problems) process.stdout.write(`Problem: ${p}\n`);
        if (!evaluations.length && !problems.length) process.stdout.write("No acceptance tasks found in acceptance/.\n");
        for (const e of evaluations) process.stdout.write(taskReport(e) + "\n");
      }
      return ok ? 0 : 1;
    } finally {
      live?.stop();
    }
  }
  process.stderr.write('usage: soz-guard task init <ID> ["<title>"] | approve <ID> [--base REF] | confirm <ID> <ITEM> | check [<ID>] [--base REF] [--ci] [--start "<cmd>" --health-url <url>] [--html FILE] [--json]\n');
  return 2;
}

/** The digest of a file or folder, the way the gate records a package: to compare a live copy on a machine that is
 * not the gate's with  soz-guard gate package REV  there. */
function digest(args: string[]): number {
  const path = args.find(a => !a.startsWith("--") && args[args.indexOf(a) - 1] !== "--ignore");
  if (!path || !existsSync(path)) throw new Error("usage: soz-guard digest PATH [--ignore logs,uploads]");
  const m = manifestOf(path, (flag(args, "--ignore") ?? "").split(",").map(x => x.trim()).filter(Boolean));
  process.stdout.write(`sha256 ${digestOf(m)}  ${path} (${Object.keys(m).length} file${Object.keys(m).length === 1 ? "" : "s"})\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "hook") return hook();
  if (cmd === "session-start") return sessionStart();
  if (cmd === "init") return init(rest.find((a, i) => !a.startsWith("--") && rest[i - 1] !== "--preset") ?? process.cwd(), rest);
  if (cmd === "pre-commit") return preCommit(rest);
  if (cmd === "track") return track();
  if (cmd === "check") return check(rest);
  if (cmd === "ci") return ci(rest);
  if (cmd === "replay") return replay(rest);
  if (cmd === "accept") return accept(rest);
  if (cmd === "proof") return proof(rest);
  if (cmd === "debt") return debt(rest);
  if (cmd === "scope") return scope(rest);
  if (cmd === "log") return logCommand(rest);
  if (cmd === "gate") return gate(rest);
  if (cmd === "task") return taskCommand(rest);
  if (cmd === "report") return reportHtml(rest);
  if (cmd === "digest") return digest(rest);
  if (cmd === "doctor") return doctor(rest);
  if (cmd === "scan" || cmd === undefined) {
    const json = rest.includes("--json");
    const { root, findings } = scan(process.cwd(), flag(rest, "--base") ?? "HEAD");
    if (json) process.stdout.write(JSON.stringify({ root, findings }, null, 2) + "\n");
    else process.stdout.write(findings.length ? `Unfinished work in what changed:\n${report(findings)}\n` : "Nothing unfinished in what changed.\n");
    return findings.length ? 1 : 0;
  }
  process.stderr.write('usage: soz-guard hook | doctor [--json] | check [--json] [--session ID] | task init|approve|confirm|check | report [--out FILE] [--from-last] [--start "<cmd>" --health-url <url>] [--evidence PATH] [--lang tr|en] | ci --base REF [--checks] [--criteria block|report] [--markdown] [--html FILE] | replay COMMIT|FROM..TO | accept "<why>" [--session ID] | proof --none "<why>" | debt [--json] [--top N] | scope PATTERN... [--why "<why>"] [--session ID] | pre-commit [--checks] | scan [--json] | init [DIR] [--preset vibe|team|strict] [--github] [--claude] [--local] [--sessions] [--codex] [--git [--checks]]\n');
  return 2;
}

main(process.argv.slice(2)).then(code => process.exit(code), (e: Error) => {
  // Never a silent failure, and never one that traps the agent: report it and exit 1 (a hook error
  // Claude Code shows to the person without blocking).
  process.stderr.write(`soz-guard: ${e.message}\n`);
  process.exit(1);
});
