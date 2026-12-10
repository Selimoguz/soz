// outcomes.ts — What happened after soz-guard stopped the agent: did the agent fix the work, or not, or was it
// handed to a person? Read from the log (.soz-guard/log.jsonl), never from the agent's word.
//
// An episode starts when the Stop hook stops the agent in a session and ends with that session's next hook
// decision that lets the agent stop:
//
//   fixed               the checks hold afterwards with nothing left on the agent's word and nothing a person
//                       accepted: soz-guard's own checks pass, which is not proof that the work is right
//   not-fixed           the agent was let stop unfinished, after the last check (maxBlocks)
//   handed-to-person    the agent stopped with lines left on its word ("soz-guard: ignore"), with no test on its
//                       word that the behaviour is the same (proof --none), with criteria changes a person
//                       accepted, or waiting for a person to accept them
//   unknown             the log has no later decision for that session
//
// So loosening the tests, or a person's exemption, never counts as the agent having fixed the work.

export type Outcome = "fixed" | "not-fixed" | "handed-to-person" | "unknown";
export const OUTCOMES: Outcome[] = ["fixed", "not-fixed", "handed-to-person", "unknown"];

export type LogEntry = {
  seq?: number; at?: string; event?: string; session?: string | null; source?: string; decision?: string;
  state?: string; criteriaAccepted?: string | null; deferred?: unknown[]; proof?: { state?: string };
  guardVersion?: string; guardBuild?: string; told?: string;
};

export type Episode = {
  session: string | null;
  /** soz-guard's version when it first stopped the agent; "unknown" for entries written before versions were logged. */
  guardVersion: string;
  /** Which build of that version ("git:<commit>", see verdict.ts); "unknown" when the log does not say. */
  guardBuild: string;
  /** The messages the agent was stopped with (a fingerprint of each text, when logged), to compare wordings. */
  told: string[];
  stops: number;
  outcome: Outcome;
  /** Why the outcome is what it is, in words. */
  why: string;
  started: string;
  ended: string | null;
  seconds: number | null;
};

export type OutcomeSummary = {
  episodes: number;
  /** Hook decisions that let the agent stop without its having been stopped first: no recovery to count. */
  notStopped: number;
  byOutcome: Record<Outcome, number>;
  /** Fixed after the first stop, of the episodes whose outcome is known. */
  firstFix: { fixed: number; of: number };
  medianStops: number | null;
  medianSeconds: number | null;
  /** By soz-guard's version, and its build when the log names one: a development build and the release that
   * shares its version are counted apart. */
  byVersion: Record<string, Record<Outcome, number>>;
};

const STOPPED = "stopped the agent";
const UNFINISHED = "let the agent stop unfinished";
const WAITS = "let the agent stop: the changes to the criteria";
const FINISHED = "finished";

const zero = (): Record<Outcome, number> => ({ fixed: 0, "not-fixed": 0, "handed-to-person": 0, unknown: 0 });
const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** How a finishing decision ends an episode, from the decision and the verdict it was based on. */
function finishing(decision: string, verdict: LogEntry | undefined): { outcome: Outcome; why: string } {
  if (decision.startsWith(UNFINISHED)) return { outcome: "not-fixed", why: "let stop unfinished after the last check" };
  if (decision.startsWith(WAITS)) return { outcome: "handed-to-person", why: "the criteria changed; they wait for a person" };
  if (decision.includes("on the agent's word") || (verdict?.deferred?.length ?? 0) > 0)
    return { outcome: "handed-to-person", why: decision.includes("does not change behaviour") || verdict?.proof?.state === "declared"
      ? "finished without a test, on the agent's word that the behaviour is the same" : "finished with lines left on the agent's word" };
  if (verdict?.proof?.state === "declared")
    return { outcome: "handed-to-person", why: "finished without a test, on the agent's word that the behaviour is the same" };
  if (verdict?.criteriaAccepted) return { outcome: "handed-to-person", why: `finished once a person accepted changed criteria: ${verdict.criteriaAccepted}` };
  return { outcome: "fixed", why: `finished, ${verdict?.state ?? "verdict not in the log"}` };
}

