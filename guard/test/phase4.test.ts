// phase4.test.ts — Phase 4 regression tests:
//   - init --preset vibe | team | strict (and bad preset refused);
//   - Vitest & Jest auto-detection in suggestedProof when locally installed in node_modules;
//   - init --github creates .github/workflows/soz-guard.yml without overwriting an existing one;
//   - ci --markdown --html writes PR Markdown summary, appends GITHUB_STEP_SUMMARY, and writes evidence.html.

import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};
const made: string[] = [];

function project(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "soz-guard-phase4-"));
  made.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd: dir, encoding: "utf8" }).trim();
  const write = (p: string, t: string) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); };
  const run = (a: string[], envExtra: Record<string, string> = {}) => spawnSync(process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...a],
    { cwd: dir, encoding: "utf8", env: { ...process.env, SOZ_GUARD_LANG: "en", ...envExtra } });
  git("init", "-q", "-b", "main");
  write(".gitignore", "node_modules/\n");
  for (const [p, t] of Object.entries(files)) write(p, t);
  git("add", "-A"); git("commit", "-q", "-m", "base");
  return { dir, write, run, git };
}
const pkg = (test: string) => JSON.stringify({ name: "app", private: true, type: "module", scripts: { test } }) + "\n";
type Cfg = { assertions?: string; debt?: { mode: string }; proof?: { mode: string; run: string; mutate?: boolean } };
const readCfg = (dir: string) => JSON.parse(readFileSync(join(dir, ".soz-guard.json"), "utf8")) as Cfg;

console.log("\ninit --preset vibe | team | strict");
{
  const p = project({ "package.json": pkg("node --test") });
  const r = p.run(["init", "--local", "--preset", "vibe"]);
  const c = readCfg(p.dir);
  check("vibe preset sets debt.mode=require, proof.mode=report, assertions=fewer",
        r.status === 0 && c.debt?.mode === "require" && c.proof?.mode === "report" && c.assertions === "fewer",
        `${r.status} ${JSON.stringify(c)} ${r.stderr}`);
}
{
  const p = project({ "package.json": pkg("node --test") });
  const r = p.run(["init", "--local", "--preset", "team"]);
  const c = readCfg(p.dir);
  check("team preset sets debt.mode=require, proof.mode=require, assertions=any-change",
        r.status === 0 && c.debt?.mode === "require" && c.proof?.mode === "require" && c.assertions === "any-change" && !c.proof.mutate,
        `${r.status} ${JSON.stringify(c)} ${r.stderr}`);
}
{
  const p = project({ "package.json": pkg("node --test") });
  const r = p.run(["init", "--local", "--preset", "strict"]);
  const c = readCfg(p.dir);
  check("strict preset enables proof.mutate=true as well",
        r.status === 0 && c.debt?.mode === "require" && c.proof?.mode === "require" && c.proof.mutate === true && c.assertions === "any-change",
        `${r.status} ${JSON.stringify(c)} ${r.stderr}`);
}
{
  const p = project({ "package.json": pkg("node --test") });
  const r = p.run(["init", "--preset", "yolo"]);
  check("unknown preset is refused clearly", r.status !== 0 && r.stderr.includes("yolo"), r.stdout + r.stderr);
}

console.log("\nsuggestedProof: Vitest and Jest when locally installed");
{
  const p = project({ "package.json": pkg("vitest run") });
  p.write("node_modules/.bin/vitest", "#!/bin/sh\n");
  p.run(["init", "--local", "--preset", "team"]);
  const c = readCfg(p.dir);
  check("vitest locally installed in node_modules/.bin -> recognised for proof.run",
        c.proof?.mode === "require" && c.proof.run.includes("vitest run --reporter=junit --outputFile={junit} {files}"),
        JSON.stringify(c.proof));
}
{
  const p = project({ "package.json": pkg("jest") });
  p.write("node_modules/.bin/jest", "#!/bin/sh\n");
  p.write("node_modules/jest-junit/package.json", '{"name":"jest-junit"}');
  p.run(["init", "--local", "--preset", "team"]);
  const c = readCfg(p.dir);
  check("jest + jest-junit locally installed -> recognised for proof.run",
        c.proof?.mode === "require" && c.proof.run.includes("jest --reporters=jest-junit --outputFile={junit} {files}"),
        JSON.stringify(c.proof));
}

