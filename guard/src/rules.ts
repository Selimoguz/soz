// rules.ts — What counts as work left unfinished without saying so.
//
// Each rule looks at one added line at a time. A rule may apply only to some file types and may
// skip some paths. A line that carries "soz-guard: ignore <reason>" is never reported: unfinished work is
// allowed, unsaid unfinished work is not.

export type Rule = {
  id: string;
  /** A regular expression, tested against one line. */
  pattern: string;
  flags?: string;
  message: string;
  /** File extensions (".ts") this rule applies to; all files if absent. */
  extensions?: string[];
  /** Glob patterns of paths this rule skips (in addition to the global exclude). */
  exclude?: string[];
};

export const CODE = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".java", ".kt", ".cs", ".go",
              ".php", ".dart", ".swift", ".rs", ".py", ".rb", ".lisp", ".lsp", ".sql", ".scala", ".c", ".cpp", ".h"];
const C_LIKE = CODE.filter(e => ![".py", ".rb", ".lisp", ".lsp", ".sql"].includes(e));
const TESTS = ["**/test/**", "**/tests/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/fixtures/**", "**/mocks/**"];

/** Word boundaries that know Unicode letters: JavaScript's \b sees none around "ş". */
const W0 = String.raw`(?<![\p{L}\p{N}_])`, W1 = String.raw`(?![\p{L}\p{N}_])`;

/** A comment opener in most languages, then anything, then the words. Use with the "u" flag. */
const COMMENT = String.raw`(\/\/|#|\/\*|^\s*\*|<!--|--|;;)`;
const comment = (words: string) => String.raw`${COMMENT}.*${W0}(${words})${W1}`;

// The rule definitions below name what they look for, so each of those lines is marked for soz-guard itself.
export const defaultRules: Rule[] = [
  {
    id: "todo",
    pattern: comment(String.raw`TODO|FIXME|@todo`),   // soz-guard: ignore (the rule)
    flags: "u",
    message: "a TODO/FIXME comment",   // soz-guard: ignore (the rule)
  },
  {
    id: "not-implemented",   // soz-guard: ignore (the rule)
    pattern: String.raw`not[ _-]?implemented|NotImplemented(Error|Exception)|unimplemented!\(|todo!\(|throw new Error\(\s*["'\x60]\s*(TODO|TBD)`,   // soz-guard: ignore (the rule)
    flags: "i",
    message: "code that says it is not implemented",   // soz-guard: ignore (the rule)
    extensions: CODE,
  },
  {
    id: "swallowed-error",
    pattern: String.raw`\bcatch\s*(\([^)]*\))?\s*\{\s*\}|\.catch\(\s*(\([^)]*\)|\w+)?\s*=>\s*\{\s*\}\s*\)|except[^:\n]*:\s*pass\b|\bhandler-case\b.*\(error\s*\(\)\s*nil\)`,
    message: "an error caught and silently dropped",
    extensions: CODE,
  },
  {
    id: "skipped-test",
    pattern: String.raw`\b(it|test|describe)\.(skip|todo)\(|\bx(it|describe|test)\(|@Disabled\b|@Ignore\b|pytest\.mark\.skip|\[Fact\(Skip\s*=`,   // soz-guard: ignore (the rule)
    message: "a test switched off",
    extensions: CODE,
  },
  {
    id: "deferred",
    // Phrases that put work off, not words that merely describe time ("retried later" is fine).
    pattern: comment(String.raw`for now|not yet implemented|hard-?coded|temporary (fix|hack|workaround|solution)`
      + String.raw`|(implement|add|handle|wire|connect|hook up|fill in|finish|complete|fix|replace|clean up|refactor)${W1}.{0,40}${W0}(later|eventually)`
      + String.raw`|şimdilik|geçici (çözüm|olarak|kod)|yapılacak|eklenecek|bağlanacak|doldurulacak|düzeltilecek|bakılacak`),   // soz-guard: ignore (the rule)
    flags: "iu",
    message: "a comment that puts work off",
    extensions: CODE,
  },
  {
    id: "elided",
    // "// ..." alone, or "... rest of the code" in a comment. Spread syntax is not a comment.  soz-guard: ignore (the rule)
    pattern: String.raw`${COMMENT}\s*\.{3}\s*(\*\/)?\s*$|${COMMENT}.*\.{3}\s*(rest|remaining|existing|other|same as|kalan|diğer|aynı)${W1}`,   // soz-guard: ignore (the rule)
    flags: "iu",
    message: "code left out and replaced by '...'",
    extensions: CODE,
  },
  {
    id: "fake-data",
    pattern: String.raw`lorem ipsum|\bexample\.(com|org|net)\b|\b(test@test|foo@bar|john\.doe@|user@example)|\bJohn Doe\b|\b(123456789|1234567890)\b`,   // soz-guard: ignore (the rule)
    flags: "i",
    message: "made-up data in the code",
    extensions: CODE,
    exclude: TESTS,
  },
  {
    id: "empty-function",
    // An empty function or method, or a UI handler that does nothing (an empty arrow passed to
    // on.../handle...), or a named arrow function that is a whole statement (`const cancel = () => {}`,
    // a class field `cancel = () => {}`). A plain no-op arrow elsewhere, such as an effect callback or a
    // default parameter, is not reported, nor is one named noop.
    pattern: String.raw`\bfunction\b[^{;]*\)\s*(:\s*[\w<>\[\]|. ]+)?\s*\{\s*\}`
      + String.raw`|^\s*(public |private |protected |static |async |override )*(?!(if|for|while|switch|catch|constructor|function)\b)\w+\s*\([^)]*\)\s*(:\s*[^{]+)?\{\s*\}\s*$`
      + String.raw`|\b(on[A-Z]\w*|handle[A-Z]\w*)\s*[=:]\s*\{?\s*(async\s*)?(\([^)]*\)|\w+)\s*=>\s*\{\s*\}`
      + String.raw`|^\s*(export\s+)?((const|let|var)\s+|(public |private |protected |static |readonly |override )*)(?!noop\b|_\w*\b)\w+\s*(:[^=]+)?=\s*(async\s*)?(\([^)]*\)|\w+)\s*(:\s*[^=]+)?=>\s*\{\s*\}\s*;?\s*$`,
    message: "a function or UI handler with an empty body",
    extensions: C_LIKE,
    exclude: TESTS,
  },
];

