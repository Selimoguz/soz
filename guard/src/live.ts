// live.ts — Starts a delivery (server/app), waits until its health URL answers, hands SOZ_GUARD_URL and
// SOZ_GUARD_EVIDENCE_DIR to tests/checks, and tears the whole process tree down cleanly in finally.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadEvidenceImages, type EvidenceImage } from "./report.ts";

export type LiveOptions = {
  start: string;
  healthUrl: string;
  cwd: string;
  env?: Record<string, string | undefined>;
  timeoutSeconds?: number;
  evidenceDir?: string;
};

export type LiveHandle = {
  url: string;
  evidenceDir: string;
  env: Record<string, string | undefined>;
  images(): EvidenceImage[];
  stop(): void;
};

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function killTree(pid: number | undefined, fallback: () => void) {
  if (!pid) { fallback(); return; }
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8", windowsHide: true, timeout: 10000 });
    } else {
      try { spawnSync("kill", ["-TERM", `-${pid}`], { encoding: "utf8", timeout: 5000 }); }
      catch { fallback(); }
    }
  } catch { fallback(); }
}

/** Starts OPTIONS.start, polls OPTIONS.healthUrl until HTTP 2xx/3xx (or timeout / premature exit), and returns
 * a handle whose stop() kills the process tree and cleans up temporary evidence folders. */
export async function startLive(options: LiveOptions): Promise<LiveHandle> {
  const timeoutMs = (options.timeoutSeconds ?? 30) * 1000;
  const ownEvidence = !options.evidenceDir;
  const evidenceDir = options.evidenceDir ?? mkdtempSync(join(tmpdir(), "soz-evidence-"));
  mkdirSync(evidenceDir, { recursive: true });
  const env: Record<string, string | undefined> = {
    ...(options.env ?? process.env),
    SOZ_GUARD_URL: options.healthUrl,
    SOZ_GUARD_EVIDENCE_DIR: evidenceDir,
  };
  let command = options.start;
  if (env.SOZ_GUARD_PACKAGE) {
    const pkg = env.SOZ_GUARD_PACKAGE;
    command = command.replace(/"\{package\}"|\{package\}/g, () => `"${pkg}"`);
  }
  const child = spawn(command, {
    cwd: options.cwd, shell: true, env,
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  let exited: number | null = null;
  child.on("exit", code => { exited = code ?? 1; });

  const stop = () => {
    killTree(child.pid, () => { try { child.kill("SIGTERM"); } catch { /* already gone */ } });
    if (ownEvidence) try { rmSync(evidenceDir, { recursive: true, force: true }); } catch { /* best effort */ }
  };

  const deadline = Date.now() + timeoutMs;
  let ready = false;
  while (Date.now() < deadline) {
    if (exited !== null) {
      stop();
      throw new Error(`--start command exited early (code ${exited}) before ${options.healthUrl} answered`);
    }
    try {
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 1500);
      const res = await fetch(options.healthUrl, { signal: ac.signal });
      if (res.status >= 200 && res.status < 400) { ready = true; break; }
    } catch { /* not listening yet */ }
    await sleep(200);
  }
  if (!ready) {
    stop();
    throw new Error(`--health-url ${options.healthUrl} did not respond within ${options.timeoutSeconds ?? 30}s`);
  }
  return {
    url: options.healthUrl,
    evidenceDir,
    env,
    images: () => loadEvidenceImages(evidenceDir),
    stop,
  };
}
