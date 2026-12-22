// local-tasks.ts — Local and CI acceptance task verification (soz-guard task init|approve|confirm|check)
// without needing a bare git server. Approvals live outside the repository (~/.soz-guard/task-approvals/...),
// where a coding agent cannot commit or silently rewrite them.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir, userInfo } from "node:os";
import { guardHome } from "./verdict.ts";
import { loadConfig } from "./scan.ts";
import { ACCEPTANCE_DIR, readTasks, itemsHash, bindingOf, bringTests, evaluateTask, type Task, type TaskRecord, type TaskEvaluation } from "./tasks.ts";
import { type LiveHandle } from "./live.ts";

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

function canonicalRoot(root: string): string {
  let p = resolve(root);
  try { p = (realpathSync.native ?? realpathSync)(p); } catch { /* path may not exist */ }
  p = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? p.toLowerCase() : p;
}

const git = (cwd: string, args: string[], env?: Record<string, string | undefined>) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
                               env: env ? { ...process.env, ...env } : undefined }).trim();

export function localTaskPath(root: string, taskId: string): string {
  const canon = canonicalRoot(root);
  const repoKey = `${basename(canon)}-${sha256(canon).slice(0, 8)}`;
  return join(guardHome(), "task-approvals", repoKey, `${taskId.replace(/[^\w.-]/g, "_")}.json`);
}

export function readLocalRecord(root: string, taskId: string): TaskRecord {
  const p = localTaskPath(root, taskId);
  try { return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) as TaskRecord : {}; } catch { return {}; }
}

export function writeLocalRecord(root: string, taskId: string, record: TaskRecord) {
  const p = localTaskPath(root, taskId);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(record, null, 2) + "\n", "utf8");
}

/** Creates a starter acceptance/<taskId>.json in the repository. Refuses to overwrite an existing task. */
export function initTaskFile(root: string, taskId: string, title: string): string {
  if (!/^[\w.-]+$/.test(taskId)) throw new Error(`invalid task id ${JSON.stringify(taskId)}: use letters, digits, ., - or _`);
  const rel = `${ACCEPTANCE_DIR}/${taskId}.json`;
  const full = join(root, rel);
  if (existsSync(full)) throw new Error(`${rel} already exists`);
  const sample: Task = {
    task: taskId,
    title: title.trim() || taskId,
    items: [
      {
        id: "A1",
        text: "Describe the observable user behaviour (what the user does and sees)",
        proof: "check",
        test: {
          file: `test/${taskId.toLowerCase()}.test.mjs`,
          name: "[A1]",
          run: `node --test --test-reporter=junit --test-reporter-destination={junit} test/${taskId.toLowerCase()}.test.mjs`,
        },
      },
      {
        id: "A2",
        text: "Optional visual or manual check confirmed by a person",
        required: false,
        proof: "person",
      },
    ],
  };
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, JSON.stringify(sample, null, 2) + "\n", "utf8");
  return rel;
}

