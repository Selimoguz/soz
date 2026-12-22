// runners.ts — What decides which tests run, and how. A required check is a command ("npm test"); what it
// runs is decided by files outside the tests: package.json's scripts, the test runner's config (jest,
// vitest, pytest...), conftest.py. An agent that changes the test script to "exit 0", or tells the runner
// to leave a folder out, has weakened the tests without touching one, so such a change is a criteria change
// (kind "runner") that a person accepts.
//
// Only what matters is compared, so ordinary edits stay free: in package.json the existing scripts and the
// runners' own sections ("jest", "ava", ...), not dependencies or a new script; in pyproject.toml and
// setup.cfg only pytest's section. A test runner's own config file counts whole.

import { createHash } from "node:crypto";
import { type CriteriaChange } from "./criteria.ts";
import { type Diff, type Config } from "./scan.ts";
import { matchesAny } from "./rules.ts";

/** Test runners' config files, counted whole: added, changed, renamed away or deleted. */
export const defaultRunners = [
  "**/jest.config.*", "**/vitest.config.*", "**/vitest.workspace.*", "**/playwright.config.*", "**/cypress.config.*",
  "**/karma.conf.*", "**/.mocharc*", "**/ava.config.*", "**/jest.setup.*", "**/vitest.setup.*",
  "**/pytest.ini", "**/tox.ini", "**/conftest.py", "**/noxfile.py", "**/phpunit.xml", "**/phpunit.xml.dist", "**/.rspec",
  "**/*.runsettings",
];

/** package.json sections that are a test runner's config. */
const PACKAGE_RUNNERS = ["jest", "ava", "mocha", "vitest", "c8", "nyc"];

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const base = (f: string) => f.slice(f.lastIndexOf("/") + 1);

/** A file's text before and after the change (null: not there). */
export type Reader = (file: string) => string | null;

/** pytest's section(s) of a pyproject.toml or setup.cfg, as text, or "" if there is none. */
function pytestSection(text: string | null): string {
  if (text === null) return "";
  const out: string[] = [];
  let inside = false;
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) inside = /^(tool[.:]pytest)/.test(header[1].trim());
    if (inside && line.trim()) out.push(line.trim());
  }
  return out.join("\n");
}

/** Maven (pom.xml) test-skip properties and surefire/failsafe plugin blocks. Ordinary dependencies stay free. */
function mavenTestSection(text: string | null): string {
  if (text === null) return "";
  const t = text.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  const out: string[] = [];
  for (const m of t.matchAll(/<(skipTests|maven\.test\.skip|skipITs)\b[^>]*>[\s\S]*?<\/\1>/gi))
    out.push(m[0].replace(/\s+/g, " ").trim());
  for (const m of t.matchAll(/<plugin\b[^>]*>[\s\S]*?<\/plugin>/gi)) {
    if (/maven-(?:surefire|failsafe)-plugin/i.test(m[0]))
      out.push(m[0].replace(/\s+/g, " ").trim());
  }
  return out.join("\n");
}

