// Proves which labs run on Community Cloud, the way Edorax's own
// `pnpm labs:verify` proves them for the browser: start the lab (its setup
// runs), then for each step check that its checks don't pass before the work
// is done, run the step's solution, and check that every check passes after.
// Beyond that: a listed mistake that fires on the solved machine is a warning,
// and the lab is stopped and started again at the end, after which a check
// that passed before the stop and fails after it is a warning too (or, with
// strictRestart, a problem): the learner's files must outlive a restart, but
// what lives only in memory, such as a cgroup made by hand, is lost by any
// machine's restart.
//
// In a lab with more machines, a solution line ending in "# run on NAME" runs
// on that machine, as Edorax's fixtures write it; every other line runs on the
// main machine.

import type { LabsClient } from "./client.ts";
import { CHECK_SECONDS, checkLab, toSessionRequest } from "./edorax.ts";
import type { EdoraxLab, EdoraxStep } from "./edorax.ts";
import { LabsError } from "./errors.ts";
import type { ExecResult, ExecRun } from "./types.ts";

export interface VerifyResult {
  slug: string;
  ok: boolean;
  /** What went wrong, one sentence each. Empty when the lab passed. */
  problems: string[];
  /**
   * Worth a look, but the lab passes: a listed mistake that fires on the
   * solved machine, or a check that a restart undid (strictRestart off).
   */
  warnings: string[];
  /** From asking for the session to the end of the last check. */
  seconds: number;
  /** How long the session took to be ready (its template is made on a lab's first start). */
  startSeconds: number;
  /** How long the stop and the start took, when the lab was restarted (0 when it wasn't). */
  restartSeconds: number;
}

export interface VerifyOptions {
  /** The learner id the verifier's sessions use. */
  learner?: string;
  /** The longest a session may take to start. Default 10 minutes (a first start bakes the image). */
  startTimeoutMs?: number;
  /**
   * After the last step, stop the lab, start it again and run every step's
   * checks once more: each that passed before the stop must pass after the
   * start (what the learner did outlives a restart). Default true.
   */
  restart?: boolean;
  /**
   * A check that passed before the restart and fails after it is a warning:
   * work that lives only in memory (cgroups, a process started by hand) is
   * lost on any machine's restart, Edorax's own VM included. With true it is
   * a problem instead: use it to look for machines that lose files.
   */
  strictRestart?: boolean;
  /** After each step's solution, ask its listed mistakes, and warn about any that fires. Default true. */
  mistakes?: boolean;
  /** How long to wait before asking a failing check again (four times). Default 2500 ms. */
  recheckMs?: number;
  /** How often to ask whether a solution running in the background has finished. Default 1000 ms. */
  pollMs?: number;
  /** Called with each line of progress. */
  log?: (line: string) => void;
  /** Called with the session's id once it exists, and with "" once it is deleted: a caller that is stopped can delete it. */
  onSession?: (id: string) => void;
}

const SOLUTION_SECONDS = 60; // the Labs API's most for one run
const STOP_TIMEOUT_MS = 180_000;
// A service a solution (or a restart) starts may still be starting when the
// checks first run: failing checks are asked again this many times, this far
// apart, as a learner who checks a moment later would. Slow hosts need it.
const RECHECKS = 4;
const RECHECK_MS = 2500; // VerifyOptions.recheckMs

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

const mistakeRuns = (step: EdoraxStep): ExecRun[] =>
  (step.mistakes ?? []).map((mistake) => ({ ...(mistake.on ? { machine: mistake.on } : {}), script: mistake.when, timeout_seconds: CHECK_SECONDS }));

const passed = (r: ExecResult) => r.exit_code === 0 && !r.timed_out;

const short = (text = "") => (text.length > 70 ? `${text.slice(0, 67)}...` : text);

/** Runs any number of scripts (LabsClient.execAll: every run gets its whole time limit). */
const execAll = (client: LabsClient, id: string, runs: ExecRun[]): Promise<ExecResult[]> => client.execAll(id, runs);

