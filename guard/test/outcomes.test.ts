// outcomes.test.ts — Every log entry says which soz-guard wrote it, a verdict says what it judged so that it can be
// judged again, and "soz-guard log --outcomes" tells what happened after soz-guard stopped the agent: fixed, not
// fixed, handed to a person, or unknown. Loosening the work or a person's exemption never counts as fixed.
// Sample lines below are unfinished work on purpose; each says so to soz-guard itself.

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { criteriaFingerprint } from "../src/verdict.ts";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.ts");
const version = (JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8")) as { version: string }).version;
// run from the sources, the build is the commit soz-guard's checkout is on, "-dirty" with uncommitted changes to it
const inGuard = (...args: string[]) => execFileSync("git", args, { cwd: join(here, ".."), encoding: "utf8" }).trim();
const build = `git:${inGuard("rev-parse", "HEAD").slice(0, 12)}${inGuard("status", "--porcelain", "--", ".") ? "-dirty" : ""}`;
const versionKey = `${version} ${build}`;
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};

type Entry = { seq: number; event: string; session?: string | null; decision?: string; source?: string; guardVersion?: string; guardBuild?: string; schemaVersion?: number;
               base?: string; baseRef?: string; head?: string | null; worktreeOf?: string; told?: string; checks?: { name: string; run?: string; exitCode?: number | null }[] };
type Episode = { session: string | null; guardVersion: string; guardBuild: string; told: string[]; stops: number; outcome: string; why: string; seconds: number | null };
type Report = { summary: { episodes: number; notStopped: number; byOutcome: Record<string, number>; firstFix: { fixed: number; of: number };
                           medianStops: number | null; byVersion: Record<string, Record<string, number>> }; episodes: Episode[] };

function project(name: string) {
  const repo = mkdtempSync(join(tmpdir(), `soz-guard-${name}-`));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                   { cwd: repo, encoding: "utf8" }).trim();
  const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
  const run = (args: string[], input?: string) => spawnSync(process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args], { cwd: repo, encoding: "utf8", input });
  const stop = (session: string) => run(["hook"], JSON.stringify({ cwd: repo, session_id: session, hook_event_name: "Stop" }));
  const log = () => readFileSync(join(repo, ".soz-guard", "log.jsonl"), "utf8").split("\n").filter(l => l.trim()).map(l => JSON.parse(l) as Entry);
  const outcomes = () => { const r = run(["log", "--outcomes", "--json"]); try { return JSON.parse(r.stdout) as Report; } catch { return null; } };
  git("init", "-q", "-b", "main");
  write(".gitignore", ".soz-guard/\n");
  return { repo, git, write, run, stop, log, outcomes };
}

const tag = `${Date.now()}`;
const p = project("outcomes");
p.write("src/stock.ts", "export const reserve = (n: number) => n;\n");
const tests = `"${process.execPath}" -e "process.exit(0)"`;
p.write(".soz-guard.json", JSON.stringify({ maxBlocks: 2, checks: [{ name: "tests", run: tests }] }, null, 2));
p.git("add", "-A"); p.git("commit", "-q", "-m", "base");
const commit = () => { p.git("add", "-A"); p.git("commit", "-q", "-m", "step"); };

console.log("\nEvery log entry says which soz-guard wrote it, and a verdict says what it judged");
p.write("src/a.ts", "export const a = () => {\n  // TODO: call the API\n};\n");   // soz-guard: ignore (test data)
const s1 = `fixed-${tag}`;
const first = p.stop(s1);
check("the agent is stopped for unfinished work", first.status === 2, first.stderr);
const entries = p.log();
const verdict = entries.find(e => e.event === "verdict" && e.session === s1);
const hookEntry = entries.find(e => e.event === "hook" && e.session === s1);
check("each entry has soz-guard's version and the log's schema", entries.length > 0 && entries.every(e => e.guardVersion === version && e.schemaVersion === 2),
      JSON.stringify(entries.map(e => [e.event, e.guardVersion, e.schemaVersion])));
