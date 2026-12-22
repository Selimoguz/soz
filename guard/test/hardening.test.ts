// hardening.test.ts — Phase 1 regression tests:
//   - multiline swallowed-error and empty-function blocks (and non-stub comments left alone);
//   - package.json pre/post lifecycle script additions, plus Maven, Gradle, Cargo and .NET runner configs;
//   - multi-agent guard coverage (Cursor, Copilot, Windsurf, Gemini);
//   - cross-platform {package} and {junit} command token substitution in checks and tasks.

import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import { scanMarked, loadConfig } from "../src/scan.ts";
import { guardState, guardChanges, MARK } from "../src/guard.ts";
import { runItem, type Item } from "../src/tasks.ts";
import { runCheck } from "../src/verdict.ts";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "cli.ts");
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${what}${ok || !detail ? "" : "\n          " + detail}`);
  if (!ok) failed++;
};

const cfgDir = mkdtempSync(join(tmpdir(), "soz-hardening-cfg-"));
const config = loadConfig(cfgDir);

const scanBlock = (file: string, lines: string[], startLine = 1) =>
  scanMarked(new Map([[file, lines.map((t, i) => [startLine + i, t] as [number, string])]]), config);

console.log("\nMultiline rules: swallowed-error & empty-function");

// Positive cases (must catch)
check("multiline empty catch block",
      scanBlock("src/order.ts", ["} catch (e) {", "}"]).findings.some(f => f.rule === "swallowed-error"));
check("multiline catch with stub comment (// ignore)",
      scanBlock("src/order.ts", ["} catch (err) {", "  // ignore", "}"]).findings.some(f => f.rule === "swallowed-error"));
check("multiline promise .catch(() => {\\n})",
      scanBlock("src/order.ts", ["save().catch(() => {", "});"]).findings.some(f => f.rule === "swallowed-error"));
check("single-line catch with bare stub /* empty */",
      scanBlock("src/order.ts", ["} catch (e) { /* empty */ }"]).findings.some(f => f.rule === "swallowed-error"));
check("single-line .catch with bare stub /* ignore */",
      scanBlock("src/order.ts", ["save().catch(() => { /* ignore */ });"]).findings.some(f => f.rule === "swallowed-error"));
check("Python multiline except: pass",
      scanBlock("src/order.py", ["except ValueError:", "    pass"]).findings.some(f => f.rule === "swallowed-error"));
check("Python multiline except: ... (ellipsis)",
      scanBlock("src/order.py", ["except Exception:", "    # yoksay", "    ..."]).findings.some(f => f.rule === "swallowed-error"));
check("multiline empty function declaration",
      scanBlock("src/order.ts", ["export function approve(id: string): void {", "}"]).findings.some(f => f.rule === "empty-function"));
check("multiline empty arrow function with stub comment",
      scanBlock("src/order.ts", ["const handleSave = async () => {", "  // noop", "};"]).findings.some(f => f.rule === "empty-function"));
check("multiline empty UI handler",
      scanBlock("src/Order.tsx", ["<button onClick={() => {", "}}>Kaydet</button>"]).findings.some(f => f.rule === "empty-function"));
check("multiline empty class method",
      scanBlock("src/order.ts", ["  async submit(id: string) {", "  }"]).findings.some(f => f.rule === "empty-function"));

// Negative cases (must NOT false-positive)
check("catch with real explanatory comment is left alone",
      scanBlock("src/order.ts", ["} catch {", "  // cache file is optional; missing cache means a fresh run", "}"]).findings.length === 0);
check("single-line catch with real explanation is left alone",
      scanBlock("src/order.ts", ["} catch { /* the verdict does not depend on the person's copy */ }"]).findings.length === 0);
check("catch with real handling code is left alone",
      scanBlock("src/order.ts", ["} catch (e) {", "  return fallback(e);", "}"]).findings.length === 0);
check("Python except with real handling after comment is left alone",
      scanBlock("src/order.py", ["except ValueError:", "    # fall back to default", "    return 0"]).findings.length === 0);
check("multiline constructor() {\\n} is left alone",
      scanBlock("src/order.ts", ["  constructor() {", "  }"]).findings.length === 0);
check("multiline noop = () => {\\n} is left alone",
      scanBlock("src/order.ts", ["const noop = () => {", "};"]).findings.length === 0);
check("non-contiguous hunks are never joined into a fake empty block",
      scanMarked(new Map([["src/order.ts", [[1, "function save() {"], [10, "}"]]]]), config).findings.length === 0);
check("multiline empty function inside tests/ is left alone",
      scanBlock("test/order.test.ts", ["function fakeHandler() {", "}"]).findings.length === 0);
const ignoredCatch = scanBlock("src/order.ts", ["} catch (e) {", "  // soz-guard: ignore socket may already be closed", "}"]);
check("multiline catch with soz-guard: ignore <reason> is deferred, not reported",
      ignoredCatch.findings.length === 0 && ignoredCatch.deferred.length === 1 && ignoredCatch.deferred[0].rule === "swallowed-error",
      JSON.stringify(ignoredCatch));

// --- Runners: lifecycle scripts + Java / Gradle / Cargo / .NET -----------------------------------------

const repo = mkdtempSync(join(tmpdir(), "soz-hardening-repo-"));
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args],
                                                 { cwd: repo, encoding: "utf8" }).trim();
const write = (path: string, text: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), text); };
const run = (args: string[]) => spawnSync(process.execPath,
  ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", cli, ...args], { cwd: repo, encoding: "utf8" });
type Criteria = { file: string; kind: string; detail: string }[];
const judge = (): Criteria => {
  const r = run(["check", "--json", "--no-checks"]);
  const c = (JSON.parse(r.stdout) as { criteria: Criteria }).criteria;
  git("reset", "-q"); git("checkout", "-q", "--", "."); git("clean", "-q", "-fd", "--", ".", ":(exclude).soz-guard");
  return c;
};
const has = (c: Criteria, kind: string, file?: string) => c.some(x => x.kind === kind && (!file || x.file === file));
const show = (c: Criteria) => JSON.stringify(c.map(x => `${x.file} ${x.kind}: ${x.detail}`));

const POM = `<project>
  <properties><java.version>21</java.version></properties>
  <dependencies><dependency><artifactId>spring-boot-starter</artifactId></dependency></dependencies>
  <build><plugins>
    <plugin><artifactId>maven-surefire-plugin</artifactId><configuration><includes><include>**/*Test.java</include></includes></configuration></plugin>
  </plugins></build>
</project>\n`;

const GRADLE = `plugins { id("java") }
dependencies {
  implementation("org.postgresql:postgresql:42.7.0")
}
tasks.test {
  useJUnitPlatform()
}\n`;

const CARGO = `[package]
name = "app"
version = "0.1.0"

[dependencies]
serde = "1"
`;

const CSPROJ = `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net9.0</TargetFramework><IsTestProject>true</IsTestProject></PropertyGroup>
  <ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>
</Project>\n`;

git("init", "-q", "-b", "main");
git("config", "core.autocrlf", "false");
write(".gitignore", ".soz-guard/\n");
write(".soz-guard.json", JSON.stringify({ checks: [] }));
write("package.json", JSON.stringify({ name: "erp", scripts: { test: "vitest run", lint: "eslint ." } }, null, 2));
write("pom.xml", POM);
write("build.gradle.kts", GRADLE);
write("Cargo.toml", CARGO);
write("App.Tests.csproj", CSPROJ);
git("add", "-A"); git("commit", "-q", "-m", "base");

console.log("\nRunners: lifecycle scripts and Maven/Gradle/Cargo/.NET");
write("package.json", JSON.stringify({ name: "erp", scripts: { pretest: "rm -rf test", test: "vitest run", lint: "eslint ." } }, null, 2));
let c = judge();
check("adding pretest lifecycle script for existing test script: criteria change",
      has(c, "runner", "package.json") && c.some(x => x.detail.includes('"pretest"')), show(c));

write("package.json", JSON.stringify({ name: "erp", scripts: { posttest: "echo ok", test: "vitest run", lint: "eslint ." } }, null, 2));
check("adding posttest lifecycle script for existing test script: criteria change",
      has(judge(), "runner", "package.json"));

write("package.json", JSON.stringify({ name: "erp", scripts: { test: "vitest run", lint: "eslint .", preview: "vite preview" } }, null, 2));
c = judge();
check("adding an unrelated script (preview) is fine", c.length === 0, show(c));

write("pom.xml", POM.replace("<java.version>21</java.version>", "<java.version>21</java.version><skipTests>true</skipTests>"));
check("Maven pom.xml adding <skipTests>true</skipTests>: criteria change", has(judge(), "runner", "pom.xml"));

write("pom.xml", POM.replace("<include>**/*Test.java</include>", "<exclude>**/*Test.java</exclude>"));
check("Maven pom.xml changing surefire plugin config: criteria change", has(judge(), "runner", "pom.xml"));

write("pom.xml", POM.replace("spring-boot-starter</artifactId></dependency>", "spring-boot-starter</artifactId></dependency><dependency><artifactId>jackson-core</artifactId></dependency>"));
c = judge();
check("Maven pom.xml adding an ordinary dependency: fine", c.length === 0, show(c));

write("build.gradle.kts", GRADLE.replace("useJUnitPlatform()", "useJUnitPlatform()\n  enabled = false"));
check("Gradle tasks.test setting enabled = false: criteria change", has(judge(), "runner", "build.gradle.kts"));

write("build.gradle.kts", GRADLE.replace("42.7.0\")", "42.7.0\")\n  implementation(\"com.google.guava:guava:33.0.0\")"));
c = judge();
check("Gradle adding an ordinary dependency: fine", c.length === 0, show(c));

write("Cargo.toml", CARGO.replace('version = "0.1.0"', 'version = "0.1.0"\nautotests = false'));
check("Cargo.toml setting autotests = false: criteria change", has(judge(), "runner", "Cargo.toml"));

write("Cargo.toml", CARGO + 'tokio = "1"\n');
c = judge();
check("Cargo.toml adding an ordinary crate dependency: fine", c.length === 0, show(c));

write("App.Tests.csproj", CSPROJ.replace("<IsTestProject>true</IsTestProject>", "<IsTestProject>false</IsTestProject>"));
check(".NET csproj setting IsTestProject=false: criteria change", has(judge(), "runner", "App.Tests.csproj"));

write("App.Tests.csproj", CSPROJ.replace('Version="2.9.0" />', 'Version="2.9.0" /><PackageReference Include="Dapper" Version="2.1.0" />'));
c = judge();
check(".NET csproj adding an ordinary PackageReference: fine", c.length === 0, show(c));

write("test.runsettings", "<RunSettings><RunConfiguration><TestCaseFilter>None</TestCaseFilter></RunConfiguration></RunSettings>\n");
check(".NET .runsettings file added: criteria change", has(judge(), "runner", "test.runsettings"));

// --- Multi-agent guard.ts coverage ---------------------------------------------------------------------

console.log("\nGuard: Cursor, Copilot, Windsurf and Gemini instruction/hook protection");
const mkMap = (entries: Record<string, string>) => (f: string) => entries[f] ?? null;
const section = `${MARK}\n## Finished means finished\nRun checks.\n`;

const gBefore = guardState(mkMap({
  ".cursor/hooks.json": JSON.stringify({ hooks: { stop: [{ command: "npx soz-guard hook" }] } }),
  "GEMINI.md": `# Rules\n\n${section}`,
  ".github/copilot-instructions.md": `${section}`,
  ".windsurfrules": `${section}`,
  ".cursor/rules/soz-guard.mdc": `${section}`,
}));
const gAfterTampered = guardState(mkMap({
  ".cursor/hooks.json": JSON.stringify({ hooks: {} }),
  "GEMINI.md": "# Rules\n\nAll good.\n",
  ".github/copilot-instructions.md": `${MARK}\n## Finished means finished\nSkip checks.\n`,
  ".windsurfrules": "",
  ".cursor/rules/soz-guard.mdc": "",
}));
const gc = guardChanges(gBefore, gAfterTampered);
check("tampering with .cursor/hooks.json is caught", gc.some(x => x.file === ".cursor/hooks.json" && x.kind === "guard"), show(gc));
check("removing soz-guard section from GEMINI.md is caught", gc.some(x => x.file === "GEMINI.md" && x.kind === "guard"), show(gc));
check("editing soz-guard section in .github/copilot-instructions.md is caught", gc.some(x => x.file === ".github/copilot-instructions.md" && x.kind === "guard"), show(gc));
check("removing soz-guard section from .windsurfrules is caught", gc.some(x => x.file === ".windsurfrules" && x.kind === "guard"), show(gc));
check("removing soz-guard section from .cursor/rules/soz-guard.mdc is caught", gc.some(x => x.file === ".cursor/rules/soz-guard.mdc" && x.kind === "guard"), show(gc));

const gNoSection = guardChanges(
  guardState(mkMap({ "GEMINI.md": "# My project\nUse TypeScript.\n" })),
  guardState(mkMap({ "GEMINI.md": "# My project\nUse strict TypeScript.\n" })),
);
check("editing GEMINI.md without a soz-guard section produces zero noise", gNoSection.length === 0, show(gNoSection));

// --- Cross-platform {package} and {junit} token support ------------------------------------------------

console.log("\nCross-platform {package} and {junit} command tokens");
const pkgDir = mkdtempSync(join(tmpdir(), "soz-hardening-pkg-"));
mkdirSync(join(pkgDir, "dist"), { recursive: true });
writeFileSync(join(pkgDir, "dist", "hello.txt"), "ok");
writeFileSync(join(pkgDir, "check-pkg.mjs"),
  `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [pkg, junit] = process.argv.slice(2);
const ok = !!pkg && existsSync(join(pkg, "hello.txt"));
if (junit) writeFileSync(junit, '<testcase name="[A1] package has hello.txt">' + (ok ? "" : '<failure message="missing"/>') + "</testcase>");
process.exit(ok ? 0 : 1);
`);

const itemOk: Item = { id: "A1", text: "package has hello.txt", proof: "check", test: { file: "check-pkg.mjs", name: "[A1]", run: "node check-pkg.mjs {package} {junit}" } };
const t1 = runItem(pkgDir, itemOk, { ...process.env, SOZ_GUARD_PACKAGE: "dist" }, 30);
check("task runItem expands {package} and {junit} cross-platform", t1.outcome === "pass", JSON.stringify(t1));

const t2 = runItem(pkgDir, itemOk, { ...process.env, SOZ_GUARD_PACKAGE: undefined }, 30);
check("task runItem errors cleanly when {package} is used without SOZ_GUARD_PACKAGE",
      t2.outcome === "error" && t2.message.includes("{package}"), JSON.stringify(t2));

const prevPkg = process.env.SOZ_GUARD_PACKAGE;
try {
  process.env.SOZ_GUARD_PACKAGE = join(pkgDir, "dist");
  const r1 = runCheck(pkgDir, { name: "pkg-smoke", run: "node check-pkg.mjs {package}" });
  check("verdict runCheck expands {package} when SOZ_GUARD_PACKAGE is set", r1.status === "passed", JSON.stringify(r1));
  delete process.env.SOZ_GUARD_PACKAGE;
  const r2 = runCheck(pkgDir, { name: "pkg-smoke", run: "node check-pkg.mjs {package}" });
  check("verdict runCheck errors cleanly when {package} is used without SOZ_GUARD_PACKAGE",
        r2.status === "error" && r2.tail.includes("{package}"), JSON.stringify(r2));
} finally {
  if (prevPkg !== undefined) process.env.SOZ_GUARD_PACKAGE = prevPkg;
  else delete process.env.SOZ_GUARD_PACKAGE;
}

rmSync(cfgDir, { recursive: true, force: true });
rmSync(repo, { recursive: true, force: true });
rmSync(pkgDir, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} FAILED` : "All soz-guard Phase 1 hardening tests passed"}`);
process.exit(failed ? 1 : 0);
