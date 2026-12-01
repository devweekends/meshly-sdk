// Proves which labs run on Community Cloud, the way Edorax's own
// `pnpm labs:verify` proves them for the browser: start the lab (its setup
// runs), then for each step check that its checks don't pass before the work
// is done, run the step's solution, and check that every check passes after.
//
// In a lab with more machines, a solution line ending in "# run on NAME" runs
// on that machine, as Edorax's fixtures write it; every other line runs on the
// main machine.

import type { LabsClient } from "./client.ts";
import { CHECK_SECONDS, checkLab, toSessionRequest } from "./edorax.ts";
import type { EdoraxLab, EdoraxStep } from "./edorax.ts";
import { LabsError } from "./errors.ts";
import type { ExecRun } from "./types.ts";

export interface VerifyResult {
  slug: string;
  ok: boolean;
  /** What went wrong, one sentence each. Empty when the lab passed. */
  problems: string[];
  /** From asking for the session to the end of the last check. */
  seconds: number;
  /** How long the session took to be ready (its template is made on a lab's first start). */
  startSeconds: number;
}

export interface VerifyOptions {
  /** The learner id the verifier's sessions use. */
  learner?: string;
  /** The longest a session may take to start. Default 10 minutes (a first start bakes the image). */
  startTimeoutMs?: number;
  /** Called with each line of progress. */
  log?: (line: string) => void;
}

const SOLUTION_SECONDS = 60; // the Labs API's most for one run

/** Splits a solution into runs: lines marked "# run on NAME" go to that machine. */
export function solutionRuns(solution: string, machines: string[]): ExecRun[] {
  const runs: ExecRun[] = [];
  for (const line of solution.split("\n")) {
    const target = /#\s*run on\s+([a-z][a-z0-9-]*)\s*$/i.exec(line)?.[1];
    const machine = target && machines.includes(target) ? target : undefined;
    const last = runs[runs.length - 1];
    if (last && last.machine === machine) last.script += "\n" + line;
    else runs.push({ ...(machine ? { machine } : {}), script: line, timeout_seconds: SOLUTION_SECONDS });
  }
  return runs.filter((run) => run.script.trim() !== "");
}

const checkRuns = (step: EdoraxStep): ExecRun[] =>
  (step.checks ?? []).map((check) => ({ ...(check.on ? { machine: check.on } : {}), script: check.run, timeout_seconds: CHECK_SECONDS }));

/** Runs one lab end to end on Community Cloud and says what failed, if anything. */
export async function verifyLab(client: LabsClient, lab: EdoraxLab, options: VerifyOptions = {}): Promise<VerifyResult> {
  const began = Date.now();
  const log = options.log ?? (() => undefined);
  const problems = checkLab(lab);
  const result = (startSeconds = 0): VerifyResult => ({
    slug: lab.slug,
    ok: problems.length === 0,
    problems,
    seconds: (Date.now() - began) / 1000,
    startSeconds,
  });
  if (problems.length) return result();
  const learner = options.learner ?? `verify-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  let sessionId = "";
  let startSeconds = 0;
  try {
    const { session } = await client.createSession(toSessionRequest(lab, { learner }));
    sessionId = session.id;
    log(`${lab.slug}: session ${sessionId}, starting`);
    const ready = await client.waitUntilReady(sessionId, {
      timeoutMs: options.startTimeoutMs ?? 600_000,
      intervalMs: 500,
      onProgress: (s) => s.progress && log(`${lab.slug}: ${s.progress.step} ${s.progress.percent}% ${s.progress.detail ?? ""}`),
    });
    startSeconds = (Date.now() - began) / 1000;
    log(`${lab.slug}: ready after ${startSeconds.toFixed(1)} s (${ready.state})`);
    const machines = [lab.machine.name, ...(lab.machines ?? []).map((m) => m.name)];
    for (const step of lab.steps) {
      if (step.quiz || !(step.checks ?? []).length) continue;
      const before = await client.exec(sessionId, checkRuns(step));
      if (before.every((r) => r.exit_code === 0 && !r.timed_out)) problems.push(`${step.id}: passes before the work is done`);
      const solution = (step as { solution?: string }).solution ?? "";
      if (!solution.trim()) {
        problems.push(`${step.id}: has no solution to run`);
        continue;
      }
      for (const run of solutionRuns(solution, machines)) {
        const [r] = await client.exec(sessionId, [run]);
        if (r && (r.exit_code !== 0 || r.timed_out)) {
          log(`${lab.slug}: ${step.id}: solution exited ${r.exit_code}${r.timed_out ? " (timed out)" : ""}: ${r.output.trim().split("\n").slice(-2).join(" ")}`);
        }
      }
      const after = await client.exec(sessionId, checkRuns(step));
      after.forEach((r, i) => {
        if (r.exit_code !== 0 || r.timed_out) problems.push(`${step.id}: check ${step.checks?.[i]?.id} fails after the solution`);
      });
    }
  } catch (error) {
    problems.push(error instanceof LabsError ? `${error.code}: ${error.message}` : String(error));
  } finally {
    if (sessionId) await client.deleteSession(sessionId).catch(() => undefined);
  }
  return result(startSeconds);
}
