// The sandbox API (contracts/sandbox-api.yaml): throw-away Linux microVMs for
// AI agents and scripts. A person makes a sandbox key (sbk_...) on the
// dashboard's Sandboxes page; their code starts sandboxes with it, runs
// commands, moves files in and out, and ends them.

/**
 * A built-in template's name, or one of yours from a Dockerfile
 * (buildTemplate, decision 0065): "my-app" for its newest ready version,
 * "my-app:3" for that one.
 */
export type SandboxTemplateName = "base" | "python" | "node" | "browser" | (string & {});

/** pausing and paused: pause() was called (decision 0061); resume() carries on. */
export type SandboxState = "starting" | "running" | "pausing" | "paused" | "ended" | "failed";

/**
 * The websites a sandbox may reach (decision 0049). A sandbox has every
 * website unless it says otherwise (decision 0081), and its internet always
 * leaves from Meshly's gateway, never from the machine it runs on.
 */
export interface SandboxInternet {
  /**
   * Websites by name: "pypi.org" is that name only, "*.github.com" its
   * subdomains (not github.com itself), and "*" every website. At most 100;
   * no IP addresses or URLs. Empty: no internet.
   */
  allow: string[];
}

/** A sandbox as the API shows it. */
export interface SandboxData {
  id: string;
  /** The built-in template's name, one of yours as "name:version" (decision 0065), or "custom". */
  template: string;
  image: string;
  state: SandboxState;
  /** While it starts: the step (queued, image, boot, setup), how far, and a word on it. */
  progress?: { step: string; percent: number; detail?: string };
  /**
   * An ended sandbox: deleted, timeout (its time was up), no_credits, or
   * paused_too_long (it was paused for 7 days).
   */
  end_reason?: "deleted" | "timeout" | "no_credits" | "paused_too_long";
  memory_mb: number;
  cpus: number;
  timeout_seconds: number;
  /** What its time running out does: end it, or pause it. */
  on_timeout: "end" | "pause";
  created_at: string;
  /** A running sandbox: when its time runs out unless it is changed. A paused one: when it ends unless it is resumed. */
  expires_at?: string;
  /** A pausing or paused sandbox: since when. */
  paused_at?: string;
  /** A paused sandbox: the memory it saved, in MB, billed as a snapshot while it is kept. */
  paused_mb?: number;
  ended_at?: string;
  /** A failed sandbox: why. */
  error?: string;
  metadata?: Record<string, string>;
  /** Its internet, when it has some: the websites it may reach, and the last names it asked for that were turned away. */
  internet?: { allow: string[]; blocked?: string[] };
  /** Its shared ports' links (preview(); decision 0062). */
  previews?: SandboxPreview[];
  /** The names of the API keys it was made with (decision 0063). */
  secrets?: string[];
  /** With a fixed outgoing address: the address websites see its connections come from, its gateway's (decision 0064). */
  outgoing_address?: string;
  /** Your volumes it has, and where (decision 0066). */
  volumes?: { name: string; path: string }[];
  /**
   * What losing its machine does to it (decision 0067): it fails, or it
   * starts again on another machine ("restart": state goes back to starting).
   */
  on_machine_loss?: "fail" | "restart";
  /** How often it started again on another machine. */
  restarts?: number;
}

/**
 * One of your volumes (decision 0066): a disk that outlives sandboxes. What a
 * sandbox writes to it is there for the next sandbox made with it.
 */
export interface SandboxVolume {
  name: string;
  size_gb: number;
  /**
   * new: no sandbox has had it yet, so it holds nothing; ready: it holds what
   * sandboxes wrote to it; in_use: the sandbox in sandbox has it now (one at
   * a time).
   */
  state: "new" | "ready" | "in_use";
  sandbox?: string;
  /** Why no sandbox can have it now (its machine is offline, say). */
  unavailable?: string;
  created_at: string;
  last_used_at?: string;
  /**
   * When its newest copy off its machine was made (decision 0067): if that
   * machine dies, the volume moves to another as it was then.
   */
  copied_at?: string;
}

/**
 * One of your API keys (decision 0063), without its value: that is never
 * shown again.
 */
export interface SandboxSecret {
  name: string;
  /** The websites it is for: api.openai.com, or *.example.com. */
  hosts: string[];
  created_at: string;
  updated_at: string;
}

/**
 * A shared port of a sandbox and its link (decision 0062): anyone with the
 * link can open the website or API that listens on that port inside it,
 * while it runs.
 */
export interface SandboxPreview {
  port: number;
  /** The link, such as https://5173-sbx....meshlycloud.com/. Not to be guessed: share it with whoever should see the site. */
  url: string;
  /** A dev server: it sees localhost:PORT as the host it was asked for. */
  dev?: boolean;
  /** Only these addresses or ranges may open it; none: anyone with the link. */
  allow?: string[];
}

export interface SandboxTemplate {
  name: string;
  description: string;
  image: string;
  packages?: string[];
  /** The memory and CPUs a sandbox of it gets unless it asks for others. */
  memory_mb: number;
  cpus: number;
  /** The least memory it runs with (browser: 1024). */
  min_memory_mb?: number;
  /** In the list of all (templates()): "built-in". */
  kind?: "built-in";
}

