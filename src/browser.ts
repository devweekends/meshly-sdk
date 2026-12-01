// The browser side of hosted labs: a runtime with the same methods as Edorax's
// BrowserLabRuntime (start, openTerminal, check, stop), so its lab page can run
// a hosted lab the way it runs a browser lab. It talks only to the platform's
// own server, which holds the service key, and opens the terminal with a
// single-use address that server hands out.

import type { SessionView, StepResult } from "./edorax.ts";
import { TERM_DATA, TERM_EXIT, TERM_RESIZE, decodeFrame, encodeFrame } from "./frames.ts";

export type { SessionView, StepResult } from "./edorax.ts";
export { TERM_DATA, TERM_EXIT, TERM_RESIZE, decodeFrame, encodeFrame } from "./frames.ts";

/** The stages the lab page shows while a lab starts: the same names as BrowserLabRuntime's. */
export type HostedLabStage = "support" | "download" | "boot" | "setup" | "ready";

/** The terminal, shaped like the one Edorax's lab page already reads (unkernel's Pty). */
export interface HostedPty {
  /** What the machine prints. Ends when the shell ends or the connection drops. */
  output: ReadableStream<Uint8Array>;
  write(data: string): Promise<void>;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
  /** The shell's exit code, or null when the connection ended without one. */
  exited: Promise<number | null>;
}

/** The calls the runtime makes to the platform's own server. */
export interface HostedLabApi {
  start(): Promise<SessionView>;
  status(sessionId: string): Promise<SessionView>;
  check(sessionId: string, stepIds: string[], options: { mistakes: boolean }): Promise<StepResult[]>;
  terminal(sessionId: string, cols: number, rows: number): Promise<{ url: string }>;
  stop(sessionId: string): Promise<void>;
}