check("... and which build of that version: the commit soz-guard is run from, so a development build and a release differ",
      entries.every(e => e.guardBuild === build), JSON.stringify(entries.map(e => e.guardBuild)) + ` expected ${build}`);
check("the verdict's base is the commit it was, not the name HEAD", verdict?.base === p.git("rev-parse", "HEAD") && verdict?.baseRef === "HEAD", JSON.stringify(verdict));
check("... and, judging the working tree, the commit that tree was on", verdict?.head === null && verdict?.worktreeOf === p.git("rev-parse", "HEAD"), JSON.stringify(verdict));
check("the stop says which message the agent was given, as a fingerprint", /^[0-9a-f]{16}$/.test(hookEntry?.told ?? ""), JSON.stringify(hookEntry));
check("the log's chain still holds", p.run(["log", "--verify"]).status === 0);

console.log("\nWhat happened after soz-guard stopped the agent");
p.write("src/a.ts", "export const a = () => 1;\n");
const fixedStop = p.stop(s1);
check("... the agent fixes it and may stop", fixedStop.status === 0, fixedStop.stderr);
const ranChecks = p.log().filter(e => e.event === "verdict" && e.session === s1).at(-1);
check("the verdict names each check's command and exit code, so it can be run again",
      ranChecks?.checks?.[0]?.run === tests && ranChecks?.checks?.[0]?.exitCode === 0, JSON.stringify(ranChecks?.checks));
commit();

const s2 = `word-${tag}`;
p.write("src/b.ts", "export const b = () => {\n  // TODO: call the API\n};\n");   // soz-guard: ignore (test data)
p.stop(s2);
const MARK = "soz-guard: " + "ignore";
p.write("src/b.ts", `export const b = () => {\n  // TODO: call the API  ${MARK} the stock API has no such call yet\n};\n`);   // soz-guard: ignore (test data)
const word = p.stop(s2);
check("... the agent leaves the line on its word and may stop", word.status === 0, word.stderr);
commit();

const s3 = `unfinished-${tag}`;
p.write("src/c.ts", "export const c = () => {\n  // TODO: call the API\n};\n");   // soz-guard: ignore (test data)
const unfinished = [p.stop(s3), p.stop(s3), p.stop(s3)];
check("... the agent is let stop unfinished after the last check", unfinished.map(r => r.status).join() === "2,2,0", unfinished.map(r => r.status).join());
p.write("src/c.ts", "export const c = () => 1;\n");
commit();

const s4 = `clean-${tag}`;
p.write("src/d.ts", "export const d = () => 1;\n");
check("... a session that finishes without being stopped", p.stop(s4).status === 0);
commit();

const s5 = `open-${tag}`;
p.write("src/e.ts", "export const e = () => {\n  // TODO: call the API\n};\n");   // soz-guard: ignore (test data)
p.stop(s5);

const report = p.outcomes();
const of = (s: string) => report?.episodes.find(e => e.session === s);
check("soz-guard log --outcomes --json gives a report", report !== null);
check("fixed after one stop", of(s1)?.outcome === "fixed" && of(s1)?.stops === 1 && typeof of(s1)?.seconds === "number", JSON.stringify(of(s1)));
check("left on the agent's word: handed to a person, not fixed", of(s2)?.outcome === "handed-to-person", JSON.stringify(of(s2)));
check("let stop unfinished: not fixed, after two stops", of(s3)?.outcome === "not-fixed" && of(s3)?.stops === 2, JSON.stringify(of(s3)));
check("never stopped: no episode, counted apart", !of(s4) && report?.summary.notStopped === 1, JSON.stringify(report?.summary));
check("no later decision: unknown", of(s5)?.outcome === "unknown", JSON.stringify(of(s5)));
check("the same message twice is one fingerprint twice", of(s3)?.told.length === 2 && of(s3)?.told[0] === of(s3)?.told[1], JSON.stringify(of(s3)?.told));
check("the summary counts each outcome, and fixed after the first stop of those known",
      JSON.stringify(report?.summary.byOutcome) === JSON.stringify({ fixed: 1, "not-fixed": 1, "handed-to-person": 1, unknown: 1 })
      && report?.summary.firstFix.fixed === 1 && report?.summary.firstFix.of === 3 && report?.summary.medianStops === 1, JSON.stringify(report?.summary));
