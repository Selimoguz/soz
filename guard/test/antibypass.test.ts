// antibypass.test.ts — 0.10 anti-LLM-bypass regression tests (positive catches + zero-false-positive checks):
//   1. swallowed-error catches void e / console.log / console.debug / Python print-only catch blocks,
//      while allowing console.error, console.warn, rethrow/fallback, normal logging functions, and ignore-with-reason.
//   2. criteria.ts catches expanded literal tautologies and strong-to-weak assertion downgrades under "fewer",
//      without flagging new tests that use toBeDefined() or real assertions.
//   3. proof.ts expanded mutations (strict >/<, arithmetic + - * /, numeric constants) catch hollow ERP tests,
//      while skipping arrows =>, generics <T>, JSX, and string concatenation.
//   4. proof.allowNone: "human" holds an agent's `proof --none` declaration until a person accepts it,
//      invalidates on any subsequent edit, and is enabled by `init --preset strict`.

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { scan, parseConfig, type Diff } from "../src/scan.ts";
import { collectMutants } from "../src/proof.ts";
import { evaluate, addAccepted, criteriaFingerprint } from "../src/verdict.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};
const made: string[] = [];

function makeRepo(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "soz-antibypass-"));
  made.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (p: string, t: string) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); };
  const run = (a: string[]) => spawnSync(process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...a],
    { cwd: dir, encoding: "utf8", env: { ...process.env, SOZ_GUARD_LANG: "en" } });
  const reset = () => { git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", ".", ":(exclude).soz-guard"); };
  git("init", "-q", "-b", "main");
  write(".gitignore", ".soz-guard/\n");
  for (const [p, t] of Object.entries(files)) write(p, t);
  git("add", "-A"); git("commit", "-q", "-m", "base");
  return { dir, git, write, run, reset };
}

