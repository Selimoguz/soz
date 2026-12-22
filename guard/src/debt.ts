// debt.ts — Debt does not grow. Code written fast leaves debt behind: blocks copied instead of shared, files
// and functions that keep growing, types switched off, unfinished work, modules no test reaches, packages
// nobody imports. soz-guard counts these per file, the same way every time, and a change may not raise any
// count in a file it touches: the debt that was there stays (cleaning it is other work), new debt does not
// come in unseen. When a count really has to go up, a person accepts it, as with a change to the tests.
//
// "Before" is what the change started from (the session's start in the hook, the base in CI), so there is
// no separate record to keep: the code before the change is the baseline.
//
// What it does not judge: whether an abstraction is right, whether names are good, whether the architecture
// holds. Those are not counted the same way every time, so they are not counted at all.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { type Config, type Diff, type Measure, DEBT_MEASURES as MEASURES, OWN_DIR, scanMarked } from "./scan.ts";
import { CODE, matchesAny } from "./rules.ts";
import { TEST_FILES } from "./proof.ts";

export { MEASURES };
export type { Measure };

export type Count = { n: number; detail?: string };
export type FileDebt = Partial<Record<Measure, Count>>;
/** A count that went up in a file the change touched. */
export type DebtGrowth = { file: string; measure: Measure; before: number; now: number; detail: string };

const MAX_BYTES = 1024 * 1024;
const JS_LIKE = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts", ".vue", ".svelte"];
const C_LIKE = [...JS_LIKE, ".java", ".kt", ".cs", ".go", ".php", ".dart", ".swift", ".rs", ".scala", ".c", ".cpp", ".h"];
const ext = (f: string) => { const i = f.lastIndexOf("."); return i < 0 ? "" : f.slice(i).toLowerCase(); };
const isTest = (f: string) => matchesAny(f, TEST_FILES);

/** A set of files as of one moment: the working tree now, or the code before the change. */
export type Tree = { files: string[]; read: (f: string) => string | null };