check("... by soz-guard's version and build", report?.summary.byVersion[versionKey]?.fixed === 1 && of(s1)?.guardBuild === build,
      JSON.stringify(report?.summary.byVersion));
const words = p.run(["log", "--outcomes"]).stdout;
check("in words, it says that fixed is not proof the work is right", words.includes("fixed 1 · not fixed 1 · handed to a person 1 · unknown 1")
      && words.includes("not that the work is right"), words);

console.log("\nA person's acceptance is not the agent fixing the work");
const q = project("accepted");
q.write("src/stock.ts", "export const reserve = (n: number) => n;\n");
q.write("test/stock.test.ts", "assert(reserve(2) === 2);\nassert(reserve(0) === 0);\n");
q.git("add", "-A"); q.git("commit", "-q", "-m", "base");
const s6 = `accepted-${tag}`;
q.write("test/stock.test.ts", "assert(reserve(2) === 2);\n");
const dropped = q.stop(s6);
check("the agent is stopped for dropping an assertion", dropped.status === 2, dropped.stderr);
// what a person's acceptance in a terminal writes, for exactly these changes (accept itself needs a terminal)
const lastVerdict = JSON.parse(readFileSync(join(q.repo, ".soz-guard", "last.json"), "utf8")) as { criteria: unknown[] };
writeFileSync(join(q.repo, ".soz-guard", "accepted.json"),
              JSON.stringify({ criteria: criteriaFingerprint(lastVerdict.criteria as never), reason: "the second case moved to another file", at: "now" }));
const after = q.stop(s6);
check("... then the agent may stop", after.status === 0, after.stderr);
const qr = q.outcomes();
const a6 = qr?.episodes.find(e => e.session === s6);
check("handed to a person, with the person's reason", a6?.outcome === "handed-to-person" && a6.why.includes("the second case moved"), JSON.stringify(qr));

