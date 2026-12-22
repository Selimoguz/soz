// build-id.mjs — run by "npm run build": writes dist/build.json, the commit this build was made from and whether
// soz-guard's files had uncommitted changes, so that two builds with the same version are told apart in the log.
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const guard = dirname(fileURLToPath(import.meta.url));
const git = (...args) => spawnSync("git", args, { cwd: guard, encoding: "utf8" });
const head = git("rev-parse", "HEAD");
const commit = head.status === 0 ? head.stdout.trim() : null;
const dirty = commit !== null && git("status", "--porcelain", "--", ".").stdout.trim() !== "";
writeFileSync(join(guard, "dist", "build.json"), JSON.stringify({ commit, dirty }) + "\n");