export interface FetchApiOptions {
  /** Headers for every call, for example the learner's Authorization. */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /** Default "include", so cookies go along. */
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

/**
 * A HostedLabApi over fetch, for routes laid out like this under `base`
 * (for example /api/v1/shell-labs/hosted):
 *   POST   {base}/{slug}/start              -> SessionView
 *   GET    {base}/sessions/{id}             -> SessionView
 *   POST   {base}/sessions/{id}/check       {stepIds, mistakes} -> StepResult[]
 *   POST   {base}/sessions/{id}/terminal    {cols, rows} -> {url}
 *   DELETE {base}/sessions/{id}
 */
export function fetchApi(base: string, slug: string, options: FetchApiOptions = {}): HostedLabApi {
  const root = base.replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const headers: Record<string, string> = { accept: "application/json", ...(await options.headers?.()) };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await doFetch(root + path, {
      method,
      headers,
      credentials: options.credentials ?? "include",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      // Not JSON: the status says enough.
    }
    if (!res.ok) {
      const message = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `The lab server answered ${res.status}`;
      throw new Error(message);
    }
    return data as T;
  };
  const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;
  return {
    start: () => call<SessionView>("POST", `/${encodeURIComponent(slug)}/start`, {}),
    status: (id) => call<SessionView>("GET", session(id)),
    check: (id, stepIds, opts) => call<StepResult[]>("POST", `${session(id)}/check`, { stepIds, mistakes: opts.mistakes }),
    terminal: (id, cols, rows) => call<{ url: string }>("POST", `${session(id)}/terminal`, { cols, rows }),
    stop: async (id) => {
      await call<unknown>("DELETE", session(id));
    },
  };
}

function stageOf(view: SessionView): HostedLabStage {
  switch (view.progress?.step) {
    case "place":
    case "boot":
      return "boot";
    case "setup":
      return "setup";
    case "ready":
      return "ready";
    default:
      return "download"; // queued, or the image is being baked or fetched
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface HostedLabRuntimeOptions {
  /** Between status polls while the lab starts, in ms. Default 1000. */
  pollMs?: number;
  /** Default 10 minutes: a first start may bake the image. */
  startTimeoutMs?: number;
  /** The WebSocket class to use. The global one by default. */
  WebSocket?: typeof WebSocket;
}

/** Runs a lab on Community Cloud. Use it where the page would use BrowserLabRuntime. */
export class HostedLabRuntime {
  readonly #api: HostedLabApi;
  readonly #pollMs: number;
  readonly #startTimeoutMs: number;
  readonly #WebSocket: typeof WebSocket | undefined;
  #session: SessionView | null = null;
  #queue: Promise<unknown> = Promise.resolve();
  /** Where the machine runs. BrowserLabRuntime says "worker" or "page". */
  mode: "hosted" | null = null;

  constructor(api: HostedLabApi, options: HostedLabRuntimeOptions = {}) {
    this.#api = api;
    this.#pollMs = Math.max(100, options.pollMs ?? 1000);
    this.#startTimeoutMs = options.startTimeoutMs ?? 600_000;
    this.#WebSocket = options.WebSocket;
  }

  get running(): boolean {
    return this.#session !== null;
  }

  /** The session's id once it is running. */
  get sessionId(): string | null {
    return this.#session?.id ?? null;
  }

  /** One call at a time, so a check never runs in the middle of a start. */
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  #ready(): SessionView {
    if (!this.#session) throw new Error("The lab machine is not running.");
    return this.#session;
  }

  /** Starts the lab (or picks up the learner's live session of it) and waits until it is ready. */
  start(onStage: (stage: HostedLabStage) => void): Promise<void> {
    return this.#serial(async () => {
      if (this.#session) return;
      onStage("support");
      if (!(this.#WebSocket ?? globalThis.WebSocket)) throw new Error("This browser cannot open the lab's terminal.");
      onStage("download");
      let view = await this.#api.start();
      let shown: HostedLabStage = "download";
      const deadline = Date.now() + this.#startTimeoutMs;
      while (view.state !== "ready") {
        if (view.state !== "starting") {
          throw new Error(view.error ? `The lab could not start: ${view.error}` : `The lab machine is ${view.state}.`);
        }
        const stage = stageOf(view);
        if (stage !== shown && stage !== "ready") {
          onStage(stage);
          shown = stage;
        }
        if (Date.now() > deadline) throw new Error("The lab took too long to start.");
        await wait(this.#pollMs);
        view = await this.#api.status(view.id);
      }
      this.#session = view;
      this.mode = "hosted";
      onStage("ready");
    });
  }

  /** A login shell as root on the main machine, as BrowserLabRuntime opens. */
  async openTerminal(cols: number, rows: number): Promise<HostedPty> {
    const session = this.#ready();
    const { url } = await this.#api.terminal(session.id, cols, rows);
    return connectTerminal(url, this.#WebSocket ? { WebSocket: this.#WebSocket } : {});
  }

  /** Runs the checks of these steps on the server. Only the step ids leave the page. */
  check(steps: { id: string }[], options: { mistakes?: boolean } = {}): Promise<StepResult[]> {
    return this.#serial(() => this.#api.check(this.#ready().id, steps.map((step) => step.id), { mistakes: options.mistakes !== false }));
  }

  /** Ends the session: the next start gives fresh machines. */
  async stop(): Promise<void> {
    const session = this.#session;
    this.#session = null;
    this.mode = null;
    if (session) await this.#api.stop(session.id).catch(() => undefined);
  }
}

/** Opens a terminal address from createTerminal and speaks its frames. */
export function connectTerminal(url: string, options: { WebSocket?: typeof WebSocket } = {}): Promise<HostedPty> {
  const Socket = options.WebSocket ?? globalThis.WebSocket;
  return new Promise((resolve, reject) => {
    const socket = new Socket(url);
    socket.binaryType = "arraybuffer";
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let settle: (code: number | null) => void = () => undefined;
    const exited = new Promise<number | null>((done) => {
      settle = done;
    });
    let exitCode: number | null = null;
    let opened = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      try {
        controller?.close();
      } catch {
        // The page already cancelled the stream.
      }
      settle(exitCode);
    };
    const output = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
      cancel() {
        socket.close();
        finish();
      },
    });
    const send = (type: number, payload: Uint8Array) => {
      if (socket.readyState === 1) socket.send(encodeFrame(type, payload));
    };
    const pty: HostedPty = {
      output,
      exited,
      write: async (data) => send(TERM_DATA, encoder.encode(data)),
      resize: (cols, rows) => send(TERM_RESIZE, encoder.encode(JSON.stringify({ cols, rows }))),
      close: async () => {
        socket.close();
        finish();
      },
    };
    socket.onopen = () => {
      opened = true;
      resolve(pty);
    };
    socket.onerror = () => {
      if (!opened) reject(new Error("The terminal could not connect."));
    };
    socket.onclose = () => {
      if (!opened) reject(new Error("The terminal could not connect."));
      finish();
    };
    socket.onmessage = (event: MessageEvent) => {
      if (finished || !(event.data instanceof ArrayBuffer)) return;
      const frame = decodeFrame(event.data);
      if (!frame) return;
      if (frame.type === TERM_DATA) {
        controller?.enqueue(frame.payload.slice());
      } else if (frame.type === TERM_EXIT) {
        try {
          const code: unknown = JSON.parse(decoder.decode(frame.payload)).code;
          exitCode = typeof code === "number" ? code : null;
        } catch {
          exitCode = null;
        }
        socket.close();
        finish();
      }
    };
  });
}
