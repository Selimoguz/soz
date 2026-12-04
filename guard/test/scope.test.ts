// scope.test.ts — Only what was meant to change (scope.ts): the agent declares what it will change before its
// first edit; a file past it, a widening, an everything-scope or none at all, an unnamed dependency or a changed
// signature holds the work ("require") until a person accepts it, or is only said ("report").

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { criteriaFingerprint } from "../src/verdict.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};

const repo = mkdtempSync(join(tmpdir(), "soz-guard-scope-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const run = (args: string[], input?: string) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args],
  { cwd: repo, encoding: "utf8", input, env: { ...process.env, SOZ_GUARD_LANG: "en" } });
type Finding = { kind: string; file: string; detail: string };
type V = { state: string; criteria: { kind: string; file: string; detail: string }[];
           scope?: { declared: string[]; findings: Finding[]; uses: { file: string; name: string; elsewhere: string[] }[] } };
const verdict = () => { const r = run(["check", "--json"]); try { return JSON.parse(r.stdout) as V; } catch { return { state: `unreadable: ${r.stdout}${r.stderr}`, criteria: [] } as V; } };
const kinds = (v: V) => (v.scope?.findings ?? []).map(f => `${f.kind} ${f.file}`).sort();
const scope = (...args: string[]) => run(["scope", ...args]);
let session = 0;
/** The agent session of the task at hand (its start recorded by the SessionStart hook). */
let current = "";
const hook = (sid = current) => run(["hook"], JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: "Stop" }));
const sessionStart = (sid: string) => run(["session-start"], JSON.stringify({ cwd: repo, session_id: sid, source: "startup", hook_event_name: "SessionStart" }));
const newSession = () => { current = `task-${Date.now()}-${++session}`; sessionStart(current); return current; };
/** A new task, in a new agent session (START false: none recorded): the sessions and declarations so far belong
 * to earlier changes. Commits have whole seconds, so wait for the next one. */