/** One build of one of your templates (decision 0065). */
export interface TemplateVersion {
  version: number;
  /** building, then ready or failed. */
  state: "building" | "ready" | "failed";
  /** Why it failed. */
  error?: string;
  /** While it builds: its step, as a sandbox's start says it. */
  progress?: { step: string; percent?: number; detail?: string };
  created_at: string;
  built_at?: string;
}

/** One of your templates, made from a Dockerfile (decision 0065). */
export interface YourTemplate {
  name: string;
  kind: "yours";
  description: string;
  /** Its Dockerfile's last stage's base image. */
  image: string;
  memory_mb: number;
  cpus: number;
  /** Never set: its sandboxes may be any size. (Here so the list of all templates reads alike.) */
  min_memory_mb?: undefined;
  /** ready when a version is (version), else its newest version's state. */
  state: "building" | "ready" | "failed";
  /** The version sandboxes get: the newest ready one (0: none yet). */
  version: number;
  /** The newest version, which may be building or have failed while an older one is in use. */
  latest: TemplateVersion;
  /** Only from getTemplate(): what its newest version was made from, its build's output and all its versions. */
  dockerfile?: string;
  files?: Record<string, string>;
  start?: string;
  ready?: string;
  log?: string;
  versions?: TemplateVersion[];
  created_at: string;
  updated_at: string;
}

/** A template's new version (buildTemplate). */
export interface BuildTemplateRequest {
  /** A Dockerfile: each FROM an image pinned by tag or digest. RUN lines have the internet. */
  dockerfile: string;
  /** Text files beside it, by path (app/main.py), for its COPY and ADD lines. At most 100, 1 MB in all. */
  files?: Record<string, string>;
  description?: string;
  /** Its sandboxes' size unless they ask for another: 512 (default), 1024, 2048 or 4096; 1 (default) or 2 CPUs. */
  memoryMb?: number;
  cpus?: number;
  /** A program started (in /work) before its snapshot, so its sandboxes start with it running: a server, for example. */
  start?: string;
  /** A command tried each second until it succeeds (up to 2 minutes) before the snapshot: curl -sf localhost:8000. */
  ready?: string;
}

/** A template's build that failed: its error and the end of its output. */
export class TemplateBuildError extends Error {
  readonly template: YourTemplate;
  readonly log: string;
  constructor(template: YourTemplate) {
    super(`The template ${template.name}'s version ${template.latest.version} failed to build: ${template.latest.error ?? "no reason given"}`);
    this.name = "TemplateBuildError";
    this.template = template;
    this.log = template.log ?? "";
  }
}

export interface CreateSandboxRequest {
  /** A built-in template (default base), or one of yours ("my-app", "my-app:3"); for a custom image, leave it out and give image. */
  template?: SandboxTemplateName;
  /** A custom template: any image with a tag or digest, for example docker.io/library/golang:1.24. */
  image?: string;
  /** A custom template: system packages installed into it (with internet) when it is made. */
  packages?: string[];
  /** A custom template: a shell script run once (with internet) when it is made. */
  build?: string;
  /** 512, 1024, 2048 or 4096. Default the template's: 512, and 2048 for browser (which needs 1024 or more). */
  memoryMb?: number;
  /** 1 or 2. Default the template's: 1, and 2 for browser. */
  cpus?: number;
  /** How long it lives once running, 10 to 86400 (a day). Default 300. */
  timeoutSeconds?: number;
  /**
   * What its time running out does: "end" it (the default), or "pause" it, so
   * resume() carries on later. A paused sandbox is kept 7 days.
   */
  onTimeout?: "end" | "pause";
  metadata?: Record<string, string>;
  /**
   * The websites it may reach. Default every website, through Meshly's
   * gateway (decision 0081); false: no internet. Where no gateway runs, one
   * made without saying starts with none, and one that lists websites fails
   * with not_supported.
   */
  internet?: SandboxInternet | boolean;
  /**
   * Names of your API keys (sandboxes.secrets.set()) its programs may use
   * (decision 0063). Each one's variable holds a placeholder, never the key;
   * its machine puts the key in its HTTPS calls to the key's websites, which
   * it may reach even when they aren't on its internet list.
   */
  secrets?: string[];
  /**
   * Its internet leaves from its gateway's fixed address (data.outgoing_address),
   * wherever it runs, never its machine's (decision 0064). Every sandbox's
   * does now (decision 0081), so this only makes sure it has the internet.
   * Fails with not_supported where the platform has no gateway.
   */
  fixedAddress?: boolean;
  /**
   * Your volumes it has (decision 0066), by where it has them: { "/data":
   * "my-data" } mounts the volume my-data at /data. At most 2. A volume is
   * in one sandbox at a time, and is kept on the machine where its first
   * sandbox ran: later ones run there too (if that machine dies, the volume
   * moves to another as its newest copy left it, about a minute old).
   */
  volumes?: Record<string, string>;
  /**
   * What losing its machine does to it (decision 0067): "fail" (the
   * default), or "restart": it starts again on another machine, from its
   * template, with its volumes as their newest copies left them. What it had
   * in memory and outside its volumes is lost; its id, links and keys stay.
   */
  onMachineLoss?: "fail" | "restart";
}

