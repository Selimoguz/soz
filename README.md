# soz-guard

[![npm version](https://img.shields.io/npm/v/@sezeren/soz-guard)](https://www.npmjs.com/package/@sezeren/soz-guard)
[![soz-guard CI](https://github.com/Selimoguz/soz/actions/workflows/soz-guard-ci.yml/badge.svg)](https://github.com/Selimoguz/soz/actions/workflows/soz-guard-ci.yml)
[![Node >=18](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)
[![Zero runtime dependencies](https://img.shields.io/badge/dependencies-0-blue)](guard/package.json)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-lightgrey)](guard/LICENSE)

**Work is finished when the checks say so, not when the agent does.**

A **zero-LLM, zero-dependency, 100% deterministic verification harness** for AI coding agents (Claude Code, Codex, Cursor, Windsurf, Copilot, Gemini CLI), git pre-commit hooks, GitHub Actions CI, and bare git server gates.

> Asking a second LLM to review or test the first LLM's code only adds another stochastic layer.  
> **soz-guard** uses zero LLMs: the same diff, rules, and check results always produce the same verdict (`verified`, `unchecked`, `unverified`, or `open`).

---

## Quickstart (30 seconds)

Requires Node.js 18+ and git:

```sh
npm install -g @sezeren/soz-guard
cd path/to/your/project
soz-guard init --preset vibe --github
```

| Preset | What it enables |
|---|---|
| `--preset vibe` | Static rules + goalpost protection + `debt.mode = "require"` + `proof.mode = "report"` |
| `--preset team` | `assertions = "any-change"` + `debt.mode = "require"` + `proof.mode = "require"` (Red→Green) |
| `--preset strict` | Everything in `team` + bounded mutation check (`proof.mutate = true`) + human approval for `proof --none` (`proof.allowNone = "human"`) |
| `--github` | Generates `.github/workflows/soz-guard.yml` (read-only PR gate + Markdown summary in `GITHUB_STEP_SUMMARY` + `evidence.html` artifact) |

![soz-guard deterministic verification demo](guard/docs/demo.svg)

---

## How it works

```mermaid
flowchart LR
  A["Coding agent says 'done'"] --> B["Static rules & anti-bypass\n(TODO, empty/log-only catch, fake data)"]
  B --> C["Goalpost & scope guard\n(deleted/weakened tests, debt ratchet, scope)"]
  C --> D["Required checks & Red→Green proof\n(+ bounded mutation & live --start/--health-url)"]
  D -->|Any gap| E["OPEN — Agent stopped\n(or waits for human `soz-guard accept`)"]
  D -->|All hold| F["VERIFIED\n(single-file evidence.html + CI / server gate)"]
```

---

## What soz-guard catches

| Layer | What it stops |
|---|---|
| **Unfinished work & anti-bypass** | `TODO`/`FIXME`, `NotImplemented`, multiline empty functions/UI handlers, swallowed errors (including `catch (e) { void e; }`, `catch (e) { console.log(e); }`, Python `except: print(e)`), stub comments, elided `// ...` code, fake data (`example.com`, `Lorem ipsum`). |
| **Goalpost protection** | Deleting tests, adding `.skip`/`.only`, removing assertions, swapping assertions for literal tautologies (`assert.strictEqual(1, 1)`, `expect("ok").toBeTruthy()`, `expect(() => {}).not.toThrow()`), downgrading concrete assertions (`toBe(118)` → `toBeDefined()`), or modifying test runner / CI / hook configs (`package.json` scripts & `pre*`/`post*`, `jest`/`vitest`/`playwright` configs, `pom.xml`, `build.gradle`, `Cargo.toml`, `*.csproj`, `.claude/`, `.codex/`, `.cursor/`). |
| **Red→Green + Mutation proof** | Runs the change's tests on the pre-change base (in a temporary checkout) and on the working tree — proving the test actually **failed before and passes now**. Optional bounded mutation check (`proof.mutate: true`) mutates equality, relational (`>`/`<`/`>=`/`<=`), boolean, arithmetic (`+`/`-`/`*`/`/`), and numeric constants to catch hollow tests. |
| **Technical debt ratchet** | Legacy debt stays untouched, but touched files cannot grow worse: `duplicate`, `large-file`, `large-function`, `deep-nesting`, `circular-import`, `orphan-module`, multi-language `type-escape` (JS/TS, Python, Java/Kotlin, C#, Go, Rust), and monorepo `unused-dependency`. |
| **Per-session scope & decision log** | Agents declare paths/packages before their first edit (`soz-guard scope`); undeclared edits, widenings, new packages, and signature changes require human acceptance. `soz-guard log --outcomes` measures whether stops led to real fixes over a hash-chained log. |
| **Live app & acceptance tasks** | `soz-guard report` and `soz-guard task check` can boot your app (`--start "<cmd>" --health-url <url>`), pass `SOZ_GUARD_URL` (`{url}`) & `SOZ_GUARD_EVIDENCE_DIR` (`{evidence}`), auto-embed screenshots into `evidence.html`, and verify `acceptance/<task>.json` items locally or in CI without a bare server. |

---

## Single-file HTML decision report (`soz-guard report`)

Review an AI-generated change in **30 seconds** without reading hundreds of diff lines. Both `soz-guard report` (standalone offline HTML, EN/TR) and `soz-guard ci --markdown` group everything into **1. What You Can Trust**, **2. What Lacks Proof**, and **3. What Needs a Human Decision**:

| Agent caught (`OPEN`) | Proven & verified (`VERIFIED`) |
|---|---|
| ![Agent caught report](guard/docs/evidence-open.png) | ![Verified report](guard/docs/evidence-verified.png) |

```sh
soz-guard report --start "npm run dev" --health-url http://127.0.0.1:3000/health --tasks
```

---

## Honest security model

- **Local hooks (`--claude`, `--codex`, `--git`) are a seatbelt, not a security boundary.** On a developer's machine, an agent runs with the developer's permissions. Local hooks catch accidental corner-cutting and stop the agent up to `maxBlocks` (default 3) times with exact file/line feedback.
- **Enforcement lives in CI and the server gate.** Run `npx @sezeren/soz-guard@0.10.0 ci --checks --markdown --html .soz-guard/evidence.html` in CI (or `soz-guard gate install` on a separate-user git server), where committed acceptances are rejected and rules are always read from the base commit.

---

## Documentation

- **Full reference (English):** [guard/README.md](guard/README.md)
- **Kurulum ve kullanım rehberi (Türkçe):** [guard/KURULUM.md](guard/KURULUM.md)
- **npm package:** [@sezeren/soz-guard](https://www.npmjs.com/package/@sezeren/soz-guard)
- **Releases:** [GitHub Releases](https://github.com/Selimoguz/soz/releases)

---

### Sibling project: `soz` runtime plan language

This repository also contains **soz**, a small deterministic plan language that verifies an agent's runtime tool calls (value provenance, effects, finite bounds, preview & approval) before execution. See [PLAN_LANGUAGE.md](PLAN_LANGUAGE.md) and [SPEC.md](SPEC.md).
