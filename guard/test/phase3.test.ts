// phase3.test.ts — Phase 3 regression tests:
//   - bounded deterministic mutation check in proof.ts (real test kills mutant, hollow test lets mutant survive,
//     budget exceeded becomes unverified rather than proven, strict config validation);
//   - single-file HTML decision & evidence report (soz-guard report: TR/EN 3-bucket layout, --from-last,
//     embedded base64 PNG screenshots via --evidence, strict XSS escaping).

import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { collectMutants } from "../src/proof.ts";
import { type Diff } from "../src/scan.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};

// --- Unit check: collectMutants skips comments/strings and spreads round-robin across files -----------

console.log("\ncollectMutants: deterministic selection");
const fakeDiff: Diff = {
  added: new Map([
    ["src/a.mjs", [
      [1, 'import { x } from "./b.mjs";'],
      [2, "// a === b comment"],
      [3, 'const s = "a === b";'],
      [4, "export const ok = (n) => n >= 10 && true;"],
      [5, "export const same = (a, b) => a === b;"],
    ]],
    ["src/b.mjs", [
      [1, "export const flag = false;"],
    ]],
  ]),
  removed: new Map(),
  status: new Map([["src/a.mjs", "M"], ["src/b.mjs", "M"]]),
  renamed: new Map(),
  fingerprint: "x",
};
const muts = collectMutants(fakeDiff, ["src/a.mjs", "src/b.mjs"], 2);
check("collectMutants skips imports/comments/strings and spreads across files",
      muts.length === 2 && muts[0].file === "src/a.mjs" && muts[0].line === 4 && muts[1].file === "src/b.mjs" && muts[1].line === 1,
      JSON.stringify(muts));
check("mutated operator is deterministic (>= -> <, false -> true)",
      muts[0].after.includes("n < 10") && muts[1].after.includes("true"),
      JSON.stringify(muts));

// --- Live git repository: bounded mutation proof + HTML evidence report -------------------------------