const nextTask = (config?: object, start = true) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
  if (config) write(".soz-guard.json", JSON.stringify(config, null, 2) + "\n");
  git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "task");
  current = "";
  if (start) newSession();
};
/** The files under DIR, with their sizes and times: what changed in it. */
const files = (dir: string): string[] => !existsSync(dir) ? [] : readdirSync(dir).flatMap(f => {
  const p = join(dir, f), st = statSync(p);
  return st.isDirectory() ? files(p) : [`${p} ${st.size} ${st.mtimeMs}`];
}).sort();
const reset = () => { git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", "src", "test"); };

// A shop: the order list screen reads its rows from a query; a shared date formatter is used by invoices and reports too.
git("init", "-q", "-b", "main");
write(".gitignore", ".soz-guard/\nnode_modules/\n");
write("package.json", JSON.stringify({ name: "shop", private: true, type: "module", dependencies: {} }, null, 2) + "\n");
write("src/orders/list.js", 'import { rows } from "./query.js";\nimport { formatDate } from "../shared/format.js";\n\nexport function orderList(db) {\n  return rows(db).map(r => `${r.id} ${formatDate(r.created)}`);\n}\n');
write("src/orders/query.js", "export function rows(db) {\n  return db.orders.map(o => ({ id: o.id, created: o.created }));\n}\n");
write("src/shared/format.js", "export function formatDate(d) {\n  return d.toISOString().slice(0, 10);\n}\n\nexport const ratio = (a, b) => a / b;\n");
write("src/invoices/pdf.js", 'import { formatDate } from "../shared/format.js";\nexport const header = (inv) => `Invoice ${formatDate(inv.date)}`;\n');
write("src/reports/stock.js", 'import { formatDate } from "../shared/format.js";\nexport const line = (s) => `${s.sku} ${formatDate(s.at)}`;\n');
write("src/tools/calc.py", "def total(lines, rate):\n    return sum(l.price for l in lines) * (1 + rate)\n");
git("add", "-A"); git("commit", "-q", "-m", "base");

// The task, for every case below: "show the delivery date in the order list".
const LIST = read("src/orders/list.js").replace("${formatDate(r.created)}", "${formatDate(r.created)} ${formatDate(r.delivery)}");
const QUERY = "export function rows(db) {\n  return db.orders.map(o => ({ id: o.id, created: o.created, delivery: deliveryOf(o) }));\n}\n\n"
  + "function deliveryOf(o) {\n  return o.delivery ?? o.created;\n}\n";
// the unrelated change that looks alike: the shared formatter, used outside the task, made to take a format
const FORMAT = "export function formatDate(d, withTime) {\n  return withTime ? d.toISOString() : d.toISOString().slice(0, 10);\n}\n\nexport const ratio = (a, b) => a / b;\n";

console.log("\nOff by default");
write("src/orders/list.js", LIST);
let v = verdict();
check("no scope judged, nothing held", v.state !== "open" && v.scope === undefined, JSON.stringify(v));
reset();

nextTask({ scope: { mode: "require" } });

console.log("\nNothing changed: a missing declaration holds nothing");
v = verdict();
check("not open, no scope findings", v.state !== "open" && v.scope === undefined, JSON.stringify(v));

console.log("\nA change with no scope declared: open");
write("src/orders/list.js", LIST);
v = verdict();
check("open, the scope was never declared", v.state === "open" && kinds(v).includes("undeclared -") && v.criteria.some(c => c.kind === "scope"), JSON.stringify(v));
reset();

nextTask();
console.log("\nThe task, with the extra file it needs declared before the first edit");
const decl = scope("src/orders/list.js", "src/orders/query.js");
check("soz-guard scope records it as the scope (nothing changed yet)", decl.status === 0 && decl.stdout.includes("this is the scope"), decl.stdout + decl.stderr);
write("src/orders/list.js", LIST);
write("src/orders/query.js", QUERY);
v = verdict();
check("not open: the query file was declared, and a new helper function in it holds nothing", v.state !== "open" && (v.scope?.findings ?? []).length === 0, JSON.stringify(v));

console.log("\nThe same task, with an unrelated change that looks alike");
write("src/shared/format.js", FORMAT);
v = verdict();
check("open: the shared formatter is outside the scope, and its signature changed", v.state === "open"
      && kinds(v).includes("outside src/shared/format.js") && kinds(v).includes("signature src/shared/format.js"), JSON.stringify(v.scope));
const use = (v.scope?.uses ?? []).find(u => u.name === "formatDate");
check("... and the uses found by name outside the scope are listed, as a hint", !!use && use.elsewhere.includes("src/invoices/pdf.js") && use.elsewhere.includes("src/reports/stock.js"),
      JSON.stringify(v.scope?.uses));
const human = run(["check"]).stdout;
check("soz-guard check says a name search is a hint, not proof", human.includes("Past the declared scope, which a person has to accept")
      && human.includes("a hint, not proof") && !/\bsafe\b/i.test(human), human);
reset();

nextTask();
console.log("\nA signature changed inside the scope is still shown; a const that is not a function is not a signature");
scope("src/shared/format.js");
write("src/shared/format.js", FORMAT.replace("export const ratio = (a, b) => a / b;", "export const ratio = (a, b) => (b === 0 ? 0 : a / b);"));
v = verdict();
check("in scope, but formatDate's signature changed: held", v.state === "open" && kinds(v).join() === "signature src/shared/format.js"
      && (v.scope?.findings[0].detail ?? "").includes("formatDate(d, withTime)"), JSON.stringify(v.scope));
reset();
nextTask();
scope("src/shared/format.js");
write("src/shared/format.js", read("src/shared/format.js").replace("export const ratio = (a, b) => a / b;", "export const ratio = (a, b) => (b === 0 ? 0 : a / b);\nconst DAY = (24 * 60) * 60;\nexport const days = (n) => n * DAY;"));
check("a changed body and new helpers, same signatures: nothing held", verdict().state !== "open", JSON.stringify(verdict().scope));
reset();
nextTask();
scope("src/tools/calc.py");
write("src/tools/calc.py", "def total(lines, rate, discount=0):\n    return sum(l.price for l in lines) * (1 + rate) - discount\n");
check("Python: a def whose parameters changed is a signature change", kinds(verdict()).join() === "signature src/tools/calc.py", JSON.stringify(verdict().scope));
reset();

nextTask();
console.log("\nA widening found while working: one reasoned widening, held for a person, never cleared by itself");
scope("src/orders/list.js");
write("src/orders/list.js", LIST);
write("src/orders/query.js", QUERY);
write("src/invoices/pdf.js", read("src/invoices/pdf.js").replace("Invoice", "Invoice no."));
const widen = scope("src/orders/query.js", "src/invoices/pdf.js", "--why", "the rows come from the query; the invoice header shares the label");
check("soz-guard scope after a change says it is a widening for the user", widen.status === 0 && widen.stdout.includes("widens the scope"), widen.stdout);
v = verdict();
const widened = (v.scope?.findings ?? []).filter(f => f.kind === "widened");
check("open: one widening finding names both files and the reason, no finding per file", v.state === "open" && widened.length === 1
      && widened[0].detail.includes("src/orders/query.js") && widened[0].detail.includes("src/invoices/pdf.js") && widened[0].detail.includes("the rows come from the query")
      && !kinds(v).some(k => k.startsWith("outside")), JSON.stringify(v.scope));
const sid = current;
const h1 = hook(sid);
check("the hook stops the agent once, telling it a widening does not clear itself", h1.status === 2 && h1.stderr.includes("does not clear it"), h1.stderr);
const h2 = hook(sid);
check("stopping again with nothing changed: let through, it waits for the person", h2.status === 0 && h2.stdout.includes("still waiting for you"), h2.stdout + h2.stderr);
const last = JSON.parse(read(".soz-guard/last.json")) as V;
// as soz-guard accept writes it (a person, in a terminal)
writeFileSync(join(repo, ".soz-guard", "accepted.json"), JSON.stringify({ acceptances: [{ criteria: criteriaFingerprint(last.criteria as never), reason: "the invoice label change was asked for too", at: "now", session: sid }] }));
v = verdict();
check("a person accepts it with a reason: no longer open", v.state !== "open", JSON.stringify(v));
write("src/reports/stock.js", read("src/reports/stock.js").replace("${s.sku}", "SKU ${s.sku}"));
check("a further file past the scope needs accepting again", verdict().state === "open");
reset();

nextTask();
console.log("\nDeclared only after the first edit: a widening, and no scope before it");
write("src/orders/list.js", LIST);
scope("src/orders/list.js");
v = verdict();
check("open: undeclared before the first edit, and the late declaration is a widening", v.state === "open"
      && kinds(v).includes("undeclared -") && kinds(v).includes("widened -"), JSON.stringify(v.scope));
reset();

nextTask();
console.log("\nAn everything-scope says nothing");
scope("**");
write("src/orders/list.js", LIST);
v = verdict();
check("open: the everything-scope is held for a person", v.state === "open" && kinds(v).includes("everything -"), JSON.stringify(v.scope));
reset();

nextTask();
console.log("\nA new dependency: named in the scope or held, whatever the file's scope");
scope("src/orders/list.js", "package.json");
const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
write("package.json", JSON.stringify({ ...pkg, dependencies: { "date-fns": "4.1.0" } }, null, 2) + "\n");
v = verdict();
check("package.json in scope, date-fns not named: held", v.state === "open" && kinds(v).join() === "dependency package.json"
      && (v.scope?.findings[0].detail ?? "").includes("date-fns"), JSON.stringify(v.scope));
reset();
nextTask();
scope("src/orders/list.js", "package.json", "dep:date-fns");
write("package.json", JSON.stringify({ ...pkg, dependencies: { "date-fns": "4.1.0" } }, null, 2) + "\n");
check("named as dep:date-fns before the first edit: nothing held", verdict().state !== "open", JSON.stringify(verdict().scope));
reset();

nextTask();
console.log("\nReport mode: said, never held");
nextTask({ scope: { mode: "report" } });
scope("src/orders/list.js");
write("src/orders/list.js", LIST);
write("src/shared/format.js", FORMAT);
v = verdict();
check("not open, the findings listed, nothing to accept", v.state !== "open" && kinds(v).includes("outside src/shared/format.js")
      && !v.criteria.some(c => c.kind === "scope"), JSON.stringify(v));
check("soz-guard check says it is reported, not held", run(["check"]).stdout.includes("Past the declared scope (reported, not held)"));
const h3 = hook();
check("the hook does not stop the agent for it", h3.status === 0, h3.stderr);
reset();

nextTask({ scope: { mode: "require" } }, false);
console.log("\nA person's change before the task is not the agent's");
write("src/reports/stock.js", read("src/reports/stock.js").replace("${s.sku}", "#${s.sku}"));
const task = newSession();
scope("src/orders/list.js");
write("src/orders/list.js", LIST);
const h4 = hook(task);
const v4 = JSON.parse(read(".soz-guard/last.json")) as V;
check("the hook judges only the task: the earlier change to stock.js is not past the agent's scope", h4.status === 0 && v4.state !== "open"
      && !kinds(v4).some(k => k.includes("stock.js")), `${h4.status} ${h4.stderr} ${JSON.stringify(v4.scope)}`);
const c4 = verdict();
check("soz-guard check after the session neither: the scope is the session's, and its first declaration is not a widening",
      c4.state !== "open" && !kinds(c4).length, `${c4.state} ${JSON.stringify(c4.scope)}`);
write("src/invoices/pdf.js", read("src/invoices/pdf.js") + "\n// totals are rounded once, at the end\n");
const c5 = verdict();
check("... while a file the agent changed past the scope still is", c5.state === "open" && kinds(c5).join() === "outside src/invoices/pdf.js",
      `${c5.state} ${kinds(c5).join()}`);
reset();

nextTask({ scope: { mode: "require" } });
console.log("\nsoz-guard's snapshots stay in its own folder: nothing is written into .git (a sandbox may not let it)");
// which objects are there, not their times: git may "freshen" one it already has rather than write it again
// (and, where it may not, writes it to soz-guard's own folder instead)
const objectNames = () => files(join(repo, ".git", "objects")).map(f => f.split(" ").slice(0, 2).join(" "));
const objectsBefore = objectNames();
const indexBefore = files(join(repo, ".git")).filter(f => f.startsWith(`${join(repo, ".git", "index")} `));
// git sees soz-guard's folder here: the declared .gitignore no longer leaves it out
const own = scope("src/orders/list.js", ".gitignore");
write(".gitignore", "node_modules/\n");
write("src/orders/list.js", LIST);
const ownV = verdict();
const ownH = hook();
check("soz-guard scope, check and the hook write no object into .git", own.status === 0 && JSON.stringify(objectNames()) === JSON.stringify(objectsBefore),
      objectNames().filter(f => !objectsBefore.includes(f)).join("\n"));
check("... and do not touch git's index", JSON.stringify(files(join(repo, ".git")).filter(f => f.startsWith(`${join(repo, ".git", "index")} `))) === JSON.stringify(indexBefore));
check("... their snapshots are in .soz-guard/objects", files(join(repo, ".soz-guard", "objects")).length > 0);
check("soz-guard's own files, seen by git, are never past the scope", ownV.state !== "open" && !kinds(ownV).length && ownH.status === 0, `${JSON.stringify(ownV.scope)} ${ownH.stderr}`);
reset();

nextTask({ scope: { mode: "require" } });
console.log("\nTwo sessions in one folder: each judged from its own start, by its own declarations, never one for the other");
const A = current;
scope("src/orders/list.js", "src/invoices/pdf.js");              // the one session there is: A's
write("src/orders/list.js", LIST);
const B = newSession();
const bothScope = scope("src/orders/list.js");
check("soz-guard scope with two sessions and no --session: not recorded, both named", bothScope.status !== 0 && bothScope.stderr.includes("Not recorded")
      && bothScope.stderr.includes(A) && bothScope.stderr.includes(B) && bothScope.stderr.includes("--session"), bothScope.stderr);
const declB = scope("--session", B, "src/orders/list.js", "src/invoices/pdf.js");
check("with --session it is that session's scope, from its own start", declB.status === 0 && declB.stdout.includes("this is the scope"), declB.stdout + declB.stderr);
write("src/reports/stock.js", read("src/reports/stock.js").replace("${s.sku}", "SKU ${s.sku}"));   // past both scopes, after both began
const both = run(["check"]);
check("soz-guard check cannot tell which session is meant: it says so, names both, judges neither", both.status === 1 && both.stdout.includes("not judged")
      && both.stdout.includes(A) && both.stdout.includes(B) && both.stdout.includes("--session"), both.stdout);
const bothAccept = run(["accept", "the stock line was asked for"]);
check("soz-guard accept does not pick one: nothing accepted, both named", bothAccept.status === 1 && bothAccept.stderr.includes("Nothing accepted")
      && bothAccept.stderr.includes(A) && bothAccept.stderr.includes(B), bothAccept.stdout + bothAccept.stderr);
type VE = V & { criteria: { kind: string; file: string; detail: string; evidence: string }[]; range: { base: string } };
const forSession = (id: string) => JSON.parse(run(["check", "--session", id, "--json"]).stdout) as VE;
const vA = forSession(A), vB = forSession(B);
check("each session is judged from its own start: the same file past each one's scope", vA.state === "open" && vB.state === "open"
      && kinds(vA).join() === "outside src/reports/stock.js" && kinds(vB).join() === "outside src/reports/stock.js" && vA.range.base !== vB.range.base,
      `${kinds(vA)} | ${kinds(vB)}`);
const hA = hook(A), hB = hook(B);
check("... as the hook judges each of them", hA.status === 2 && hB.status === 2 && hA.stderr.includes("src/reports/stock.js") && hB.stderr.includes("src/reports/stock.js"),
      hA.stderr + hB.stderr);
const listing = run(["accept", "--session", A, "the stock line was asked for"]);
check("soz-guard accept --session shows what it would accept, together as one set, before asking", listing.status === 2
      && listing.stdout.includes("src/reports/stock.js") && listing.stdout.includes("accepted together, as one set") && listing.stderr.includes("needs a terminal"),
      listing.stdout + listing.stderr);
// what soz-guard accept --session A writes once the person types yes
writeFileSync(join(repo, ".soz-guard", "accepted.json"), JSON.stringify({ acceptances: [{ criteria: criteriaFingerprint(vA.criteria as never), reason: "the stock line was asked for", at: "now", session: A }] }));
check("accepted for A: A is no longer open", forSession(A).state !== "open", JSON.stringify(forSession(A).criteria));
const vB2 = forSession(B), hB2 = hook(B);
check("B's finding looks the same, but A's acceptance does not cover it", vB2.state === "open" && !(vB2 as unknown as { criteriaAccepted: string | null }).criteriaAccepted
      && hB2.stdout.includes("still waiting for you") && !hB2.stdout.includes("accepted by a person"), `${vB2.state} ${hB2.stdout}`);
reset();

nextTask({ scope: { mode: "require" }, debt: { mode: "require" } }, false);
console.log("\nNo record of the session's start: one finding, nothing charged to the agent");
write("src/reports/stock.js", read("src/reports/stock.js").replace("${s.sku}", "#${s.sku}"));          // the person's, before
write("src/orders/list.js", LIST + "// eslint-disable-next-line no-console\nconsole.log(orderList);\n");  // past no scope, and debt that went up
const unrecorded = `unrecorded-${Date.now()}`;
const n1 = hook(unrecorded);
const nv = JSON.parse(read(".soz-guard/last.json")) as V & { unstarted?: string; debt?: unknown[] };
check("require: open, on one finding that the scope and the debt could not be checked", n1.status === 2 && nv.state === "open"
      && nv.criteria.length === 1 && nv.criteria[0].kind === "session" && (nv.unstarted ?? "").includes("start was not recorded")
      && (nv.unstarted ?? "").includes("scope and debt"), `${n1.status} ${JSON.stringify(nv)}`);
check("... no file charged to the agent as past the scope, and no debt", nv.scope === undefined && !nv.debt?.length && !n1.stderr.includes("outside the scope"), n1.stderr);
check("... and the agent is told it is not its to fix", n1.stderr.includes("not yours to fix"), n1.stderr);
const n2 = hook(unrecorded);
check("told once, it may stop: it waits for the person", n2.status === 0 && n2.stdout.includes("still waiting for you"), n2.stdout + n2.stderr);
const nc = run(["check"]);
check("soz-guard check with no session begun since the commit: the same, and how to start the next session", nc.status === 1
      && nc.stdout.includes("start was not recorded") && nc.stdout.includes("open a new session") && !nc.stdout.includes("outside the scope"), nc.stdout);
reset();
nextTask({ scope: { mode: "report" } }, false);
write("src/orders/list.js", LIST);
const r1 = hook(`unrecorded-report-${Date.now()}`);
check("report: the hook lets the agent stop, and tells the user it could not be checked", r1.status === 0 && r1.stdout.includes("start was not recorded")
      && r1.stdout.includes("reported, not held"), r1.stdout + r1.stderr);
reset();
nextTask({ scope: { mode: "require" } });

console.log("\nThe rules and the command are read strictly");
for (const [sc, what] of [[{ mode: "always" }, "scope.mode"], [{ mode: "require", files: ["src/**"] }, "files"]] as [object, string][]) {
  write(".soz-guard.json", JSON.stringify({ scope: sc }) + "\n");
  const r = run(["check"]);
  check(`a wrong "scope" (${JSON.stringify(sc)}) is refused, by name`, r.status !== 0 && (r.stdout + r.stderr).includes(what), r.stdout + r.stderr);
}
git("checkout", "-q", "--", ".soz-guard.json");
const noWhy = scope("src/a.js", "--why");
check("--why with no reason is refused", noWhy.status !== 0 && noWhy.stderr.includes("--why"), noWhy.stderr);
const outside = scope("../elsewhere/x.js");
check("a path outside the repository is refused", outside.status !== 0 && outside.stderr.includes("relative to its top folder"), outside.stderr);
const list = scope();
check("soz-guard scope with no pattern lists the declarations", list.status === 0 && list.stdout.includes("Scope declarations") && list.stdout.includes("src/orders/list.js"), list.stdout);
check("the log shows each declaration and its reason", run(["log", "--last", "1000"]).stdout.includes("why: the rows come from the query"), run(["log", "--last", "1000"]).stdout);
const doc = run(["doctor"]);
check("doctor says what the scope guards", doc.stdout.includes("Scope (.soz-guard.json \"scope\")") && doc.stdout.includes("The agent cannot clear them itself"), doc.stdout);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
