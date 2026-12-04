// scope.ts — Only what was meant to change. Before its first edit the agent says what it will change:
//   soz-guard scope "src/orders/**" "db/orders_list*.sql" dep:date-fns
// When it tries to finish, the change is held against that: a file outside it, a scope widened after the work
// began, an everything-scope ("**"), a new dependency that was not named, or a function whose signature changed.
// The agent cannot clear any of these itself; widening its own scope records the widening for a person. A
// person accepts with a reason (soz-guard accept), as with a change to the tests.
//
// "Before the first edit" is decided by content, not by time: a declaration made while the files were still
// exactly as the change started from (the session's start in the hook, HEAD for soz-guard check) is the scope.
// Anything declared after a file changed is a widening, even if it only says what the first one should have.
//
// What it does not judge: whether a change inside the scope is the right one. A name search for other uses
// of a changed function is said as a hint, never as proof either way.

import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type Config, type Diff, type Range, OWN_DIR, gitShow } from "./scan.ts";
import { matchesAny } from "./rules.ts";

/** SESSION: the agent session that declared it (undefined in logs of earlier versions, which had none). */
export type ScopeEntry = { at: string; tree: string; patterns: string[]; why: string; session?: string | null };
export type ScopeFinding = {
  kind: "undeclared" | "everything" | "outside" | "widened" | "dependency" | "signature";
  file: string; detail: string;
};
/** A function whose signature changed, and files outside the scope where its name appears (a hint, not proof). */
export type NameUse = { file: string; name: string; elsewhere: string[] };
export type Scope = { declared: string[]; widenings: ScopeEntry[]; findings: ScopeFinding[]; uses: NameUse[] };

const LOG = "log.jsonl";
/** Patterns that cover every file: an everything-scope says nothing about what will change. */
const EVERYTHING = new Set(["**", "**/*", "*/**", "./**", ".", "./", "/", "/**"]);
const DEP = "dep:";

const git = (root: string, args: string[]) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });

const norm = (p: string) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
export const isEverything = (p: string) => EVERYTHING.has(norm(p));

/** The declarations in the log (soz-guard scope writes them there, in the chained log, not a file of their own). */
export function readScope(root: string): ScopeEntry[] {
  const path = join(root, OWN_DIR, LOG);
  if (!existsSync(path)) return [];
  const out: ScopeEntry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.includes('"event":"scope"')) continue;
    try {
      const e = JSON.parse(line) as { event: string; at: string; tree: string; patterns: string[]; why?: string; session?: string | null };
      if (e.event === "scope" && Array.isArray(e.patterns) && typeof e.tree === "string")
        out.push({ at: e.at, tree: e.tree, patterns: e.patterns, why: e.why ?? "", ...("session" in e ? { session: e.session ?? null } : {}) });
    } catch { continue; }
  }
  return out;
}

