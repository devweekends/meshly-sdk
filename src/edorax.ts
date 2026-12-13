// Edorax's shell labs on Community Cloud: from a lab file to a session, and
// checks that run on the server instead of in the learner's app or browser.
// The lab types are the parts of Edorax's own (desktop/src/domain/shell-labs.ts)
// this package reads; a full ShellLab fits them.

import type { LabsClient } from "./client.ts";
import { LabsError } from "./errors.ts";
import { LIMITS } from "./types.ts";
import type { Capability, ExecRun, MachineSpec, Session, SessionRequest } from "./types.ts";

export interface EdoraxCheck {
  id: string;
  /** Another machine to run on; the main machine by default. */
  on?: string;
  label: string;
  /** A bash script run as root. Exit 0 passes. */
  run: string;
  /** Shown when the check fails. */
  fail: string;
}

export interface EdoraxMistake {
  /** A bash script run as root. Exit 0 means the learner made this mistake. */
  when: string;
  say: string;
  on?: string;
}

export interface EdoraxStep {
  id: string;
  checks?: EdoraxCheck[];
  /** Commands that complete the step (the verifier runs them). */
  solution?: string;
  mistakes?: EdoraxMistake[];
  /** A quiz step never passes through checks. */
  quiz?: unknown;
}

export interface EdoraxMachine {
  name: string;
  image: string;
  packages?: string[];
  build?: string;
  capabilities?: string[];
  memoryMb?: number;
  pids?: number;
  cpus?: number;
  sudo?: boolean;
  vm?: boolean;
}

export interface EdoraxExtraMachine extends EdoraxMachine {
  setup?: string;
  boot?: string;
  shutdown?: string;
}

export interface EdoraxLab {
  slug: string;
  topic?: string;
  minutes?: number;
  machine: EdoraxMachine;
  machines?: EdoraxExtraMachine[];
  /** The main machine's setup. */
  setup?: string;
  boot?: string;
  shutdown?: string;
  steps: EdoraxStep[];
}

/** A step's outcome, the same shape as Edorax's BrowserLabStepResult. */
export interface StepResult {
  stepId: string;
  passed: boolean;
  checks: { id: string; label: string; passed: boolean; message: string }[];
  /** What went wrong, when the machine matches one of the step's listed mistakes. */
  mistake?: string;
}

/** Seconds one check may take, as in Edorax's runtimes. */
export const CHECK_SECONDS = 12;

const NAME = /^[a-z][a-z0-9-]{0,62}$/;
const PACKAGE = /^[a-z0-9][a-z0-9+.-]{0,99}$/;

export interface SessionOptions {
  /** Edorax's id for the learner. Opaque: never a name or an email. */
  learner: string;
  /** Edorax's version or content hash of the lab. */
  version?: string;
  /** Default: twice the lab's minutes, between 30 minutes and 4 hours. */
  timeLimitSeconds?: number;
  idleSeconds?: number;
  /** End the learner's live sessions of other labs first (one lab at a time). */
  exclusive?: boolean;
}

function machineSpec(machine: EdoraxMachine, scripts: { setup?: string; boot?: string; shutdown?: string }, main: boolean): MachineSpec {
  const spec: MachineSpec = { name: machine.name, image: machine.image };
  if (main) spec.main = true;
  if (machine.packages?.length) spec.packages = [...machine.packages];
  if (machine.build) spec.build = machine.build;
  if (scripts.setup) spec.setup = scripts.setup;
  if (scripts.boot) spec.boot = scripts.boot;
  if (scripts.shutdown) spec.shutdown = scripts.shutdown;
  if (machine.memoryMb !== undefined) spec.memory_mb = machine.memoryMb;
  if (machine.cpus !== undefined) spec.cpus = machine.cpus;
  if (machine.pids !== undefined) spec.pids = machine.pids;
  if (machine.capabilities?.length) spec.capabilities = machine.capabilities as Capability[];
  if (machine.sudo) spec.sudo = true;
  if (machine.vm) spec.vm = true;
  return spec;
}