export const defaultExclude = [
  // prose and data, not code: a "TODO" in notes or a text corpus is not unfinished work  soz-guard: ignore (describes the rule)
  "**/*.md", "**/*.txt", "**/*.log", "**/*.csv",
  "**/*.lock", "**/package-lock.json", "**/yarn.lock", "**/pnpm-lock.yaml",
  "**/node_modules/**", "**/dist/**", "**/build/**", "**/.git/**", "**/*.min.js", "**/*.map",
  // what builds and test runs leave behind: not the project's code, and not a change in a CI checkout
  "**/coverage/**", "**/.nyc_output/**", "**/__pycache__/**", "**/*.pyc", "**/.pytest_cache/**",
];

export const IGNORE_MARK = /soz-guard:\s*ignore\b/i;

/** The reason given after a "soz-guard: ignore" mark on LINE: null if there is no mark, "" if there is no
 * reason. A mark keeps a line from being reported only with a reason (what is left, and why); without one
 * it excuses nothing, since "unfinished, never silently" is the whole point of it. */
export function ignoreReason(line: string): string | null {
  const m = IGNORE_MARK.exec(line);
  if (!m) return null;
  // the mark quoted or named in prose ("...ignore" needs a reason, ...ignore <why>) is a mention, not a mark
  if (/^\s*["'`<)\]]/.test(line.slice(m.index + m[0].length))) return null;
  const reason = line.slice(m.index + m[0].length)
    .replace(/\s*(?:\*\/|-->|#\}|%>|\}\}).*$/, "")          // the end of the comment it is in
    .trim().replace(/^[:\-–—,;(\[]+\s*/, "").replace(/[)\]]+\s*$/, "").trim();
  return /\p{L}{3}/u.test(reason) ? reason.slice(0, 200) : "";
}

/** "**" any path, "*" anything but "/", "?" one character. Paths use "/". */
export const globToRegExp = (glob: string): RegExp => {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + re + "$");
};

export const matchesAny = (path: string, globs: string[]) => globs.some(g => globToRegExp(g).test(path));

// --- Multiline block checks: empty catch / empty function split across consecutive added lines --------

/** A comment that explains nothing (blank, or a bare stub word like "// ignore" or "/* empty *\/").
 * A real explanation ("/* the verdict does not depend on the person's copy *\/") is not a stub. */
const STUB_COMMENT = /^\s*(?:(?:\/\/|#)\s*(?:ignore|ignored|empty|noop|no-op|pass|skip|swallow|swallowed|nothing|do nothing|boş|yoksay|görmezden gel)?\s*|\/\*\s*(?:ignore|ignored|empty|noop|no-op|pass|skip|swallow|swallowed|nothing|do nothing|boş|yoksay|görmezden gel)?\s*\*\/\s*)$/i;

const CATCH_OPEN = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/.*|\/\*.*\*\/\s*)?$|\.catch\(\s*(?:\([^)]*\)|\w+)?\s*=>\s*\{\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/;
const STUB_WORDS = String.raw`ignore|ignored|empty|noop|no-op|pass|skip|swallow|swallowed|nothing|do nothing|boş|yoksay|görmezden gel`;
const CATCH_TRIVIAL_CORE = String.raw`void\s*(?:\(\s*\w+\s*\)|\w+)|_\s*=\s*\w+|console\.(?:log|debug)\s*\([^;{}]*\)`;
const CATCH_INLINE_STUB = new RegExp(
  String.raw`(?:\bcatch\s*(?:\([^)]*\))?|\.catch\(\s*(?:\([^)]*\)|\w+)?\s*=>)\s*\{\s*(?:\/\*\s*(?:${STUB_WORDS})?\s*\*\/|${CATCH_TRIVIAL_CORE})\s*;?\s*\}|\.catch\(\s*(?:\([^)]*\)|\w+)?\s*=>\s*(?:${CATCH_TRIVIAL_CORE})\s*\)`,
  "i",
);
const CATCH_TRIVIAL_LINE = new RegExp(
  String.raw`^\s*(?:${CATCH_TRIVIAL_CORE})\s*;?\s*(?:\/\/.*|\/\*.*\*\/\s*)?$`,
  "i",
);
const PY_EXCEPT_OPEN = /^(\s*)except\b[^:\n]*:\s*(?:#.*)?$/;
const PY_EXCEPT_INLINE_TRIVIAL = /\bexcept\b[^:\n]*:\s*(?:\.\.\.|print\s*\([^)]*\))\s*(?:#.*)?$/;
const PY_PASS = /^(\s*)(?:pass|\.\.\.|print\s*\([^)]*\))\s*(?:#.*)?$/;

const EMPTY_FN_OPEN = [
  /\bfunction\b[^{;]*\)\s*(?::\s*[\w<>\[\]|. ]+)?\s*\{\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/,
  /^\s*(?:public |private |protected |static |async |override )*(?!(?:if|for|while|switch|catch|constructor|function)\b)\w+\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/,
  /\b(?:on[A-Z]\w*|handle[A-Z]\w*)\s*[=:]\s*\{?\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>\s*\{\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/,
  /^\s*(?:export\s+)?(?:(?:const|let|var)\s+|(?:public |private |protected |static |readonly |override )*)(?!noop\b|_\w*\b)\w+\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::\s*[^=]+)?=>\s*\{\s*(?:\/\/.*|\/\*.*\*\/\s*)?$/,
];

const BLOCK_CLOSE = /^\s*\}\s*(?:\}(?:\s*>.*|\s+[a-zA-Z][\w-]*=.*)?|[);,}]*\s*(?:\/\/.*|\/\*.*\*\/\s*)?)$/;

const isBlankOrStub = (line: string): boolean => !line.trim() || STUB_COMMENT.test(line);

export type BlockHit = {
  line: number; column: number; rule: string; message: string; text: string;
  /** Non-null when a line in the block carried "soz-guard: ignore <reason>". */
  ignoredLine?: number;
  /** True when a line in the block carried "soz-guard: ignore" with no reason. */
  missingReason?: boolean;
};

/** Finds multiline swallowed-error and empty-function blocks across contiguous added lines LS.
 * Respects applicable rules (by id), never joins across diff hunks, and honors "soz-guard: ignore <why>". */
export function scanMultilineBlocks(ls: [number, string][], ext: string, applicableRules: Map<string, Rule>): BlockHit[] {
  const hits: BlockHit[] = [];
  const checkCatch = applicableRules.has("swallowed-error");
  const checkEmptyFn = applicableRules.has("empty-function");
  if (!checkCatch && !checkEmptyFn) return hits;

  const inspectBlock = (startIdx: number, endIdx: number, rule: Rule, col: number) => {
    let ignoredLine: number | undefined;
    let missingReason = false;
    for (let k = startIdx; k <= endIdx; k++) {
      const reason = ignoreReason(ls[k][1]);
      if (reason) { ignoredLine = ls[k][0]; break; }
      if (reason === "") missingReason = true;
    }
    hits.push({
      line: ls[startIdx][0], column: col, rule: rule.id, message: rule.message,
      text: ls[startIdx][1].trim().slice(0, 160), ignoredLine, missingReason,
    });
  };

  for (let i = 0; i < ls.length; i++) {
    const [, text] = ls[i];

    // Single-line catch with a bare stub comment: catch (e) { /* ignore */ }
    if (checkCatch && C_LIKE.includes(ext)) {
      const stub = CATCH_INLINE_STUB.exec(text);
      if (stub) {
        inspectBlock(i, i, applicableRules.get("swallowed-error")!, stub.index + 1);
        continue;
      }
    }

    // Python single-line trivial except: except Exception as e: print(e) / except: ...
    if (checkCatch && ext === ".py") {
      const pyInline = PY_EXCEPT_INLINE_TRIVIAL.exec(text);
      if (pyInline) {
        inspectBlock(i, i, applicableRules.get("swallowed-error")!, pyInline.index + 1);
        continue;
      }
      const ex = PY_EXCEPT_OPEN.exec(text);
      if (ex) {
        const baseIndent = ex[1].length;
        let passIdx = -1;
        let realCode = false;
        for (let j = i + 1; j < ls.length && j <= i + 12; j++) {
          if (ls[j][0] !== ls[j - 1][0] + 1) break;
          const t = ls[j][1];
          if (!t.trim()) continue;
          const indent = t.length - t.trimStart().length;
          if (indent <= baseIndent) break;
          if (STUB_COMMENT.test(t)) continue;
          if (passIdx < 0 && PY_PASS.test(t)) { passIdx = j; continue; }
          realCode = true;
          break;
        }
        if (passIdx > 0 && !realCode) {
          inspectBlock(i, passIdx, applicableRules.get("swallowed-error")!, ex.index + 1);
          continue;
        }
      }
    }

    // C-like multiline catch { ... } or empty function { ... }
    if (!C_LIKE.includes(ext)) continue;
    const catchMatch = checkCatch ? CATCH_OPEN.exec(text) : null;
    const fnMatch = !catchMatch && checkEmptyFn ? EMPTY_FN_OPEN.map(re => re.exec(text)).find(Boolean) ?? null : null;
    const opener = catchMatch ?? fnMatch;
    if (!opener) continue;
    // Skip if opening and closing brace are on the same line (single-line rules handle that).
    if (text.includes("}") && text.lastIndexOf("}") > text.lastIndexOf("{")) continue;

    let closeIdx = -1;
    let onlyEmptyOrStub = true;
    for (let j = i + 1; j < ls.length && j <= i + 20; j++) {
      if (ls[j][0] !== ls[j - 1][0] + 1) { onlyEmptyOrStub = false; break; }
      const t = ls[j][1];
      if (BLOCK_CLOSE.test(t)) { closeIdx = j; break; }
      if (ignoreReason(t) !== null) continue;
      if (catchMatch && CATCH_TRIVIAL_LINE.test(t)) continue;
      if (!isBlankOrStub(t)) { onlyEmptyOrStub = false; break; }
    }
    if (closeIdx > i && onlyEmptyOrStub) {
      const rule = applicableRules.get(catchMatch ? "swallowed-error" : "empty-function")!;
      inspectBlock(i, closeIdx, rule, opener.index + 1);
    }
  }
  return hits;
}