const git = (root: string, args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

function readWorktree(root: string, f: string): string | null {
  try {
    const p = join(root, f);
    if (!existsSync(p) || statSync(p).size > MAX_BYTES) return null;
    const t = readFileSync(p, "utf8");
    return t.includes("\u0000") ? null : t;
  } catch { return null; }
}

/** The working tree as git sees it: tracked files and untracked ones that are not ignored. */
export function worktree(root: string): Tree {
  const files = git(root, ["-c", "core.quotepath=false", "ls-files", "--cached", "--others", "--exclude-standard"])
    .split("\n").filter(f => f && f !== OWN_DIR && !f.startsWith(OWN_DIR + "/") && existsSync(join(root, f)));
  return { files: [...new Set(files)].sort(), read: f => readWorktree(root, f) };
}

/** The files of REV (a commit or a tree) that KEEP wants, read with one git process: the code before a change,
 * or the hook's snapshot of the working tree. A revision that does not exist (no commit yet) is empty. */
export function treeAt(root: string, rev: string, keep: (f: string) => boolean): Tree {
  let names: string[];
  try { names = git(root, ["-c", "core.quotepath=false", "ls-tree", "-r", "-z", "--full-tree", "--name-only", rev]).split("\u0000").filter(Boolean); }
  catch { return { files: [], read: () => null }; }
  const files = names.filter(f => f !== OWN_DIR && !f.startsWith(OWN_DIR + "/")).sort();
  const wanted = files.filter(keep);
  const texts = new Map<string, string | null>();
  if (wanted.length) {
    const out = execFileSync("git", ["cat-file", "--batch"], { cwd: root, maxBuffer: 512 * 1024 * 1024,
                                                                 input: wanted.map(f => `${rev}:${f}`).join("\n") + "\n", stdio: ["pipe", "pipe", "pipe"] });
    const decoder = new TextDecoder("utf-8");
    let at = 0;
    for (const f of wanted) {
      let nl = at;
      while (nl < out.length && out[nl] !== 10) nl++;
      const header = decoder.decode(out.slice(at, nl));
      const size = Number(/ blob (\d+)$/.exec(header)?.[1] ?? NaN);
      if (!Number.isFinite(size)) { texts.set(f, null); at = nl + 1; continue; }   // "missing": a submodule, or a path git would not give
      const body = out.slice(nl + 1, nl + 1 + size);
      at = nl + 1 + size + 1;                                                      // the blob, then a newline
      const text = size <= MAX_BYTES && !body.includes(0) ? decoder.decode(body) : null;
      texts.set(f, text);
    }
  }
  return { files, read: f => texts.get(f) ?? null };
}

/** The files debt is counted in: code, not excluded. */
const counted = (f: string, config: Config) => CODE.includes(ext(f)) && !matchesAny(f, config.exclude) && !matchesAny(f, config.debt.exclude);

/** Strings and comments out of a C-like line, so braces and words in them are not counted. */
const bare = (l: string) => l.replace(/\\./g, "").replace(/"[^"]*"|'[^']*'|`[^`]*`/g, "\"\"").replace(/\/\*.*?\*\//g, "").replace(/\/\/.*$/, "");

const FUNCTION_START = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::\s*[^=]+)?=>\s*\{|^\s*(?:(?:public|private|protected|static|async|override|readonly|get|set)\s+)*[\w$]+\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$|^\s*(?:(?:public|private|protected|internal|static|final|override|suspend|func|fn|fun|def)\s+)+[\w$<>\[\], ]*\([^)]*\)[^;{]*\{\s*$/;
const NOT_A_FUNCTION = /^\s*(?:if|for|while|switch|catch|with|else|do|return|try)\b/;

/** Lines over the limit, summed over the functions of one file. */
function largeFunctions(lines: string[], e: string, max: number): Count {
  let over = 0, longest = 0, where = 0;
  const note = (start: number, len: number) => { if (len > max) { over += len - max; if (len > longest) { longest = len; where = start + 1; } } };
  if (e === ".py") {
    lines.forEach((l, i) => {
      const m = /^(\s*)(?:async\s+)?def\s+\w+/.exec(l);
      if (!m) return;
      const indent = m[1].length;
      let end = i;
      for (let j = i + 1; j < lines.length; j++) {
        if (!lines[j].trim()) continue;
        if (lines[j].length - lines[j].trimStart().length <= indent) break;
        end = j;
      }
      note(i, end - i + 1);
    });
  } else if (C_LIKE.includes(e)) {
    lines.forEach((l, i) => {
      if (!FUNCTION_START.test(l) || NOT_A_FUNCTION.test(l)) return;
      let depth = 0, opened = false;
      for (let j = i; j < lines.length; j++) {
        for (const c of bare(lines[j])) {
          if (c === "{") { depth++; opened = true; } else if (c === "}") depth--;
        }
        if (opened && depth <= 0) { note(i, j - i + 1); return; }
      }
    });
  }
  return over ? { n: over, detail: `the longest is ${longest} lines, at line ${where} (limit ${max})` } : { n: 0 };
}

const ESCAPES_JS = /(?::|\bas|<)\s*any\b(?!\w)|\bany\[\]|@ts-ignore|@ts-nocheck|@ts-expect-error|eslint-disable/g;
const ESCAPES_PY = /#\s*type:\s*ignore|#\s*noqa|#\s*pylint:\s*disable/g;
const ESCAPES_JVM = /@SuppressWarnings\b|@Suppress\b|\/\/\s*NOSONAR\b|\/\/\s*CHECKSTYLE:OFF\b/g;
const ESCAPES_CS = /#pragma\s+warning\s+disable\b|\[SuppressMessage\b/g;
const ESCAPES_GO = /\/\/\s*nolint\b/g;
const ESCAPES_RS = /#!?\[allow\([^)]*\)\]/g;

function typeEscapes(lines: string[], e: string): Count {
  const re = JS_LIKE.includes(e) ? ESCAPES_JS
    : e === ".py" ? ESCAPES_PY
    : e === ".java" || e === ".kt" ? ESCAPES_JVM
    : e === ".cs" ? ESCAPES_CS
    : e === ".go" ? ESCAPES_GO
    : e === ".rs" ? ESCAPES_RS
    : null;
  if (!re) return { n: 0 };
  let n = 0, first = 0;
  lines.forEach((l, i) => { const k = (l.match(re) ?? []).length; if (k && !first) first = i + 1; n += k; });
  return n ? { n, detail: `the first at line ${first}` } : { n: 0 };
}

const CONTROL_FLOW_C = /\b(?:if|else|for|while|switch|try|catch|finally|do|with)\b/;
const CONTROL_FLOW_PY = /^(\s*)(?:if|for|async\s+for|while|try|with|async\s+with|match)\b.*:\s*(?:#.*)?$/;
const CONTINUATION_PY = /^(\s*)(?:elif|else|except|finally|case)\b.*:\s*(?:#.*)?$/;

/** Deepest control-flow nesting above MAX: ignores object literals, JSX, classes, and flat if/else-if chains. */
function deepNesting(lines: string[], e: string, max: number): Count {
  let deepest = 0, where = 0;
  if (e === ".py") {
    const stack: number[] = [];
    lines.forEach((raw, i) => {
      if (!raw.trim() || /^\s*#/.test(raw)) return;
      const indent = raw.length - raw.trimStart().length;
      while (stack.length && indent <= stack[stack.length - 1]) stack.pop();
      if (CONTINUATION_PY.test(raw)) {
        stack.push(indent);
      } else if (CONTROL_FLOW_PY.test(raw)) {
        stack.push(indent);
        if (stack.length > deepest) { deepest = stack.length; where = i + 1; }
      }
    });
  } else if (C_LIKE.includes(e)) {
    // Each pushed boolean says whether that brace belongs to a control-flow statement.
    const stack: boolean[] = [];
    let controlDepth = 0;
    lines.forEach((raw, i) => {
      const line = bare(raw);
      if (!line.includes("{") && !line.includes("}")) return;
      let seg = "";
      for (const ch of line) {
        if (ch === "}") {
          const wasControl = stack.pop();
          if (wasControl) controlDepth--;
          seg = "";
        } else if (ch === "{") {
          const isControl = CONTROL_FLOW_C.test(seg);
          stack.push(isControl);
          if (isControl) {
            controlDepth++;
            if (controlDepth > deepest) { deepest = controlDepth; where = i + 1; }
          }
          seg = "";
        } else {
          seg += ch;
        }
      }
    });
  }
  return deepest > max ? { n: deepest - max, detail: `depth ${deepest} at line ${where} (limit ${max})` } : { n: 0 };
}

/** A line that says something of its own: not blank, not only brackets, not an import. */
const significant = (l: string) => {
  const t = l.trim();
  return t.length > 0 && !/^[\])}{(\[;,]+$/.test(t) && !/^(?:import\b|export\s+\*|export\s+\{[^}]*\}\s+from\b|from\s+\S+\s+import\b|#include\b|using\s+[\w.]+;|package\s)/.test(t);
};
const normal = (l: string) => l.trim().replace(/\s+/g, " ");

/** Per file: how many of its lines are in a block of DUPLICATE_LINES significant lines found elsewhere too
 * (in another file or in the same one), and where one such block also is. */
function duplicates(tree: Tree, files: string[], k: number): Map<string, Count> {
  type At = { file: string; line: number };
  const windows = new Map<string, At[]>();
  const sig = new Map<string, { line: number; text: string }[]>();
  const hashes = new Map<string, string[]>();
  for (const f of files) {
    const text = tree.read(f);
    if (text === null) continue;
    const s = text.split(/\r?\n/).map((raw, i) => ({ line: i + 1, raw })).filter(x => significant(x.raw)).map(x => ({ line: x.line, text: normal(x.raw) }));
    sig.set(f, s);
    const hs: string[] = [];
    for (let i = 0; i + k <= s.length; i++) {
      const h = createHash("sha256").update(s.slice(i, i + k).map(x => x.text).join("\n"), "utf8").digest("hex");
      hs.push(h);
      const list = windows.get(h);
      if (list) list.push({ file: f, line: s[i].line }); else windows.set(h, [{ file: f, line: s[i].line }]);
    }
    hashes.set(f, hs);
  }
  const out = new Map<string, Count>();
  for (const [f, s] of sig) {
    const dup = new Set<number>();
    let other: At | null = null;
    const hs = hashes.get(f)!;
    for (let i = 0; i < hs.length; i++) {
      const at = windows.get(hs[i])!;
      if (at.length < 2) continue;
      for (let j = i; j < i + k; j++) dup.add(s[j].line);
      const elsewhere = at.find(a => a.file !== f) ?? at.find(a => a.line !== s[i].line);
      if (elsewhere && (!other || (other.file === f && elsewhere.file !== f))) other = elsewhere;
    }
    if (dup.size) out.set(f, { n: dup.size, detail: other ? `also in ${other.file}:${other.line}` : "" });
  }
  return out;
}

const SPEC_JS = /(?:^|[^\w$.])(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|(?:^|[^\w$.])import\s*\(\s*['"]([^'"]+)['"]\s*\)|(?:^|[^\w$.])require\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;
const SPEC_PY = /^\s*from\s+(\.*[\w.]*)\s+import\s+([\w, ()*]+)|^\s*import\s+([\w.]+)/gm;

/** What a file imports, as written. */
function specifiers(text: string, e: string): string[] {
  const out: string[] = [];
  if (JS_LIKE.includes(e)) for (const m of text.matchAll(SPEC_JS)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  else if (e === ".py") for (const m of text.matchAll(SPEC_PY)) {
    if (m[3]) out.push(m[3]);
    else { out.push(m[1]); for (const name of m[2].replace(/[()]/g, "").split(",").map(x => x.trim()).filter(x => /^\w+$/.test(x))) out.push(`${m[1]}${m[1].endsWith(".") ? "" : "."}${name}`); }
  }
  return out;
}

const posix = (p: string) => {
  const out: string[] = [];
  for (const part of p.split("/")) { if (part === "..") out.pop(); else if (part && part !== ".") out.push(part); }
  return out.join("/");
};
const dirOf = (f: string) => f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";

/** The file an import names, among FILES, or null (a package, or a path that cannot be followed). */
function resolve(from: string, spec: string, files: Set<string>): string | null {
  const e = ext(from);
  const tries: string[] = [];
  if (e === ".py") {
    const dots = /^\.*/.exec(spec)![0].length;
    const rest = spec.slice(dots).replace(/\./g, "/");
    const bases = dots ? [posix(`${dirOf(from)}/${"../".repeat(dots - 1)}`)] : ["", "src", dirOf(from)];
    for (const b of bases) { const p = posix(`${b}/${rest}`); tries.push(`${p}.py`, `${p}/__init__.py`); }
  } else {
    let base: string | null = null;
    if (spec.startsWith(".")) base = posix(`${dirOf(from)}/${spec}`);
    else if (spec.startsWith("@/") || spec.startsWith("~/")) base = null;
    else return null;
    const bases = base !== null ? [base] : [posix(`src/${spec.slice(2)}`), posix(spec.slice(2))];
    for (const b of bases) {
      tries.push(b, ...JS_LIKE.map(x => b + x), ...JS_LIKE.map(x => `${b}/index${x}`));
      const m = /\.(m|c)?js$/.exec(b);
      if (m) tries.push(...[".ts", ".tsx", ".mts", ".cts"].map(x => b.slice(0, -m[0].length) + x));
    }
  }
  return tries.find(t => files.has(t)) ?? null;
}

const followed = (f: string) => JS_LIKE.includes(ext(f)) || ext(f) === ".py";
const isPkgFile = (f: string) => f === "package.json" || f.endsWith("/package.json");

/** Builds a lazy resolved-import lookup across TREE. */
function makeImportGraph(tree: Tree): (f: string) => string[] {
  const all = new Set(tree.files);
  const cache = new Map<string, string[]>();
  return (f: string) => {
    if (!cache.has(f)) {
      const t = tree.read(f);
      const targets = t === null ? [] : [...new Set(specifiers(t, ext(f)).map(s => resolve(f, s, all)).filter((x): x is string => x !== null))].sort();
      cache.set(f, targets);
    }
    return cache.get(f)!;
  };
}

/** Source files no test reaches, through the imports the tests make and those make in turn. */
function untested(files: string[], importsOf: (f: string) => string[]): Map<string, Count> {
  const sources = files.filter(f => followed(f) && !isTest(f) && !/\.d\.ts$/.test(f) && !/(?:^|\/)[^/]*\.config\.[^/]+$/.test(f) && !/(?:^|\/)__init__\.py$/.test(f));
  const reached = new Set<string>();
  const queue = files.filter(f => followed(f) && isTest(f));
  while (queue.length) {
    const f = queue.pop()!;
    for (const g of importsOf(f)) if (!reached.has(g)) { reached.add(g); queue.push(g); }
  }
  return new Map(sources.filter(f => !reached.has(f)).map(f => [f, { n: 1, detail: "no test imports it, directly or through other code" }]));
}

/** Source files that participate in an import cycle (A -> B -> A). Deterministic shortest cycle per file. */
function circularImports(files: string[], importsOf: (f: string) => string[], wanted: (f: string) => boolean): Map<string, Count> {
  const sourceSet = new Set(files.filter(f => followed(f) && !isTest(f)));
  const out = new Map<string, Count>();
  for (const start of [...sourceSet].filter(wanted)) {
    // BFS from start's direct source imports to find the shortest path back to start.
    const parent = new Map<string, string>();
    const queue: string[] = [];
    for (const next of importsOf(start)) {
      if (next === start) { out.set(start, { n: 1, detail: `${start} -> ${start}` }); break; }
      if (sourceSet.has(next) && !parent.has(next)) { parent.set(next, start); queue.push(next); }
    }
    if (out.has(start)) continue;
    let found: string[] | null = null;
    for (let qi = 0; qi < queue.length && !found; qi++) {
      const cur = queue[qi];
      for (const next of importsOf(cur)) {
        if (next === start) {
          const path = [start];
          let p: string | undefined = cur;
          while (p && p !== start) { path.push(p); p = parent.get(p); }
          path.push(start);
          found = path.reverse();
          break;
        }
        if (sourceSet.has(next) && !parent.has(next)) { parent.set(next, cur); queue.push(next); }
      }
    }
    if (found) out.set(start, { n: 1, detail: found.join(" -> ") });
  }
  return out;
}

const ENTRY_NAME = /^(?:index|main|cli|app|server|worker|entry|page|layout|route|loading|error|not-found|middleware|global-error|template|default)\.[^/]+$/i;
const ENTRY_DIR = /(?:^|\/)(?:bin|scripts|pages|app)\//;

/** Files named as package entry points in any package.json (main, module, bin, exports), including dist->src mapping. */
function packageEntryPoints(tree: Tree): Set<string> {
  const entries = new Set<string>();
  const all = new Set(tree.files);
  const addTarget = (pkgDir: string, val: unknown) => {
    if (typeof val === "string") {
      const rel = posix(`${pkgDir}/${val}`);
      if (all.has(rel)) entries.add(rel);
      const srcMapped = rel.replace(/(^|\/)(?:dist|build)\//, "$1src/");
      for (const candidate of [srcMapped, srcMapped.replace(/\.(?:m|c)?js$/, ".ts"), srcMapped.replace(/\.(?:m|c)?js$/, ".tsx")])
        if (all.has(candidate)) entries.add(candidate);
    } else if (val && typeof val === "object") {
      for (const v of Object.values(val as Record<string, unknown>)) addTarget(pkgDir, v);
    }
  };
  for (const f of tree.files.filter(isPkgFile)) {
    const text = tree.read(f);
    if (!text) continue;
    try {
      const pkg = JSON.parse(text) as { main?: unknown; module?: unknown; bin?: unknown; exports?: unknown };
      const d = dirOf(f);
      addTarget(d, pkg.main); addTarget(d, pkg.module); addTarget(d, pkg.bin); addTarget(d, pkg.exports);
    } catch { /* unreadable package.json */ }
  }
  return entries;
}

/** Source files that no other file (source or test) imports, excluding standard entry points and route files. */
function orphanModules(tree: Tree, files: string[], importsOf: (f: string) => string[]): Map<string, Count> {
  const entryPoints = packageEntryPoints(tree);
  const imported = new Set<string>();
  for (const f of tree.files.filter(followed)) {
    for (const g of importsOf(f)) if (g !== f) imported.add(g);
  }
  const out = new Map<string, Count>();
  for (const f of files) {
    if (!followed(f) || isTest(f)) continue;
    if (/\.d\.ts$/.test(f) || /(?:^|\/)[^/]*\.config\.[^/]+$/.test(f) || /(?:^|\/)(?:__init__|__main__|conftest|setup)\.py$/.test(f)) continue;
    const baseName = f.includes("/") ? f.slice(f.lastIndexOf("/") + 1) : f;
    if (ENTRY_NAME.test(baseName) || ENTRY_DIR.test(f) || entryPoints.has(f)) continue;
    if (!imported.has(f)) out.set(f, { n: 1, detail: "no other file imports it" });
  }
  return out;
}

/** Packages in a package.json's "dependencies" that no code under its folder imports and no script names. */
function unusedDependenciesIn(tree: Tree, pkgPath: string, files: string[]): Count {
  const text = tree.read(pkgPath);
  if (text === null) return { n: 0 };
  let pkg: { dependencies?: Record<string, string>; scripts?: Record<string, string> };
  try { pkg = JSON.parse(text); } catch { return { n: 0 }; }
  const deps = Object.keys(pkg.dependencies ?? {});
  if (!deps.length) return { n: 0 };
  const pkgDir = dirOf(pkgPath);
  const scope = pkgDir ? files.filter(f => f.startsWith(pkgDir + "/")) : files;
  const used = new Set<string>();
  for (const f of scope) {
    if (!JS_LIKE.includes(ext(f))) continue;
    const t = tree.read(f);
    if (t === null) continue;
    for (const s of specifiers(t, ext(f))) used.add(s.startsWith("@") ? s.split("/").slice(0, 2).join("/") : s.split("/")[0]);
  }
  const scripts = Object.values(pkg.scripts ?? {}).join(" ");
  const unused = deps.filter(d => !used.has(d) && !new RegExp(`(?:^|[\\s/"'])${d.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(?:$|[\\s/"'@])`).test(scripts)).sort();
  return unused.length ? { n: unused.length, detail: unused.join(", ") } : { n: 0 };
}

const packageFilesIn = (tree: Tree, config: Config) =>
  tree.files.filter(f => isPkgFile(f) && !matchesAny(f, config.exclude) && !matchesAny(f, config.debt.exclude));

/** Every count, for every file of TREE (ONLY: the files whose counts are wanted; the whole tree is still read
 * for what crosses files: copies, the tests' reach, the imports). */
export function measure(tree: Tree, config: Config, only?: Set<string>): Map<string, FileDebt> {
  const d = config.debt;
  const on = (m: Measure) => !d.disable.includes(m);
  const files = tree.files.filter(f => counted(f, config));
  const wanted = (f: string) => !only || only.has(f);
  const out = new Map<string, FileDebt>();
  const set = (f: string, m: Measure, c: Count) => { if (c.n > 0) { const e = out.get(f) ?? {}; e[m] = c; out.set(f, e); } };
  for (const f of files.filter(wanted)) {
    const text = tree.read(f);
    if (text === null) continue;
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const e = ext(f);
    if (on("large-file") && lines.length > d.maxFileLines) set(f, "large-file", { n: lines.length - d.maxFileLines, detail: `${lines.length} lines (limit ${d.maxFileLines})` });
    if (on("large-function")) set(f, "large-function", largeFunctions(lines, e, d.maxFunctionLines));
    if (on("deep-nesting")) set(f, "deep-nesting", deepNesting(lines, e, d.maxNesting));
    if (on("type-escape")) set(f, "type-escape", typeEscapes(lines, e));
    if (on("unfinished")) {
      const { findings } = scanMarked(new Map([[f, lines.map((t, i) => [i + 1, t] as [number, string])]]), config);
      if (findings.length) set(f, "unfinished", { n: findings.length, detail: `${findings.slice(0, 3).map(x => `line ${x.line} [${x.rule}]`).join(", ")}${findings.length > 3 ? ", ..." : ""}` });
    }
  }
  if (on("duplicate")) for (const [f, c] of duplicates(tree, files, d.duplicateLines)) if (wanted(f)) set(f, "duplicate", c);
  const needsGraph = on("untested") || on("circular-import") || on("orphan-module");
  if (needsGraph) {
    const importsOf = makeImportGraph(tree);
    if (on("untested")) for (const [f, c] of untested(files, importsOf)) if (wanted(f)) set(f, "untested", c);
    if (on("circular-import")) for (const [f, c] of circularImports(files, importsOf, wanted)) set(f, "circular-import", c);
    if (on("orphan-module")) for (const [f, c] of orphanModules(tree, files, importsOf)) if (wanted(f)) set(f, "orphan-module", c);
  }
  if (on("unused-dependency")) {
    for (const pkgPath of packageFilesIn(tree, config))
      if (wanted(pkgPath)) set(pkgPath, "unused-dependency", unusedDependenciesIn(tree, pkgPath, files));
  }
  return out;
}

/** What went up, in the files DIFF touched (and every package.json, whose unused packages any change can raise):
 * from RANGE's base to its head (the working tree when it has none). */
export function debtGrowth(root: string, range: { base: string; head?: string }, diff: Diff, config: Config): DebtGrowth[] {
  const touched = [...diff.status].filter(([, s]) => s !== "D").map(([f]) => f);
  if (!touched.length) return [];
  const keep = (f: string) => (isPkgFile(f) && !matchesAny(f, config.exclude) && !matchesAny(f, config.debt.exclude)) || counted(f, config);
  const now = range.head ? treeAt(root, range.head, keep) : worktree(root);
  const before = treeAt(root, range.base, keep);
  const fromOf = (f: string) => diff.status.get(f) === "R" ? diff.renamed.get(f) ?? f : f;
  const pkgs = [...new Set([...packageFilesIn(now, config), ...packageFilesIn(before, config)])];
  const nowCounts = measure(now, config, new Set([...touched, ...pkgs]));
  const beforeCounts = measure(before, config, new Set([...touched.map(fromOf), ...pkgs]));
  const out: DebtGrowth[] = [];
  for (const f of [...new Set([...touched, ...pkgs])].sort()) {
    const a = nowCounts.get(f) ?? {}, b = beforeCounts.get(fromOf(f)) ?? {};
    for (const m of MEASURES) {
      const n = a[m]?.n ?? 0, was = b[m]?.n ?? 0;
      if (n > was) out.push({ file: f, measure: m, before: was, now: n, detail: a[m]?.detail ?? "" });
    }
  }
  return out;
}

const WHAT: Record<Measure, string> = {
  "duplicate": "lines copied (in a block found elsewhere too)",
  "large-file": "lines over the file limit",
  "large-function": "lines over the function limit",
  "deep-nesting": "control-flow nesting levels over the limit",
  "type-escape": "type checks or lint rules switched off",
  "unfinished": "unfinished work (TODO, empty function, swallowed error...)",
  "untested": "a source file no test reaches",
  "circular-import": "a file in an import cycle",
  "orphan-module": "a source file nothing imports",
  "unused-dependency": "packages in dependencies that nothing imports",
};

/** The growth in words: for the agent, what to do; for a person, what it was. */
export function debtReport(growth: DebtGrowth[], forAgent: boolean): string {
  return growth.map(g => `  ${g.file}  [${g.measure}] ${g.before} -> ${g.now}: ${WHAT[g.measure]}${g.detail ? ` (${g.detail})` : ""}`).join("\n")
    + (forAgent ? `\nBring these back down: share the copied code instead of copying it, split what grew too long, type it instead of\n`
      + `switching the check off, finish what is unfinished, test what no test reaches. If one really has to stay (a file\n`
      + `that has to grow), stop and say so to the user: they accept it with  soz-guard accept "<why>"  in a terminal.` : "");
}

/** soz-guard debt: the whole project, worst files first. */
export function inventoryReport(counts: Map<string, FileDebt>, top: number): string {
  const totals = Object.fromEntries(MEASURES.map(m => [m, 0])) as Record<Measure, number>;
  const files = new Map<Measure, number>(MEASURES.map(m => [m, 0]));
  for (const d of counts.values()) for (const m of MEASURES) if (d[m]) { totals[m] += d[m]!.n; files.set(m, files.get(m)! + 1); }
  const rows = MEASURES.map(m => `  ${m.padEnd(18)} ${String(totals[m]).padStart(6)}  in ${files.get(m)} file(s)  ${WHAT[m]}`);
  const score = (d: FileDebt) => MEASURES.reduce((s, m) => s + (d[m]?.n ?? 0), 0);
  const worst = [...counts].sort((a, b) => score(b[1]) - score(a[1]) || (a[0] < b[0] ? -1 : 1)).slice(0, top);
  return `Debt in this project, counted the same way every time:\n${rows.join("\n")}\n\n`
    + (worst.length ? `Where most of it is (top ${worst.length}):\n${worst.map(([f, d]) => `  ${f}\n${MEASURES.filter(m => d[m]).map(m => `      ${m}: ${d[m]!.n}${d[m]!.detail ? `  (${d[m]!.detail})` : ""}`).join("\n")}`).join("\n")}\n`
      : "Nothing counted.\n");
}
