// debt2.test.ts — Phase 2 technical debt radar regression tests:
//   - deep-nesting (C-like & Python, ignoring flat if/else-if chains, classes, and object literals);
//   - multi-language type-escape (Java/Kotlin, C#, Go, Rust);
//   - circular-import (direct A<->B and 3-way A->B->C->A cycles);
//   - orphan-module (dead files caught; entry points, routes, package.json main/bin exempt);
//   - monorepo package.json unused-dependency support.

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

const repo = mkdtempSync(join(tmpdir(), "soz-guard-debt2-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const read = (path: string) => readFileSync(join(repo, path), "utf8");
const run = (args: string[]) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args],
  { cwd: repo, encoding: "utf8", env: { ...process.env, SOZ_GUARD_LANG: "en" } });
type Growth = { file: string; measure: string; before: number; now: number; detail: string };
type V = { state: string; debt?: Growth[]; criteria: { file: string; kind: string; detail: string }[] };
const verdict = () => JSON.parse(run(["check", "--json"]).stdout) as V;
const grew = (v: V, file: string, measure: string) => (v.debt ?? []).some(g => g.file === file && g.measure === measure && g.now > g.before);
const reset = () => { git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", ".", ":(exclude).soz-guard"); };

git("init", "-q", "-b", "main");
write(".gitignore", ".soz-guard/\nnode_modules/\n");
write(".soz-guard.json", JSON.stringify({ debt: { mode: "require", maxNesting: 3 } }, null, 2) + "\n");
write("package.json", JSON.stringify({ name: "root", private: true, main: "dist/boot.js", dependencies: {} }, null, 2) + "\n");
write("src/boot.ts", 'import { a } from "./a.ts";\nexport const start = () => a();\n');
write("src/a.ts", 'import { b } from "./b.ts";\nexport const a = () => b();\n');
write("src/b.ts", 'export const b = () => 1;\n');
write("test/boot.test.ts", 'import { start } from "../src/boot.ts";\nif (start() !== 1) throw new Error("bad");\n');
write("apps/web/package.json", JSON.stringify({ name: "web", private: true, dependencies: { react: "19.0.0" } }, null, 2) + "\n");
write("apps/web/src/index.ts", 'import React from "react";\nexport const App = () => React;\n');
write("src/Order.java", "public class Order {\n  public int total() { return 1; }\n}\n");
write("src/Order.cs", "public class Order {\n  public int Total() { return 1; }\n}\n");
write("src/order.go", "package main\nfunc total() int { return 1 }\n");
write("src/order.rs", "pub fn total() -> i32 { 1 }\n");
write("src/calc.py", "def calc(x):\n    return x + 1\n");
git("add", "-A"); git("commit", "-q", "-m", "base");

console.log("\ndeep-nesting: C-like & Python");
write("src/b.ts", `export function b(items: number[]) {
  if (items.length) {
    for (const x of items) {
      if (x > 0) {
        try {
          return x;
        } catch {
          return 0;
        }
      }
    }
  }
  return 0;
}
`);
let v = verdict();
check("TS nesting depth 4 over limit 3 is caught",
      v.state === "open" && grew(v, "src/b.ts", "deep-nesting")
      && (v.debt ?? []).some(g => g.measure === "deep-nesting" && g.detail.includes("depth 4")),
      JSON.stringify(v.debt));
reset();

write("src/b.ts", `export class Service {
  b(x: number) {
    const cfg = { a: { b: { c: { d: 1 } } } };
    if (x === 1) { return cfg.a.b.c.d; }
    else if (x === 2) { return 2; }
    else if (x === 3) { return 3; }
    else if (x === 4) { return 4; }
    else { return 5; }
  }
}
`);
v = verdict();
check("class + nested object literals + flat if/else-if chain produce zero deep-nesting noise",
      !grew(v, "src/b.ts", "deep-nesting"), JSON.stringify(v.debt));
reset();

write("src/calc.py", `def calc(items):
    if items:
        for x in items:
            if x > 0:
                try:
                    return x
                except ValueError:
                    return 0
    return 0
`);
v = verdict();
check("Python nesting depth 4 over limit 3 is caught",
      grew(v, "src/calc.py", "deep-nesting"), JSON.stringify(v.debt));
reset();

write("src/calc.py", `def calc(x):
    if x == 1:
        return 1
    elif x == 2:
        return 2
    elif x == 3:
        return 3
    elif x == 4:
        return 4
    else:
        return 5
`);
check("Python flat if/elif/else chain produces zero deep-nesting noise",
      !grew(verdict(), "src/calc.py", "deep-nesting"));
reset();

console.log("\nMulti-language type-escape: Java, C#, Go, Rust");
write("src/Order.java", '@SuppressWarnings("unchecked")\npublic class Order {\n  public int total() { return 1; }\n}\n');
check("Java @SuppressWarnings caught as type-escape", grew(verdict(), "src/Order.java", "type-escape"));
reset();

write("src/Order.cs", "#pragma warning disable CS8600\npublic class Order {\n  public int Total() { return 1; }\n}\n");
check("C# #pragma warning disable caught as type-escape", grew(verdict(), "src/Order.cs", "type-escape"));
reset();

write("src/order.go", "package main\nfunc total() int { return 1 } //nolint:errcheck\n");
check("Go //nolint caught as type-escape", grew(verdict(), "src/order.go", "type-escape"));
reset();

write("src/order.rs", "#[allow(dead_code)]\npub fn total() -> i32 { 1 }\n");
check("Rust #[allow(...)] caught as type-escape", grew(verdict(), "src/order.rs", "type-escape"));
reset();

console.log("\ncircular-import: A <-> B and 3-way cycles");
write("src/b.ts", 'import { a } from "./a.ts";\nexport const b = () => a ? 1 : 0;\n');
v = verdict();
check("direct import cycle src/b.ts -> src/a.ts -> src/b.ts caught",
      v.state === "open" && grew(v, "src/b.ts", "circular-import")
      && (v.debt ?? []).some(g => g.measure === "circular-import" && g.detail.includes("src/a.ts")),
      JSON.stringify(v.debt));
reset();

write("src/c.ts", 'import { a } from "./a.ts";\nexport const c = () => a ? 1 : 0;\n');
write("src/b.ts", 'import { c } from "./c.ts";\nexport const b = () => c();\n');
v = verdict();
check("3-way import cycle src/b.ts -> src/c.ts -> src/a.ts -> src/b.ts caught",
      grew(v, "src/b.ts", "circular-import") && grew(v, "src/c.ts", "circular-import"),
      JSON.stringify(v.debt));
reset();

console.log("\norphan-module: dead files vs entry points");
write("src/dead-helper.ts", "export const unused = () => 42;\n");
v = verdict();
check("new file imported by nothing is caught as orphan-module",
      grew(v, "src/dead-helper.ts", "orphan-module"), JSON.stringify(v.debt));
write("src/b.ts", 'import { unused } from "./dead-helper.ts";\nexport const b = () => unused();\n');
v = verdict();
check("... cleared once another file imports it",
      !grew(v, "src/dead-helper.ts", "orphan-module"), JSON.stringify(v.debt));
reset();

write("src/index.ts", "export const entry = () => 1;\n");
write("apps/web/pages/orders.tsx", "export default function Orders() { return null; }\n");
v = verdict();
check("standard entry points (index.ts, pages/*) are not flagged as orphan-module",
      !grew(v, "src/index.ts", "orphan-module") && !grew(v, "apps/web/pages/orders.tsx", "orphan-module"),
      JSON.stringify(v.debt));
reset();

write("src/boot.ts", read("src/boot.ts") + "\nexport const version = 2;\n");
check("package.json main (dist/boot.js -> src/boot.ts) is not flagged as orphan-module",
      !grew(verdict(), "src/boot.ts", "orphan-module"));
reset();

console.log("\nMonorepo package.json unused-dependency");
write("apps/web/package.json", JSON.stringify({ name: "web", private: true, dependencies: { react: "19.0.0", lodash: "4.17.21" } }, null, 2) + "\n");
v = verdict();
check("unused dependency in apps/web/package.json is caught",
      grew(v, "apps/web/package.json", "unused-dependency")
      && (v.debt ?? []).some(g => g.file === "apps/web/package.json" && g.detail.includes("lodash")),
      JSON.stringify(v.debt));
write("apps/web/src/index.ts", 'import React from "react";\nimport { uniq } from "lodash";\nexport const App = () => uniq([React]);\n');
v = verdict();
check("... cleared once code under apps/web/ imports it",
      !grew(v, "apps/web/package.json", "unused-dependency"), JSON.stringify(v.debt));
reset();

console.log("\nStrict config validation for maxNesting");
write(".soz-guard.json", JSON.stringify({ debt: { mode: "require", maxNesting: 0 } }) + "\n");
const badCfg = run(["check"]);
check("debt.maxNesting: 0 is refused", badCfg.status !== 0 && (badCfg.stdout + badCfg.stderr).includes("maxNesting"), badCfg.stdout + badCfg.stderr);
reset();

rmSync(repo, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED` : "All soz-guard Phase 2 debt tests passed"}`);
process.exit(failed ? 1 : 0);