/** Runs checks, and asks the failing ones again a few times (RECHECKS) before it answers. */
async function settledChecks(client: LabsClient, id: string, runs: ExecRun[], waitMs: number): Promise<ExecResult[]> {
  const results = await execAll(client, id, runs);
  for (let attempt = 0; attempt < RECHECKS && !results.every(passed); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const failing = results.flatMap((r, i) => (passed(r) ? [] : [i]));
    const again = await execAll(client, id, failing.map((i) => runs[i] as ExecRun));
    failing.forEach((i, j) => {
      if (again[j]) results[i] = again[j];
    });
  }
  return results;
}

// A solution may take minutes (a docker build, a terraform apply on a slow
// host), but one exec call answers within about 25 seconds (the Labs API
// stays under Heroku's 30). So a solution runs in the background on its
// machine, and the verifier asks every second whether it has finished.
const SOLUTION_LIMIT_MS = 10 * 60_000;
const POLL_MS = 1000;

/** Base64 of a string's UTF-8 bytes. */
function base64(text: string): string {
  let bin = "";
  for (const byte of new TextEncoder().encode(text)) bin += String.fromCharCode(byte);
  return btoa(bin);
}

/** Runs one solution run in the background on its machine and waits for it, up to SOLUTION_LIMIT_MS. */
async function runSolution(client: LabsClient, id: string, run: ExecRun, pollMs: number): Promise<ExecResult> {
  const began = Date.now();
  const at = run.machine ? { machine: run.machine } : {};
  const tag = `/tmp/.cc-verify-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  const start =
    `echo '${base64(run.script)}' | base64 -d > ${tag}.sh && ` +
    `(setsid bash -c 'bash ${tag}.sh > ${tag}.out 2>&1; echo $? > ${tag}.rc' < /dev/null > /dev/null 2>&1 &)`;
  const [started] = await client.exec(id, [{ ...at, script: start, timeout_seconds: 20 }]);
  if (!started || !passed(started)) return started ?? { exit_code: -1, timed_out: false, output: "", duration_ms: 0 };
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const [r] = await client.exec(id, [{ ...at, script: `cat ${tag}.rc 2>/dev/null && tail -c 4000 ${tag}.out`, timeout_seconds: 10 }]);
    if (r && passed(r)) {
      const [code = "-1", ...output] = r.output.split("\n");
      await client.exec(id, [{ ...at, script: `rm -f ${tag}.sh ${tag}.out ${tag}.rc`, timeout_seconds: 10 }]).catch(() => undefined);
      return { exit_code: Number(code), timed_out: false, output: output.join("\n"), duration_ms: Date.now() - began };
    }
    if (Date.now() - began > SOLUTION_LIMIT_MS) {
      return { exit_code: -1, timed_out: true, output: "", duration_ms: Date.now() - began };
    }
  }
}

/** Waits until a session is stopped. */
async function waitUntilStopped(client: LabsClient, id: string): Promise<void> {
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  for (;;) {
    const session = await client.getSession(id);
    if (session.state === "stopped") return;
    if (session.state !== "ready" && session.state !== "starting") {
      throw new LabsError(`The lab session is ${session.state}${session.error ? `: ${session.error}` : ""}`, 0, "gone");
    }
    if (Date.now() > deadline) throw new LabsError("The lab session did not stop in time", 0, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * Starts a stopped session again. Right after a stop the API answers 503
 * until the lab machine has said its machines stopped (shutdown scripts, disks
 * written), so this asks again until then.
 */
async function startAgain(client: LabsClient, id: string): Promise<void> {
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  for (;;) {
    try {
      await client.startSession(id);
      return;
    } catch (error) {
      if (!(error instanceof LabsError) || error.status !== 503 || Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }
}

/** Runs one lab end to end on Community Cloud and says what failed, if anything. */
export async function verifyLab(client: LabsClient, lab: EdoraxLab, options: VerifyOptions = {}): Promise<VerifyResult> {
  const began = Date.now();
  const log = options.log ?? (() => undefined);
  const problems = checkLab(lab);
  const warnings: string[] = [];
  let startSeconds = 0;
  let restartSeconds = 0;
  const result = (): VerifyResult => ({
    slug: lab.slug,
    ok: problems.length === 0,
    problems,
    warnings,
    seconds: (Date.now() - began) / 1000,
    startSeconds,
    restartSeconds,
  });
  if (problems.length) return result();
  const learner = options.learner ?? `verify-${globalThis.crypto.randomUUID().slice(0, 8)}`;
  const recheckMs = options.recheckMs ?? RECHECK_MS;
  let lastProgress = "";
  const waitReady = (id: string) =>
    client.waitUntilReady(id, {
      timeoutMs: options.startTimeoutMs ?? 600_000,
      intervalMs: 500,
      onProgress: (s) => {
        const line = s.progress ? `${lab.slug}: ${s.progress.step} ${s.progress.percent}% ${s.progress.detail ?? ""}`.trim() : "";
        if (line && line !== lastProgress) log(line); // said once, not on every poll
        lastProgress = line;
      },
    });
  let sessionId = "";
  try {
    const { session } = await client.createSession(toSessionRequest(lab, { learner }));
    sessionId = session.id;
    options.onSession?.(sessionId);
    log(`${lab.slug}: session ${sessionId}, starting`);
    const ready = await waitReady(sessionId);
    startSeconds = (Date.now() - began) / 1000;
    log(`${lab.slug}: ready after ${startSeconds.toFixed(1)} s (${ready.state})`);
    const machines = [lab.machine.name, ...(lab.machines ?? []).map((m) => m.name)];
    const steps = lab.steps.filter((step) => !step.quiz && (step.checks ?? []).length);
    for (const step of steps) {
      const before = await execAll(client, sessionId, checkRuns(step));
      if (before.every(passed)) problems.push(`${step.id}: passes before the work is done`);
      const solution = (step as { solution?: string }).solution ?? "";
      if (!solution.trim()) {
        problems.push(`${step.id}: has no solution to run`);
        continue;
      }
      for (const run of solutionRuns(solution, machines)) {
        const r = await runSolution(client, sessionId, run, options.pollMs ?? POLL_MS);
        if (!passed(r)) {
          log(`${lab.slug}: ${step.id}: solution exited ${r.exit_code}${r.timed_out ? " (timed out)" : ""}: ${r.output.trim().split("\n").slice(-2).join(" ")}`);
        }
      }
      const after = await settledChecks(client, sessionId, checkRuns(step), recheckMs);
      after.forEach((r, i) => {
        if (!passed(r)) {
          problems.push(`${step.id}: check ${step.checks?.[i]?.id} fails after the solution`);
          log(`${lab.slug}: ${step.id}: check ${step.checks?.[i]?.id}: ${r.output.trim().split("\n").slice(-2).join(" ")}`);
        }
      });
      if (options.mistakes !== false && (step.mistakes ?? []).length) {
        const fired = await execAll(client, sessionId, mistakeRuns(step));
        fired.forEach((r, i) => {
          if (passed(r)) warnings.push(`${step.id}: the mistake "${short(step.mistakes?.[i]?.say)}" fires on the solved machine`);
        });
      }
    }
    if (options.restart !== false && problems.length === 0) {
      // What passes on the finished machine must pass after a restart. A
      // check of an early step may fail by now on purpose (a later step grew
      // the volume it measured), so the checks are compared, not required.
      const all = steps.flatMap((step) => (step.checks ?? []).map((check) => ({ step, check })));
      const runs = steps.flatMap(checkRuns);
      const beforeStop = await execAll(client, sessionId, runs);
      const t0 = Date.now();
      log(`${lab.slug}: stopping and starting again`);
      await client.stopSession(sessionId);
      await waitUntilStopped(client, sessionId);
      await startAgain(client, sessionId);
      await waitReady(sessionId);
      restartSeconds = (Date.now() - t0) / 1000;
      log(`${lab.slug}: ready again after ${restartSeconds.toFixed(1)} s`);
      const afterStart = await settledChecks(client, sessionId, runs, recheckMs);
      afterStart.forEach((r, i) => {
        const was = beforeStop[i];
        if (was && passed(was) && !passed(r)) {
          (options.strictRestart ? problems : warnings).push(
            `after a restart: ${all[i]?.step.id}: check ${all[i]?.check.id} fails, and passed before the stop`,
          );
        }
      });
    }
  } catch (error) {
    problems.push(error instanceof LabsError ? `${error.code}: ${error.message}` : String(error));
  } finally {
    if (sessionId) await client.deleteSession(sessionId).catch(() => undefined);
    options.onSession?.("");
  }
  return result();
}
