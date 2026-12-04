// debt.test.ts — Debt does not grow in what a change touches (debt.ts): each count is per file, the code before
// the change is the baseline, and a count that goes up holds the work until a person accepts it ("require"),
// or is only said ("report").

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

const repo = mkdtempSync(join(tmpdir(), "soz-guard-debt-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const run = (args: string[], input?: string) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args],
  { cwd: repo, encoding: "utf8", input, env: { ...process.env, SOZ_GUARD_LANG: "en" } });
type Growth = { file: string; measure: string; before: number; now: number; detail: string };
type V = { state: string; debt?: Growth[]; criteria: { file: string; kind: string; detail: string }[] };
const verdict = () => { const r = run(["check", "--json"]); try { return JSON.parse(r.stdout) as V; } catch { return { state: `unreadable: ${r.stdout}${r.stderr}`, criteria: [] } as V; } };
const grew = (v: V, file: string, measure: string) => (v.debt ?? []).some(g => g.file === file && g.measure === measure && g.now > g.before);
let session = 0;
const hook = (sid = `debt-${Date.now()}-${++session}`) => run(["hook"], JSON.stringify({ cwd: repo, session_id: sid, hook_event_name: "Stop" }));
/** An agent session begins: its start is recorded (without it, the hook charges no debt to the session). */
const sessionStart = (sid: string) => { run(["session-start"], JSON.stringify({ cwd: repo, session_id: sid, source: "startup", hook_event_name: "SessionStart" })); return sid; };
/** The owner sets the rules and commits them. */
const owner = (debt: object) => { write(".soz-guard.json", JSON.stringify({ debt }, null, 2) + "\n"); git("add", "-A"); git("commit", "-q", "-m", "rules"); };
const reset = () => { git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", "src", "test"); };

// A block of five lines with letters outside ASCII: git gives sizes in bytes, and the reader must count them so.
const BLOCK = [
  "  const ağırlık = items.reduce((s, i) => s + i.weight, 0);",
  "  const hacim = items.reduce((s, i) => s + i.volume, 0);",
  "  const çarpan = ağırlık > 30 ? 1.5 : 1;",
  "  const ücret = Math.max(ağırlık, hacim / 5000) * çarpan;",
  "  const yuvarlanmış = Math.round(ücret * 100) / 100;",
];

git("init", "-q", "-b", "main");
write(".gitignore", ".soz-guard/\nnode_modules/\n");
write("package.json", JSON.stringify({ name: "shop", private: true, type: "module", dependencies: { money: "1.0.0" } }, null, 2) + "\n");
write("src/shipping.ts", `import { round } from "money";\nimport { label } from "./label.ts";\n\nexport function cost(items: { weight: number; volume: number }[]) {\n${BLOCK.join("\n")}\n  return label(round(yuvarlanmış));\n}\n`);
write("src/label.ts", "export function label(n: number): string {\n  return `${n} TL`;\n}\n\nexport const legacy = (x: any) => x;\n");
write("test/shipping.test.ts", 'import { cost } from "../src/shipping.ts";\nif (cost([]) !== "0 TL") throw new Error("empty");\n');
git("add", "-A"); git("commit", "-q", "-m", "base");
owner({ mode: "require", maxFunctionLines: 12, duplicateLines: 4 });

console.log("\nA change that adds no debt: nothing held");
write("src/label.ts", read("src/label.ts").replace("`${n} TL`", "`${n.toFixed(2)} TL`"));
let v = verdict();
check("not open, and no debt went up", v.state !== "open" && (v.debt ?? []).length === 0, JSON.stringify(v));
reset();

console.log("\nA block copied into another file: duplicate growth, held for a person");
const sid = sessionStart(`debt-told-${Date.now()}`);
write("src/label.ts", read("src/label.ts") + `\nexport function quote(items: { weight: number; volume: number }[]) {\n${BLOCK.join("\n")}\n  return yuvarlanmış;\n}\n`);
v = verdict();
check("open, the copy counted in the file that got it, with where the original is", v.state === "open" && grew(v, "src/label.ts", "duplicate")
      && (v.debt ?? []).some(g => g.measure === "duplicate" && g.detail.includes("src/shipping.ts")), JSON.stringify(v.debt));
check("... and held as a change a person accepts", v.criteria.some(c => c.kind === "debt" && c.file === "src/label.ts"), JSON.stringify(v.criteria));
const human = run(["check"]);
check("soz-guard check says it under its own heading", human.stdout.includes("Debt went up in what changed, which a person has to accept")
      && human.stdout.includes("[duplicate]"), human.stdout);

console.log("\nThe hook: the agent is stopped once, told, then may hand it to the person");
const h1 = hook(sid);
check("stopped, and told to bring it down or ask for soz-guard accept", h1.status === 2 && h1.stderr.includes("Bring these back down")
      && h1.stderr.includes("soz-guard accept"), h1.stderr);
const h2 = hook(sid);
check("stopping again with nothing changed: let through, the person is told it waits for them", h2.status === 0 && h2.stdout.includes("still waiting for you"),
      `${h2.status} ${h2.stdout}${h2.stderr}`);
check("the log says how much went up", run(["log"]).stdout.includes("debt up in"), run(["log"]).stdout);
const last = JSON.parse(read(".soz-guard/last.json")) as V;
writeFileSync(join(repo, ".soz-guard", "accepted.json"), JSON.stringify({ criteria: criteriaFingerprint(last.criteria as never), reason: "the quote screen needs its own copy for now", at: "now" }));
v = verdict();
check("accepted by a person: no longer open, and still said", v.state !== "open" && grew(v, "src/label.ts", "duplicate"), JSON.stringify(v));
check("... said as accepted", run(["check"]).stdout.includes("Debt went up in what changed (accepted by a person"), run(["check"]).stdout);
write("src/label.ts", read("src/label.ts") + "\nexport const loose = (y: any) => y;\n");
check("more debt after the acceptance needs accepting again", verdict().state === "open");
reset();

console.log("\nEach measure, in the file it went up in");
write("src/label.ts", read("src/label.ts").replace("export function label(n: number): string", "export function label(n: any): string"));
check("an any added: type-escape", grew(verdict(), "src/label.ts", "type-escape"));
reset();
write("src/label.ts", read("src/label.ts") + "// @ts-ignore\nexport const forced: number = \"1\";\n");
check("a check switched off with @ts-ignore: type-escape", grew(verdict(), "src/label.ts", "type-escape"));
reset();
write("src/label.ts", read("src/label.ts").replace("  return `${n} TL`;", Array.from({ length: 14 }, (_, i) => `  const step${i} = n + ${i};`).join("\n") + "\n  return `${step13} TL`;"));
check("a function grown over the limit: large-function", grew(verdict(), "src/label.ts", "large-function"));
reset();
write("src/tax.ts", "export function tax(n: number): number {\n  return n * 0.2;\n}\n");
check("a new source file no test reaches: untested", grew(verdict(), "src/tax.ts", "untested"));
write("src/shipping.ts", read("src/shipping.ts").replace('import { label } from "./label.ts";', 'import { label } from "./label.ts";\nimport { tax } from "./tax.ts";'));
v = verdict();
check("... reached once code a test runs imports it", !grew(v, "src/tax.ts", "untested"), JSON.stringify(v.debt));
reset();
const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
write("package.json", JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, "left-pad": "1.3.0" } }, null, 2) + "\n");
v = verdict();
check("a package added that nothing imports: unused-dependency in package.json", grew(v, "package.json", "unused-dependency")
      && (v.debt ?? []).some(g => g.detail.includes("left-pad")), JSON.stringify(v.debt));