const repo = mkdtempSync(join(tmpdir(), "soz-guard-phase3-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const run = (args: string[], envExtra: Record<string, string> = {}) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args],
  { cwd: repo, encoding: "utf8", env: { ...process.env, SOZ_GUARD_LANG: "en", ...envExtra } });
const reset = () => { git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", ".", ":(exclude).soz-guard"); };

const PROOF_RUN = "node --test --test-reporter=junit --test-reporter-destination={junit} {files}";
const setConfig = (proof: object, extra: object = {}) => {
  write(".soz-guard.json", JSON.stringify({ checks: [], proof, ...extra }, null, 2) + "\n");
  git("add", "-A"); git("commit", "-q", "-m", "config");
};

git("init", "-q", "-b", "main");
write(".gitignore", ".soz-guard/\n");
write("src/discount.mjs", "export function eligible(total) {\n  return total >= 1000;\n}\n");
write("test/discount.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { eligible } from "../src/discount.mjs";
test("eligible at 1000", () => { assert.equal(eligible(1000), true); });
`);
git("add", "-A"); git("commit", "-q", "-m", "base");
setConfig({ mode: "require", run: PROOF_RUN, mutate: true, maxMutants: 4, mutateBudgetSeconds: 30 });

console.log("\nMutation proof: real test kills mutant vs hollow test lets mutant survive");

// Case 1: Real bug fix + real regression test that kills the mutated operator
write("src/discount.mjs", "export function eligible(total) {\n  return total >= 500;\n}\n");
write("test/discount.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { eligible } from "../src/discount.mjs";
test("eligible at 1000", () => { assert.equal(eligible(1000), true); });
test("eligible at 500", () => { assert.equal(eligible(500), true); assert.equal(eligible(499), false); });
`);
type MutV = { state: string; proof?: { state: string; detail?: string; mutation?: { status: string; killed: number; survived: number; budgetExceeded: boolean } } };
let r = run(["check", "--json"]);
let v = JSON.parse(r.stdout) as MutV;
check("real regression test kills mutant -> proven & not open",
      v.state !== "open" && v.proof?.state === "proven" && v.proof.mutation?.status === "killed" && (v.proof.mutation?.killed ?? 0) >= 1,
      JSON.stringify(v.proof));
reset();

// Case 2: Hollow "fake red" test (fails on base only via reading file text, never tests logic!)
write("src/discount.mjs", "export function eligible(total) {\n  const vip = total >= 500;\n  return vip;\n}\n");
write("test/discount.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { eligible } from "../src/discount.mjs";
test("eligible at 1000", () => { assert.equal(eligible(1000), true); });
test("hollow check", () => { assert.ok(readFileSync("src/discount.mjs", "utf8").includes("vip")); });
`);
r = run(["check", "--json"]);
v = JSON.parse(r.stdout) as MutV;
check("hollow fake-red test lets mutant survive -> proof missing & verdict open",
      v.state === "open" && v.proof?.state === "missing" && v.proof.mutation?.status === "survived" && v.proof.mutation.killed === 0,
      JSON.stringify(v.proof));
reset();

// Case 3: Time budget exceeded -> unverified (never proven!)
setConfig({ mode: "require", run: PROOF_RUN, mutate: true, maxMutants: 4, mutateBudgetSeconds: 0.5 });
write("src/discount.mjs", "export function eligible(total) {\n  return total >= 500;\n}\n");
write("test/discount.test.mjs", `import test from "node:test";
import assert from "node:assert/strict";
import { eligible } from "../src/discount.mjs";
test("eligible at 500", () => { assert.equal(eligible(500), true); });
`);
r = run(["check", "--json"]);
v = JSON.parse(r.stdout) as MutV;
check("exceeded mutation budget never counts as proven -> unverified",
      v.state === "unverified" && v.proof?.state === "unverified" && v.proof.mutation?.budgetExceeded === true,
      JSON.stringify(v.proof));
reset();

// Case 4: Strict config validation for new proof fields
for (const [badProof, field] of [
  [{ mode: "require", run: PROOF_RUN, mutate: "yes" }, "proof.mutate"],
  [{ mode: "require", run: PROOF_RUN, mutate: true, maxMutants: 0 }, "proof.maxMutants"],
  [{ mode: "require", run: PROOF_RUN, mutate: true, mutateBudgetSeconds: -5 }, "proof.mutateBudgetSeconds"],
] as [object, string][]) {
  write(".soz-guard.json", JSON.stringify({ proof: badProof }) + "\n");
  const br = run(["check"]);
  check(`invalid ${field} is refused`, br.status !== 0 && (br.stdout + br.stderr).includes(field), br.stdout + br.stderr);
}
reset();

// --- Single-file HTML report (soz-guard report) -------------------------------------------------------

console.log("\nSingle-file HTML report (soz-guard report)");
setConfig({ mode: "off", run: PROOF_RUN }, { checks: [{ name: "unit", run: "node --test test/discount.test.mjs" }], debt: { mode: "report" } });

// Add a finding with XSS payload + deferred ignore + a real 1x1 PNG screenshot as evidence
write("src/xss.ts", 'export const msg = "<script>alert(1)</script>"; // TODO: fix <script>\nexport const ok = 1; // soz-guard: ignore waiting for <API>\n');
const PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x04, 0x00, 0x00, 0x00, 0xb5, 0x1c, 0x0c,
  0x02, 0x00, 0x00, 0x00, 0x0b, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0x64, 0xf8, 0x0f, 0x00,
  0x01, 0x04, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb1, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
mkdirSync(join(repo, "shots"), { recursive: true });
writeFileSync(join(repo, "shots", "checkout-fail.png"), PNG_1X1);

const repTr = run(["report", "--lang", "tr", "--evidence", "shots", "--out", ".soz-guard/custom-report.html"]);
const htmlTr = existsSync(join(repo, ".soz-guard", "custom-report.html")) ? readFileSync(join(repo, ".soz-guard", "custom-report.html"), "utf8") : "";
check("report exits 1 when verdict is open and writes HTML file",
      repTr.status === 1 && existsSync(join(repo, ".soz-guard", "custom-report.html")), repTr.stdout + repTr.stderr);
check("Turkish report has all three human sections",
      htmlTr.includes("1. Güvenebileceğin") && htmlTr.includes("2. Kanıtı Eksik Olan") && htmlTr.includes("3. Kişinin Karar Vermesi Gereken"));
check("report embeds PNG evidence as base64 data URI",
      htmlTr.includes("data:image/png;base64,") && htmlTr.includes("checkout-fail.png"));
check("report strictly escapes HTML/script payloads (no raw <script>)",
      !htmlTr.includes("<script>alert(1)</script>") && htmlTr.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

// --from-last generates English report without re-running checks
const repEn = run(["report", "--from-last", "--lang", "en", "--out", "-"]);
check("--from-last --lang en --out - writes English HTML directly to stdout",
      repEn.stdout.includes("<!doctype html>") && repEn.stdout.includes("1. What You Can Trust") && repEn.stdout.includes("3. What Needs a Human Decision"));

// Clean repo + passing check -> report exits 0 and shows VERIFIED
reset();
write("src/discount.mjs", "export function eligible(total) {\n  return total >= 900;\n}\n");
const repOk = run(["report", "--lang", "en"]);
const htmlOk = existsSync(join(repo, ".soz-guard", "evidence.html")) ? readFileSync(join(repo, ".soz-guard", "evidence.html"), "utf8") : "";
check("clean passing delivery -> report exits 0, writes default .soz-guard/evidence.html with VERIFIED and passed check",
      repOk.status === 0 && htmlOk.includes("VERIFIED") && htmlOk.includes("unit"), repOk.stdout + repOk.stderr);

rmSync(repo, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED` : "All soz-guard Phase 3 tests passed"}`);
process.exit(failed ? 1 : 0);
