import { LabsError, errorFromResponse } from "./errors.ts";
import { LIMITS } from "./types.ts";
import type {
  ExecResult,
  ExecRun,
  Image,
  ImageRequest,
  Session,
  SessionRequest,
  Terminal,
  TerminalRequest,
} from "./types.ts";

export interface LabsClientOptions {
  /** The API's base address, for example https://meshly.vendorzone.tech/labs/v1 */
  baseUrl: string;
  /** The organization's service key (cck_...). Keep it on your server. */
  key: string;
  /** The fetch to use. The global one by default. */
  fetch?: typeof fetch;
  /** How many times a call is tried again after 429, 503 or a lost connection, where that is safe. Default 2. */
  retries?: number;
  /** The longest wait between tries, in ms. Default 5000. */
  maxRetryDelayMs?: number;
  /** The time limit of one try, in ms. Default 30000. */
  timeoutMs?: number;
}

export interface WaitOptions {
  /** Default 10 minutes: a first start may bake the image. */
  timeoutMs?: number;
  /** Between polls, in ms. Default 1000. */
  intervalMs?: number;
  /** Called with each state the session reports while it starts. */
  onProgress?: (session: Session) => void;
  signal?: AbortSignal;
}

/** Which failures a call may be tried again after. */
type Retry = "never" | "busy" | "always";

interface Call {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  idempotencyKey?: string;
  retry: Retry;
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

const newKey = (): string => globalThis.crypto.randomUUID();

/**
 * The Labs API, for a learning platform's server. Every call carries the
 * organization's service key, so never use this in a browser: give the
 * browser HostedLabRuntime (from "@community-cloud/labs/browser") instead.
 */
export class LabsClient {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #retries: number;
  readonly #maxDelay: number;
  readonly #timeout: number;

  constructor(options: LabsClientOptions) {
    if (!options.baseUrl) throw new Error("LabsClient needs baseUrl");
    if (!options.key) throw new Error("LabsClient needs the service key");
    this.#base = options.baseUrl.replace(/\/+$/, "");
    this.#key = options.key;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#retries = Math.max(0, options.retries ?? 2);
    this.#maxDelay = Math.max(0, options.maxRetryDelayMs ?? 5000);
    this.#timeout = Math.max(1, options.timeoutMs ?? 30_000);
  }

