// node.d.ts — The few Node APIs soz-guard uses, typed here instead of depending on @types/node.

declare module "node:fs" {
  export function readFileSync(path: string | number, encoding: "utf8" | "base64"): string;
  /** The bytes, for hashing a file whatever it holds. */
  export function readFileSync(path: string): Uint8Array;
  export function writeFileSync(path: string, data: string | Uint8Array, options?: { mode?: number } | string): void;
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function readdirSync(path: string): string[];
  export function statSync(path: string): { size: number; mtimeMs: number; isDirectory(): boolean; isFile(): boolean };
  export function copyFileSync(from: string, to: string): void;
  export function appendFileSync(path: string, data: string, encoding: "utf8"): void;
  export function chmodSync(path: string, mode: number): void;
  /** "junction" links a folder on Windows without the rights a symbolic link needs; elsewhere it is ignored. */
  export function symlinkSync(target: string, path: string, type?: "dir" | "file" | "junction"): void;
  export const realpathSync: { (path: string): string; native?: (path: string) => string };
}

declare module "node:path" {
  export function join(...parts: string[]): string;
  export function dirname(path: string): string;
  export function isAbsolute(path: string): boolean;
  export function basename(path: string): string;
  export function resolve(...parts: string[]): string;
}

declare module "node:os" {
  export function tmpdir(): string;
  export function homedir(): string;
  export function userInfo(): { username: string };
}

declare module "node:url" {
  export function fileURLToPath(url: string): string;
}

declare module "node:child_process" {
  export function execFileSync(file: string, args: string[], options: {
    cwd?: string; encoding: "utf8"; maxBuffer?: number; input?: string; env?: Record<string, string | undefined>;
    stdio?: ("pipe" | "ignore")[];
  }): string;
  /** With no encoding, the output as bytes (git cat-file --batch gives sizes in bytes, not characters). */
  export function execFileSync(file: string, args: string[], options: {
    cwd?: string; maxBuffer?: number; input?: string; stdio?: ("pipe" | "ignore")[];
  }): Uint8Array;
  type SpawnResult = { status: number | null; stdout: string; stderr: string; signal?: string | null; error?: Error & { code?: string } };
  type SpawnOptions = {
    cwd?: string; encoding: "utf8"; input?: string; timeout?: number; maxBuffer?: number;
    env?: Record<string, string | undefined>; windowsHide?: boolean;
  };
  export function spawnSync(file: string, args: string[], options: SpawnOptions): SpawnResult;
  /** A whole command line, run through a shell (as Claude Code runs a hook command). */
  export function spawnSync(command: string, options: SpawnOptions & { shell: true }): SpawnResult;
  type ChildProc = { pid?: number; exitCode: number | null; kill(signal?: string): boolean; on(event: "exit", cb: (code: number | null) => void): void };
  export function spawn(command: string, options: {
    cwd?: string; shell?: boolean; env?: Record<string, string | undefined>;
    stdio?: ("pipe" | "ignore")[]; windowsHide?: boolean; detached?: boolean;
  }): ChildProc;
}

declare module "node:crypto" {
  interface Hash { update(data: string | Uint8Array, encoding?: "utf8"): Hash; digest(encoding: "hex"): string }
  export function createHash(algorithm: "sha256"): Hash;
}

declare module "node:readline" {
  interface Interface { question(q: string, f: (answer: string) => void): void; close(): void }
  export function createInterface(o: { input: unknown; output: unknown }): Interface;
}

declare const process: {
  argv: string[]; env: Record<string, string | undefined>; execPath: string; platform: string; pid: number;
  cwd(): string; exit(code?: number): never;
  stdout: { write(s: string): void }; stderr: { write(s: string): void };
  stdin: { isTTY?: boolean };
};
declare const console: { log(...args: unknown[]): void };

interface ImportMeta { url: string }

declare class TextDecoder {
  constructor(label?: string);
  decode(input: Uint8Array): string;
}
declare function setTimeout(cb: () => void, ms: number): unknown;
declare function fetch(url: string, init?: { signal?: unknown }): Promise<{ ok: boolean; status: number }>;
declare class AbortController {
  readonly signal: unknown;
  abort(): void;
}
