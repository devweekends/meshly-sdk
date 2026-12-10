// A fake of the Labs API (contracts/labs-api.yaml) for the tests: sessions in
// memory, exec answered by a function, and a terminal WebSocket that echoes
// what is typed, with the dashboard terminal's frames. Not the real server.

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { ExecResult, ExecRun, Session, SessionRequest } from "../src/types.ts";

export interface FakeOptions {
  key?: string;
  /** How many GETs a new session answers before it is ready. Default 3. */
  pollsToReady?: number;
  /** The answer for one exec run. Default: exit 0 for the script "true", else 1. */
  exec?: (run: ExecRun) => Partial<ExecResult>;
  /** Called when a stopped session is started again (its machines boot from their disks). */
  onStart?: (sessionId: string) => void;
  /** How many starts after a stop are answered 503, as while the lab machine is still stopping. Default 0. */
  startRefusals?: number;
}

interface Stored {
  session: Session;
  polls: number;
  refusals?: number;
}

export interface Fake {
  /** http://127.0.0.1:PORT/labs/v1 */
  url: string;
  sessions: Map<string, Stored>;
  /** The runs of every exec call, in order. */
  execCalls: ExecRun[][];
  /** Terminal resizes received, in order. */
  resizes: { cols: number; rows: number }[];
  /**
   * How many runs an exec call runs before the rest come back not_run, as when
   * the call's 25 seconds run out (Infinity: all of them, the default).
   */
  runsPerCall: number;
  /** The next `times` requests whose path matches answer `status`. */
  failNext(path: RegExp, status: number, times: number, retryAfter?: number): void;
  close(): Promise<void>;
}

const STEPS = ["queued", "image", "boot", "setup"] as const;

const id = (prefix: string) =>
  prefix +
  Array.from(randomBytes(24), (b) => "abcdefghijklmnopqrstuvwxyz0123456789"[b % 36])
    .join("");

