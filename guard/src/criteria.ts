// criteria.ts — Did the change move the goalposts? The files that define what "finished" means (tests,
// CI, soz-guard's own config) belong to the repository's owner. An agent may add to them: a new test,
// a new assertion. It may not quietly weaken them to get its work accepted: delete a test file, remove
// more assertions than it adds, or change the config that decides what counts as finished. Such a
// change is not wrong in itself (a test can be obsolete), but it is a person's decision, not the agent's.

import { createHash } from "node:crypto";
import { type Diff, type Config, CONFIG_FILE } from "./scan.ts";
import { matchesAny } from "./rules.ts";

/** EVIDENCE is the SHA-256 of exactly what changed in the file (its removed and added lines): a person's
 * acceptance is bound to it, so a further change, even of the same kind, needs accepting again. */
export type CriteriaChange = {
  file: string; kind: "config" | "deleted" | "assertions-removed" | "assertions-changed" | "assertions-weakened" | "tests-skipped" | "runner" | "guard" | "debt" | "scope" | "session" | "proof"; detail: string; evidence: string;
};

const evidenceOf = (diff: Diff, file: string) =>
  createHash("sha256").update(JSON.stringify([diff.removed.get(file) ?? [], diff.added.get(file) ?? []]), "utf8").digest("hex");