reset();

console.log("\nDebt brought down is fine, and debt already there is not the change's");
write("src/label.ts", read("src/label.ts").replace("export const legacy = (x: any) => x;", "export const legacy = <T>(x: T) => x;"));
v = verdict();
check("an any taken out: not open, nothing went up", v.state !== "open" && (v.debt ?? []).length === 0, JSON.stringify(v));
reset();
write("src/label.ts", read("src/label.ts").replace("`${n} TL`", "`${n} TRY`"));
check("touching a file with an any in it from before: the old any is not counted against the change", (verdict().debt ?? []).length === 0);
reset();

console.log("\nReport mode: said, never held");
owner({ mode: "report", maxFunctionLines: 12, duplicateLines: 4 });
const reportSession = sessionStart(`debt-report-${Date.now()}`);
write("src/label.ts", read("src/label.ts") + "\nexport const loose = (y: any) => y;\n");
v = verdict();
check("not open, the growth listed, nothing to accept", v.state !== "open" && grew(v, "src/label.ts", "type-escape") && !v.criteria.some(c => c.kind === "debt"), JSON.stringify(v));
check("soz-guard check says it is reported, not held", run(["check"]).stdout.includes("reported, not held"));
const h3 = hook(reportSession);
check("the hook does not stop the agent for it", h3.status === 0, h3.stderr);
reset();

console.log("\nA measure the owner turns off is not counted");
owner({ mode: "require", maxFunctionLines: 12, duplicateLines: 4, disable: ["type-escape"] });
write("src/label.ts", read("src/label.ts") + "\nexport const loose = (y: any) => y;\n");
v = verdict();
check("an any added, type-escape off: not open", v.state !== "open" && !grew(v, "src/label.ts", "type-escape"), JSON.stringify(v));
reset();

console.log("\nOff by default");
owner({});
write("src/label.ts", read("src/label.ts") + "\nexport const loose = (y: any) => y;\n");
v = verdict();
check("no debt counted, nothing held", v.state !== "open" && v.debt === undefined, JSON.stringify(v));
reset();

console.log("\nThe rules are read strictly");
for (const [debt, what] of [[{ mode: "always" }, "mode"], [{ maxFileLines: 0 }, "maxFileLines"], [{ duplicateLines: 2.5 }, "duplicateLines"],
                            [{ disable: ["naming"] }, "naming"], [{ exclude: [3] }, "exclude"]] as [object, string][]) {
  write(".soz-guard.json", JSON.stringify({ debt }) + "\n");
  const r = run(["check"]);
  check(`a wrong "debt" (${JSON.stringify(debt)}) is refused, by name`, r.status !== 0 && (r.stdout + r.stderr).includes(what), r.stdout + r.stderr);
}
git("checkout", "-q", "--", ".soz-guard.json");

console.log("\nsoz-guard debt: the whole project, worst first");
const inv = run(["debt"]);
check("totals per measure and where they are", inv.status === 0 && inv.stdout.includes("type-escape") && inv.stdout.includes("src/label.ts"), inv.stdout + inv.stderr);
const json = run(["debt", "--json"]);
let parsed: Record<string, Record<string, { n: number }>> = {};
try { parsed = JSON.parse(json.stdout); } catch { parsed = {}; }
check("--json gives the counts per file", parsed["src/label.ts"]?.["type-escape"]?.n === 1, json.stdout);
const bad = run(["debt", "--top", "0"]);
check("--top 0 is refused", bad.status !== 0 && bad.stderr.includes("--top"), bad.stderr);
const doc = run(["doctor"]);
check("doctor says what debt guards", doc.stdout.includes("Technical debt") && doc.stdout.includes("soz-guard debt"), doc.stdout);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