  /**
   * Starts a session, or finds the learner's live session of the same lab
   * (then created is false). Safe to call again with the same idempotency key.
   */
  async createSession(request: SessionRequest, options: { idempotencyKey?: string } = {}): Promise<{ session: Session; created: boolean }> {
    const { status, data } = await this.#call<Session>({
      method: "POST",
      path: "/sessions",
      body: request,
      idempotencyKey: options.idempotencyKey ?? newKey(),
      retry: "always",
    });
    return { session: data, created: status === 201 };
  }

  async getSession(id: string): Promise<Session> {
    return (await this.#call<Session>({ method: "GET", path: `/sessions/${enc(id)}`, retry: "always" })).data;
  }

  /** Polls a starting session until it is ready. Throws when it fails, stops, expires or ends. */
  async waitUntilReady(id: string, options: WaitOptions = {}): Promise<Session> {
    const deadline = Date.now() + (options.timeoutMs ?? 600_000);
    const interval = Math.max(100, options.intervalMs ?? 1000);
    for (;;) {
      const session = await this.getSession(id);
      options.onProgress?.(session);
      if (session.state === "ready") return session;
      if (session.state !== "starting") {
        const why = session.error ? `: ${session.error}` : "";
        const code = session.state === "stopped" ? "not_ready" : "gone";
        throw new LabsError(`The lab session is ${session.state}${why}`, 0, code);
      }
      if (Date.now() + interval > deadline) throw new LabsError("The lab session did not get ready in time", 0, "timeout");
      await sleep(interval, options.signal);
    }
  }

  /**
   * Runs scripts in the session's machines and answers one result per run, in
   * order. Not tried again after a lost connection, since a script may already
   * have run.
   */
  async exec(id: string, runs: ExecRun[]): Promise<ExecResult[]> {
    const { data } = await this.#call<{ results: ExecResult[] }>({
      method: "POST",
      path: `/sessions/${enc(id)}/exec`,
      body: { runs },
      retry: "busy",
    });
    if (!Array.isArray(data?.results) || data.results.length !== runs.length) {
      throw new LabsError("The Labs API answered a different number of results than runs", 200, "internal");
    }
    return data.results;
  }

  /**
   * Runs any number of scripts and answers one result per run, in order: in
   * calls of at most 64 runs, and again in a new call for the runs a call had
   * no time left to start (not_run). A call answers within 25 seconds and runs
   * its scripts one at a time, so slow checks would otherwise leave the
   * checks after them no time to run. No result it answers is not_run.
   */
  async execAll(id: string, runs: ExecRun[]): Promise<ExecResult[]> {
    const results: ExecResult[] = new Array(runs.length);
    let waiting = runs.map((_, i) => i);
    while (waiting.length > 0) {
      const batch = waiting.slice(0, LIMITS.execRuns);
      const got = await this.exec(id, batch.map((i) => runs[i] as ExecRun));
      const again: number[] = [];
      got.forEach((result, j) => {
        const i = batch[j] as number;
        if (result.not_run) again.push(i);
        else results[i] = result;
      });
      if (again.length === batch.length) {
        throw new LabsError("The Labs API ran none of the runs it was sent", 200, "internal");
      }
      waiting = [...again, ...waiting.slice(batch.length)];
    }
    return results;
  }

  /** A single-use terminal address for the browser, valid for 60 seconds. */
  async createTerminal(id: string, request: TerminalRequest = {}): Promise<Terminal> {
    return (await this.#call<Terminal>({ method: "POST", path: `/sessions/${enc(id)}/terminals`, body: request, retry: "always" })).data;
  }

  async stopSession(id: string): Promise<Session> {
    return (await this.#call<Session>({ method: "POST", path: `/sessions/${enc(id)}/stop`, retry: "busy" })).data;
  }

  async startSession(id: string): Promise<Session> {
    return (await this.#call<Session>({ method: "POST", path: `/sessions/${enc(id)}/start`, retry: "busy" })).data;
  }

  async resetSession(id: string): Promise<Session> {
    return (await this.#call<Session>({ method: "POST", path: `/sessions/${enc(id)}/reset`, retry: "busy" })).data;
  }

  /** Ends the session and throws its machines away. Ending an ended session is fine. */
  async deleteSession(id: string): Promise<void> {
    await this.#call<void>({ method: "DELETE", path: `/sessions/${enc(id)}`, retry: "always" });
  }

  /** Bakes a lab image ahead of time, for example when a lab is published. */
  async bakeImage(request: ImageRequest, options: { idempotencyKey?: string } = {}): Promise<Image> {
    return (
      await this.#call<Image>({
        method: "POST",
        path: "/images",
        body: request,
        idempotencyKey: options.idempotencyKey ?? newKey(),
        retry: "always",
      })
    ).data;
  }

  async getImage(id: string): Promise<Image> {
    return (await this.#call<Image>({ method: "GET", path: `/images/${enc(id)}`, retry: "always" })).data;
  }

  async #call<T>(call: Call): Promise<{ status: number; data: T }> {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${this.#key}`, accept: "application/json" };
      if (call.body !== undefined) headers["content-type"] = "application/json";
      if (call.idempotencyKey) headers["idempotency-key"] = call.idempotencyKey;
      let res: Response;
      try {
        res = await this.#fetch(this.#base + call.path, {
          method: call.method,
          headers,
          body: call.body === undefined ? undefined : JSON.stringify(call.body),
          signal: AbortSignal.timeout(this.#timeout),
        });
      } catch (error) {
        if (call.retry === "always" && attempt < this.#retries) {
          await sleep(this.#backoff(attempt));
          continue;
        }
        const why = error instanceof Error ? error.message : String(error);
        throw new LabsError(`The Labs API could not be reached: ${why}`, 0, "network");
      }
      if (res.ok) {
        const text = res.status === 204 ? "" : await res.text();
        return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
      }
      const error = await errorFromResponse(res);
      const busy = res.status === 429 || res.status === 503;
      if (busy && call.retry !== "never" && attempt < this.#retries) {
        const wait = error.retryAfter === undefined ? this.#backoff(attempt) : error.retryAfter * 1000;
        await sleep(Math.min(this.#maxDelay, wait));
        continue;
      }
      throw error;
    }
  }

  #backoff(attempt: number): number {
    const base = Math.min(this.#maxDelay, 250 * 2 ** attempt);
    return base / 2 + Math.random() * (base / 2);
  }
}

const enc = encodeURIComponent;
