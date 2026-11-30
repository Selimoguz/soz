// proof-init.test.ts — soz-guard init fills in "proof.run" for a test runner it recognises for certain, leaves
// "proof" off, and guesses no command for one it does not. The command it fills in is then run for real.

import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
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

/** A fresh git project with FILES, committed. */
function project(files: Record<string, string>): { dir: string; write: (p: string, t: string) => void; run: (a: string[]) => ReturnType<typeof spawnSync>; git: (...a: string[]) => string } {
  const dir = mkdtempSync(join(tmpdir(), "soz-guard-proof-init-"));
  made.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd: dir, encoding: "utf8" }).trim();
  const write = (p: string, t: string) => { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t); };
  const run = (a: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...a],
                                         { cwd: dir, encoding: "utf8", env: { ...process.env, SOZ_GUARD_LANG: "en" } });
  git("init", "-q", "-b", "main");
  write(".gitignore", "node_modules/\n__pycache__/\n.pytest_cache/\n");
  for (const [p, t] of Object.entries(files)) write(p, t);
  git("add", "-A"); git("commit", "-q", "-m", "base");
  return { dir, write, run, git };
}
const pkg = (test: string) => JSON.stringify({ name: "app", private: true, type: "module", scripts: { test } }) + "\n";
type Cfg = { proof?: { mode: string; run: string } };
const config = (dir: string) => JSON.parse(readFileSync(join(dir, ".soz-guard.json"), "utf8")) as Cfg;
const NODE = "node --test --test-reporter=junit --test-reporter-destination={junit} {files}";

console.log("\nnode --test: recognised, filled in, left off");
{
  const p = project({ "package.json": pkg("node --test") });
  const r = p.run(["init", "--local"]);
  const c = config(p.dir);
  check("proof.run is node --test with a JUnit report, and proof is off", c.proof?.mode === "off" && c.proof.run === NODE, JSON.stringify(c.proof));
  check("init says it is off, and where the command came from", String(r.stdout).includes("\"proof\" is off") && String(r.stdout).includes("package.json (node --test)"), String(r.stdout));
  const v = JSON.parse(String(p.run(["check", "--json"]).stdout)) as { proof?: unknown };
  check("off: nothing is run for it", v.proof === undefined, JSON.stringify(v));
}
{
  const p = project({ "package.json": pkg("node --experimental-strip-types --test --test-reporter=spec test/") });
  const c = config((p.run(["init", "--local"]), p.dir));
  check("the script's own node flags are kept; its files and its reporter are replaced",
        c.proof?.run === "node --experimental-strip-types --test --test-reporter=junit --test-reporter-destination={junit} {files}", JSON.stringify(c.proof));
}

console.log("\nNot recognised for certain: no command guessed");
for (const [what, script] of [["jest", "jest"], ["vitest", "vitest run"], ["mocha", "mocha"], ["node --test after a build step", "npm run build && node --test"],
                              ["node --test with a flag whose value is the next word", "node --import tsx --test"], ["node with a short flag", "node -r ts-node/register --test"]]) {
  const p = project({ "package.json": pkg(script) });
  const r = p.run(["init", "--local"]);
  const c = config(p.dir);
  check(`${what}: no "proof" written, and init says so`, c.proof === undefined && String(r.stdout).includes("no command was guessed"), `${JSON.stringify(c.proof)} ${r.stdout}`);
}
{
  const p = project({ "README.md": "an app\n" });
  check("no package.json and no pytest settings: no \"proof\"", (p.run(["init", "--local"]), config(p.dir)).proof === undefined);
}

console.log("\nAn existing .soz-guard.json is the owner's: said, not changed");
{
  const p = project({ "package.json": pkg("node --test"), ".soz-guard.json": JSON.stringify({ checks: [] }) + "\n" });
  const before = readFileSync(join(p.dir, ".soz-guard.json"), "utf8");
  const r = p.run(["init", "--local"]);
  check("the file is left as it is", readFileSync(join(p.dir, ".soz-guard.json"), "utf8") === before);
  check("... and init shows the \"proof\" to add, with the command", String(r.stdout).includes("to have a change shown by a test") && String(r.stdout).includes(NODE.replace(/"/g, "")), String(r.stdout));
}

console.log("\nThe command init fills in, run for real");
{
  const p = project({ "package.json": pkg("node --test"),
                      "src/price.js": "export const withTax = (n) => n;\n" });            // the bug: no tax
  p.run(["init", "--local"]);
  const c = config(p.dir);
  p.write(".soz-guard.json", JSON.stringify({ ...c, proof: { ...c.proof, mode: "require" } }, null, 2) + "\n");
  p.git("add", "-A"); p.git("commit", "-q", "-m", "soz-guard, proof required");
  p.write("src/price.js", "export const withTax = (n) => Math.round(n * 120) / 100;\n");
  p.write("test/price.test.js", "import test from \"node:test\";\nimport assert from \"node:assert\";\nimport { withTax } from \"../src/price.js\";\n"
    + "test(\"tax is added\", () => assert.equal(withTax(10), 12));\n");
  const v = JSON.parse(String(p.run(["check", "--json"]).stdout)) as { state: string; proof?: { state: string } };
  check("node --test: a fix with its test is proven", v.state !== "open" && v.proof?.state === "proven", JSON.stringify(v));
}
{
  const p = project({ "pytest.ini": "[pytest]\n", "price.py": "def with_tax(n):\n    return n\n" });
  const r = p.run(["init", "--local"]);
  const c = config(p.dir);
  if (!c.proof) {
    // init found no way to start pytest here, and said so rather than guessing: nothing more to run
    check("pytest.ini, but pytest does not start on this machine: no command, and init says so", String(r.stdout).includes("no command was guessed"), String(r.stdout));
  } else {
    check("pytest.ini: recognised, with how pytest starts here, and off", c.proof.mode === "off" && /pytest --junitxml=\{junit\} \{files\}$/.test(c.proof.run)
          && String(r.stdout).includes("pytest.ini (pytest, started here as"), `${JSON.stringify(c.proof)} ${r.stdout}`);
    p.write(".soz-guard.json", JSON.stringify({ ...c, proof: { ...c.proof, mode: "require" } }, null, 2) + "\n");
    p.git("add", "-A"); p.git("commit", "-q", "-m", "soz-guard, proof required");
    p.write("price.py", "def with_tax(n):\n    return round(n * 1.2, 2)\n");
    p.write("tests/test_price.py", "from price import with_tax\n\ndef test_tax_is_added():\n    assert with_tax(10) == 12\n");
    const v = JSON.parse(String(p.run(["check", "--json"]).stdout)) as { state: string; proof?: { state: string; detail: string } };
    check("pytest: a fix with its test is proven", v.state !== "open" && v.proof?.state === "proven", JSON.stringify(v));
  }
}

for (const d of made) rmSync(d, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : "\nAll proof init checks passed");
process.exit(failed ? 1 : 0);