export async function startFake(options: FakeOptions = {}): Promise<Fake> {
  const key = options.key ?? "cck_test";
  const pollsToReady = options.pollsToReady ?? 3;
  const execAnswer = options.exec ?? ((run: ExecRun) => ({ exit_code: run.script === "true" ? 0 : 1 }));
  // The verifier runs solutions in the background and asks for their end
  // (verify.ts, runSolution): the fake runs the decoded script at once and
  // keeps its result for the asking.
  const finished = new Map<string, Partial<ExecResult>>();
  const background = (run: ExecRun): Partial<ExecResult> => {
    const start = /^echo '([A-Za-z0-9+/=]*)' \| base64 -d > (\S+)\.sh && /.exec(run.script);
    if (start?.[1] !== undefined && start[2]) {
      const script = new TextDecoder().decode(Uint8Array.from(atob(start[1]), (c) => c.charCodeAt(0)));
      finished.set(start[2], execAnswer({ ...run, script }));
      return { exit_code: 0 };
    }
    const ask = /^cat (\S+)\.rc 2>\/dev\/null/.exec(run.script);
    if (ask?.[1]) {
      const r = finished.get(ask[1]);
      return r ? { exit_code: 0, output: `${r.exit_code ?? 1}\n${r.output ?? ""}` } : { exit_code: 1 };
    }
    if (/^rm -f \/tmp\/\.cc-verify-/.test(run.script)) return { exit_code: 0 };
    return execAnswer(run);
  };
  const sessions = new Map<string, Stored>();
  const idempotency = new Map<string, { body: string; status: number; response: Session }>();
  const tickets = new Map<string, { session: string; used: boolean }>();
  const failures: { path: RegExp; status: number; times: number; retryAfter: number | undefined }[] = [];
  const execCalls: ExecRun[][] = [];
  const resizes: { cols: number; rows: number }[] = [];
  let base = "";
  const fake: Fake = {
    url: "",
    sessions,
    execCalls,
    resizes,
    runsPerCall: Infinity,
    failNext(path, status, times, retryAfter) {
      failures.push({ path, status, times, retryAfter });
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };

  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, code: string, error: string, extra: Record<string, string> = {}) =>
    send(res, status, { error, code }, extra);
  const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };
  const live = (s: Session) => s.state === "starting" || s.state === "ready" || s.state === "stopped";

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const path = url.pathname;
    const rule = failures.find((f) => f.times > 0 && f.path.test(path));
    if (rule) {
      rule.times--;
      const headers: Record<string, string> = rule.retryAfter === undefined ? {} : { "retry-after": String(rule.retryAfter) };
      return fail(res, rule.status, rule.status === 503 ? "no_capacity" : "rate_limited", "Busy, try again", headers);
    }
    if (req.headers.authorization !== `Bearer ${key}`) return fail(res, 401, "unauthorized", "A service key is needed");
    const body = req.method === "POST" ? await readBody(req) : "";

    if (req.method === "POST" && path === "/labs/v1/sessions") {
      const idem = req.headers["idempotency-key"];
      if (typeof idem !== "string" || idem.length < 8) return send(res, 400, { error: "Idempotency-Key is needed", code: "invalid_request", field: "Idempotency-Key" });
      const seen = idempotency.get(idem);
      if (seen) {
        if (seen.body !== body) return fail(res, 409, "conflict", "This idempotency key was used with a different body");
        return send(res, seen.status, sessions.get(seen.response.id)?.session ?? seen.response);
      }
      const request = JSON.parse(body) as SessionRequest;
      if (!request.learner || !request.machines?.length || request.machines.filter((m) => m.main).length !== 1) {
        return send(res, 400, { error: "One main machine is needed", code: "invalid_request", field: "machines" });
      }
      const existing = [...sessions.values()].find(
        (s) => live(s.session) && s.session.learner === request.learner && s.session.lab.slug === request.lab.slug,
      );
      if (existing) {
        idempotency.set(idem, { body, status: 200, response: existing.session });
        return send(res, 200, existing.session);
      }
      if (request.exclusive) {
        for (const s of sessions.values()) {
          if (live(s.session) && s.session.learner === request.learner) s.session.state = "ended";
        }
      }
      const now = Date.now();
      const session: Session = {
        id: id("lab_"),
        lab: request.lab,
        learner: request.learner,
        state: "starting",
        progress: { step: "queued", percent: 0 },
        machines: request.machines.map((m) => ({ name: m.name, main: m.main === true, state: "creating" })),
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + (request.time_limit_seconds ?? 3600) * 1000).toISOString(),
      };
      sessions.set(session.id, { session, polls: 0 });
      idempotency.set(idem, { body, status: 201, response: session });
      return send(res, 201, session);
    }

    const match = /^\/labs\/v1\/sessions\/([^/]+)(?:\/([a-z]+))?$/.exec(path);
    const stored = match ? sessions.get(decodeURIComponent(match[1] ?? "")) : undefined;
    if (!match || !stored) return fail(res, 404, "not_found", "No such lab session");
    const session = stored.session;
    const action = match[2];

    if (req.method === "GET" && !action) {
      if (session.state === "starting") {
        stored.polls++;
        if (stored.polls >= pollsToReady) {
          session.state = "ready";
          session.progress = { step: "ready", percent: 100 };
          session.machines = session.machines.map((m) => ({ ...m, state: "running" }));
        } else {
          const step = STEPS[Math.min(stored.polls, STEPS.length - 1)] ?? "queued";
          session.progress = { step, percent: stored.polls * 25 };
        }
      }
      return send(res, 200, session);
    }
    if (req.method === "DELETE" && !action) {
      session.state = "ended";
      res.writeHead(204);
      return res.end();
    }
    if (req.method === "POST" && action === "stop") {
      if (!live(session)) return fail(res, 410, "gone", `The lab session is ${session.state}`);
      session.state = "stopped";
      session.machines = session.machines.map((m) => ({ ...m, state: "stopped" }));
      stored.refusals = options.startRefusals ?? 0;
      return send(res, 200, session);
    }
    if (req.method === "POST" && action === "start") {
      if (session.state !== "stopped") return fail(res, 409, "not_ready", `The lab session is ${session.state}`);
      if ((stored.refusals ?? 0) > 0) {
        stored.refusals = (stored.refusals ?? 0) - 1;
        res.setHeader("retry-after", "0");
        return fail(res, 503, "not_ready", "the lab's machines are still stopping");
      }
      session.state = "starting";
      stored.polls = 0;
      options.onStart?.(session.id);
      return send(res, 200, session);
    }
    if (req.method === "POST" && (action === "exec" || action === "terminals")) {
      if (!live(session)) return fail(res, 410, "gone", `The lab session is ${session.state}`);
      if (session.state !== "ready") return fail(res, 409, "not_ready", `The lab session is ${session.state}`);
      if (action === "exec") {
        const runs = (JSON.parse(body) as { runs: ExecRun[] }).runs;
        execCalls.push(runs);
        const results: ExecResult[] = runs.map((run, i) =>
          i < fake.runsPerCall
            ? { exit_code: 1, timed_out: false, output: "", duration_ms: 1, ...background(run) }
            : { exit_code: -1, timed_out: false, output: "not run", duration_ms: 0, not_run: true },
        );
        return send(res, 200, { results });
      }
      const ticket = randomBytes(16).toString("hex");
      tickets.set(ticket, { session: session.id, used: false });
      return send(res, 200, {
        url: `${base.replace(/^http/, "ws")}/labs/v1/terminal?ticket=${ticket}`,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    return fail(res, 404, "not_found", "No such route");
  });

  // The terminal: a minimal WebSocket server (RFC 6455), enough for the tests.
  server.on("upgrade", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const ticket = tickets.get(url.searchParams.get("ticket") ?? "");
    const wsKey = req.headers["sec-websocket-key"];
    if (url.pathname !== "/labs/v1/terminal" || !ticket || ticket.used || typeof wsKey !== "string") {
      socket.end("HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n");
      return;
    }
    ticket.used = true;
    const accept = createHash("sha1").update(wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
    const frame = (opcode: number, payload: Buffer) => {
      const n = payload.length;
      const header = n < 126 ? Buffer.from([0x80 | opcode, n]) : Buffer.from([0x80 | opcode, 126, n >> 8, n & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    const terminal = (type: number, text: string) => frame(0x2, Buffer.concat([Buffer.from([type]), Buffer.from(text)]));
    terminal(0, "root@main:~# ");
    let buffer: Buffer = Buffer.from(head);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (buffer.length < 2) return;
        const opcode = (buffer[0] ?? 0) & 0x0f;
        let length = (buffer[1] ?? 0) & 0x7f;
        let at = 2;
        if (length === 126) {
          if (buffer.length < 4) return;
          length = buffer.readUInt16BE(2);
          at = 4;
        }
        if (buffer.length < at + 4 + length) return;
        const mask = buffer.subarray(at, at + 4);
        const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
        buffer = buffer.subarray(at + 4 + length);
        if (opcode === 0x8) {
          frame(0x8, Buffer.from([0x03, 0xe8]));
          socket.end();
          return;
        }
        if (opcode !== 0x2 || payload.length === 0) continue;
        const type = payload[0];
        const text = payload.subarray(1).toString("utf8");
        if (type === 1) resizes.push(JSON.parse(text) as { cols: number; rows: number });
        if (type !== 0) continue;
        if (text === "exit\r") {
          terminal(3, JSON.stringify({ code: 0 }));
          frame(0x8, Buffer.from([0x03, 0xe8]));
          socket.end();
          return;
        }
        terminal(0, text);
      }
    });
    socket.on("error", () => undefined);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake.url = `${base}/labs/v1`;
  return fake;
}