/**
 * The session request for an Edorax lab. The main machine comes first; the
 * API runs the other machines' setup before the main machine's, as Edorax's
 * desktop app does.
 */
export function toSessionRequest(lab: EdoraxLab, options: SessionOptions): SessionRequest {
  const extras = lab.machines ?? [];
  const machines = [
    machineSpec(lab.machine, { setup: lab.setup, boot: lab.boot, shutdown: lab.shutdown }, true),
    ...extras.map((machine) => machineSpec(machine, machine, false)),
  ];
  const minutes = lab.minutes && lab.minutes > 0 ? lab.minutes : 30;
  const [shortest, longest] = LIMITS.timeLimitSeconds;
  const request: SessionRequest = {
    lab: options.version ? { slug: lab.slug, version: options.version } : { slug: lab.slug },
    learner: options.learner,
    machines,
    network: extras.length ? "private" : "none",
    time_limit_seconds: options.timeLimitSeconds ?? Math.min(longest, Math.max(1800, shortest, minutes * 2 * 60)),
  };
  if (options.idleSeconds !== undefined) request.idle_seconds = options.idleSeconds;
  if (options.exclusive) request.exclusive = true;
  return request;
}

const bytes = (text: string | undefined): number => (text ? new TextEncoder().encode(text).length : 0);

/** What would stop Community Cloud from running this lab. Empty when it can. */
export function checkLab(lab: EdoraxLab): string[] {
  const problems: string[] = [];
  const machines: (EdoraxMachine & { setup?: string; boot?: string; shutdown?: string })[] = [
    { ...lab.machine, setup: lab.setup, boot: lab.boot, shutdown: lab.shutdown },
    ...(lab.machines ?? []),
  ];
  if (machines.length > LIMITS.machines) problems.push(`A lab has at most ${LIMITS.machines} machines; this one has ${machines.length}`);
  const seen = new Set<string>();
  for (const m of machines) {
    const who = `Machine ${m.name || "(no name)"}`;
    if (!NAME.test(m.name ?? "")) problems.push(`${who}: the name must be a lowercase hostname`);
    if (seen.has(m.name)) problems.push(`${who}: two machines share this name`);
    seen.add(m.name);
    if (!m.image || /:latest$/.test(m.image) || !/[:@]/.test(m.image.split("/").pop() ?? "")) {
      problems.push(`${who}: the image must be pinned by tag or digest, not latest`);
    }
    const [lowMem, highMem] = m.vm ? LIMITS.vmMemoryMb : LIMITS.memoryMb;
    if (m.memoryMb !== undefined && (m.memoryMb < lowMem || m.memoryMb > highMem)) {
      problems.push(`${who}: memory must be ${lowMem} to ${highMem} MB${m.vm ? "" : " (up to 4096 with vm)"}`);
    }
    const [lowCpu, highCpu] = LIMITS.cpus;
    if (m.cpus !== undefined && (m.cpus < lowCpu || m.cpus > highCpu || (m.cpus * 2) % 1 !== 0)) {
      problems.push(`${who}: CPUs must be ${lowCpu} to ${highCpu}, in halves`);
    }
    const [lowPids, highPids] = LIMITS.pids;
    if (m.pids !== undefined && (m.pids < lowPids || m.pids > highPids)) problems.push(`${who}: processes must be ${lowPids} to ${highPids}`);
    for (const cap of m.capabilities ?? []) {
      if (!(LIMITS.capabilities as readonly string[]).includes(cap)) problems.push(`${who}: the capability ${cap} is not allowed`);
    }
    for (const name of m.packages ?? []) {
      if (!PACKAGE.test(name)) problems.push(`${who}: "${name}" is not a package name`);
    }
    for (const [part, text] of Object.entries({ build: m.build, setup: m.setup, boot: m.boot, shutdown: m.shutdown })) {
      if (bytes(text) > LIMITS.scriptBytes) problems.push(`${who}: the ${part} script is larger than 64 KB`);
    }
  }
  for (const step of lab.steps) {
    for (const check of step.checks ?? []) {
      if (check.on && !seen.has(check.on)) problems.push(`Step ${step.id}: check ${check.id} runs on ${check.on}, which is not a machine of this lab`);
    }
    for (const mistake of step.mistakes ?? []) {
      if (mistake.on && !seen.has(mistake.on)) problems.push(`Step ${step.id}: a mistake runs on ${mistake.on}, which is not a machine of this lab`);
    }
  }
  return problems;
}