export interface SandboxesOptions {
  /** The API's base address, for example https://meshlycloud.com/sandbox/v1 (the dashboard shows it). */
  baseUrl: string;
  /** A sandbox key (sbk_...). Keep it on your server. */
  key: string;
  /** The fetch to use. The global one by default. */
  fetch?: typeof fetch;
  /** How many times a call is tried again after 429, 503 or a lost connection, where that is safe. Default 2. */
  retries?: number;
  /** The longest wait between tries, in ms. Default 5000. */
  maxRetryDelayMs?: number;
  /** The time limit of a call that is not a command or a file, in ms. Default 30000. */
  timeoutMs?: number;
}

export interface CreateOptions {
  /** Wait until it runs (the default), or answer as soon as it is made. */
  wait?: boolean;
  /** How long to wait. Default 20 minutes: a custom template's first start makes the template. */
  waitTimeoutMs?: number;
  /** Called with each state it reports while it starts. */
  onProgress?: (sandbox: SandboxData) => void;
  /** Sent as Idempotency-Key: a create tried again with the same key makes one sandbox. One is made up by default. */
  idempotencyKey?: string;
  signal?: AbortSignal;
}

export interface ExecOptions {
  /** The folder it runs in. Default /work. */
  cwd?: string;
  env?: Record<string, string>;
  /** Given to the command on its standard input. */
  stdin?: string;
  /** Its time limit, in seconds. Default 60, at most the sandbox's time left. */
  timeoutSeconds?: number;
  /** Run as this user instead of root. */
  user?: string;
  /** Output as it comes: then the call streams, and the result's stdout and stderr stay empty. */
  onStdout?: (text: string) => void;
  onStderr?: (text: string) => void;
  signal?: AbortSignal;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** More than 1 MiB of output: the rest was dropped (stream it to get it all). */
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  durationMs: number;
  /** The run's connection was lost: exitCode is -1. */
  error?: string;
}

/** An address for a terminal into a sandbox (Sandbox.terminal). */
export interface PreviewOptions {
  /**
   * A dev server (Vite, webpack) that answers only localhost: it sees
   * localhost:PORT as the host it was asked for. Default false.
   */
  dev?: boolean;
  /**
   * Only these addresses or ranges (such as "203.0.113.0/24") may open it;
   * an empty list: anyone with the link. Left out: as it was. Only on a
   * platform that knows its visitors' addresses (not_supported otherwise).
   */
  allow?: string[];
}

export interface SandboxTerminal {
  /** The wss:// address of its WebSocket, with a ticket that works once. */
  url: string;
  /** When the ticket stops working: a minute after it was made. */
  expiresAt: string;
}

export interface FileEntry {
  name: string;
  path: string;
  type: "file" | "dir" | "link" | "other";
  size: number;
  /** Octal, for example "644". */
  mode: string;
  modified_at: string;
}

export type SandboxErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "not_found"
  | "not_ready"
  | "paused"
  | "pausing"
  | "not_supported"
  | "conflict"
  | "gone"
  | "too_large"
  | "no_credits"
  | "rate_limited"
  | "no_capacity"
  | "unavailable"
  | "not_implemented"
  | "failed"
  | "internal"
  | "network"
  | "timeout"
  | string;

/** A call to the sandbox API that did not succeed. */
export class SandboxError extends Error {
  /** The HTTP status, or 0 when there was no answer. */
  readonly status: number;
  readonly code: SandboxErrorCode;
  /** The field at fault, for invalid_request. */
  readonly field: string | undefined;
  /** Seconds to wait before trying again (429 and 503). */
  readonly retryAfter: number | undefined;
  /** For no_credits: the account's credits now. */
  readonly balance: number | undefined;
  /**
   * For no_credits: the credits the call needed, when the API says. A sandbox
   * holds credits for its whole time limit, so a shorter timeoutSeconds needs fewer.
   */
  readonly needed: number | undefined;
  /** For no_credits: the dashboard page where credits are added. */
  readonly addCreditsUrl: string | undefined;

  constructor(
    message: string,
    status: number,
    code: SandboxErrorCode,
    field?: string,
    retryAfter?: number,
    credits?: { balance?: number; needed?: number; addCreditsUrl?: string },
  ) {
    super(message);
    this.name = "SandboxError";
    this.status = status;
    this.code = code;
    this.field = field;
    this.retryAfter = retryAfter;
    this.balance = credits?.balance;
    this.needed = credits?.needed;
    this.addCreditsUrl = credits?.addCreditsUrl;
  }
}