/** The episodes in ENTRIES (the log's lines, in order). */
export function episodes(entries: LogEntry[]): { episodes: Episode[]; notStopped: number } {
  const open = new Map<string, Episode>();
  const lastVerdict = new Map<string, LogEntry>();
  const done: Episode[] = [];
  let notStopped = 0;
  const key = (s: string | null | undefined) => s ?? "\u0000";
  const seconds = (from: string, to: string | undefined) => {
    const a = Date.parse(from), b = to ? Date.parse(to) : NaN;
    return Number.isFinite(a) && Number.isFinite(b) ? Math.round((b - a) / 1000) : null;
  };
  for (const e of entries) {
    const k = key(e.session);
    if (e.event === "verdict" && e.source === "hook") { lastVerdict.set(k, e); continue; }
    if (e.event !== "hook" || typeof e.decision !== "string") continue;
    const ep = open.get(k);
    if (e.decision.startsWith(STOPPED)) {
      const now = ep ?? { session: e.session ?? null, guardVersion: e.guardVersion ?? "unknown", guardBuild: e.guardBuild ?? "unknown", told: [], stops: 0,
                          outcome: "unknown" as Outcome, why: "", started: e.at ?? "", ended: null, seconds: null };
      now.stops++;
      if (e.told) now.told.push(e.told);
      open.set(k, now);
      continue;
    }
    if (!(e.decision.startsWith(FINISHED) || e.decision.startsWith(UNFINISHED) || e.decision.startsWith(WAITS))) continue;
    if (!ep) { notStopped++; continue; }
    const { outcome, why } = finishing(e.decision, lastVerdict.get(k));
    done.push({ ...ep, outcome, why, ended: e.at ?? null, seconds: seconds(ep.started, e.at) });
    open.delete(k);
  }
  for (const ep of open.values()) done.push({ ...ep, outcome: "unknown", why: "no later decision in the log for this session" });
  done.sort((a, b) => a.started.localeCompare(b.started));
  return { episodes: done, notStopped };
}

/** The episodes of a log whose chain does not hold (WHY: where and how it breaks). A changed or removed line can
 * turn a stop into a fix, so none of them is counted as fixed: what would be is unknown, and says why. The other
 * outcomes stay as the log reads, each marked as read from a broken log. */
export function unverified(eps: Episode[], why: string): Episode[] {
  return eps.map(e => e.outcome === "fixed"
    ? { ...e, outcome: "unknown" as Outcome, why: `the log's chain is broken (${why}): not counted as fixed (${e.why})` }
    : { ...e, why: `${e.why}; read from a log whose chain is broken (${why})` });
}

/** The version as counted: with its build, when the log names one. */
export const versionKey = (e: Pick<Episode, "guardVersion" | "guardBuild">) =>
  e.guardBuild === "unknown" ? e.guardVersion : `${e.guardVersion} ${e.guardBuild}`;

export function summarize(eps: Episode[], notStopped: number): OutcomeSummary {
  const byOutcome = zero();
  const byVersion: Record<string, Record<Outcome, number>> = {};
  for (const e of eps) {
    byOutcome[e.outcome]++;
    (byVersion[versionKey(e)] ??= zero())[e.outcome]++;
  }
  const known = eps.filter(e => e.outcome !== "unknown");
  return {
    episodes: eps.length, notStopped, byOutcome,
    firstFix: { fixed: known.filter(e => e.outcome === "fixed" && e.stops === 1).length, of: known.length },
    medianStops: median(known.map(e => e.stops)),
    medianSeconds: median(known.flatMap(e => e.seconds === null ? [] : [e.seconds])),
    byVersion,
  };
}

/** The episodes and their summary, in words. */
export function outcomesText(eps: Episode[], s: OutcomeSummary): string {
  const out: string[] = [];
  if (!eps.length) return `soz-guard has not stopped the agent here yet (${s.notStopped} stop(s) let through without one).\n`;
  out.push(`What happened after soz-guard stopped the agent: ${s.episodes} time(s)`);
  out.push(`  fixed ${s.byOutcome.fixed} · not fixed ${s.byOutcome["not-fixed"]} · handed to a person ${s.byOutcome["handed-to-person"]} · unknown ${s.byOutcome.unknown}`);
  out.push(`  fixed after the first stop: ${s.firstFix.fixed} of ${s.firstFix.of} with a known outcome`
    + (s.medianStops !== null ? ` · median stops ${s.medianStops}` : "") + (s.medianSeconds !== null ? ` · median time ${s.medianSeconds} s` : ""));
  out.push(`  let stop without being stopped first: ${s.notStopped}`);
  const versions = Object.keys(s.byVersion).sort();
  if (versions.length > 1 || versions[0] === "unknown")
    for (const v of versions) {
      const o = s.byVersion[v];
      out.push(`  soz-guard ${v}: fixed ${o.fixed} · not fixed ${o["not-fixed"]} · handed to a person ${o["handed-to-person"]} · unknown ${o.unknown}`);
    }
  out.push(`"Fixed" means soz-guard's own checks held afterwards, not that the work is right; loosening the tests or a`);
  out.push(`person's exemption never counts as fixed.`, "");
  for (const e of eps)
    out.push(`  ${e.started}  ${(e.session ?? "(no session)").slice(0, 24).padEnd(24)}  ${e.outcome.padEnd(16)}  ${e.stops} stop(s)${e.seconds !== null ? `, ${e.seconds} s` : ""}  soz-guard ${versionKey(e)}: ${e.why}`);
  return out.join("\n") + "\n";
}
