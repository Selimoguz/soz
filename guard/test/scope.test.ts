// scope.test.ts — Only what was meant to change (scope.ts): the agent declares what it will change before its
// first edit; a file past it, a widening, an everything-scope or none at all, an unnamed dependency or a changed
// signature holds the work ("require") until a person accepts it, or is only said ("report").

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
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
const hook = (sid = `scope-${Date.now()}-${++session}`) => run(["hook"], JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: "Stop" }));
const sessionStart = (sid: string) => run(["session-start"], JSON.stringify({ cwd: repo, session_id: sid, source: "startup", hook_event_name: "SessionStart" }));
/** A new task: the declarations so far belong to earlier changes. Commits have whole seconds, so wait for the next one. */
const nextTask = (config?: object) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
  if (config) write(".soz-guard.json", JSON.stringify(config, null, 2) + "\n");
  git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "task");
};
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
const sid = `scope-told-${Date.now()}`;
const h1 = hook(sid);
check("the hook stops the agent once, telling it a widening does not clear itself", h1.status === 2 && h1.stderr.includes("does not clear it"), h1.stderr);
const h2 = hook(sid);
check("stopping again with nothing changed: let through, it waits for the person", h2.status === 0 && h2.stdout.includes("still waiting for you"), h2.stdout + h2.stderr);
const last = JSON.parse(read(".soz-guard/last.json")) as V;
writeFileSync(join(repo, ".soz-guard", "accepted.json"), JSON.stringify({ criteria: criteriaFingerprint(last.criteria as never), reason: "the invoice label change was asked for too", at: "now" }));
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

nextTask({ scope: { mode: "require" } });
console.log("\nA person's change before the task is not the agent's");
write("src/reports/stock.js", read("src/reports/stock.js").replace("${s.sku}", "#${s.sku}"));
const task = `scope-task-${Date.now()}`;
sessionStart(task);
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
check("the log shows each declaration and its reason", run(["log", "--last", "200"]).stdout.includes("why: the rows come from the query"), run(["log", "--last", "200"]).stdout);
const doc = run(["doctor"]);
check("doctor says what the scope guards", doc.stdout.includes("Scope (.soz-guard.json \"scope\")") && doc.stdout.includes("The agent cannot clear them itself"), doc.stdout);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