console.log("\ninit --github: workflow generation and idempotency");
{
  const p = project({ "package.json": pkg("node --test"), "package-lock.json": "{}\n" });
  const r1 = p.run(["init", "--github"]);
  const wf = join(p.dir, ".github", "workflows", "soz-guard.yml");
  const text = existsSync(wf) ? readFileSync(wf, "utf8") : "";
  check("--github creates .github/workflows/soz-guard.yml with fetch-depth: 0, read-only perms, markdown + html report",
        r1.status === 0 && text.includes("fetch-depth: 0") && text.includes("contents: read")
        && text.includes("ci --checks --markdown --html .soz-guard/evidence.html") && text.includes("npm ci"),
        text);
  check("--github alone does not force Claude settings when --claude was not asked",
        !existsSync(join(p.dir, ".claude", "settings.json")));
  p.write(".github/workflows/soz-guard.yml", "# custom workflow\n");
  const r2 = p.run(["init", "--github"]);
  check("existing workflow is never overwritten",
        r2.status === 0 && readFileSync(wf, "utf8") === "# custom workflow\n" && r2.stdout.includes("already there"),
        r2.stdout);
}

console.log("\nci --markdown --html + GITHUB_STEP_SUMMARY");
{
  const p = project({
    "package.json": pkg("node --test"),
    ".soz-guard.json": JSON.stringify({ checks: [{ name: "unit", run: "node --test" }], debt: { mode: "report" } }) + "\n",
    "src/a.mjs": "export const add = (a, b) => a + b;\n",
    "test/a.test.mjs": 'import test from "node:test"; import assert from "node:assert/strict"; import { add } from "../src/a.mjs"; test("add", () => assert.equal(add(1, 2), 3));\n',
  });
  p.git("checkout", "-q", "-b", "feat");
  p.write("src/a.mjs", "export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n");
  p.git("add", "-A"); p.git("commit", "-q", "-m", "add sub");

  const summary = join(p.dir, ".soz-guard", "step-summary.md");
  mkdirSync(dirname(summary), { recursive: true });
  const rOk = p.run(["ci", "--base", "main", "--checks", "--markdown", "--lang", "tr", "--html", ".soz-guard/ci-evidence.html"], { GITHUB_STEP_SUMMARY: summary });
  check("ci --markdown --html passes on clean branch and prints Turkish Markdown summary",
        rOk.status === 0 && rOk.stdout.includes("## ✅ soz-guard: DOĞRULANDI") && rOk.stdout.includes("### 1. Güvenebileceğin"),
        rOk.stdout + rOk.stderr);
  check("GITHUB_STEP_SUMMARY receives the Markdown summary",
        existsSync(summary) && readFileSync(summary, "utf8").includes("## ✅ soz-guard: DOĞRULANDI"));
  check("--html writes single-file evidence HTML from ci",
        existsSync(join(p.dir, ".soz-guard", "ci-evidence.html")) && readFileSync(join(p.dir, ".soz-guard", "ci-evidence.html"), "utf8").includes("DOĞRULANDI"));

  p.write("src/a.mjs", "export const add = (a, b) => a + b;\n// TODO: finish sub\n");
  p.git("add", "-A"); p.git("commit", "-q", "-m", "unfinished");
  const rFail = p.run(["ci", "--base", "main", "--checks", "--markdown", "--lang", "en"]);
  check("ci --markdown exits 1 on unfinished work and lists the finding in section 3",
        rFail.status === 1 && rFail.stdout.includes("## ❌ soz-guard: OPEN") && rFail.stdout.includes("[todo]"),
        rFail.stdout + rFail.stderr);
}

for (const d of made) rmSync(d, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED` : "All soz-guard Phase 4 tests passed"}`);
process.exit(failed ? 1 : 0);