console.log("\nTwo sessions in one log: each stop is closed only by its own session");
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
/** A log as the hook writes it, chained, from ENTRIES in the order they happened. */
const chained = (repo: string, entries: object[]) => {
  const lines: string[] = [];
  entries.forEach((e, i) => lines.push(JSON.stringify({ seq: i + 1, prev: i ? sha(lines[i - 1]) : "0".repeat(64),
                                                         at: `2026-12-10T10:00:${String(i).padStart(2, "0")}.000Z`, ...e })));
  mkdirSync(join(repo, ".soz-guard"), { recursive: true });
  writeFileSync(join(repo, ".soz-guard", "log.jsonl"), lines.join("\n") + "\n");
};
const v = { schemaVersion: 2, guardVersion: version, guardBuild: build };
const t = project("interleaved");
t.write("src/x.ts", "export const x = 1;\n");
t.git("add", "-A"); t.git("commit", "-q", "-m", "base");
chained(t.repo, [
  // A is stopped; B is stopped too, in the same folder
  { ...v, event: "verdict", source: "hook", session: "A", state: "open", change: "a1" },
  { ...v, event: "hook", session: "A", decision: "stopped the agent (1 of 3)", state: "open", change: "a1", told: "aaaaaaaaaaaaaaaa" },
  { ...v, event: "verdict", source: "hook", session: "B", state: "open", change: "b1" },
  { ...v, event: "hook", session: "B", decision: "stopped the agent (1 of 3)", state: "open", change: "b1", told: "bbbbbbbbbbbbbbbb" },
  // C finishes clean without ever being stopped, between A's stop and A's end
  { ...v, event: "verdict", source: "hook", session: "C", state: "verified", change: "c1", deferred: [] },
  { ...v, event: "hook", session: "C", decision: "finished", state: "verified", change: "c1" },
  // B's verdict leaves a line on the agent's word; A's own verdict is clean; their decisions follow in the other order
  { ...v, event: "verdict", source: "hook", session: "B", state: "verified", change: "b2", deferred: ["src/b.ts:2 no such call yet"] },
  { ...v, event: "verdict", source: "hook", session: "A", state: "open", change: "a2" },
  { ...v, event: "hook", session: "A", decision: "stopped the agent (2 of 3)", state: "open", change: "a2", told: "aaaaaaaaaaaaaaaa" },
  { ...v, event: "hook", session: "B", decision: "finished, 1 line(s) left as they are on the agent's word", state: "verified", change: "b2" },
  // D is stopped and then let stop unfinished, while A is still open
  { ...v, event: "verdict", source: "hook", session: "D", state: "open", change: "d1" },
  { ...v, event: "hook", session: "D", decision: "stopped the agent (1 of 1)", state: "open", change: "d1" },
  { ...v, event: "hook", session: "D", decision: "let the agent stop unfinished, after the last check", state: "open", change: "d1" },
]);
const it = t.outcomes();
const by = (s: string) => it?.episodes.find(e => e.session === s);
check("another session finishing clean does not close A's stop as fixed", by("A")?.outcome === "unknown" && by("A")?.stops === 2, JSON.stringify(by("A")));
check("B ends by its own verdict (a line on the agent's word), not by A's clean one", by("B")?.outcome === "handed-to-person" && by("B")?.stops === 1, JSON.stringify(by("B")));
check("C, never stopped, is no episode and no one's fix", !by("C") && it?.summary.notStopped === 1, JSON.stringify(it?.summary));
check("D, let stop unfinished, is not fixed", by("D")?.outcome === "not-fixed", JSON.stringify(by("D")));
check("each episode keeps only its own session's messages", JSON.stringify(by("A")?.told) === JSON.stringify(["aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa"])
      && JSON.stringify(by("B")?.told) === JSON.stringify(["bbbbbbbbbbbbbbbb"]), JSON.stringify(it?.episodes.map(e => [e.session, e.told])));
check("nothing in the interleaved log counts as fixed", it?.summary.byOutcome.fixed === 0, JSON.stringify(it?.summary.byOutcome));

console.log("\nEntries written before versions were logged");
const r = project("old-log");
r.write("src/x.ts", "export const x = 1;\n");
r.git("add", "-A"); r.git("commit", "-q", "-m", "base");
const old = [
  { event: "verdict", source: "hook", session: "old", state: "open", change: "c1" },
  { event: "hook", session: "old", decision: "stopped the agent (1 of 3)", state: "open", change: "c1" },
  { event: "verdict", source: "hook", session: "old", state: "verified", change: "c2" },
  { event: "hook", session: "old", decision: "finished", state: "verified", change: "c2" },
];
const lines: string[] = [];
old.forEach((e, i) => lines.push(JSON.stringify({ seq: i + 1, prev: i ? sha(lines[i - 1]) : "0".repeat(64), at: `2026-12-0${i + 1}T10:00:00.000Z`, ...e })));
mkdirSync(join(r.repo, ".soz-guard"), { recursive: true });
writeFileSync(join(r.repo, ".soz-guard", "log.jsonl"), lines.join("\n") + "\n");
const rr = r.outcomes();
check("an old entry's version is unknown, not guessed", rr?.episodes[0]?.guardVersion === "unknown" && rr?.episodes[0]?.outcome === "fixed"
      && rr?.summary.byVersion.unknown?.fixed === 1, JSON.stringify(rr));