/** The patterns as soz-guard keeps them; an empty or malformed one is refused. */
export function scopePatterns(args: string[]): string[] {
  const patterns = args.map(norm).filter(Boolean);
  for (const p of patterns) {
    if (p.startsWith(DEP) && p.length === DEP.length) throw new Error(`"${DEP}" needs the package's name: ${DEP}<name>`);
    if (p.startsWith("../") || /^[A-Za-z]:\//.test(p)) throw new Error(`a scope pattern is a path in the repository, relative to its top folder: ${p}`);
  }
  return [...new Set(patterns)];
}

const treeOf = (root: string, rev: string) => { try { return git(root, ["rev-parse", `${rev}^{tree}`]).trim(); } catch { return null; } };

/** When REV was committed, or null for a tree (the hook's snapshot) or no commit at all. */
export function commitTime(root: string, rev: string): string | null {
  try { return git(root, ["log", "-1", "--format=%cI", rev]).trim() || null; } catch { return null; }
}

// --- dependencies -----------------------------------------------------------------------------------------------
// Read reliably: package.json (dependencies, devDependencies, peerDependencies, optionalDependencies),
// requirements*.txt, pom.xml (<dependency> groupId:artifactId) and go.mod (require). Other manifests are not read.

const MANIFEST = /(?:^|\/)(?:package\.json|requirements[^/]*\.txt|pom\.xml|go\.mod)$/;

function dependencies(file: string, text: string | null): Set<string> {
  const out = new Set<string>();
  if (text === null) return out;
  const name = file.split("/").pop()!;
  if (name === "package.json") {
    try {
      const j = JSON.parse(text) as Record<string, Record<string, string> | undefined>;
      for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"])
        for (const d of Object.keys(j[k] ?? {})) out.add(d);
    } catch { return out; }
  } else if (name.startsWith("requirements")) {
    for (const l of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(l.replace(/#.*/, ""));
      if (m && !l.trim().startsWith("-")) out.add(m[1].toLowerCase().replace(/_/g, "-"));
    }
  } else if (name === "pom.xml") {
    for (const m of text.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const g = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(m[1]), a = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(m[1]);
      if (a) out.add(g ? `${g[1]}:${a[1]}` : a[1]);
    }
  } else if (name === "go.mod") {
    const block = /require\s*\(([\s\S]*?)\)/g;
    for (const m of text.matchAll(block)) for (const l of m[1].split(/\r?\n/)) { const p = l.trim().split(/\s+/)[0]; if (p && !p.startsWith("//")) out.add(p); }
    for (const m of text.matchAll(/^require\s+([^\s(]+)\s+/gm)) out.add(m[1]);
  }
  return out;
}

/** A planned dependency matches by its whole name, or by its artifact for groupId:artifactId. */
const planned = (dep: string, deps: string[]) => deps.some(p => p === dep || (dep.includes(":") && dep.split(":")[1] === p));

// --- signatures ------------------------------------------------------------------------------------------------
// Read reliably: top-level functions in JavaScript and TypeScript (function declarations, and functions given
// to a const, let or var) and in Python (def at the start of a line). Class methods, Java, C# and the rest are
// not read: a changed method there is not seen.

const JS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const ext = (f: string) => { const i = f.lastIndexOf("."); return i < 0 ? "" : f.slice(i).toLowerCase(); };
export const SIGNATURE_LANGUAGES = "JavaScript and TypeScript top-level functions, Python top-level def";

/** NAME -> its signatures (overloads give several), from the start of each declaration to the closing ). */
function signatures(file: string, text: string | null): Map<string, string[]> | null {
  const e = ext(file);
  const js = JS.includes(e);
  if (!js && e !== ".py") return null;
  const out = new Map<string, string[]>();
  if (text === null) return out;
  const lines = text.split(/\r?\n/);
  const start = js
    ? /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)|^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\(|[A-Za-z_$][\w$]*\s*=>|<)/
    : /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/;
  for (let i = 0; i < lines.length; i++) {
    const m = start.exec(lines[i]);
    if (!m) continue;
    const name = m[1] ?? m[2];
    // the declaration up to where its parameters close, then its return type (TypeScript ": T", Python "-> T")
    const joined = lines.slice(i, i + 40).map(l => js ? l.replace(/\/\/.*$/, "") : l.replace(/#.*$/, "")).join("\n");
    let depth = 0, close = -1;
    for (let k = 0; k < joined.length; k++) {
      if (joined[k] === "(") depth++;
      else if (joined[k] === ")" && --depth === 0) { close = k; break; }
    }
    if (close < 0) continue;
    const rest = joined.slice(close + 1);
    // a const that is not given a function (const total = (a + b) * 2) has no signature
    if (m[2] !== undefined && !/\bfunction\b/.test(joined.slice(0, close)) && !/^\s*(?::[^=;{]+)?=>/.test(rest)) continue;
    const returns = js ? /^\s*:\s*([^{=;]+?)\s*(?:\{|=>|;|$)/m.exec(rest) : /^\s*->\s*([^:]+?)\s*:/.exec(rest);
    const sig = (joined.slice(0, close + 1) + (returns ? `: ${returns[1]}` : ""))
      .replace(/\s+/g, " ").trim().replace(/^export\s+(?:default\s+)?/, "").replace(/^declare\s+/, "");
    out.set(name, [...(out.get(name) ?? []), sig]);
    i += joined.slice(0, close).split("\n").length - 1;
  }
  return out;
}

// --- the scope of a change -------------------------------------------------------------------------------------

/** The change's scope findings, or null when the scope is off or nothing changed (nothing to hold, declared or not). */
export function scopeOf(root: string, range: Range, since: string | null, diff: Diff, config: Config, session: string | null = null): Scope | null {
  if (config.scope.mode === "off") return null;
  const changed = [...diff.status.keys()].sort();
  if (!changed.length) return null;
  const baseTree = treeOf(root, range.base);
  // times compared as instants: the log writes UTC with milliseconds, git a commit's own offset, to the second
  const from = since === null ? null : Date.parse(since);
  // a session's own declarations; one made with no session to belong to is no session's. (A declaration from an
  // earlier version, with no session recorded, counts by its time.)
  const entries = readScope(root).filter(e => e.session !== undefined ? e.session !== null && e.session === session
    : from === null || Number.isNaN(from) || Date.parse(e.at) >= from);
  const initial = entries.filter(e => e.tree === baseTree);
  const widenings = entries.filter(e => e.tree !== baseTree);
  const declared = [...new Set(initial.flatMap(e => e.patterns))];
  const files = (ps: string[]) => ps.filter(p => !p.startsWith(DEP));
  const deps = (ps: string[]) => ps.filter(p => p.startsWith(DEP)).map(p => p.slice(DEP.length));
  const findings: ScopeFinding[] = [];

  if (!initial.length)
    findings.push({ kind: "undeclared", file: "-", detail: widenings.length
      ? "the scope was declared only after the work began: what was declared then is a widening, for a person to accept"
      : "the change was made with no scope declared (soz-guard scope <patterns> before the first edit)" });
  const every = files(declared).filter(isEverything);
  if (every.length) findings.push({ kind: "everything", file: "-", detail: `the scope declared covers every file (${every.join(", ")}): it says nothing about what will change` });

  // a file is in scope by the first declaration; a widening covers it only with a person's acceptance
  const fromOf = (f: string) => diff.status.get(f) === "R" ? diff.renamed.get(f) : undefined;
  const inScope = (f: string, ps: string[]) => matchesAny(f, files(ps)) && (!fromOf(f) || matchesAny(fromOf(f)!, files(ps)));
  const coveredBy = new Map<ScopeEntry, string[]>();
  for (const f of changed) {
    if (inScope(f, declared)) continue;
    const w = widenings.find(w => inScope(f, w.patterns));
    if (w) { coveredBy.set(w, [...(coveredBy.get(w) ?? []), f]); continue; }
    findings.push({ kind: "outside", file: f, detail: fromOf(f) ? `renamed from ${fromOf(f)}, outside the scope declared` : "outside the scope declared" });
  }

  // dependencies added in a manifest the change touched, whatever the file's scope
  const head = (f: string) => range.head ? gitShow(root, range.head, f) : existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : null;
  const depsCovered = new Map<ScopeEntry, string[]>();
  for (const f of changed.filter(f => MANIFEST.test(f))) {
    const was = dependencies(f, gitShow(root, range.base, fromOf(f) ?? f)), now = dependencies(f, head(f));
    for (const d of [...now].filter(d => !was.has(d)).sort()) {
      if (planned(d, deps(declared))) continue;
      const w = widenings.find(w => planned(d, deps(w.patterns)));
      if (w) { depsCovered.set(w, [...(depsCovered.get(w) ?? []), d]); continue; }
      findings.push({ kind: "dependency", file: f, detail: `new dependency ${d}, not named in the scope (dep:${d.includes(":") ? d.split(":")[1] : d})` });
    }
  }

  for (const w of widenings) {
    const covers = [...(coveredBy.get(w) ?? []), ...(depsCovered.get(w) ?? []).map(d => `dep:${d}`)];
    findings.push({ kind: "widened", file: "-", detail: `scope widened after the work began (${w.at}): ${w.patterns.join(" ")}`
      + `${w.why ? ` because "${w.why}"` : ", with no reason given"}${covers.length ? `; covers ${covers.join(", ")}` : ""}` });
  }

  // signatures of functions that were there before, in the languages read reliably, whatever the file's scope
  const uses: NameUse[] = [];
  const scopeFiles = [...files(declared), ...widenings.flatMap(w => files(w.patterns))];
  for (const f of changed.filter(f => diff.status.get(f) !== "A" && diff.status.get(f) !== "D")) {
    const before = signatures(f, gitShow(root, range.base, fromOf(f) ?? f));
    if (!before) continue;
    const now = signatures(f, head(f))!;
    for (const [name, sigs] of before) {
      const after = now.get(name);
      const what = !after ? `${name} was removed or renamed (it was: ${sigs.join(" | ")})`
        : after.join("|") !== sigs.join("|") ? `the signature of ${name} changed: ${sigs.join(" | ")}  ->  ${after.join(" | ")}` : null;
      if (!what) continue;
      findings.push({ kind: "signature", file: f, detail: what });
      const elsewhere = nameUses(root, range, name).filter(u => u !== f && !matchesAny(u, scopeFiles));
      if (elsewhere.length) uses.push({ file: f, name, elsewhere });
    }
  }
  return { declared, widenings, findings, uses };
}

/** Files where NAME appears as a word, in the change as it is now. A hint: a name is not a reference. */
function nameUses(root: string, range: Range, name: string): string[] {
  try {
    const args = range.head ? ["grep", "-l", "-w", "-F", "-e", name, range.head] : ["grep", "-l", "-w", "-F", "--untracked", "-e", name];
    return git(root, ["-c", "core.quotepath=false", ...args]).split("\n").filter(Boolean)
      .map(l => range.head ? l.slice(range.head.length + 1) : l).filter(f => !f.startsWith(OWN_DIR + "/")).sort();
  } catch { return []; }
}

const WHAT: Record<ScopeFinding["kind"], string> = {
  undeclared: "no scope before the first edit", everything: "everything-scope", outside: "outside the scope",
  widened: "scope widened", dependency: "new dependency", signature: "signature changed",
};

/** The findings in words: for the agent, what to do; for a person, what it was. */
export function scopeReport(s: Scope, forAgent: boolean, holds: boolean): string {
  const lines = s.findings.map(f => `  ${f.file === "-" ? "" : f.file + "  "}[${WHAT[f.kind]}] ${f.detail}`);
  const hints = s.uses.map(u => `  ${u.file}: "${u.name}" also appears in ${u.elsewhere.length} file(s) outside the scope: ${u.elsewhere.slice(0, 5).join(", ")}${u.elsewhere.length > 5 ? ", ..." : ""}`);
  return lines.join("\n")
    + (s.declared.length ? `\n  Declared before the first edit: ${s.declared.join(" ")}` : "")
    + (hints.length ? `\nPossible uses found by name (a hint, not proof: a name search finds some uses and misses others):\n${hints.join("\n")}` : "")
    + (forAgent && holds ? `\nUndo what is outside what you declared, or stop and tell the user why it is needed. Widening your own scope\n`
      + `(soz-guard scope <patterns> --why "<reason>") records it for the user; it does not clear it. They accept with\n`
      + `soz-guard accept "<why>"  in a terminal.` : "");
}