async function errorOf(res: Response): Promise<SandboxError> {
  let message = `The sandbox API answered ${res.status}`;
  let code: string = res.status === 503 ? "no_capacity" : res.status === 404 ? "not_found" : res.status === 401 ? "unauthorized" : "internal";
  let field: string | undefined;
  const credits: { balance?: number; needed?: number; addCreditsUrl?: string } = {};
  try {
    const b = (await res.json()) as Record<string, unknown>;
    if (typeof b.error === "string" && b.error) message = b.error;
    if (typeof b.code === "string" && b.code) code = b.code;
    if (typeof b.field === "string") field = b.field;
    if (typeof b.balance === "number") credits.balance = b.balance;
    if (typeof b.needed === "number") credits.needed = b.needed;
    if (typeof b.add_credits_url === "string" && b.add_credits_url) credits.addCreditsUrl = b.add_credits_url;
  } catch {
    // Not JSON: keep the status's code.
  }
  const header = res.headers.get("retry-after");
  const seconds = header === null ? NaN : Number(header);
  return new SandboxError(message, res.status, code, field, Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined, credits);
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

const enc = encodeURIComponent;

type Retry = "never" | "busy" | "always";

interface Call {
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  json?: unknown;
  raw?: Uint8Array;
  headers?: Record<string, string>;
  retry: Retry;
  /** No time limit of its own (commands and files): the caller's signal only. */
  long?: boolean;
  signal?: AbortSignal;
}

/**
 * The sandbox API, for your server or your agent's. Every call carries your
 * sandbox key, so never use it in a browser.
 */
export class Sandboxes {
  readonly #base: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #retries: number;
  readonly #maxDelay: number;
  readonly #timeout: number;
  /** Your API keys, which sandboxes use without holding them (decision 0063). */
  readonly secrets: SandboxSecrets;
  /** Your volumes: disks that outlive sandboxes (decision 0066). */
  readonly volumes: SandboxVolumes;

  constructor(options: SandboxesOptions) {
    if (!options.baseUrl) throw new Error("Sandboxes needs baseUrl");
    if (!options.key) throw new Error("Sandboxes needs a sandbox key");
    this.#base = options.baseUrl.replace(/\/+$/, "");
    this.#key = options.key;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#retries = Math.max(0, options.retries ?? 2);
    this.#maxDelay = Math.max(0, options.maxRetryDelayMs ?? 5000);
    this.#timeout = Math.max(1, options.timeoutMs ?? 30_000);
    this.secrets = new SandboxSecrets(this);
    this.volumes = new SandboxVolumes(this);
  }

  /**
   * Starts a sandbox and, unless wait is false, waits until it runs. Throws if
   * it fails to start. When the wait stops early (it doesn't start within
   * waitTimeoutMs, or the signal aborts), the sandbox is ended first.
   */
  async create(request: CreateSandboxRequest = {}, options: CreateOptions = {}): Promise<Sandbox> {
    const body: Record<string, unknown> = {};
    if (request.template !== undefined) body.template = request.template;
    if (request.image !== undefined) body.image = request.image;
    if (request.packages !== undefined) body.packages = request.packages;
    if (request.build !== undefined) body.build = request.build;
    if (request.memoryMb !== undefined) body.memory_mb = request.memoryMb;
    if (request.cpus !== undefined) body.cpus = request.cpus;
    if (request.timeoutSeconds !== undefined) body.timeout_seconds = request.timeoutSeconds;
    if (request.onTimeout !== undefined) body.on_timeout = request.onTimeout;
    if (request.metadata !== undefined) body.metadata = request.metadata;
    if (typeof request.internet === "boolean") body.internet = request.internet;
    else if (request.internet !== undefined) body.internet = { allow: request.internet.allow };
    if (request.secrets !== undefined) body.secrets = request.secrets;
    if (request.fixedAddress) body.fixed_address = true;
    if (request.volumes !== undefined) body.volumes = Object.entries(request.volumes).map(([path, name]) => ({ name, path }));
    if (request.onMachineLoss !== undefined) body.on_machine_loss = request.onMachineLoss;
    const res = await this.call({
      method: "POST",
      path: "/sandboxes",
      json: body,
      headers: { "idempotency-key": options.idempotencyKey ?? globalThis.crypto.randomUUID() },
      retry: "always",
      signal: options.signal,
    });
    const sandbox = new Sandbox(this, (await res.json()) as SandboxData);
    if (options.wait === false) return sandbox;
    try {
      await sandbox.waitUntilRunning({ timeoutMs: options.waitTimeoutMs, onProgress: options.onProgress, signal: options.signal });
    } catch (error) {
      // It didn't start in time, or the wait was aborted: end it, so it doesn't
      // run (and cost credits) with nobody holding it. One that failed or ended
      // has nothing to end.
      if (sandbox.state === "starting") await sandbox.kill().catch(() => {});
      throw error;
    }
    return sandbox;
  }

  /** A sandbox you made before, by its id. */
  async get(id: string): Promise<Sandbox> {
    return new Sandbox(this, await this.data(id));
  }

  /** Your sandboxes that start, run or are paused; with all, also those that ended in the last 24 hours. */
  async list(options: { all?: boolean } = {}): Promise<SandboxData[]> {
    const res = await this.call({ method: "GET", path: "/sandboxes" + (options.all ? "?all=1" : ""), retry: "always" });
    return ((await res.json()) as { sandboxes: SandboxData[] }).sandboxes;
  }

  /** The built-in templates, then yours (kind "yours"). */
  async templates(): Promise<(SandboxTemplate | YourTemplate)[]> {
    const res = await this.call({ method: "GET", path: "/templates", retry: "always" });
    return ((await res.json()) as { templates: (SandboxTemplate | YourTemplate)[] }).templates;
  }

  /**
   * Makes a new version of one of your templates from a Dockerfile and, unless
   * wait is false, waits until it is built (decision 0065). Sandboxes then
   * start from it with create({ template: name }). Throws TemplateBuildError
   * when the build fails, with the end of its output; the version before, if
   * any, stays in use. A machine that runs sandboxes builds it, with the
   * internet for its RUN lines.
   */
  async buildTemplate(
    name: string,
    request: BuildTemplateRequest,
    options: { wait?: boolean; timeoutMs?: number; intervalMs?: number; onProgress?: (t: YourTemplate) => void; signal?: AbortSignal } = {},
  ): Promise<YourTemplate> {
    const json: Record<string, unknown> = { dockerfile: request.dockerfile };
    if (request.files !== undefined) json.files = request.files;
    if (request.description !== undefined) json.description = request.description;
    if (request.memoryMb !== undefined) json.memory_mb = request.memoryMb;
    if (request.cpus !== undefined) json.cpus = request.cpus;
    if (request.start !== undefined) json.start = request.start;
    if (request.ready !== undefined) json.ready = request.ready;
    const res = await this.call({ method: "PUT", path: `/templates/${enc(name)}`, json, retry: "never", signal: options.signal });
    let t = (await res.json()) as YourTemplate;
    if (options.wait === false) return t;
    const version = t.latest.version;
    const deadline = Date.now() + (options.timeoutMs ?? 45 * 60_000);
    const interval = Math.max(50, options.intervalMs ?? 2000);
    for (;;) {
      if (t.latest.version !== version) throw new SandboxError(`The template ${name} has a newer version than ${version}: it was built again or deleted`, 0, "conflict");
      if (t.latest.state === "ready") return t;
      if (t.latest.state === "failed") throw new TemplateBuildError(t.log === undefined ? await this.getTemplate(name) : t);
      options.onProgress?.(t);
      if (Date.now() + interval > deadline) throw new SandboxError(`The template ${name}'s version ${version} did not finish building in time`, 0, "timeout");
      await sleep(interval, options.signal);
      t = await this.getTemplate(name);
    }
  }

  /** One of your templates, with its Dockerfile, its newest build's output and its versions. */
  async getTemplate(name: string): Promise<YourTemplate> {
    const res = await this.call({ method: "GET", path: `/templates/${enc(name)}`, retry: "always" });
    return (await res.json()) as YourTemplate;
  }

  /** Deletes one of your templates, all its versions: sandboxes from it keep running. Deleting one you don't keep is fine. */
  async deleteTemplate(name: string): Promise<void> {
    try {
      await this.call({ method: "DELETE", path: `/templates/${enc(name)}`, retry: "always" });
    } catch (error) {
      if (!(error instanceof SandboxError) || error.code !== "not_found") throw error;
    }
  }

  /** @internal */
  async data(id: string): Promise<SandboxData> {
    return (await (await this.call({ method: "GET", path: `/sandboxes/${enc(id)}`, retry: "always" })).json()) as SandboxData;
  }

  /** @internal One call, tried again where that is safe. Answers the response of a success. */
  async call(call: Call): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${this.#key}`, ...call.headers };
      let body: BodyInit | undefined;
      if (call.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(call.json);
      } else if (call.raw !== undefined) {
        headers["content-type"] = "application/octet-stream";
        body = call.raw as unknown as BodyInit;
      }
      const signals = [call.signal, call.long ? undefined : AbortSignal.timeout(this.#timeout)].filter((s): s is AbortSignal => !!s);
      let res: Response;
      try {
        res = await this.#fetch(this.#base + call.path, {
          method: call.method,
          headers,
          body,
          signal: signals.length ? AbortSignal.any(signals) : undefined,
        });
      } catch (error) {
        if (call.signal?.aborted) throw error;
        if (call.retry === "always" && attempt < this.#retries) {
          await sleep(this.#backoff(attempt));
          continue;
        }
        const why = error instanceof Error ? error.message : String(error);
        const timedOut = error instanceof Error && error.name === "TimeoutError";
        throw new SandboxError(`The sandbox API could not be reached: ${why}`, 0, timedOut ? "timeout" : "network");
      }
      if (res.ok) return res;
      const error = await errorOf(res);
      const busy = res.status === 429 || res.status === 503;
      if (busy && call.retry !== "never" && attempt < this.#retries) {
        const wait = error.retryAfter === undefined ? this.#backoff(attempt) : error.retryAfter * 1000;
        await sleep(Math.min(this.#maxDelay, wait), call.signal);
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

/**
 * Your API keys (decision 0063). A key is kept encrypted with the websites it
 * is for; a sandbox made with secrets: [name] sees a placeholder in that
 * variable, and its machine adds the key to its HTTPS calls to those
 * websites. Keep keys out of prompts: set them from your own code.
 */
export class SandboxSecrets {
  readonly #api: Sandboxes;

  constructor(api: Sandboxes) {
    this.#api = api;
  }

  /**
   * Adds a key, or changes one: a new key needs value and hosts; a key you
   * keep takes either or both. Running sandboxes with it use a new value
   * within seconds.
   */
  async set(name: string, options: { value?: string; hosts?: string[] }): Promise<SandboxSecret> {
    const json: Record<string, unknown> = {};
    if (options.value !== undefined) json.value = options.value;
    if (options.hosts !== undefined) json.hosts = options.hosts;
    const res = await this.#api.call({ method: "PUT", path: `/secrets/${enc(name)}`, json, retry: "always" });
    return (await res.json()) as SandboxSecret;
  }

  /** Your keys' names and websites, by name. */
  async list(): Promise<SandboxSecret[]> {
    const res = await this.#api.call({ method: "GET", path: "/secrets", retry: "always" });
    return ((await res.json()) as { secrets: SandboxSecret[] }).secrets;
  }

  /** Deletes a key: sandboxes with it no longer get it added. Deleting one you don't keep is fine. */
  async delete(name: string): Promise<void> {
    try {
      await this.#api.call({ method: "DELETE", path: `/secrets/${enc(name)}`, retry: "always" });
    } catch (error) {
      if (!(error instanceof SandboxError) || error.code !== "not_found") throw error;
    }
  }
}

/**
 * Your volumes (decision 0066): disks that outlive sandboxes. A sandbox made
 * with volumes: { "/data": name } has the volume at /data; what it writes
 * there is kept for the next sandbox made with it.
 */
export class SandboxVolumes {
  readonly #api: Sandboxes;

  constructor(api: Sandboxes) {
    this.#api = api;
  }

  /** Makes a volume, empty, of sizeGb (1 to 20, default 5). Fails with conflict if you keep one by that name. */
  async create(name: string, options: { sizeGb?: number } = {}): Promise<SandboxVolume> {
    const json: Record<string, unknown> = { name };
    if (options.sizeGb !== undefined) json.size_gb = options.sizeGb;
    const res = await this.#api.call({ method: "POST", path: "/volumes", json, retry: "never" });
    return (await res.json()) as SandboxVolume;
  }

  /** Your volumes, by name. */
  async list(): Promise<SandboxVolume[]> {
    const res = await this.#api.call({ method: "GET", path: "/volumes", retry: "always" });
    return ((await res.json()) as { volumes: SandboxVolume[] }).volumes;
  }

  /** One of your volumes. */
  async get(name: string): Promise<SandboxVolume> {
    const res = await this.#api.call({ method: "GET", path: `/volumes/${enc(name)}`, retry: "always" });
    return (await res.json()) as SandboxVolume;
  }

  /**
   * Deletes a volume and what it holds, for good. Fails with conflict while a
   * sandbox has it. Deleting one you don't keep is fine.
   */
  async delete(name: string): Promise<void> {
    try {
      await this.#api.call({ method: "DELETE", path: `/volumes/${enc(name)}`, retry: "always" });
    } catch (error) {
      if (!(error instanceof SandboxError) || error.code !== "not_found") throw error;
    }
  }
}

/** One sandbox: run commands in it, move files, end it. */
export class Sandbox {
  readonly id: string;
  /** How it was when last seen: refresh() looks again. */
  data: SandboxData;
  readonly files: SandboxFiles;
  readonly #api: Sandboxes;

  constructor(api: Sandboxes, data: SandboxData) {
    this.#api = api;
    this.id = data.id;
    this.data = data;
    this.files = new SandboxFiles(api, data.id);
  }

  get state(): SandboxState {
    return this.data.state;
  }

  async refresh(): Promise<SandboxData> {
    this.data = await this.#api.data(this.id);
    return this.data;
  }

  /** Polls until it runs. Throws when it fails or ends first. */
  async waitUntilRunning(options: { timeoutMs?: number; intervalMs?: number; onProgress?: (s: SandboxData) => void; signal?: AbortSignal } = {}): Promise<SandboxData> {
    const deadline = Date.now() + (options.timeoutMs ?? 20 * 60_000);
    let interval = 200;
    for (;;) {
      if (this.data.state === "running") return this.data;
      if (this.data.state === "pausing" || this.data.state === "paused") {
        throw new SandboxError(`The sandbox ${this.id} is paused: resume() it first`, 0, "paused");
      }
      if (this.data.state !== "starting") {
        const why = this.data.error ? `: ${this.data.error}` : "";
        throw new SandboxError(`The sandbox ${this.id} ${this.data.state === "failed" ? "failed" : "ended"}${why}`, 0, "gone");
      }
      options.onProgress?.(this.data);
      if (Date.now() + interval > deadline) throw new SandboxError(`The sandbox ${this.id} did not start in time`, 0, "timeout");
      await sleep(interval, options.signal);
      interval = Math.min(options.intervalMs ?? 1000, interval * 2);
      await this.refresh();
    }
  }

  /**
   * Runs a command: a string runs with bash -c, an array runs that program
   * with those arguments. Answers its output and exit code; with onStdout or
   * onStderr the output comes to them as it is written instead. Not tried
   * again after a lost connection, since it may already have run.
   */
  async exec(command: string | string[], options: ExecOptions = {}): Promise<ExecResult> {
    const body: Record<string, unknown> = typeof command === "string" ? { command } : { args: command };
    if (options.cwd !== undefined) body.cwd = options.cwd;
    if (options.env !== undefined) body.env = options.env;
    if (options.stdin !== undefined) body.stdin = options.stdin;
    if (options.timeoutSeconds !== undefined) body.timeout_seconds = options.timeoutSeconds;
    if (options.user !== undefined) body.user = options.user;
    const stream = !!(options.onStdout || options.onStderr);
    const res = await this.#api.call({
      method: "POST",
      path: `/sandboxes/${enc(this.id)}/exec` + (stream ? "?stream=1" : ""),
      json: body,
      retry: "busy",
      long: true,
      signal: options.signal,
    });
    if (!stream) {
      // Spaces may come first: the API's keepalive during a long command.
      const r = JSON.parse(await res.text()) as Record<string, unknown>;
      return {
        exitCode: Number(r.exit_code),
        stdout: String(r.stdout ?? ""),
        stderr: String(r.stderr ?? ""),
        stdoutTruncated: !!r.stdout_truncated,
        stderrTruncated: !!r.stderr_truncated,
        timedOut: !!r.timed_out,
        durationMs: Number(r.duration_ms ?? 0),
        ...(r.error ? { error: String(r.error) } : {}),
      };
    }
    const result: ExecResult = { exitCode: -1, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 0 };
    let ended = false;
    for await (const event of ndjson(res)) {
      switch (event.type) {
        case "stdout":
          options.onStdout?.(String(event.data ?? ""));
          break;
        case "stderr":
          options.onStderr?.(String(event.data ?? ""));
          break;
        case "exit":
          result.exitCode = Number(event.exit_code);
          result.timedOut = !!event.timed_out;
          result.durationMs = Number(event.duration_ms ?? 0);
          ended = true;
          break;
        case "error":
          result.error = String(event.error ?? "the run's connection was lost");
          ended = true;
          break;
      }
    }
    if (!ended) result.error = "the stream ended before the command did";
    return result;
  }

  /** Changes how long it lives: timeoutSeconds from now (10 to 86400). */
  async setTimeout(timeoutSeconds: number): Promise<SandboxData> {
    const res = await this.#api.call({
      method: "POST",
      path: `/sandboxes/${enc(this.id)}/timeout`,
      json: { timeout_seconds: timeoutSeconds },
      retry: "always",
    });
    this.data = (await res.json()) as SandboxData;
    return this.data;
  }

  /**
   * Changes the websites it may reach, at once: names as in
   * SandboxInternet, "*" for every website, or an empty list to cut it off.
   * Giving one the internet fails with not_supported where no Meshly gateway
   * runs, and with conflict when its machine can't give it: start a new
   * sandbox instead.
   */
  async setInternet(allow: string[]): Promise<SandboxData> {
    const res = await this.#api.call({
      method: "POST",
      path: `/sandboxes/${enc(this.id)}/internet`,
      json: { allow },
      retry: "always",
    });
    this.data = (await res.json()) as SandboxData;
    return this.data;
  }

  /**
   * A single-use address for a terminal into it while it runs: a root login
   * shell, so a person can watch what your code does there, or help. Open it
   * as a WebSocket within a minute. It needs no key, so a browser can open it:
   * hand it only to someone who may type in the sandbox. Every message is
   * binary, one type byte and then the payload: 0 data (typed, or printed), 1
   * a resize as JSON {cols, rows}, 3 the shell's end as JSON {code, reason?}.
   * Ending the terminal ends the shell, not the sandbox (decision 0053).
   */
  async terminal(options: { cols?: number; rows?: number } = {}): Promise<SandboxTerminal> {
    const res = await this.#api.call({
      method: "POST",
      path: `/sandboxes/${enc(this.id)}/terminals`,
      json: { cols: options.cols, rows: options.rows },
      retry: "always",
    });
    const r = (await res.json()) as { url: string; expires_at: string };
    return { url: r.url, expiresAt: r.expires_at };
  }

  /**
   * Shares a port: a link that opens the website or API listening on it
   * inside the sandbox, from any browser (decision 0062). Start the program
   * first, listening on 0.0.0.0 or localhost. The link works while the
   * sandbox runs (paused, its visitors see a page that says so), and goes
   * when the sandbox ends or closePreview() is called. Sharing a shared port
   * again keeps its link and changes its options. At most 10 per sandbox.
   * It fails with not_supported where the platform or the sandbox's machine
   * can't carry previews.
   */
  async preview(port: number, options: PreviewOptions = {}): Promise<SandboxPreview> {
    const res = await this.#api.call({
      method: "POST",
      path: `/sandboxes/${enc(this.id)}/previews`,
      json: { port, dev: options.dev ?? false, allow: options.allow },
      retry: "always",
    });
    return (await res.json()) as SandboxPreview;
  }

  /** Its shared ports and their links. */
  async previews(): Promise<SandboxPreview[]> {
    const res = await this.#api.call({ method: "GET", path: `/sandboxes/${enc(this.id)}/previews`, retry: "always" });
    return ((await res.json()) as { previews: SandboxPreview[] }).previews;
  }

  /** Stops sharing a port: its link stops working at once. Closing a port that isn't shared is fine. */
  async closePreview(port: number): Promise<void> {
    try {
      await this.#api.call({ method: "DELETE", path: `/sandboxes/${enc(this.id)}/previews/${port}`, retry: "always" });
    } catch (error) {
      if (!(error instanceof SandboxError) || error.code !== "not_found") throw error;
    }
  }

  /**
   * Pauses it (decision 0061): its machine saves its memory and its disk and
   * switches it off, and resume() carries on where it was, with the programs
   * it ran. Its CPUs and memory cost nothing while it is paused; the memory
   * it saved is billed as a snapshot, and it is kept 7 days. Waits until it
   * is saved, unless wait is false. Pausing a paused sandbox is fine.
   */
  async pause(options: { wait?: boolean; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<SandboxData> {
    const res = await this.#api.call({ method: "POST", path: `/sandboxes/${enc(this.id)}/pause`, retry: "always", signal: options.signal });
    this.data = (await res.json()) as SandboxData;
    if (options.wait === false) return this.data;
    const deadline = Date.now() + (options.timeoutMs ?? 3 * 60_000);
    let interval = 250;
    while (this.data.state === "pausing") {
      if (Date.now() + interval > deadline) throw new SandboxError(`The sandbox ${this.id} was not saved in time`, 0, "timeout");
      await sleep(interval, options.signal);
      interval = Math.min(2000, interval * 2);
      await this.refresh();
    }
    if (this.data.state !== "paused") {
      const why = this.data.error ? `: ${this.data.error}` : "";
      throw new SandboxError(`The sandbox ${this.id} ${this.data.state === "failed" ? "failed while pausing" : "ended"}${why}`, 0, "gone");
    }
    return this.data;
  }

  /**
   * Resumes a paused sandbox on the machine that keeps it, with
   * timeoutSeconds of time (default what it had), and waits until it runs
   * unless wait is false. While its machine still saves it, this waits; when
   * that machine is offline or full, it fails with unavailable or
   * no_capacity: try again later. Resuming a running sandbox is fine.
   */
  async resume(options: { timeoutSeconds?: number; wait?: boolean; waitTimeoutMs?: number; signal?: AbortSignal } = {}): Promise<SandboxData> {
    const json = options.timeoutSeconds === undefined ? {} : { timeout_seconds: options.timeoutSeconds };
    const deadline = Date.now() + (options.waitTimeoutMs ?? 3 * 60_000);
    for (;;) {
      try {
        const res = await this.#api.call({ method: "POST", path: `/sandboxes/${enc(this.id)}/resume`, json, retry: "always", signal: options.signal });
        this.data = (await res.json()) as SandboxData;
        break;
      } catch (error) {
        // Still being saved: it can resume once its machine says so.
        if (!(error instanceof SandboxError) || error.code !== "pausing" || Date.now() > deadline) throw error;
        await sleep((error.retryAfter ?? 2) * 1000, options.signal);
      }
    }
    if (options.wait === false) return this.data;
    return this.waitUntilRunning({ timeoutMs: Math.max(1000, deadline - Date.now()), signal: options.signal });
  }

  /** Ends it at once; its files are gone. Ending an ended sandbox is fine. */
  async kill(): Promise<void> {
    await this.#api.call({ method: "DELETE", path: `/sandboxes/${enc(this.id)}`, retry: "always" });
    this.data = { ...this.data, state: "ended", end_reason: this.data.end_reason ?? "deleted" };
  }
}

/** A sandbox's files. A relative path is under /work. */
export class SandboxFiles {
  readonly #api: Sandboxes;
  readonly #id: string;

  constructor(api: Sandboxes, id: string) {
    this.#api = api;
    this.#id = id;
  }

  /** Writes a file (at most 100 MiB), making its folders. mode is octal, for example 0o755. */
  async write(path: string, data: string | Uint8Array, options: { mode?: number; signal?: AbortSignal } = {}): Promise<void> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    let q = `?path=${enc(path)}`;
    if (options.mode !== undefined) q += `&mode=${options.mode.toString(8)}`;
    await this.#api.call({ method: "PUT", path: `/sandboxes/${enc(this.#id)}/files${q}`, raw: bytes, retry: "always", long: true, signal: options.signal });
  }

  async read(path: string, options: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
    const res = await this.#api.call({ method: "GET", path: `/sandboxes/${enc(this.#id)}/files?path=${enc(path)}`, retry: "always", long: true, signal: options.signal });
    return new Uint8Array(await res.arrayBuffer());
  }

  async readText(path: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    return new TextDecoder().decode(await this.read(path, options));
  }

  /** What is in a folder (default /work), by name. */
  async list(path = "/work"): Promise<FileEntry[]> {
    const res = await this.#api.call({ method: "GET", path: `/sandboxes/${enc(this.#id)}/files/list?path=${enc(path)}`, retry: "always" });
    return ((await res.json()) as { entries: FileEntry[] }).entries;
  }
}

/** The events of a streamed response, one JSON object a line. */
async function* ndjson(res: Response): AsyncGenerator<Record<string, unknown>> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) yield JSON.parse(line) as Record<string, unknown>;
    }
    if (done) break;
  }
  const rest = (buf + decoder.decode()).trim();
  if (rest) yield JSON.parse(rest) as Record<string, unknown>;
}