/** Records a person's approval of TASK_ID's items & bound tests outside the repository. */
export function approveLocalTask(root: string, taskId: string, baseRef = "HEAD"): { task: Task; base: string; hash: string; path: string } {
  const { tasks, problems } = readTasks(root);
  const task = tasks.find(t => t.task === taskId);
  if (!task) {
    const prob = problems.find(p => p.includes(`${taskId}.json`));
    throw new Error(prob ?? `${ACCEPTANCE_DIR}/${taskId}.json not found`);
  }
  const base = git(root, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  const hash = itemsHash(root, task);
  const record = readLocalRecord(root, taskId);
  record.approval = { itemsHash: hash, base, by: userInfo().username, at: new Date().toISOString() };
  writeLocalRecord(root, taskId, record);
  return { task, base, hash, path: localTaskPath(root, taskId) };
}

/** Confirms a person-proved item (on current HEAD/working tree) or an already-true test binding. */
export function confirmLocalItem(root: string, taskId: string, itemId: string): { path: string } {
  const { tasks } = readTasks(root);
  const task = tasks.find(t => t.task === taskId);
  if (!task) throw new Error(`${ACCEPTANCE_DIR}/${taskId}.json not found`);
  const item = task.items.find(i => i.id === itemId);
  if (!item) throw new Error(`item ${itemId} not found in task ${taskId}`);
  const delivery = git(root, ["rev-parse", "HEAD"]);
  const record = readLocalRecord(root, taskId);
  record.confirmed ??= {};
  const by = userInfo().username, at = new Date().toISOString();
  if (item.proof === "person") {
    record.confirmed[itemId] = { delivery, by, at };
  } else {
    const binding = bindingOf(root, item);
    if (!binding) throw new Error(`test file ${item.test?.file} is not in the working tree`);
    record.confirmed[itemId] = { binding, by, at };
  }
  writeLocalRecord(root, taskId, record);
  return { path: localTaskPath(root, taskId) };
}

function checkoutBase(root: string, rev: string, dir: string) {
  const index = join(dir, "..", `index-${process.pid}-${Date.now()}`);
  try {
    git(root, ["read-tree", rev], { GIT_INDEX_FILE: index });
    git(root, ["checkout-index", "-a", "-f", `--prefix=${dir.replace(/\\/g, "/")}/`], { GIT_INDEX_FILE: index });
  } finally {
    rmSync(index, { force: true });
  }
}

export type LocalTaskCheckOptions = {
  taskId?: string;
  base?: string;
  /** CI mode: treats the PR's acceptance files as approved against BASE so CI can verify Red->Green without
   * a pre-stored local approval file. Already-true tests and person items still stay unverified/awaiting-person. */
  ci?: boolean;
  live?: LiveHandle;
  timeoutSeconds?: number;
};

/** Evaluates acceptance tasks locally or in CI without a server gate. */
export function evaluateLocalTasks(root: string, opts: LocalTaskCheckOptions = {}): { evaluations: TaskEvaluation[]; problems: string[] } {
  const { tasks, problems } = readTasks(root);
  const selected = opts.taskId ? tasks.filter(t => t.task === opts.taskId) : tasks;
  if (opts.taskId && !selected.length) {
    const prob = problems.find(p => p.includes(`${opts.taskId}.json`));
    throw new Error(prob ?? `${ACCEPTANCE_DIR}/${opts.taskId}.json not found`);
  }
  const config = loadConfig(root);
  const delivery = git(root, ["rev-parse", "HEAD"]);
  const env: Record<string, string | undefined> = opts.live ? { ...opts.live.env } : { ...process.env };
  const timeout = opts.timeoutSeconds ?? config.proof.timeoutSeconds ?? 300;
  const evaluations: TaskEvaluation[] = [];

  for (const t of selected) {
    let record = readLocalRecord(root, t.task);
    let base: string | null = record.approval && record.approval.itemsHash === itemsHash(root, t) ? record.approval.base : null;
    if (opts.ci && !base) {
      const baseRef = opts.base ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : "HEAD~1");
      base = git(root, ["merge-base", baseRef, "HEAD"]);
      record = { ...record, approval: { itemsHash: itemsHash(root, t), base, by: "ci", at: new Date().toISOString() } };
    } else if (opts.base && record.approval && record.approval.itemsHash === itemsHash(root, t)) {
      base = git(root, ["rev-parse", "--verify", `${opts.base}^{commit}`]);
    }
    let dir: string | null = null;
    let baseDir: string | null = null;
    try {
      if (base) {
        dir = mkdtempSync(join(tmpdir(), "soz-local-task-"));
        baseDir = join(dir, "base");
        checkoutBase(root, base, baseDir);
        bringTests(root, baseDir, t);
        for (const l of config.proof.link) {
          if (existsSync(join(root, l)) && !existsSync(join(baseDir, l))) {
            mkdirSync(dirname(join(baseDir, l)), { recursive: true });
            symlinkSync(join(root, l), join(baseDir, l), "junction");
          }
        }
      }
      evaluations.push(evaluateTask(t, record, delivery, root, baseDir, env, timeout));
    } finally {
      if (baseDir) for (const l of config.proof.link) rmSync(join(baseDir, l), { force: true });
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  }
  return { evaluations, problems };
}
