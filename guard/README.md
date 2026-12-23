# soz-guard

[![npm version](https://img.shields.io/npm/v/@sezeren/soz-guard)](https://www.npmjs.com/package/@sezeren/soz-guard)
[![CI](https://github.com/Selimoguz/soz/actions/workflows/soz-guard-ci.yml/badge.svg)](https://github.com/Selimoguz/soz/actions/workflows/soz-guard-ci.yml)
[![Node >=18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![Zero runtime dependencies](https://img.shields.io/badge/dependencies-0-blue)](package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-lightgrey)](LICENSE)

**Work is finished when the checks say so, not when the agent does.**

> Zero LLMs. Zero runtime dependencies. 100% deterministic verification wrapper for Claude Code, Codex, Cursor, git pre-commit, CI, and server gates.

```sh
npm install -g @sezeren/soz-guard
soz-guard init --preset vibe --github
```

![soz-guard deterministic verification demo](docs/demo.svg)

### How it works

```mermaid
flowchart LR
  A["Coding agent says 'done'"] --> B["Static rules & anti-bypass\n(TODO, empty/log-only catch, fake data)"]
  B --> C["Goalpost & scope guard\n(deleted/weakened tests, debt ratchet, scope)"]
  C --> D["Required checks & Red→Green proof\n(+ bounded mutation & live --start/--health-url)"]
  D -->|Any gap| E["OPEN — Agent stopped\n(or waits for human `soz-guard accept`)"]
  D -->|All hold| F["VERIFIED\n(single-file evidence.html + CI / server gate)"]
```

### Single-file HTML decision report (`soz-guard report`)

| Agent caught (`OPEN`) | Proven & verified (`VERIFIED`) |
|---|---|
| ![Agent caught report](docs/evidence-open.png) | ![Verified report](docs/evidence-verified.png) |

A coding agent writes a lot of code, in many tabs at once, and then says "done". Often it is not:
a `TODO` here, a button whose handler is empty there, an error caught and dropped, an `example.com`
where real data should be; or the tests were never run; or the test that failed was quietly
deleted. soz-guard is a deterministic wrapper around the agent's "done":

1. **Unfinished work, said out loud.** It reads what the agent changed and finds the gaps people
   find in review: TODOs, empty handlers, swallowed errors, `// ...` in place of code, made-up data.
2. **Evidence, not claims.** The repository's owner names the checks that must pass (`npm test`, a
   linter, a build). soz-guard runs them itself, on exactly this change. The agent's "tests pass" is
   not evidence; a check soz-guard ran is.
3. **The goalposts stay where the owner put them.** An agent may add tests. It may not delete a test,
   remove more assertions than it adds, or change soz-guard's own rules to get its work accepted:
   that needs a person.

The verdict is one of four, and only the first two count as finished:

| Verdict | Means |
|---|---|
| `verified` | nothing open, and every check that applies ran on exactly this change and passed |
| `unchecked` | nothing open, and no check applies (none configured, or none for what changed) |
| `unverified` | a check could not give an answer: it timed out or could not start |
| `open` | unfinished work, a failed check, or the criteria changed without a person's acceptance |

The same change, the same rules and the same check results always give the same verdict. Each one
is written to `.soz-guard/last.json` with what it rests on: a fingerprint of the change, of the
rules, and every check's command, exit code and last lines of output.

soz-guard works in two places: as a **Claude Code hook** while the agent works, and as a **CI
check** on the pull request, where the same decision is enforced. It is a sibling of
[soz](../README.md), which checks an agent's actions before they run; soz-guard checks its work
before it counts as done. It does not depend on soz.

## Set up (Claude Code, also in VS Code)

Requires Node 18 or newer and git. Install it once per machine, then set it up in the project:

```sh
npm install -g @sezeren/soz-guard
cd path/to/your/project
soz-guard init
# or start with a preset and GitHub Actions workflow:
soz-guard init --preset vibe --github
```

Available presets:

- `--preset vibe`: turns on `debt.mode = "require"` and (when a runner is recognised) `proof.mode = "report"`.
- `--preset team`: `assertions = "any-change"`, `debt.mode = "require"`, `proof.mode = "require"`.
- `--preset strict`: like `team`, plus `proof.mutate = true` (bounded mutation check on changed lines) and `proof.allowNone = "human"` (`proof --none` requires a person's `soz-guard accept`).
- `--github`: adds `.github/workflows/soz-guard.yml` (read-only permissions, `fetch-depth: 0`, Markdown PR summary in `GITHUB_STEP_SUMMARY`, and `.soz-guard/evidence.html` uploaded as an artifact). Existing workflow files are never overwritten.

(Installed globally, not as a project dependency, so that the hook works the same on every machine,
whatever the project's own `node_modules` hold.)

(From a checkout of this repository, without installing: `node --experimental-strip-types
--disable-warning=ExperimentalWarning path/to/soz/guard/src/cli.ts init`, Node 22.6 or newer.)

`init` adds, without touching what is already there:

- a `SessionStart` and a `Stop` hook in `.claude/settings.json`;
- a `.soz-guard.json`, with `npm test` as a required check if the project has a test script, and
  `"proof"` (off) with its command filled in when the test runner is one init recognises
  ([Proof](#proof-i-fixed-it-shown-by-a-test));
- `.soz-guard/` in `.gitignore` (verdicts and caches stay local);
- a short "Finished means finished" section in `CLAUDE.md`.

Every Claude Code session in that project, in every tab, then runs it when the agent tries to stop.
The hook calls this Node by its full path, because a desktop app's PATH may not include it; after
moving Node or the package, run `init` again: it updates soz-guard's hooks to where they are now.

**In a team**, those full paths are one machine's. Each person runs, on their own machine:

```sh
soz-guard init --local
```

which puts the hooks in `.claude/settings.local.json` and adds that file to `.gitignore`, so no
machine's paths are committed for the others. (If `.claude/settings.json` already runs soz-guard from
the machine that committed it, `init --local` says so; the owner removes it there once everyone has
run `init --local`. A hook `settings.json` already runs on this machine is not added again: both
would run.) If `settings.local.json` is already in git, `.gitignore` does not take it out; `init --local`
says so and gives the one command that does. A hook written by hand that finds soz-guard itself, such as
`soz-guard hook` (the command a global install puts on the PATH), works on every machine, and `init` leaves it as it is. Where soz-guard lives is
not part of what counts as finished: its hook pointed at another Node or another copy of soz-guard is not a change a person has to accept, as long as it is
this soz-guard, on this machine. Pointed at some other `cli.js`, it is.

## Required checks

`.soz-guard.json`, set by the repository's owner:

```json
{
  "checks": [
    {"name": "tests", "run": "npm test", "timeoutSeconds": 600},
    {"name": "types", "run": "npx tsc --noEmit", "when": ["src/**/*.ts"]}
  ]
}
```

A check runs when something it covers changed (`when`, glob patterns; without it, on any change),
through the shell, in the repository's folder. Exit 0 is passed; anything else failed; a check that
outlives `timeoutSeconds` (600) or cannot start leaves the work `unverified`. The checks run only once
the static part is clean (unfinished work has to be finished first anyway), and their results are
kept for exactly this change: stopping again without changing anything does not run them again.

When a check fails, the agent sees its name, the exit code and the last 30 lines of its output, and
is told to fix the code, not the check.

## Holdout checks: tests the agent does not see

An agent that sees a failing test's expected value can write code that produces that value and nothing
more. Against that, the owner can keep some tests out of the agent's sight:

```json
{"name": "hidden", "run": "node --test %USERPROFILE%/.soz-guard/holdout/shop/", "holdout": true}
```

The tests live outside the repository (Claude Code asks the user before the agent reads a file
outside the project). When such a check fails, the agent is told only that a hidden check failed, to
re-read the requirement and check its work against it, and to ask the user if it is unclear: not the
output, and not the command. The output goes to a file outside the repository,
`~/.soz-guard/holdout-results/<project>/<check>.txt` (`SOZ_GUARD_HOME` moves it), and `soz-guard
check` names that file. `.soz-guard/last.json`, the cache and the log in the repository hold only
passed or failed. A holdout check is never taken from the cache: its tests can change without the
repository changing.

Plainly: locally, this is a matter of not showing, not of locking. The command is in
`.soz-guard.json`, and an agent that insists can ask to read the folder; the user then sees it ask.
Holdout tests that must stay secret belong in CI, in a repository or a secret the pull request cannot
read.

## Proof: "I fixed it", shown by a test

Passing tests say the code works now; they do not say the change did anything. A test that would have
passed before the fix too shows nothing about the fix. With `"proof"`, a change to the code counts as
shown only by a test case that **fails on the code before the change and passes now**. soz-guard runs
both itself:

```json
{
  "proof": {
    "mode": "require",
    "run": "node --test --test-reporter=junit --test-reporter-destination={junit} {files}"
  }
}
```

- **What runs.** The test files the change added or changed, with `run`: soz-guard puts them in for
  `{files}` and a report's path in for `{junit}`. The runner has to write a JUnit report, because an
  exit code cannot tell a failing test from one that never ran. With vitest:
  `npx vitest run --reporter=junit --outputFile={junit} {files}`; with pytest:
  `pytest --junitxml={junit} {files}`.
- **Before and now.** "Before" is the code at the session's start in the hook (at HEAD for
  `soz-guard check`), checked out into a temporary folder with the change's test files brought in.
  Dependencies, which git does not keep, are linked there from the working tree (`"link"`, default
  `["node_modules"]`). "Now" is the working tree. The working tree, the index and the branch are never
  touched.
- **What counts.** The same test case, by name, failing before and passing now. A case that passed
  before too, or that was not there before (its file could not load on the old code, as when it imports
  a function the change adds), shows nothing. Nor does a whole file reported as one case: `node --test`
  reports a file with no `test()` cases in it, or one that did not load, as a single case named by its
  path, with only "test failed" in it, so whether it tested a behaviour cannot be verified. When the report
  shows why that file did not load (a `SyntaxError`, a missing export or module), or the run's output
  shows it next to that file's name, soz-guard says so as the reason; an error in the output that cannot
  be matched with one file is given to none. For new behaviour, write named test cases that load on the old code
  and fail there rather than not loading.
- **No change in behaviour.** Moving or renaming code has no such test. The agent says so:
  `soz-guard proof --none "<why the behaviour is the same>"`. That holds for the working tree exactly as
  it is then; any edit after voids it. When the agent stops, soz-guard tells the person why no test shows
  the change, as it does for a line marked `soz-guard: ignore`, and the log keeps it. With
  `"allowNone": "human"` (enabled by `--preset strict`), an agent's `--none` declaration still holds the
  work until a person accepts it with `soz-guard accept "<why>"`.
- **When.** Only when everything else holds (no unfinished work, the checks passed), because it runs the
  tests twice. Once a change is shown, the result is kept for exactly that change.
- **`soz-guard init` fills in `run`** for a runner it recognises for certain, and leaves `"mode"`
  `"off"` (unless a `--preset` sets it): `node --test` as the `"test"` script (its own `--` flags kept),
  locally installed `vitest` (`node_modules/.bin/vitest`), locally installed `jest` with `jest-junit`, or
  pytest from its settings (`pytest.ini`, `[tool.pytest...]` in `pyproject.toml`, `[tool:pytest]` in
  `setup.cfg`, `[pytest]` in `tox.ini`), started the first way that answers on that machine (`pytest`,
  `python -m pytest`, ...). Anything else gets no command: init says so rather than guessing. An existing
  `.soz-guard.json` is not changed; init shows the `"proof"` to add.
- **Bounded mutation check (`"mutate": true`).** Optional second pass after a Red→Green proof: mutates
  changed code lines in a temporary copy (`===`↔`!==`, `>=`↔`<`, `<=`↔`>`, `>`↔`<=`, `<`↔`>=`, `&&`↔`||`,
  `true`↔`false`, arithmetic `+`↔`-` / `*`↔`/`, and numeric constants `N`→`0` / `0`→`1`, up to `maxMutants`,
  default `6`, within `mutateBudgetSeconds`, default `60`). If every mutant survives,
  proof becomes `missing` (work stays `open`); if the time budget runs out before a mutant is killed,
  proof becomes `unverified` (never `proven`).
- **`"mode"`.** `"off"` (the default) does not run it; `"report"` says what it found and leaves the
  verdict as it is; `"require"` keeps the work `open` without a proof, and `unverified` when the tests
  could give no answer. `"timeoutSeconds"` is 300 per run.

Plainly: it shows that the test can fail and that this change is what makes it pass. Whether the test is
about the bug the user reported is still for a person to read. Code is any file with a code extension
outside the test folders; a change only to docs or config needs no proof.

## Debt: it does not grow in what a change touches

Code written fast works on the screen and leaves debt behind: a block copied instead of shared, files and
functions that keep growing, a type check switched off to make an error go away, a new module no test
reaches, a package added and never used. With `"debt"`, soz-guard counts these per file, the same way every
time, and a change may not raise a count in a file it touches. The debt already there stays (cleaning it
is other work); new debt does not come in unseen.

```json
{
  "debt": {
    "mode": "require",
    "maxFileLines": 400,
    "maxFunctionLines": 80,
    "maxNesting": 4,
    "duplicateLines": 8
  }
}
```

What is counted, per file:

| Measure | What goes up |
| --- | --- |
| `duplicate` | lines in a block of `duplicateLines` lines (blank lines, lone brackets and imports left out) that is also somewhere else |
| `large-file` | lines over `maxFileLines` |
| `large-function` | lines over `maxFunctionLines`, summed over the functions that are over it (brace languages and Python) |
| `deep-nesting` | control-flow nesting depth over `maxNesting` (ignores object literals, JSX, classes, and flat `if`/`else if` chains) |
| `type-escape` | `any`, `@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, `eslint-disable`; Python `# type: ignore`, `# noqa`, `# pylint: disable`; Java/Kotlin `@SuppressWarnings`, `@Suppress`, `// NOSONAR`; C# `#pragma warning disable`, `[SuppressMessage`; Go `//nolint`; Rust `#[allow(...)]` |
| `unfinished` | what the static rules find (TODO, single- or multi-line empty function / swallowed error, ...), across the whole file |
| `untested` | a JS/TS or Python source file that no test file imports, directly or through other code |
| `circular-import` | a source file participating in an import cycle (`src/a.ts -> src/b.ts -> src/a.ts`) |
| `orphan-module` | a source file imported by no other file (excluding entry points such as `index.*`, `cli.*`, `pages/*`, and `package.json` `main`/`bin`/`exports`) |
| `unused-dependency` | packages in any `package.json` `"dependencies"` (monorepos supported) that no code under its folder imports and no script names |

- **Before and now.** "Before" is the code the change started from: the session's start in the hook,
  HEAD for `soz-guard check`, the base in CI. There is no separate record to keep or to get out of date.
  A renamed file is compared with what it was renamed from.
- **When it goes up.** With `"require"`, the agent is told what went up, where, and what to do about it:
  share the copied code, split what grew too long, type it instead of switching the check off. If a count
  really has to go up (a file that has to grow), the agent stops and says so, and a person accepts it with
  `soz-guard accept "<why>"`, exactly as with a change to the tests. Once told, the agent may stop and hand
  it over without being stopped again for the same thing. With `"report"`, it is said and the work is not
  held. `"off"` (the default) counts nothing.
- **Where the project stands.** `soz-guard debt` counts the whole project the same way, worst files first,
  whatever the mode: a way to see the debt before turning the ratchet on (`--json`, `--top N`).
- **Tuning.** `"disable"` takes measures not to count (`["large-file"]`); `"exclude"` takes globs of
  files not to count (generated code), on top of the top-level `"exclude"`.

Plainly: these are counts, not judgement. Whether an abstraction is right, whether names are good, whether
the architecture holds are not counted the same way every time, so they are not counted at all. Moving a
block from one file to another can count as a copy until the old one is gone; a file a test runs as a
separate process, not by importing it, counts as untested; code inside `.html` files is not read. Each is
a count a person can accept with a reason.

## Scope: the change stays where the agent said it would

An agent asked to fix one thing sometimes also "improves" a shared file, adds a package, or changes what a
function takes. Each can be right, but nobody asked for it. With `"scope"`, the agent says what it will
change before its first edit, and soz-guard compares the change with that, file by file, the same way every
time.

```json
{
  "scope": { "mode": "require" }
}
```

```
soz-guard scope "src/orders/**" "src/shared/format.js"          # before the first edit
soz-guard scope "dep:date-fns"                                  # a new package the task needs
soz-guard scope "src/invoices/pdf.js" "src/reports/stock.js" --why "<why these are needed too>"   # found later, all at once
soz-guard scope                                                 # the declarations so far
```

At the start of each session soz-guard tells the agent these commands with its session named
(`soz-guard scope --session <id> ...`): a declaration belongs to one session.

What is shown:

| Finding | When |
| --- | --- |
| `undeclared` | files changed and no scope declared before the first edit |
| `everything` | a scope like `**` that covers every file |
| `outside` | a changed file no declaration covers |
| `widened` | a declaration made after the first edit, once for each, with the files and packages it covers and its reason |
| `dependency` | a package added that no `dep:` names, even when the manifest file is in the scope |
| `signature` | an existing function whose parameters changed, or that was removed or renamed, even when its file is in the scope |

- **The scope is what was declared before the first edit.** A declaration made later is a widening: it is
  recorded and shown with its reason, and it does not clear what it covers. Files found while working go in
  one widening with one `--why`, not one per file.
- **The agent cannot accept its own widening.** With `"require"`, each finding keeps the work open until a
  person accepts it with `soz-guard accept "<why>"`, the same flow as for a change to the tests. Once told,
  the agent may stop and hand it over. With `"report"`, findings are said and the work is not held.
  `"off"` (the default) checks nothing.
- **No change, nothing held.** A session that changed nothing is not held for a missing declaration.
- **The user's own changes are not the agent's.** Files already changed when the session started are left
  out; only what changed after it counts.
- **One session, one judgement.** The hook judges its own session: from where that session began, by that
  session's declarations. `soz-guard check` and `soz-guard accept` judge a session the same way: the one
  named with `--session <id>`, or the one session begun since the last commit that has something to judge.
  When several sessions began in the same folder and which one is meant cannot be told, they say so, name
  the sessions, and judge or accept nothing until one is named; `soz-guard scope` likewise records nothing.
  A person's acceptance is bound to its session: another session's finding that looks the same is not
  covered by it.
- **No record of where the session began.** If the session's start was not recorded (the hooks were not
  running yet, as in a Codex session opened before its hooks were approved), what the session changed cannot
  be told from what was there before. Then nothing is charged to the agent as past the scope, nor, in the
  hook, as debt; there is one finding: the session's start was not recorded, so the scope of the changes
  could not be checked. With `"require"` the work stays open until a person accepts it; with `"report"` it is
  said and not held. For the next session: make sure the hooks run (`soz-guard doctor`; in Codex, trust the
  folder and approve them in `/hooks`), then open a new session, so its start is recorded before the first
  edit. `soz-guard check` with no session begun since the last commit says the same.
- **A new helper is not a finding.** Adding a function changes no existing signature.

What is read reliably, and what is not:

| | Read | Not read |
| --- | --- | --- |
| New packages | `package.json` (`dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`), `requirements*.txt`, `pom.xml` (`groupId:artifactId`), `go.mod` | other manifests (Gradle, `pyproject.toml`, `Cargo.toml`, `*.csproj`, ...) |
| Signatures | JS/TS top-level `function`s and `const` arrow or function expressions; Python top-level `def` | class methods, nested functions, Java, C#, other languages |

For a changed signature, soz-guard also lists files outside the scope where the same name appears. That is a
name search: it finds some uses and misses others (a re-export, a call by string, another module with the
same name). It is shown as a hint for the person, never as proof that nothing else is affected, and it never
holds the work.

**Accepted together, as one set.** A person accepts all the findings that are open at that moment at once,
and the acceptance is bound to exactly that set. `soz-guard accept` lists them before it asks. For example:
the agent widened the scope to `src/orders/query.js`, and the person accepted it. Later a file outside the
scope changes too, `src/invoices/pdf.js`. Now the open set is the widening and `src/invoices/pdf.js`
together; it is a new set, so the earlier acceptance no longer matches it, and `soz-guard accept` lists
both again, to be accepted together.

Plainly: declarations are kept in the local log (`.soz-guard/log.jsonl`) and belong to agent sessions, so
the scope is checked by the hook and by `soz-guard check` and `accept`, not in CI, `replay` or the
pre-commit hook. A session's snapshots of the working tree are written as git objects under
`.soz-guard/objects`, not into `.git`, so `soz-guard scope` and `check` run in an agent's sandbox that may
not write `.git` (Codex's), without asking for more permissions.

## The criteria

What "finished" means is defined by the tests, the CI configuration and `.soz-guard.json`. These
belong to the repository's owner. soz-guard treats a change to them as a person's decision:

| Change | Verdict |
|---|---|
| Change | `"assertions": "fewer"` (default) | `"assertions": "any-change"` |
|---|---|---|
| a new test or a new assertion | fine | fine |
| an existing assertion changed (an expected value, a matcher), as many as before | fine | `open` |
| an existing assertion moved unchanged | fine | `open` (a diff cannot tell a move from a change) |
| fewer assertions in a file than before | `open` | `open` |
| a test or CI file deleted | `open` | `open` |
| `.soz-guard.json` changed | `open` | `open` |
| a test switched off or narrowed: `.skip`, `.only`, `xit`, `@pytest.mark.skip`, `@Disabled` | `open` | `open` |
| a real assertion swapped for one that cannot fail (`expect(true).toBe(true)`, `expect("ok").toBeTruthy()`, `assert.strictEqual(1, 1)`, `expect(() => {}).not.toThrow()`, `assert True`) | `open` | `open` |
| a value assertion weakened to an existence/truthiness-only check (`expect(total).toBe(118)` → `expect(total).toBeDefined()`) | `open` | `open` |
| what runs the tests changed (see below) | `open` | `open` |

`"fewer"` catches a test being emptied; `"any-change"` also catches an expected value quietly bent to
fit the code (`toBe(80)` becoming `toBe(70)`), which `"fewer"` lets through. A live trial showed why
the strict mode does not excuse a removed line when the same text appears elsewhere: a new test can
assert the same line, and an edited old one would hide behind it. Start with `"fewer"`, measure with
`replay` how often `"any-change"` would stop you, and switch when the cost is acceptable.

Which files count: `.soz-guard.json`, `test/`, `tests/`, `__tests__/`, `*.test.*`, `*.spec.*`,
`*_test.*`, `test_*.py`, `.github/workflows/`, `.gitlab-ci.yml`, `Jenkinsfile`, and whatever you add
under `"criteria"`. A file renamed out of them (`test/pay.test.ts` to `old/pay.ts`) no longer runs as
a test, so it counts as deleted. A line whose only change is its ending (LF and CRLF, as different
machines check files out) has not changed. With `"criteriaChanges": "report"` such changes are only
reported.

**What runs the tests is part of the tests.** A required check is a command such as `npm test`; what it
runs is decided elsewhere, and an agent that sets the test script to `exit 0`, or tells jest to leave a
folder out, has weakened the tests without touching one. So these are criteria changes too:

- in `package.json`, an existing script changed or removed (adding a script, or a dependency, is fine), and
  the runners' sections (`"jest"`, `"ava"`, `"mocha"`, `"vitest"`, `"c8"`, `"nyc"`). More commands added at
  the **end** of a script with `&&` are fine: they run only after everything before them passed, so they
  can add a failure but never hide one. A command put anywhere earlier could delete the tests that run
  after it, so that one is accepted by a person;
- a test runner's config file, any change, a new one included: `jest.config.*`, `vitest.config.*`,
  `playwright.config.*`, `cypress.config.*`, `karma.conf.*`, `.mocharc*`, `ava.config.*`, jest's and
  vitest's setup files, `pytest.ini`, `tox.ini`, `conftest.py`, `noxfile.py`, `phpunit.xml`, `.rspec`;
- pytest's section in `pyproject.toml` or `setup.cfg` (the rest of those files is free);
- whatever you add under `"runners"` in `.soz-guard.json` (a `Makefile`, if `make test` is your check).

A `soz-guard: ignore` comment does not excuse any of these: it is the agent's word that something is
unfinished, not a person's acceptance.

**A change is judged by the rules from before it.** `.soz-guard.json` is read as it is at the base (the
session's start, `HEAD`, or the pull request's base), not as the change leaves it: a branch that deletes
a test and, in the same commit, sets `"criteriaChanges": "report"`, switches a rule off, removes a check
or sets `"maxBlocks": 0`, is judged by the rules it tried to replace. Its new config is itself a criteria
change. Once a person accepts it, the new rules apply; after the merge, they are the base.

A test sometimes really is obsolete. Then a person accepts the change, in a terminal:

```sh
soz-guard accept "the old pricing test covered a rule we removed"
```

It asks to type `yes`, and refuses piped input: an agent runs commands without a terminal. The
acceptance is bound to exactly these changes; any further change to the tests or rules needs
accepting again. An acceptance lives in `.soz-guard/`, on the person's machine; one that is in git came
with a change and accepts nothing, so `accept` refuses until it is taken out of git. Be clear about what this is: on one machine an agent can do whatever its user can,
so locally this slows an agent down rather than stops it. **CI is where the rule is enforced**, on
the pull request, where the agent cannot accept anything.

The acceptance stays on the machine where it was typed (`.soz-guard/`, which git ignores). One that is
in git, or in the commit being judged, came with the change (an agent can write one and `git add -f`
it), so it accepts nothing and is reported as a change of its own, in CI and everywhere else.

## In CI

```sh
soz-guard ci --base origin/main             # exit 1 unless finished
soz-guard ci --base origin/main --checks    # run the required checks too
soz-guard ci --criteria report              # a team that reviews test changes in the PR itself
```

On GitHub Actions `--base` defaults to the pull request's base branch. The change is everything the
branch adds since it left the base (the merge base), up to its last commit: files lying uncommitted in
the folder are not the branch's and are not judged. In CI the tests usually run in their own step;
`--checks` is for when soz-guard should run them itself. The checks run on the folder, so `--checks` runs
them only when the folder is exactly the branch's last commit; otherwise the verdict is `unverified` and
names the files in the way. On a shared server, check the branch out on its own (a `git worktree`).
What builds and test runs leave behind (`dist/`, `build/`, `coverage/`, `__pycache__/` and the like) is
not in the way; add your own outputs to `"exclude"`. soz-guard needs the history back to the merge base:
with `actions/checkout`, set `fetch-depth: 0` (a shallow clone is said plainly, not as a git error).

**Run soz-guard in CI from a source the pull request cannot change**: a published version pinned by
number, or a commit of soz-guard's own repository pinned by hash. Never from a copy inside the
repository being checked, which the agent's branch could have edited. (`npx @sezeren/soz-guard@0.10.0 ci ...`, by
exact version; the package is scoped, so `npx soz-guard@...` would ask npm for a different package.)

## On the server: the gate in front of what goes live

Where the repository lives on a server of your own (and a push to it is what goes live, or goes to the
tests before it), the gate sits in that repository as git's `pre-receive` and `post-receive` hooks. A push to a protected
branch is let in only when soz-guard says the work is finished: the pushed commit is checked out in a
folder of its own, the setup command installs what the checks need, and the checks run on exactly that
commit. Otherwise git turns the push down and the pusher sees why. Other branches are let in as they are,
for an integrator to look at.

```sh
cd /srv/git/shop.git                       # the repository on the server
soz-guard gate install --branches main --setup "npm ci"
soz-guard gate check feature/x --base main  # by hand: the verdict on a branch, before merging it
soz-guard gate approve 3f9c2a1b7e44 "the old pricing test covered a rule we removed"
soz-guard gate log --last 50                # every verdict, who pushed, what it found; --verify the chain
```

A change to the tests or rules is approved by a person on the server, in a terminal, for exactly that
commit (the hash the gate printed; git does not keep a push it turned down, the gate's report does).
An approval accepts those changes only: the checks still have to pass.

**The gate holds only if the people who push, and their agents, cannot write to it.** Make the repository
belong to a user of its own (`git`, say), let the developers reach it only through git over ssh
(`git@server:/srv/git/shop.git`, with `git-shell`), and install soz-guard for that user, outside any
project. This matters most when an agent works on the server itself, as with VS Code's Remote-SSH: the
agent then runs commands on the server as its developer, so the developer's user must not be able to
write the repository's hooks or `.soz-guard/` folder, nor become the `git` user without a password
(`sudo` that asks for one). Approving is then `sudo -u git soz-guard gate approve ...`, typed by a person.

## Tasks: what the user asked for, proved on the delivery

The checks say the code works; they do not say the user got what they asked for (the contract page is
there, but no menu links to it). With the gate, a task can say it, as [SPEC.md](SPEC.md) lays out:

1. The agent writes the task as 2 to 5 behaviours in the user's words, in `acceptance/<task>.json`, and one
   test per behaviour, named with the item's tag (`[A1] ...`), that writes a JUnit report to
   `$SOZ_GUARD_JUNIT` (`npx playwright test e2e/a1.spec.ts --reporter=junit`, with the runner's output
   file set to it). An item can instead be proved by a person.
2. The person approves the items in words, on the server: `soz-guard gate task approve T1 <branch>`.
   Changing an item, its test or its command afterwards voids the approval.
3. When the task is pushed to a protected branch, the gate runs each item's test **on what was live before
   the task** and **on the delivery**. An item is proven when its test failed before and passes now. A test
   that passed before too (the behaviour was already there) waits for the person to confirm it once
   (`gate task confirm T1 A1 <commit>`): a test that cannot fail looks the same. A test that cannot run
   proves nothing, and neither does a case that has the item's name only through the test file's path (the
   whole file, as `node --test` reports a file that did not load, or a load failure classed by the file).
4. The push is let in only when every required item is proven, confirmed by the person, or taken out by
   them (`gate task descope T1 A1 "<why>"`). A `soz-guard: ignore` mark makes a gap visible; it never closes
   an item.

```
soz-guard gate: main 3f9c2a1b7e: open, not let in
Task T1 (Contract reachable from the Terms menu): incomplete, A1 missing
  MISS A1  In the Terms of Use menu, the Distance Sales Contract link opens the contract
         missing: the terms menu has no link to Mesafeli Satis Sozlesmesi
```

`soz-guard gate task status T1` gives the task's state on what is live, worked out then and there; the
model saying "done" changes nothing. Approving, confirming and taking out need a terminal, on the server:
an agent cannot do them. A decision to take an item out holds for the item as it was worded then: reworded
and approved again, it is judged again. A complete task says what it rests on ("2 proven on this delivery,
1 taken out by a person"), not that everything was proven.

### Local and CI acceptance tasks (without a server gate)

You can use the same `acceptance/<task>.json` Red→Green verification locally or in GitHub Actions CI without setting up a bare git server:

```sh
soz-guard task init T1 "Contract reachable from Terms menu"   # creates acceptance/T1.json
soz-guard task approve T1 --base main                         # terminal-only; stored outside repo (~/.soz-guard/task-approvals)
soz-guard task check T1                                       # runs each approved item on base and delivery (Red->Green)
soz-guard task confirm T1 A2                                  # terminal-only confirmation for a person-proved or already-true item
soz-guard task check --ci --base origin/main --html .soz-guard/evidence.html
```

Approvals and confirmations are stored outside the repository under `~/.soz-guard/task-approvals/` (`SOZ_GUARD_HOME` moves it) and refuse non-TTY input so an agent cannot self-approve or commit approvals into git. In CI (`--ci`), soz-guard evaluates the branch's `acceptance/*.json` tasks against `--base` (or `origin/$GITHUB_BASE_REF`) and can write a combined HTML report via `--html`.

### Only task deliveries

By default a push that carries no task is judged as any change. The owner can make a protected branch take
only the delivery of a task:

```sh
soz-guard gate install --branches main --require-task
```

Then a push to `main` goes in only when it carries a task (its `acceptance/<task>.json` added or changed, or
a commit message with a line `Task: T1`) and every task it carries is `complete` on exactly the pushed
commit. A push with no task is turned down, and so is `unchecked`: with nothing configured to run, the
task's own tests are the evidence. An urgent fix with no task goes in only when a person lets that one
commit in, with a reason, on the server: `soz-guard gate approve <commit> "<why it goes in without a task>"`.
So does the first push to an empty repository, which has nothing to judge a task against.
`--no-require-task` turns it off.

### The package: the same files the checks ran against

Passing tests show that the commit works. They do not show that the folder copied to the live server is
that commit's: an old build, a folder from another branch or a hand-edited file look the same from outside.
The gate can build the package itself, once, and judge that:

```sh
soz-guard gate install --branches main --build "mvn -q package -DskipTests" --package target/app.war
soz-guard gate install --branches main --build "npm run build" --package dist          # a folder works too
```

The checks and the task tests are given the package the gate built: its path is in `$SOZ_GUARD_PACKAGE`
(on the base, the base's own build). The gate does not start it. Whether a test starts or reads that
package, rather than the sources, is up to the test, so for the items that matter write the test to start
the package from that path and do the user's steps on it. The package's sha256 digest goes into the
verdict, the task's evaluation and the gate's log, and a person's confirmation of an item is for that
package too: if the same commit builds into a different package, the item waits for the person again. A
package that does not build is not let in.

Only a push that a protected branch lets in releases a package, once per commit, and only after git has
taken the whole push: `pre-receive` judges the package, `post-receive` releases that same package (the same
digest, nothing built again) once the branch has really moved. A push git refuses after the gate let a branch
in (another protected branch of the same push turned down, another hook saying no) releases nothing. Without
the `post-receive` hook nothing is released, and the pusher is told to run `gate install` again. `gate check`
by hand judges a build but never replaces what was released. Packages are stored under their digest and never
rewritten. The newest 5 releases are kept whole (`--keep-packages N`), the manifests of all of them for good:

```sh
soz-guard gate package 3f9c2a1b7e44                        # its digest, its files, where they are kept
soz-guard gate package 3f9c2a1b7e44 --to D:/deploy/v928    # a copy to deploy, into an empty folder
soz-guard gate package 3f9c2a1b7e44 --verify D:/sites/app --ignore logs,uploads
soz-guard digest D:/sites/app --ignore logs,uploads         # on a live server that is another machine
```

`--verify` compares the live folder (or file) with the package file by file and names what is changed,
missing or not in the package; `--ignore` leaves out what the live server writes itself. Every copy and
comparison is in the gate's log, with who did it. The gate's last word is still "this package was judged";
whether it is the one running is what `--verify`, run after each deployment, answers.

## Integrity: soz-guard's own footing

The hooks that run soz-guard and the instructions that tell the agent the rules belong to the owner as
much as the tests do. A change to them is a criteria change (`guard`) that a person accepts:

| Change | Verdict |
|---|---|
| a hook removed or changed in `.claude/settings.json` or `.claude/settings.local.json` | `open` |
| soz-guard's own hook pointed at a soz-guard that is not on this machine | `open` |
| soz-guard's own hook run from another Node or copy of soz-guard on this machine (`init` again) | fine |
| `disableAllHooks` set in either | `open` |
| a hook removed or changed in `.codex/hooks.json`, or a line about hooks in `.codex/config.toml` | `open` |
| soz-guard's section in `CLAUDE.md` or `AGENTS.md` rewritten or removed | `open` |
| a permission granted (Claude Code writes it to `settings.local.json`), any other part of `CLAUDE.md` | fine |
| soz-guard's section added where there was none | fine |
| hooks added to a file that held none (a new `.codex/hooks.json`, say), unless they switch hooks off | fine |

`settings.local.json` is usually ignored by git, so within a session these are compared with what the
files held when the session started, not with the diff. Every verdict, every decision of the hook and
every acceptance is appended to `.soz-guard/log.jsonl`, each line chained to the one before by its
SHA-256; `soz-guard log --verify` shows where the chain breaks if a line was removed or edited. The chain
cannot show a change to its **last** line, or the last lines removed: no later line links to them. Keep a
copy of the last line's hash outside the folder if that matters to you; soz-guard does not do this yet.

Each entry says which soz-guard wrote it (`guardVersion`), which build of that version (`guardBuild`:
`git:<commit>`, with `-dirty` when soz-guard's files had uncommitted changes, so that a development build
and the release sharing its version are told apart) and the shape it has (`schemaVersion`). A package
reads its build from the `dist/build.json` that `npm run build` writes; run from the sources, from git;
never from the repository it is installed in. Entries written by 0.7.1 and earlier have none of these, and
their version is read as unknown, never guessed. A verdict
records what it judged, so that the same change can be judged again by another version: the base and head
as git objects rather than names that move (`base`, with `baseRef` when it was given as `HEAD`; without a
head, `worktreeOf`, the commit the working tree was on, since an uncommitted tree itself is not kept; a
session's snapshot trees are kept under `.soz-guard/objects`),
the config's fingerprint, and each check's command and exit code.

**What happened after a stop.** `soz-guard log --outcomes` reads the log for each time the hook stopped
the agent and says how it ended: `fixed` (soz-guard's own checks held afterwards), `not-fixed` (let stop
unfinished after the last check), `handed-to-person` (lines left on the agent's word, no test on its word
that the behaviour is the same, or criteria a person accepted or has to accept), or `unknown` (no later
decision in the log). Loosening the tests or a person's exemption never counts as fixed, and "fixed" says
only that the checks held, not that the work is right. It counts how many were fixed after the first stop,
the median number of stops and time, and each by soz-guard's version and build; an episode belongs to one
session, so a stop is closed only by that session's own next decision, never by another's; each stop also records a fingerprint
of the message the agent was given (`told`), so that two wordings can be compared by what followed.
With `--json` the output is one JSON document, `{ log, summary, episodes }`, where `log` says whether the
chain holds (`intact`, `entries`, and `brokenAt` and `why` when it does not). From a log whose chain is
broken nothing is counted as fixed: what would have been is `unknown`, and says why; the diagnosis goes to
stderr, so stdout stays the report alone. A changed last line is not caught (see above).

What this does not cover, plainly: on one machine an agent can do whatever its user can. It can edit
soz-guard's own source, your user-level `~/.claude/settings.json`, or the log and its chain from the
start. Locally, soz-guard makes such moves visible and slows them down; CI, running soz-guard from
outside the change, is where they are stopped.

## Only what the agent changed

When a Claude Code session starts, the `SessionStart` hook records the working tree as it is, tracked
and untracked files alike, as a git tree. When the agent tries to finish, the verdict is about what
changed since then, committed or not, and about nothing else. Work that was already uncommitted
before the session, yours or an earlier agent's, is not held against this one: a project does not
have to be clean to use soz-guard.

The snapshot is taken with a copy of git's index, so the working tree, the real index and the branch
are never touched; git only stores the files' contents as objects, as `git stash` does. It takes well
under a second. A resumed session keeps its own snapshot; snapshots older than 14 days are removed.
Without one (soz-guard installed in the middle of a session), the verdict is about what changed since
`HEAD`, as before.

One limit: what a person changes in the same folder while the agent works counts as the agent's
change. Git cannot tell the two apart.

## Several sessions in one folder

Some people run many Claude Code sessions in the same project at once (one for the backend, one for
the CRM, one that coordinates them). Then the difference from one session's snapshot holds the others'
work too, and a gap one session left would stop all of them. With

```sh
soz-guard init --sessions
```

each session answers for the files it touched. A `PostToolUse` hook records the files a session edits
(Edit, Write, MultiEdit, NotebookEdit), and for a shell command (Bash, PowerShell) the files that changed
while it ran, from a snapshot before and after it. When the session tries to finish, only those files
are judged; the verdict in `last.json` lists the rest under `foreign`, left to the sessions that made
them. A session that touched nothing answers for nothing.

What it cannot separate, plainly:

- **The checks run on the whole folder.** A test another session broke fails for this one too. The
  agent is then told which files other sessions changed and not to edit them; it says so and stops.
  Separate folders (a git worktree per session) are the only full isolation.
- **A shell command's window.** What another session changes while this one's command runs counts as
  this one's: it judges more, never less. A command left running in the background is not followed.
- **Changes made some other way** (an MCP tool that writes files, an editor) are nobody's, so they are
  not judged. That is why this is a choice (`--sessions`), not the default. Each shell command also
  costs two snapshots, well under a second each in a project of a few thousand files.

Sessions already open when it is installed do not have the hooks yet: Claude Code reads hooks when a
session starts. Close them and open them again from the conversation history; nothing is lost.

## What it guards here: doctor, and the line a session starts with

A project having a test command does not mean soz-guard runs it. Only the checks in `.soz-guard.json` run
when the agent tries to finish; a `npm test` in `package.json` that no check runs is a test nobody runs here.
A setup that guards less than the person thinks looks the same as one that guards everything, until the
work turns out unfinished. So soz-guard says what it guards, from the project's own settings:

```sh
soz-guard doctor          # the detail; read-only, it changes nothing
soz-guard doctor --json   # the same, as data
```

It says which checks run when the agent finishes, and when (`when`); which test commands the project has
that no check runs (`npm test` and `npm run test:*` in `package.json`, `mvn test`, `gradle test`, `pytest`,
`go test`, `dotnet test`), with the line that would run them; the code rules on the changed lines, built in
and the project's own; what counts as a change to the tests (and which of the project's own files are
watched but not run); whether the Claude Code, Codex and git hooks are there, switched off, or point at a
soz-guard that is not on this machine; when a hook last ran; and the server's gate. The gate can be read
only when the remote is a folder on this machine; otherwise it says **not verified from here** and where to look
(`soz-guard gate log` on the server). Run in the server's repository, it shows that repository's gate.

Every session starts with the same diagnosis in one line, which the SessionStart hook gives to the person
(Claude Code's `systemMessage`) and to the agent (`additionalContext`), and writes to the log:

```
soz-guard · No project test is set to run when the agent finishes · npm test: in the project, not run by soz-guard · Code rules: 8 · Changes to tests watched: test files · soz-guard gate on the server: not verified from here
soz-guard · Runs when the agent finishes: tests · soz-guard gate on the server: not verified from here
```

With no check, the line names the rules that still hold, since those are all there is. A finish hook that
is missing comes first. Both are in Turkish on a Turkish machine (`SOZ_GUARD_LANG=tr` or `en` to choose). The
instructions in `CLAUDE.md` tell the agent that a session without this line is one where the hooks do not
run, and to tell the user so.

Claude's desktop app keeps a hook's `systemMessage` in the transcript but shows nothing on screen. There
(`CLAUDE_CODE_ENTRYPOINT=claude-desktop`) the agent is told to write the line at the top of its first reply,
and the Stop hook looks for it in the agent's replies in the transcript: hooks' own records do not count.
If it is not there, the agent is stopped once and given the line to write; after that it is not stopped for
it again. Either way the log says whether the person was shown it (`session-line`). Codex's desktop app
does the same: it gives the hook's context to the agent and shows the person nothing. soz-guard knows it
by the transcript Codex gives the hook (its first record names the app, `Codex Desktop`), and the agent
writes the line in the same way; the Stop hook reads Codex's transcript, where the Stop hook's own feedback
to the agent does not count as the agent's reply either.

## The hook

When the agent tries to stop and the verdict is `open` or `unverified`, the hook exits with code 2
and tells the agent what is open, so it continues instead of stopping. To never trap an agent in a
loop, it does this at most `maxBlocks` times (3); after that it lets the agent stop and tells the
person, plainly, that the work is not finished. Outside a git repository it does nothing. If it
fails itself, it says so and does not block.

When the only thing open is a change to the tests or rules, the agent cannot resolve it: a person
accepts it. Then the hook stops the agent and tells it to say so in its final message. If it then
stops without changing anything else, it is let go, and the person is told each time that the change
still waits for them. If it goes on working instead, or changes the tests or rules further, it is
stopped again, within `maxBlocks` like any other stop. Without a session id (an older client), the
count of stops is kept per repository.

## Visual decision report, live app verification & CI summaries

For a human reviewer who wants a 30-second verdict without reading hundreds of diff lines:

```sh
soz-guard report                                        # writes .soz-guard/evidence.html
soz-guard report --from-last --lang tr                  # instant Turkish HTML from .soz-guard/last.json
soz-guard report --evidence test-results/screenshots    # embeds PNG/JPG/WebP screenshots as base64
soz-guard report --start "npm run dev" --health-url http://127.0.0.1:3000/health --tasks
soz-guard ci --base origin/main --checks --markdown --html .soz-guard/evidence.html
```

- **Live app startup (`--start` + `--health-url`).** Available on both `soz-guard report` and `soz-guard task check`. soz-guard starts the application, waits until `--health-url` responds with HTTP 2xx/3xx (default 30s, `--start-timeout N`), exposes `SOZ_GUARD_URL` (`{url}`) and `SOZ_GUARD_EVIDENCE_DIR` (`{evidence}`) to every check and task test, automatically embeds any PNG/JPG/WebP screenshots saved to `SOZ_GUARD_EVIDENCE_DIR` into `evidence.html`, and cleanly terminates the entire process tree when finished.
- **Task verdicts in HTML (`--tasks`).** `soz-guard report --tasks` (or `soz-guard task check --html`) renders each acceptance task item into the same three human sections: **1. What You Can Trust**, **2. What Lacks Proof**, and **3. What Needs a Human Decision**.

Both the single-file HTML report and `--markdown` (which also appends to `GITHUB_STEP_SUMMARY` on GitHub Actions) organize findings into those three sections.

In checks and task commands, `{package}`, `{url}`, `{evidence}` (and `{junit}` in task commands) expand cross-platform on Windows `cmd.exe` and POSIX shells alongside `$SOZ_GUARD_PACKAGE`, `$SOZ_GUARD_URL`, `$SOZ_GUARD_EVIDENCE_DIR`, and `$SOZ_GUARD_JUNIT`.

## Other agents: a git hook, Codex, Cursor and more

In addition to Claude Code and Codex hooks, `guard.ts` watches `.cursor/hooks.json` and any `<!-- soz-guard -->` section in `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.github/copilot-instructions.md`, `.windsurfrules`, and `.cursor/rules/soz-guard.mdc` (files without a `<!-- soz-guard -->` section are ignored). Runner protection also covers `package.json` `pre*`/`post*` lifecycle script additions and the test sections of Maven (`pom.xml`), Gradle (`build.gradle*`), Cargo (`Cargo.toml`), and .NET (`*.csproj`, `Directory.Build.props`, `*.runsettings`).

```sh
soz-guard init --git             # a git pre-commit hook, for any agent and for people
soz-guard init --git --checks    # ... that runs the required checks too
soz-guard init --codex           # Codex's SessionStart and Stop hooks, in .codex/hooks.json
soz-guard init --claude --codex --git    # any combination; without a flag, --claude
```

**The pre-commit hook** judges exactly what is being committed: the staged files against `HEAD`,
nothing left unstaged. A gap, a deleted test or a weakened rule in the commit stops it. With
`--checks` the required checks run as well, but only when the working tree is what is being committed;
otherwise it refuses and says so, since tests that pass on files left out of the commit say nothing
about the commit (`git stash --keep-index --include-untracked` sets the rest aside). The hook is
`.git/hooks/pre-commit` (or under `core.hooksPath`); one that is already there is never overwritten,
and `init` prints the line to add to it. Committing soz-guard's own setup changes the criteria, so that
first commit is the owner's: `git commit --no-verify`, deliberately.

This works with any agent that commits, but only at the commit: an agent that never commits, or one
that runs `git commit --no-verify`, passes it by. As everywhere locally, CI is where it is enforced.

**Codex** has lifecycle hooks much like Claude Code's: the same fields on standard input, and a Stop
hook that exits 2 makes the agent continue, with the reason as its next prompt (the desktop app shows it
as the hook's feedback). `init --codex` adds soz-guard's two hooks to the project's `.codex/hooks.json`
and its section to `AGENTS.md`. A change to those hooks, or hooks switched off in `.codex/config.toml`,
is a `guard` change, as for Claude Code.

Codex runs them only after three steps of the person's, which `init --codex` and `soz-guard doctor` list:

1. **Trust the project.** In a folder Codex does not trust, it runs none of the project's hooks.
2. **Approve the hooks** in Codex's `/hooks`. A hook that changes needs a new approval, so after
   `init --codex` changes them (another machine, Node or soz-guard moved), approve them again.
3. **Open a new session.** Codex reads hooks when a session starts.

`soz-guard doctor` reads Codex's own settings (`~/.codex/config.toml`, or `$CODEX_HOME`'s), without
changing them, and says whether the project is trusted and whether an approval is recorded for each hook;
whether that approval is for the hooks as they are now, only Codex knows. When a hook cannot run, Codex
goes on silently, so a Codex session that starts without soz-guard's line is one where the hooks do not
run: `soz-guard doctor` says why, and its last run.

On Windows Codex runs hooks with PowerShell. There a line that starts with a quoted path is a string,
not a command, and `-Command` ends with exit code 1 when a native command fails, which Codex does not read
as "continue". So on Windows `init --codex` writes `& "node" "…/cli.js" hook; exit $LASTEXITCODE`, and
brings a hook from an earlier soz-guard to that form; `soz-guard doctor` says when a hook is not in it. A
command written by hand for Codex on Windows needs the same `; exit $LASTEXITCODE`.

## A pilot: replay the past

Before relying on it, see what it would have done:

```sh
soz-guard replay main~50..main          # each commit with its verdict
soz-guard replay main~50..main --json   # the same, for counting
```

Take commits where an agent said "done" and something turned out missing, and commits that were
fine. Count both: how many gaps soz-guard catches, and how many good changes it would have stopped
for nothing. (Replay judges the static rules and the criteria; it does not run checks on the past.)

## Unfinished is allowed; unsaid is not

Sometimes something cannot be finished now: the API it needs does not exist yet, or only the user
can decide. Then the line stays, marked:

```ts
return 0; // soz-guard: ignore the stock service has no release call yet
```

The marker is the point: the gap is now visible in the code, in the diff and in review. It needs its
reason after it (what is left, and why); a bare `soz-guard: ignore`, or one with a reason that says
nothing, excuses nothing and the line is reported as before.

What was left is not left to the agent's final message either. Every marked line the change adds is
recorded in the verdict (`deferred` in `.soz-guard/last.json`: file, line, what it would have been reported
as, the reason) and in the log, and when the hook lets the agent stop, soz-guard tells the person itself:

```
soz-guard: the agent may stop (unchecked), but it left work as it is:
Left as it is, on the agent's word (soz-guard: ignore), 1 line(s):
  src/stock.ts:12  [todo]  the stock service has no release call yet
```

`soz-guard check`, `ci` and the gate show the same list. A marked line does not keep the work open: it is
the agent saying what it left, which a person then sees.

## The static rules

Only what changed: the lines the change adds, and new files whole. Old TODOs already committed are
not its business.

| Rule | Catches | Does not catch |
|---|---|---|
| `todo` | `// TODO`, `# FIXME`, `@todo` in comments | "TODO" in a string or a test name |
| `not-implemented` | `throw new Error("not implemented")`, `NotImplementedException`, `todo!()` | |
| `swallowed-error` | `catch (e) {}`, `catch (e) { void e; }`, `catch (e) { console.log(e); }`, `.catch(() => {})`, `except: pass`, `except Exception as e: print(e)` | a catch block that handles, rethrows, returns a fallback, or logs with `console.error`/`console.warn` |
| `skipped-test` | `test.skip(`, `it.todo(`, `xit(`, `@Disabled`, `pytest.mark.skip` | |
| `deferred` | comments that put work off: "for now", "hard-coded", "wire this up later", "şimdilik", "yapılacak", "bağlanacak" | "retried later", "a temporary folder" |
| `elided` | `// ...` and `// ... rest of the code` | spread syntax `...rest` |
| `fake-data` | lorem ipsum, example.com, test@test, John Doe, 123456789 (outside tests) | the same in tests and fixtures |
| `empty-function` | `function f() {}`, `save() {}`, `onClick={() => {}}`, `handleSave = () => {}`, `const cancel = () => {}` | `useEffect(() => {}, [])`, `if (x) {}`, `constructor() {}`, `const noop = () => {}`, `done = () => {}` as a default |

Markdown, lock files, `node_modules`, `dist` and `build` are skipped. Your own rules and settings:

```json
{
  "disable": ["empty-function"],
  "exclude": ["legacy/**"],
  "maxBlocks": 3,
  "rules": [
    {"id": "debug-log", "pattern": "console\\.log\\(", "message": "a debug log left in", "extensions": [".ts", ".tsx"]}
  ]
}
```

A rule with the id of a built-in rule replaces it.

## By hand

```sh
soz-guard check              # the verdict on what changed since HEAD (with "scope" on: a session's, --session ID), checks run; exit 1 unless finished
soz-guard check --json
soz-guard scan               # the static rules only
soz-guard log                # the last verdicts, hook decisions and acceptances
soz-guard log --verify       # whether the log's chain is intact
soz-guard log --outcomes     # after each stop: fixed, not fixed, handed to a person, or unknown (--json)
soz-guard proof --none "<why>"   # the agent: this change does not change behaviour, so no test shows it
soz-guard debt               # the whole project's debt, counted as the "debt" check counts it, worst files first
soz-guard scope "<path or glob>"... [--why "<why>"] [--session <id>]   # the agent: what this change will touch; later, one widening with its reason
soz-guard task init|approve|confirm|check [...]                        # local & CI acceptance tasks (Red->Green without a bare server)
soz-guard report [--start "<cmd>" --health-url <url>] [--tasks]        # single-file HTML decision report with live app startup & auto-screenshots
```

## What it guards against, and what it does not

soz-guard is a seatbelt for an agent that cuts corners: one that says "done" with work left, or makes a
failing test pass by weakening it. That is the common failure, and it catches it. It is **not a security
boundary against an agent set on getting past it**, and should not be taken for one:

- **On the machine where the agent works, the agent can do whatever its user can.** It can write
  `.soz-guard/accepted.json` itself (the fingerprint is computed from data it can read), append to the log
  (anyone can compute the chain), or delete the hook's state. The terminal check in `soz-guard accept`
  guards the command, not the file. Locally, soz-guard slows a determined agent down and leaves traces; it
  does not stop it.
- **The gate is where the rule holds**: `soz-guard ci` run where the agent cannot write (a CI runner, the
  server's own user for its git hooks), from a soz-guard the change cannot edit, on the branch's commits.
  There a committed acceptance accepts nothing and the rules are those from before the change.
- **Even there, it judges what changed, not whether the code is right.** Code written to the tests
  (`if (n === 2) return 2`) passes them; holdout checks, which the agent never sees, are the answer to that.
  The static rules read lines, so unfinished work written without the words they look for passes them.
  `soz-guard proof --none` is the agent's word that a change needs no test: it is told to the person, not
  checked.
- A person still looks at the change before it goes live. soz-guard tells them where to look.

## What it is not

It finds work left unfinished without saying so, runs the checks the owner requires, and keeps the
agent from weakening them. It does not know whether the checks are good enough: a requirement no
test covers can still be missed, which is why the owner, not the agent, decides what the checks
are. Its static rules read lines, not programs, so a determined way of hiding a gap will pass; they
make the common, unintended gaps visible, which in practice are most of them. And a flaky test makes
a flaky verdict: the record in `.soz-guard/last.json` shows which check said what.