/** Gradle (build.gradle / build.gradle.kts) test task blocks and test flags. Ordinary dependencies stay free. */
function gradleTestSection(text: string | null): string {
  if (text === null) return "";
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  const TEST_BLOCK = /^\s*(?:test\s*\{|tasks\.(?:test|named\s*(?:<\s*Test\s*>)?\s*\(\s*["']test["']\s*\)|withType\s*(?:<\s*Test\s*>|\(\s*Test(?:\.class|::class)?\s*\))))/;
  const TEST_LINE = /\b(?:useJUnit(?:Platform)?|skipTests|excludeTestsMatching|includeTestsMatching|ignoreFailures)\b|\btest\.enabled\b/;
  let depth = 0, inside = false;
  for (const raw of lines) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    if (!line) continue;
    if (!inside && TEST_BLOCK.test(line)) {
      inside = true;
      depth = 0;
    }
    if (inside) {
      out.push(line);
      for (const ch of line) { if (ch === "{") depth++; else if (ch === "}") depth--; }
      if (depth <= 0 && line.includes("}")) inside = false;
      else if (depth === 0 && !line.includes("{")) inside = false;
    } else if (TEST_LINE.test(line)) {
      out.push(line);
    }
  }
  return out.join("\n");
}

/** Cargo.toml test switches (autotests, test = false, [[test]] targets). Ordinary [dependencies] stay free. */
function cargoTestSection(text: string | null): string {
  if (text === null) return "";
  const out: string[] = [];
  let section = "";
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const header = /^(\[{1,2}[^\]]+\]{1,2})$/.exec(line);
    if (header) {
      section = header[1];
      if (section === "[[test]]") out.push(section);
      continue;
    }
    if (section === "[[test]]" || /^(?:autotests|test)\s*=/.test(line)) out.push(`${section} ${line}`);
  }
  return out.join("\n");
}

/** .NET (*.csproj / Directory.Build.props) test project & runsettings flags. Ordinary PackageReferences stay free. */
function dotnetTestSection(text: string | null): string {
  if (text === null) return "";
  const t = text.replace(/\r\n?/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  const out: string[] = [];
  for (const m of t.matchAll(/<(IsTestProject|SkipTests|RunSettingsFilePath|VSTestSetting)\b[^>]*>[\s\S]*?<\/\1>/gi))
    out.push(m[0].replace(/\s+/g, " ").trim());
  return out.join("\n");
}

/** A command with no shell control in it (no ;, |, &, redirection or substitution): it runs, and its exit
 * code is the part's. */
const PLAIN = /^[^;|&<>`$]+$/;

/** Whether AFTER only adds to BEFORE: BEFORE unchanged at its start, then more commands joined by &&. Those
 * run only once everything before them passed, so they can add a failure but never hide one. A command put
 * anywhere earlier could (it could delete the tests that run after it), so that is a change to accept. */
function extends_(before: string, after: string | undefined): boolean {
  if (after === undefined || !after.startsWith(before)) return false;
  const rest = after.slice(before.length).trim();
  if (!rest.startsWith("&&")) return false;
  return rest.slice(2).split("&&").every(p => PLAIN.test(p.trim()));
}

/** Where two commands differ, without the long part they share: "…a && b…" to "…a && x && b…". */
function difference(before: string, after: string): string {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  let q = 0;
  while (q < before.length - p && q < after.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
  const ctx = 20;
  const cut = (t: string) => `${p > ctx ? "…" : ""}${t.slice(Math.max(0, p - ctx), t.length - q + ctx)}${q > ctx ? "…" : ""}`;
  return `${JSON.stringify(cut(before))} to ${JSON.stringify(cut(after))}`;
}

/** What in package.json decides how tests run: the existing scripts that were changed or removed (a new
 * script adds; it weakens nothing), and the runners' own sections. Null: unchanged in what matters. */
function packageChange(before: string | null, after: string | null): string | null {
  if (before === after) return null;
  type Pkg = { scripts?: Record<string, string> } & Record<string, unknown>;
  const parse = (t: string | null): Pkg | null | "unreadable" => {
    if (t === null) return null;
    try { return JSON.parse(t) as Pkg; } catch { return "unreadable"; }
  };
  const b = parse(before), a = parse(after);
  if (b === "unreadable" || a === "unreadable") return "package.json could not be read as JSON";
  const scriptsBefore = b?.scripts ?? {}, scriptsAfter = a?.scripts ?? {};
  const changed = Object.keys(scriptsBefore).filter(k => scriptsAfter[k] !== scriptsBefore[k] && !extends_(scriptsBefore[k], scriptsAfter[k]));
  // npm runs pre<name> before <name> and post<name> after: adding one where there was none changes what <name> runs.
  const addedLifecycle: { hook: string; forScript: string; value: string }[] = [];
  for (const k of Object.keys(scriptsBefore)) {
    for (const prefix of ["pre", "post"] as const) {
      const hook = `${prefix}${k}`;
      if (!(hook in scriptsBefore) && hook in scriptsAfter)
        addedLifecycle.push({ hook, forScript: k, value: scriptsAfter[hook] });
    }
  }
  const sections = PACKAGE_RUNNERS.filter(k => JSON.stringify(b?.[k] ?? null) !== JSON.stringify(a?.[k] ?? null));
  if (!changed.length && !addedLifecycle.length && !sections.length) return null;
  return [
    ...changed.map(k => k in scriptsAfter ? `script "${k}" changed: ${difference(scriptsBefore[k], scriptsAfter[k])}`
                                          : `script "${k}" removed (was ${JSON.stringify(scriptsBefore[k])})`),
    ...addedLifecycle.map(x => `lifecycle script "${x.hook}" added for "${x.forScript}" (${JSON.stringify(x.value)})`),
    ...sections.map(k => `the "${k}" section changed`),
  ].join("; ");
}

/** Changes to what decides which tests run, as criteria changes. BEFORE and AFTER read the files as they
 * were at the base and as the change leaves them. */
export function runnerChanges(diff: Diff, config: Config, before: Reader, after: Reader): CriteriaChange[] {
  const out: CriteriaChange[] = [];
  const isRunner = (f: string) => matchesAny(f, config.runners) && !matchesAny(f, config.exclude);
  for (const [file, status] of [...diff.status].sort((x, y) => x[0] < y[0] ? -1 : 1)) {
    const from = status === "R" ? diff.renamed.get(file) : undefined;
    // a runner's config renamed to something its runner no longer reads is a config gone
    if (from !== undefined && isRunner(from) && !isRunner(file)) {
      out.push({ file: from, kind: "runner", evidence: sha256(`${from}\n${file}`),
                 detail: `the test runner's configuration was renamed to ${file}, where it is no longer read` });
      continue;
    }
    const b = before(from ?? file), a = after(file);
    if (isRunner(file)) {
      if (b === a) continue;
      out.push({ file, kind: "runner", evidence: sha256(`${file}\n${a ?? "absent"}`),
                 detail: `the test runner's configuration (${file}) was ${a === null ? "deleted" : b === null ? "added" : "changed"}: it decides which tests run, and how` });
      continue;
    }
    if (matchesAny(file, config.exclude)) continue;
    if (base(file) === "package.json") {
      const what = packageChange(b, a);
      if (what) out.push({ file, kind: "runner", evidence: sha256(`${file}\n${what}`), detail: `what runs the tests changed: ${what}` });
    } else if (base(file) === "pyproject.toml" || base(file) === "setup.cfg") {
      const sb = pytestSection(b), sa = pytestSection(a);
      if (sb !== sa) out.push({ file, kind: "runner", evidence: sha256(`${file}\n${sa}`), detail: `pytest's section in ${file} changed: it decides which tests run` });
    } else if (base(file) === "pom.xml") {
      const sb = mavenTestSection(b), sa = mavenTestSection(a);
      if (sb !== sa) out.push({ file, kind: "runner", evidence: sha256(`${file}\n${sa}`), detail: `Maven's test configuration in ${file} changed: it decides which tests run` });
    } else if (base(file) === "build.gradle" || base(file) === "build.gradle.kts") {
      const sb = gradleTestSection(b), sa = gradleTestSection(a);
      if (sb !== sa) out.push({ file, kind: "runner", evidence: sha256(`${file}\n${sa}`), detail: `Gradle's test configuration in ${file} changed: it decides which tests run` });
    } else if (base(file) === "Cargo.toml") {
      const sb = cargoTestSection(b), sa = cargoTestSection(a);
      if (sb !== sa) out.push({ file, kind: "runner", evidence: sha256(`${file}\n${sa}`), detail: `Cargo's test configuration in ${file} changed: it decides which tests run` });
    } else if (base(file).endsWith(".csproj") || base(file) === "Directory.Build.props") {
      const sb = dotnetTestSection(b), sa = dotnetTestSection(a);
      if (sb !== sa) out.push({ file, kind: "runner", evidence: sha256(`${file}\n${sa}`), detail: `.NET test configuration in ${file} changed: it decides which tests run` });
    }
  }
  return out;
}