/** Runs many scripts through exec (LabsClient.execAll). True for each run that exited 0 in time. */
async function runAll(client: LabsClient, sessionId: string, runs: ExecRun[]): Promise<boolean[]> {
  return (await client.execAll(sessionId, runs)).map((result) => result.exit_code === 0 && !result.timed_out);
}

/**
 * Runs the checks of these steps against the session's machines, as they are
 * now, and evaluates them the way Edorax's runtimes do: a step passes when it
 * is not a quiz, has checks, and every check passes. A failing step is also
 * asked about its listed mistakes, unless mistakes is false.
 */
export async function runSteps(
  client: LabsClient,
  sessionId: string,
  steps: EdoraxStep[],
  options: { mistakes?: boolean } = {},
): Promise<StepResult[]> {
  const all = steps.flatMap((step) => (step.checks ?? []).map((check) => ({ step, check })));
  const checkRuns: ExecRun[] = all.map(({ check }) => ({
    ...(check.on ? { machine: check.on } : {}),
    script: check.run,
    timeout_seconds: CHECK_SECONDS,
  }));
  const passed = await runAll(client, sessionId, checkRuns);
  const results: StepResult[] = steps.map((step) => {
    const checks = (step.checks ?? []).map((check) => {
      const ok = passed[all.findIndex((item) => item.check === check)] === true;
      return { id: check.id, label: check.label, passed: ok, message: ok ? "" : check.fail };
    });
    return { stepId: step.id, passed: !step.quiz && checks.length > 0 && checks.every((check) => check.passed), checks };
  });
  if (options.mistakes === false) return results;
  const asked = results
    .filter((result) => !result.passed)
    .flatMap((result) => (steps.find((step) => step.id === result.stepId)?.mistakes ?? []).map((mistake) => ({ result, mistake })));
  if (asked.length) {
    const hit = await runAll(
      client,
      sessionId,
      asked.map(({ mistake }) => ({ ...(mistake.on ? { machine: mistake.on } : {}), script: mistake.when, timeout_seconds: CHECK_SECONDS })),
    );
    asked.forEach(({ result, mistake }, index) => {
      if (!result.mistake && hit[index]) result.mistake = mistake.say;
    });
  }
  return results;
}

/** What a learner's browser may see of a session: no learner id, no internals. */
export interface SessionView {
  id: string;
  state: Session["state"];
  progress?: Session["progress"];
  expiresAt: string;
  error?: string;
}

export function sessionView(session: Session): SessionView {
  const view: SessionView = { id: session.id, state: session.state, expiresAt: session.expires_at };
  if (session.progress) view.progress = session.progress;
  if (session.error) view.error = session.error;
  return view;
}

export interface HostedLabsOptions {
  client: LabsClient;
  /** The lab file for a slug, from your own store. Null when there is none. */
  findLab: (slug: string) => EdoraxLab | null | Promise<EdoraxLab | null>;
  /** The version to send with a lab, for example your content hash. */
  versionOf?: (lab: EdoraxLab) => string | undefined;
  /**
   * Called after check() with the steps that passed, when any did: the
   * platform can save progress from results its own server saw, instead of
   * trusting what the browser reports. An error here fails the check call.
   */
  onPassed?: (learner: string, slug: string, stepIds: string[]) => void | Promise<void>;
  /**
   * Default true: starting a lab ends the learner's live sessions of other
   * labs, so a learner who moves on does not hold machines for a lab they
   * left. False lets a learner keep several labs running.
   */
  oneLabPerLearner?: boolean;
}