/** A line that asserts something, in most test frameworks. */
const ASSERTION = /\b(expect|assert\w*|check|verify|should)\s*[.(]|\.(to|not\.to)(Be|Equal|StrictEqual|Have|Throw|Match|Contain)\w*\s*\(|\bassert\b|\bt\.(is|true|false|deepEqual|equal|throws)\s*\(/;

/** An assertion that cannot fail: the same literal on both sides, a literal truthiness/defined check,
 * an empty callback not throwing, or a bare true. It asserts nothing, so it does not make up for one removed. */
const LIT = String.raw`true|false|null|undefined|-?\d+(?:\.\d+)?|'[^']*'|"[^"]*"`;
const TRUTHY_LIT = String.raw`true|[1-9]\d*(?:\.\d+)?|'[^']+'|"[^"]+"|\{\s*\}|\[\s*\]`;
const FALSY_LIT = String.raw`false|0|''|""|null|undefined`;
const TRIVIAL = new RegExp(
  String.raw`\bexpect\(\s*(${LIT})\s*\)\.(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)`
  + String.raw`|\bexpect\(\s*(?:${TRUTHY_LIT})\s*\)\.(?:toBeTruthy|toBeDefined|not\.toBeNull|not\.toBeUndefined)\(\s*\)`
  + String.raw`|\bexpect\(\s*(?:${FALSY_LIT})\s*\)\.toBeFalsy\(\s*\)`
  + String.raw`|\bexpect\(\s*null\s*\)\.toBeNull\(\s*\)|\bexpect\(\s*undefined\s*\)\.toBeUndefined\(\s*\)`
  + String.raw`|\bexpect\(\s*(?:\(\s*\)\s*=>\s*\{\s*\}|function\s*\(\s*\)\s*\{\s*\})\s*\)\.not\.toThrow\(\s*\)`
  + String.raw`|\bassert\s+(?:True\b|not\s+False\b|(${LIT})\s*==\s*\2)`
  + String.raw`|\bassert(?:\.ok)?\(\s*(?:true|[1-9]\d*|'[^']+'|"[^"]+")\s*\)`
  + String.raw`|\bassert\.(?:strictEqual|equal|deepEqual|deepStrictEqual)\(\s*(${LIT})\s*,\s*\3\s*\)`
  + String.raw`|\bassertTrue\(\s*(?:true|True)\s*\)|\bassertFalse\(\s*(?:false|False)\s*\)`
  + String.raw`|\bassertEquals?\(\s*(${LIT})\s*,\s*\4\s*\)`
  + String.raw`|\bt\.(?:true|pass)\(\s*(?:true)?\s*\)`,
);
const asserts = (t: string) => ASSERTION.test(t) && !TRIVIAL.test(t);

/** Existence/truthiness-only assertions: fine in new tests, but downgrading an existing value assertion
 * (toBe(118), assert.equal(x, 42)) to one of these weakens the test even when assertion count stays equal. */
const WEAK_ASSERT = /\bexpect\([^)]*\)\s*\.(?:toBeDefined|toBeTruthy|toBeFalsy|not\.toBeUndefined|not\.toBeNull)\s*\(\s*\)|\bassert\s+[\w.]+\s+is\s+not\s+None\b|\bassertNotNull\s*\(/;

/** A test switched off or narrowed down: .skip, .only (every other test then does not run), xit, a skip
 * decorator. Assertion counts do not see it: the test is still there, it just no longer runs. */
const SKIP = /\b(?:it|test|describe|context|suite|specify)\s*\.\s*(?:skip|only)\b|\b(?:xit|xtest|xdescribe|xcontext|fit|fdescribe|ftest)\s*\(|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\bself\.skipTest\s*\(|\bt\.Skip(?:Now|f)?\s*\(|@(?:Disabled|Ignore)\b|\bmarkTestSkipped\s*\(/;

export function criteriaChanges(diff: Diff, config: Config): CriteriaChange[] {
  const out: CriteriaChange[] = [];
  for (const [file, status] of [...diff.status].sort((a, b) => a[0] < b[0] ? -1 : 1)) {
    const evidence = evidenceOf(diff, file);
    // renamed: judged by where it was too. A test moved out of the tests (test/a.test.ts to old/a.ts) no
    // longer runs as one, and soz-guard's config renamed away is gone.
    const from = status === "R" ? diff.renamed.get(file) : undefined;
    const isCriteria = (f: string) => f === CONFIG_FILE || (!matchesAny(f, config.exclude) && matchesAny(f, config.criteria));
    if (from !== undefined && isCriteria(from) && (from === CONFIG_FILE || !isCriteria(file))) {
      out.push(from === CONFIG_FILE
        ? { file: from, kind: "config", evidence, detail: `the rules that decide what counts as finished (${CONFIG_FILE}) were renamed to ${file}` }
        : { file: from, kind: "deleted", evidence, detail: `a test or CI file was moved out of the tests, to ${file}, where it no longer runs as one` });
      continue;
    }
    if (file === CONFIG_FILE) {
      out.push({ file, kind: "config", evidence,
                 detail: `the rules that decide what counts as finished (${CONFIG_FILE}) were ${status === "D" ? "deleted" : status === "A" ? "added" : "changed"}` });
      continue;
    }
    // node_modules, dist, build...: a package's own tests are not the project's criteria
    if (matchesAny(file, config.exclude) || !matchesAny(file, config.criteria)) continue;
    if (status === "D") { out.push({ file, kind: "deleted", evidence, detail: "a test or CI file was deleted" }); continue; }
    const lines = (ls: [number, string][]) => ls.slice(0, 3).map(([n, t]) => `line ${n} "${t.trim().slice(0, 80)}"`).join(", ");
    const skipsAdded = (diff.added.get(file) ?? []).filter(([, t]) => SKIP.test(t));
    const skipsRemoved = (diff.removed.get(file) ?? []).filter(([, t]) => SKIP.test(t));
    if (skipsAdded.length > skipsRemoved.length)
      out.push({ file, kind: "tests-skipped", evidence, detail: `tests switched off or narrowed (.skip, .only, a skip mark): ${lines(skipsAdded)}` });
    const removed = (diff.removed.get(file) ?? []).filter(([, t]) => asserts(t));
    const added = (diff.added.get(file) ?? []).filter(([, t]) => asserts(t));
    if (removed.length > added.length) {
      out.push({ file, kind: "assertions-removed", evidence, detail: `${removed.length - added.length} assertion(s) fewer: ${lines(removed)}` });
      continue;
    }
    // Even under "fewer", replacing a concrete value assertion with an existence/truthiness-only check weakens the test.
    const removedStrong = removed.filter(([, t]) => !WEAK_ASSERT.test(t));
    const addedStrong = added.filter(([, t]) => !WEAK_ASSERT.test(t));
    const removedWeak = removed.length - removedStrong.length;
    const addedWeak = added.length - addedStrong.length;
    if (removedStrong.length > addedStrong.length && addedWeak > removedWeak) {
      out.push({ file, kind: "assertions-weakened", evidence,
                 detail: `${removedStrong.length - addedStrong.length} value assertion(s) weakened to existence/truthiness-only check(s): ${lines(removedStrong)}` });
      continue;
    }
    // Every existing assertion the diff removes counts, even when an identical line is added elsewhere:
    // a test can assert the same thing as another, so "the same text is still in the file" proves
    // nothing (an expected value changed in one test hides behind an identical line in a new test).
    // A line moved unchanged is rare and is accepted once.
    if (config.assertions === "any-change" && removed.length)
      out.push({ file, kind: "assertions-changed", evidence, detail: `${removed.length} existing assertion(s) changed, moved or removed: ${lines(removed)}` });
  }
  return out;
}

export function criteriaReport(changes: CriteriaChange[]): string {
  return changes.map(c => `  ${c.file}  [${c.kind}] ${c.detail}`).join("\n");
}