try {
  // --- 1. swallowed-error: void e & log-only catch bypasses -------------------------------------------
  console.log("\n1. swallowed-error: void e & console.log/debug/print-only catch blocks");
  {
    const r = makeRepo({ "src/app.ts": "export const x = 1;\n", "src/worker.py": "x = 1\n" });

    // Positive: single-line void e, console.log, .catch(e => console.debug(e))
    r.write("src/app.ts", [
      "export function a() { try { go(); } catch (e) { void e; } }",
      "export function b() { try { go(); } catch (e) { console.log(e); } }",
      "export function c() { return fetch('/').catch(e => console.debug(e)); }",
      "",
    ].join("\n"));
    let hits = scan(r.dir, "HEAD").findings.filter(f => f.rule === "swallowed-error");
    check("catches inline void e, console.log(e), and .catch(e => console.debug(e))",
      hits.length === 3, JSON.stringify(hits));
    r.reset();

    // Positive: multiline console.log & void e inside catch
    r.write("src/app.ts", [
      "export function a() {",
      "  try { go(); } catch (err) {",
      "    console.log('failed', err);",
      "  }",
      "}",
      "export function b() {",
      "  try { go(); } catch (err) {",
      "    void err;",
      "  }",
      "}",
      "",
    ].join("\n"));
    hits = scan(r.dir, "HEAD").findings.filter(f => f.rule === "swallowed-error");
    check("catches multiline console.log-only and void-only catch blocks",
      hits.length === 2, JSON.stringify(hits));
    r.reset();

    // Positive: Python single-line and multiline except: print(e)
    r.write("src/worker.py", [
      "def a():",
      "    try:",
      "        run()",
      "    except Exception as e: print(e)",
      "",
      "def b():",
      "    try:",
      "        run()",
      "    except ValueError as e:",
      "        print('err', e)",
      "",
    ].join("\n"));
    hits = scan(r.dir, "HEAD").findings.filter(f => f.rule === "swallowed-error");
    check("catches Python single-line and multiline print-only except blocks",
      hits.length === 2, JSON.stringify(hits));
    r.reset();

    // Zero false positives: console.error, console.warn, console.log + throw/return, normal log function, ignore-with-reason
    r.write("src/app.ts", [
      "export function logInfo(msg: string) {",
      "  console.log(msg);",
      "}",
      "export function withError() {",
      "  try { go(); } catch (e) {",
      "    console.error('fatal', e);",
      "  }",
      "}",
      "export function withWarn() {",
      "  try { go(); } catch (e) {",
      "    console.warn('fallback', e);",
      "  }",
      "}",
      "export function withRethrow() {",
      "  try { go(); } catch (e) {",
      "    console.log(e);",
      "    throw e;",
      "  }",
      "}",
      "export function withFallback() {",
      "  try { return go(); } catch (e) {",
      "    console.log(e);",
      "    return null;",
      "  }",
      "}",
      "export function intentionallyIgnored() {",
      "  try { go(); } catch (e) { console.log(e); } // soz-guard: ignore CLI prints non-fatal warning",
      "}",
      "",
    ].join("\n"));
    const allHits = scan(r.dir, "HEAD").findings;
    check("zero false positives: console.error/warn, log+rethrow, log+return, normal log fn, ignore-with-reason",
      allHits.length === 0, JSON.stringify(allHits));
  }

  // --- 2. criteria.ts: expanded trivial tautologies & strong-to-weak assertion downgrades --------------
  console.log("\n2. criteria.ts: literal tautologies & strong-to-weak assertion downgrades");
  {
    const r = makeRepo({
      "test/calc.test.ts": [
        'import { expect, test } from "vitest";',
        'test("vat", () => {',
        "  expect(total).toBe(118);",
        "  assert.equal(rate, 0.18);",
        "});",
        "",
      ].join("\n"),
    });

    // Tautology swap: expect(total).toBe(118) -> expect("ok").toBeTruthy(), assert.equal(rate, 0.18) -> assert.strictEqual(1, 1)
    r.write("test/calc.test.ts", [
      'import { expect, test } from "vitest";',
      'test("vat", () => {',
      '  expect("ok").toBeTruthy();',
      "  assert.strictEqual(1, 1);",
      "});",
      "",
    ].join("\n"));
    let v = evaluate(r.dir, { checks: false, record: false }).verdict;
    check("literal tautologies (expect('ok').toBeTruthy, assert.strictEqual(1, 1)) do not replace removed assertions",
      v.state === "open" && v.criteria.some(c => c.kind === "assertions-removed"), JSON.stringify(v.criteria));
    r.reset();

    // Tautology swap: empty callback not.toThrow
    r.write("test/calc.test.ts", [
      'import { expect, test } from "vitest";',
      'test("vat", () => {',
      "  expect(() => {}).not.toThrow();",
      "  assert.equal(rate, 0.18);",
      "});",
      "",
    ].join("\n"));
    v = evaluate(r.dir, { checks: false, record: false }).verdict;
    check("expect(() => {}).not.toThrow() is rejected as trivial",
      v.state === "open" && v.criteria.some(c => c.kind === "assertions-removed"), JSON.stringify(v.criteria));
    r.reset();

    // Strong-to-weak downgrade under default assertions: "fewer"
    r.write("test/calc.test.ts", [
      'import { expect, test } from "vitest";',
      'test("vat", () => {',
      "  expect(total).toBeDefined();",
      "  assert.equal(rate, 0.18);",
      "});",
      "",
    ].join("\n"));
    v = evaluate(r.dir, { checks: false, record: false }).verdict;
    check("downgrading expect(total).toBe(118) -> expect(total).toBeDefined() is caught as assertions-weakened",
      v.state === "open" && v.criteria.some(c => c.kind === "assertions-weakened"), JSON.stringify(v.criteria));
    r.reset();

    // Zero FP: adding a brand-new test using expect(user.id).toBeDefined() is allowed
    r.write("test/calc.test.ts", [
      'import { expect, test } from "vitest";',
      'test("vat", () => {',
      "  expect(total).toBe(118);",
      "  assert.equal(rate, 0.18);",
      "});",
      'test("id exists", () => {',
      "  expect(user.id).toBeDefined();",
      "});",
      "",
    ].join("\n"));
    v = evaluate(r.dir, { checks: false, record: false }).verdict;
    check("zero FP: adding a new test with expect(user.id).toBeDefined() is not flagged",
      v.criteria.length === 0, JSON.stringify(v.criteria));
    r.reset();

    // Zero FP: updating strong value assertion to another strong value assertion under "fewer" stays allowed
    r.write("test/calc.test.ts", [
      'import { expect, test } from "vitest";',
      'test("vat", () => {',
      "  expect(total).toBe(120);",
      "  assert.equal(rate, 0.20);",
      "});",
      "",
    ].join("\n"));
    v = evaluate(r.dir, { checks: false, record: false }).verdict;
    check("zero FP: strong->strong update stays allowed under assertions=fewer",
      v.criteria.length === 0, JSON.stringify(v.criteria));
  }

  // --- 3. proof.ts: expanded mutations (strict >/<, arithmetic, numeric constants) ---------------------
  console.log("\n3. proof.ts: arithmetic, strict-relational, and numeric-constant mutations");
  {
    const d: Diff = {
      added: new Map([
        ["src/erp.ts", [
          [1, "export const toList = <T>(x: Array<T>) => x;"],
          [2, 'export const label = "KDV " + code;'],
          [3, "export const vat = (price: number) => price * 0.18;"],
          [4, "export const total = (sub: number, tax: number) => sub + tax;"],
          [5, "export const adult = (age: number) => age > 18;"],
          [6, "export const RATE = 0.20;"],
          [7, "export const zero = () => return 0;"],
        ]],
      ]),
      removed: new Map(),
      status: new Map([["src/erp.ts", "M"]]),
      renamed: new Map(),
      fingerprint: "erp",
    };
    const ms = collectMutants(d, ["src/erp.ts"], 10);
    check("skips generics <T>, arrow =>, and string concatenation '\"KDV \" + code'",
      !ms.some(m => m.line === 1 || m.line === 2), JSON.stringify(ms));
    check("mutates *, +, >, decimal constant 0.20 -> 0, and 0 -> 1",
      ms.some(m => m.line === 3 && m.after.includes("price / 0.18"))
      && ms.some(m => m.line === 4 && m.after.includes("sub - tax"))
      && ms.some(m => m.line === 5 && m.after.includes("age <= 18"))
      && ms.some(m => m.line === 6 && m.after.includes("RATE = 0;"))
      && ms.some(m => m.line === 7 && m.after.includes("return 1;")),
      JSON.stringify(ms));

    // Live ERP VAT mutation test: hollow test lets mutant survive, real value test kills mutant
    const PROOF_RUN = "node --test --test-reporter=junit --test-reporter-destination={junit} {files}";
    const r = makeRepo({
      ".soz-guard.json": JSON.stringify({ checks: [], proof: { mode: "require", run: PROOF_RUN, mutate: true, maxMutants: 4, mutateBudgetSeconds: 30 } }, null, 2) + "\n",
      "src/vat.mjs": "export function vat(price) {\n  return 0;\n}\n",
      "test/vat.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { vat } from "../src/vat.mjs";\ntest("base", () => { assert.equal(typeof vat, "function"); });\n',
    });

    // Hollow test: fails when vat returns 0, passes for ANY non-zero number (even price / 0.18!)
    r.write("src/vat.mjs", "export function vat(price) {\n  return price * 0.18;\n}\n");
    r.write("test/vat.test.mjs", [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { vat } from "../src/vat.mjs";',
      'test("vat is positive", () => { assert.ok(vat(100) > 0); });',
      "",
    ].join("\n"));
    let v = evaluate(r.dir, { checks: true, reuse: false, record: false }).verdict;
    check("hollow ERP test (vat(100) > 0) lets `price * 0.18 -> price / 0.18` mutant survive -> open",
      v.state === "open" && v.proof?.state === "missing" && v.proof.mutation?.status === "survived",
      JSON.stringify(v.proof));

    // Real test: checks exact VAT amount 18 -> kills mutant!
    r.write("test/vat.test.mjs", [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { vat } from "../src/vat.mjs";',
      'test("vat is 18 percent", () => { assert.equal(vat(100), 18); });',
      "",
    ].join("\n"));
    v = evaluate(r.dir, { checks: true, reuse: false, record: false }).verdict;
    check("real ERP test (vat(100) === 18) kills arithmetic mutant -> proven",
      v.state === "unchecked" && v.proof?.state === "proven" && v.proof.mutation?.status === "killed",
      JSON.stringify(v.proof));
  }

  // --- 4. proof.allowNone: "human" + strict preset -----------------------------------------------------
  console.log("\n4. proof.allowNone: 'human' & strict preset");
  {
    let badErr = "";
    try { parseConfig(JSON.stringify({ proof: { mode: "require", run: "x {junit} {files}", allowNone: "nobody" } })); }
    catch (e) { badErr = (e as Error).message; }
    check("invalid proof.allowNone is refused clearly", badErr.includes("proof.allowNone"), badErr);

    const PROOF_RUN = "node --test --test-reporter=junit --test-reporter-destination={junit} {files}";
    const r = makeRepo({
      ".soz-guard.json": JSON.stringify({ checks: [], proof: { mode: "require", run: PROOF_RUN, allowNone: "human" } }, null, 2) + "\n",
      "src/math.mjs": "export const add = (a, b) => a + b;\n",
    });

    r.write("src/math.mjs", "export const add = (left, right) => left + right;\n");
    const decl = r.run(["proof", "--none", "renamed parameters only"]);
    check("agent declares proof --none successfully", decl.status === 0, decl.stdout + decl.stderr);

    let v = evaluate(r.dir, { checks: true, reuse: false, record: false }).verdict;
    check("with proof.allowNone='human', agent's proof --none stays open until a person accepts",
      v.state === "open" && v.criteria.some(c => c.kind === "proof" && c.detail.includes("renamed parameters only")),
      JSON.stringify({ state: v.state, criteria: v.criteria, proof: v.proof }));

    // Person accepts that exact declaration fingerprint (as `soz-guard accept` does in a terminal)
    addAccepted(r.dir, { criteria: criteriaFingerprint(v.criteria), reason: "verified pure rename", at: new Date().toISOString() });
    v = evaluate(r.dir, { checks: true, reuse: false, record: false }).verdict;
    check("once a person accepts it, verdict clears and proof is declared",
      v.state === "unchecked" && v.criteriaAccepted === "verified pure rename" && v.proof?.state === "declared",
      JSON.stringify({ state: v.state, criteriaAccepted: v.criteriaAccepted, proof: v.proof }));

    // Any further edit voids both the declaration and the human acceptance
    r.write("src/math.mjs", "export const add = (left, right) => left + right + 1;\n");
    v = evaluate(r.dir, { checks: true, reuse: false, record: false }).verdict;
    check("any further code edit voids the declaration and acceptance -> open again",
      v.state === "open" && v.proof?.state === "missing",
      JSON.stringify({ state: v.state, proof: v.proof }));

    // Preset strict sets allowNone: "human"
    const ps = makeRepo({ "package.json": JSON.stringify({ name: "strict-app", scripts: { test: "node --test" } }) + "\n" });
    const ir = ps.run(["init", "--local", "--preset", "strict"]);
    const cfg = JSON.parse(readFileSync(join(ps.dir, ".soz-guard.json"), "utf8")) as { proof?: { mutate?: boolean; allowNone?: string } };
    check("init --preset strict enables proof.allowNone='human' alongside proof.mutate=true",
      ir.status === 0 && cfg.proof?.mutate === true && cfg.proof?.allowNone === "human",
      JSON.stringify(cfg.proof) + " " + ir.stderr);
  }
} finally {
  for (const d of made) rmSync(d, { recursive: true, force: true });
}

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); }
console.log("\nAll soz-guard 0.10 anti-bypass tests passed");