/**
 * The server side of hosted labs for Edorax: what its own routes call after
 * they have checked the learner may open the lab (signed in, enrolled). Labs
 * come from findLab, never from the browser, so checks and solutions stay on
 * the server. Every call that names a session first checks it belongs to that
 * learner, so one learner cannot use another's session id.
 */
export class HostedLabs {
  readonly #client: LabsClient;
  readonly #findLab: HostedLabsOptions["findLab"];
  readonly #versionOf: HostedLabsOptions["versionOf"];
  readonly #onPassed: HostedLabsOptions["onPassed"];
  readonly #exclusive: boolean;

  constructor(options: HostedLabsOptions) {
    this.#client = options.client;
    this.#findLab = options.findLab;
    this.#versionOf = options.versionOf;
    this.#onPassed = options.onPassed;
    this.#exclusive = options.oneLabPerLearner !== false;
  }

  /**
   * Starts the learner's session of this lab, or answers the live one. A live session its idle
   * limit stopped is started again: its machines kept their disks, so the learner's work is there.
   */
  async start(learner: string, slug: string, options: { idempotencyKey?: string } = {}): Promise<SessionView> {
    const lab = await this.#lab(slug);
    const problems = checkLab(lab);
    if (problems.length) throw new LabsError(problems.join("; "), 400, "invalid_request");
    const version = this.#versionOf?.(lab);
    const request = toSessionRequest(lab, { learner, exclusive: this.#exclusive, ...(version ? { version } : {}) });
    const { session } = await this.#client.createSession(request, options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {});
    if (session.state === "stopped") return sessionView(await this.#client.startSession(session.id));
    return sessionView(session);
  }

  async status(learner: string, sessionId: string): Promise<SessionView> {
    return sessionView(await this.#owned(learner, sessionId));
  }

  /** Runs these steps' checks on the server and evaluates them. */
  async check(learner: string, sessionId: string, stepIds: string[], options: { mistakes?: boolean } = {}): Promise<StepResult[]> {
    const session = await this.#owned(learner, sessionId);
    if (session.state !== "ready") throw new LabsError(`The lab session is ${session.state}`, 409, "not_ready");
    const lab = await this.#lab(session.lab.slug);
    const steps = stepIds.map((id) => {
      const step = lab.steps.find((s) => s.id === id);
      if (!step) throw new LabsError(`The lab has no step ${id}`, 400, "invalid_request", "stepIds");
      return step;
    });
    const results = await runSteps(this.#client, sessionId, steps, options);
    const passed = results.filter((result) => result.passed).map((result) => result.stepId);
    if (passed.length && this.#onPassed) await this.#onPassed(learner, lab.slug, passed);
    return results;
  }

  /** A single-use terminal address for the learner's browser. */
  async terminal(learner: string, sessionId: string, size: { cols?: number; rows?: number; machine?: string } = {}): Promise<{ url: string }> {
    await this.#owned(learner, sessionId);
    const { url } = await this.#client.createTerminal(sessionId, size);
    return { url };
  }

  async stop(learner: string, sessionId: string): Promise<void> {
    await this.#owned(learner, sessionId);
    await this.#client.deleteSession(sessionId);
  }

  async #owned(learner: string, sessionId: string): Promise<Session> {
    const session = await this.#client.getSession(sessionId);
    if (session.learner !== learner) throw new LabsError("No such lab session", 404, "not_found");
    return session;
  }

  async #lab(slug: string): Promise<EdoraxLab> {
    const lab = await this.#findLab(slug);
    if (!lab) throw new LabsError(`No lab ${slug}`, 404, "not_found");
    return lab;
  }
}