check("... and the old log's chain still holds", r.run(["log", "--verify"]).status === 0);

console.log("\nA broken log: one JSON document that says so, the diagnosis on stderr, and nothing counted as fixed");
type Checked = Report & { log?: { intact: boolean; entries: number; brokenAt?: number; why?: string } };
const parsed = (s: string) => { try { return JSON.parse(s) as Checked; } catch { return null; } };
const w = project("broken-log");
w.write("src/x.ts", "export const x = 1;\n");
w.git("add", "-A"); w.git("commit", "-q", "-m", "base");
const brokenEntries = [
  // Y is let stop unfinished; X, after it, is fixed
  { ...v, event: "verdict", source: "hook", session: "Y", state: "open", change: "y1" },
  { ...v, event: "hook", session: "Y", decision: "stopped the agent (1 of 1)", state: "open", change: "y1" },
  { ...v, event: "hook", session: "Y", decision: "let the agent stop unfinished, after the last check", state: "open", change: "y1" },
  { ...v, event: "verdict", source: "hook", session: "X", state: "open", change: "x1" },
  { ...v, event: "hook", session: "X", decision: "stopped the agent (1 of 3)", state: "open", change: "x1" },
  { ...v, event: "verdict", source: "hook", session: "X", state: "verified", change: "x2", deferred: [] },
  { ...v, event: "hook", session: "X", decision: "finished", state: "verified", change: "x2" },
];
chained(w.repo, brokenEntries);
const intact = w.run(["log", "--outcomes", "--json"]);
const ij = parsed(intact.stdout);
check("an intact log: the JSON says the chain holds", ij?.log?.intact === true && ij.log.entries === brokenEntries.length, intact.stdout.slice(-300));
check("... nothing on stderr, and X is fixed", intact.stderr === "" && ij?.episodes.find(e => e.session === "X")?.outcome === "fixed", intact.stderr);
const logPath = join(w.repo, ".soz-guard", "log.jsonl");
const good = readFileSync(logPath, "utf8").split("\n").filter(l => l.trim());
const tampered = (lines: string[], what: string) => {
  writeFileSync(logPath, lines.join("\n") + "\n");
  const j = w.run(["log", "--outcomes", "--json"]);
  const doc = parsed(j.stdout);
  check(`${what}: stdout is one valid JSON document`, doc !== null, j.stdout.slice(-300));
  check(`${what}: the JSON says the chain is broken, and where`, doc?.log?.intact === false && typeof doc.log.brokenAt === "number" && !!doc.log.why, JSON.stringify(doc?.log));
  check(`${what}: the diagnosis is on stderr, not stdout`, j.stderr.includes("The log is broken at entry") && !j.stdout.includes("The log is broken"), j.stderr);
  check(`${what}: nothing is counted as fixed from a log that cannot be verified`,
        doc?.summary.byOutcome.fixed === 0 && !doc.episodes.some(e => e.outcome === "fixed") && doc.summary.firstFix.fixed === 0, JSON.stringify(doc?.episodes));
  const text = w.run(["log", "--outcomes"]);
  check(`${what}: in words too, fixed 0 and the diagnosis on stderr`, text.stdout.includes("fixed 0 ·") && text.stderr.includes("The log is broken at entry")
        && !text.stdout.includes("The log is broken"), text.stdout + text.stderr);
};
// Y's "let stop unfinished" turned into "finished": the next line's link no longer matches
tampered(good.map((l, i) => i === 2 ? l.replace("let the agent stop unfinished, after the last check", "finished") : l), "a decision edited");
tampered(good.filter((_, i) => i !== 2), "a decision removed");
writeFileSync(logPath, good.join("\n") + "\n");

console.log(failed ? `\n${failed} check(s) failed\n` : "\nall checks passed\n");
process.exit(failed ? 1 : 0);
