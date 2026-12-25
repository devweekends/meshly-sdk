import { strict as assert } from "node:assert";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { SandboxError, Sandboxes } from "../src/index.ts";
import type { SandboxData } from "../src/index.ts";

// A fake of the sandbox API (contracts/sandbox-api.yaml): sandboxes in memory
// that run after a few polls, commands answered by a table, files in a map.
// Not the real server: internal/cp/sandboxes_test.go tests that.

interface Fake {
  url: string;
  boxes: Map<string, { data: SandboxData; polls: number; files: Map<string, { bytes: Buffer; mode: string }> }>;
  creates: { body: Record<string, unknown>; idem: string | undefined }[];
  execs: Record<string, unknown>[];
  failNext: { path: RegExp; status: number; times: number }[];
  close(): Promise<void>;
}

const KEY = "sbk_test";

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function json(res: ServerResponse, status: number, v: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
}

async function startFake(): Promise<Fake> {
  const fake: Fake = { url: "", boxes: new Map(), creates: [], execs: [], failNext: [], close: async () => {} };
  const byIdem = new Map<string, string>();
  let n = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname.replace(/^\/sandbox\/v1/, "");
    const fail = fake.failNext.find((f) => f.times > 0 && f.path.test(p));
    if (fail) {
      fail.times--;
      res.writeHead(fail.status, { "content-type": "application/json", "retry-after": "0" });
      return res.end(JSON.stringify({ error: "busy", code: "no_capacity" }));
    }
    if (req.headers.authorization !== `Bearer ${KEY}`) return json(res, 401, { error: "a sandbox key is needed", code: "unauthorized" });
    const m = p.match(/^\/sandboxes\/([^/]+)(\/.*)?$/);
    const box = m ? fake.boxes.get(m[1] ?? "") : undefined;
    if (m && !box) return json(res, 404, { error: "no such sandbox", code: "not_found" });
    const live = () => box && (box.data.state === "running" || box.data.state === "starting");
    if (req.method === "POST" && p === "/sandboxes") {
      const b = JSON.parse((await body(req)).toString()) as Record<string, unknown>;
      const idem = req.headers["idempotency-key"] as string | undefined;
      fake.creates.push({ body: b, idem });
      if (idem && byIdem.has(idem)) return json(res, 200, fake.boxes.get(byIdem.get(idem) ?? "")?.data);
      if (b.template === "rust") return json(res, 400, { error: "template is base, python or node", code: "invalid_request", field: "template" });
      const id = `sbx_${String(++n).padStart(20, "0")}`;
      const data: SandboxData = {
        id, template: String(b.template ?? "base"), image: "docker.io/library/python:3.12-slim", state: "starting",
        progress: { step: "queued", percent: 0 }, memory_mb: Number(b.memory_mb ?? 512), cpus: 1,
        timeout_seconds: Number(b.timeout_seconds ?? 300), created_at: new Date().toISOString(),
      };
      fake.boxes.set(id, { data, polls: b.template === "broken" ? -1 : 0, files: new Map() });
      if (idem) byIdem.set(idem, id);
      return json(res, 201, data);
    }
    if (req.method === "GET" && p === "/sandboxes") return json(res, 200, { sandboxes: [...fake.boxes.values()].map((b) => b.data) });
    if (req.method === "GET" && p === "/templates") return json(res, 200, { templates: [{ name: "python", description: "Python", image: "python:3.12-slim" }] });
    if (!box || !m) return json(res, 404, { error: "no such path", code: "not_found" });
    const rest = m[2] ?? "";
    if (req.method === "GET" && rest === "") {
      if (box.data.state === "starting") {
        if (box.polls < 0) Object.assign(box.data, { state: "failed", error: "its image could not be made" });
        else if (++box.polls >= 2) Object.assign(box.data, { state: "running", expires_at: new Date(Date.now() + 300_000).toISOString() });
        else box.data.progress = { step: "image", percent: 40, detail: "making the template" };
      }
      return json(res, 200, box.data);
    }
    if (req.method === "DELETE" && rest === "") {
      if (live()) Object.assign(box.data, { state: "ended", end_reason: "deleted" });
      res.writeHead(204);
      return res.end();
    }
    if (!live()) return json(res, 410, { error: "the sandbox has ended", code: "gone" });
    if (req.method === "POST" && rest === "/timeout") {
      const b = JSON.parse((await body(req)).toString()) as { timeout_seconds: number };
      box.data.timeout_seconds = b.timeout_seconds;
      return json(res, 200, box.data);
    }
    if (req.method === "POST" && rest === "/exec") {
      const b = JSON.parse((await body(req)).toString()) as Record<string, unknown>;
      fake.execs.push(b);
      if (b.command === "missing") return json(res, 500, { error: "exec: no such program", code: "failed" });
      if (url.searchParams.get("stream") === "1") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(JSON.stringify({ type: "stdout", data: "one\n" }) + "\n");
        await new Promise((r) => setTimeout(r, 20));
        // A line split across writes, as a slow network may deliver it.
        const line = JSON.stringify({ type: "stderr", data: "warn ünïcode\n" }) + "\n";
        res.write(line.slice(0, 10));
        await new Promise((r) => setTimeout(r, 20));
        res.write(line.slice(10));
        res.write(JSON.stringify({ type: "keepalive" }) + "\n");
        res.write(JSON.stringify({ type: "stdout", data: "two\n" }) + "\n");
        return res.end(JSON.stringify({ type: "exit", exit_code: 2, timed_out: false, duration_ms: 41 }) + "\n");
      }
      // Keepalive spaces first, as the real API sends during a long command.
      res.writeHead(200, { "content-type": "application/json" });
      res.write("  ");
      return res.end(JSON.stringify({ exit_code: b.stdin ? 0 : 3, stdout: String(b.stdin ?? "out\n"), stderr: "", timed_out: false, duration_ms: 7 }));
    }
    if (rest === "/files" || rest === "/files/list") {
      let path = url.searchParams.get("path") ?? "/work";
      if (!path.startsWith("/")) path = `/work/${path}`;
      if (req.method === "PUT") {
        box.files.set(path, { bytes: await body(req), mode: url.searchParams.get("mode") ?? "644" });
        res.writeHead(204);
        return res.end();
      }
      if (rest === "/files/list") {
        const entries = [...box.files.entries()].filter(([f]) => f.startsWith(path + "/"))
          .map(([f, v]) => ({ name: f.slice(path.length + 1), path: f, type: "file", size: v.bytes.length, mode: v.mode, modified_at: "2026-12-25T00:00:00Z" }));
        return json(res, 200, { path, entries, truncated: false });
      }
      const f = box.files.get(path);
      if (!f) return json(res, 404, { error: "no such file", code: "not_found" });
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": f.bytes.length });
      return res.end(f.bytes);
    }
    return json(res, 404, { error: "no such path", code: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  fake.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sandbox/v1`;
  fake.close = () => new Promise((r) => server.close(() => r()));
  return fake;
}

const isError = (status: number, code: string) => (e: unknown) => e instanceof SandboxError && e.status === status && e.code === code;

describe("Sandboxes", () => {
  let fake: Fake;
  let api: Sandboxes;
  before(async () => {
    fake = await startFake();
    api = new Sandboxes({ baseUrl: fake.url + "/", key: KEY, maxRetryDelayMs: 20 });
  });
  after(() => fake.close());

  it("needs an address and a key", () => {
    assert.throws(() => new Sandboxes({ baseUrl: "", key: KEY }));
    assert.throws(() => new Sandboxes({ baseUrl: fake.url, key: "" }));
  });

  it("starts one and waits until it runs, reporting its progress", async () => {
    const seen: string[] = [];
    const sb = await api.create(
      { template: "python", memoryMb: 1024, timeoutSeconds: 600, metadata: { user: "u1" } },
      { onProgress: (d) => seen.push(d.progress?.step ?? "") },
    );
    assert.equal(sb.state, "running");
    assert.match(sb.id, /^sbx_/);
    assert.ok(seen.includes("queued"));
    const last = fake.creates.at(-1);
    assert.deepEqual(last?.body, { template: "python", memory_mb: 1024, timeout_seconds: 600, metadata: { user: "u1" } });
    assert.ok(last?.idem && last.idem.length >= 8, "every create carries an idempotency key");
  });

  it("can answer at once, without waiting", async () => {
    const sb = await api.create({}, { wait: false });
    assert.equal(sb.state, "starting");
    assert.equal((await sb.waitUntilRunning()).state, "running");
  });

  it("tries a create again after 503 with the same idempotency key, making one sandbox", async () => {
    const before = fake.boxes.size;
    fake.failNext.push({ path: /^\/sandboxes$/, status: 503, times: 1 });
    const sb = await api.create({ template: "node" }, { idempotencyKey: "idem-0001-retry" });
    assert.equal(sb.state, "running");
    assert.equal(fake.boxes.size, before + 1);
    const again = await api.create({ template: "node" }, { idempotencyKey: "idem-0001-retry" });
    assert.equal(again.id, sb.id);
  });

  it("throws when it fails to start, with why", async () => {
    await assert.rejects(api.create({ template: "broken" as "base" }), (e: unknown) => e instanceof SandboxError && /image could not be made/.test(e.message));
  });

  it("names the field the API refused", async () => {
    await assert.rejects(api.create({ template: "rust" as "base" }), (e: unknown) => isError(400, "invalid_request")(e) && (e as SandboxError).field === "template");
  });

  it("refuses a wrong key", async () => {
    const other = new Sandboxes({ baseUrl: fake.url, key: "sbk_wrong" });
    await assert.rejects(other.list(), isError(401, "unauthorized"));
  });

  it("runs a command and answers its output, past keepalive spaces", async () => {
    const sb = await api.create({ template: "python" });
    const r = await sb.exec("echo out; exit 3", { env: { A: "1" }, cwd: "/tmp", timeoutSeconds: 5 });
    assert.deepEqual(r, { exitCode: 3, stdout: "out\n", stderr: "", stdoutTruncated: false, stderrTruncated: false, timedOut: false, durationMs: 7 });
    assert.deepEqual(fake.execs.at(-1), { command: "echo out; exit 3", env: { A: "1" }, cwd: "/tmp", timeout_seconds: 5 });
    const s = await sb.exec(["python3", "-c", "import sys; print(sys.stdin.read())"], { stdin: "hi" });
    assert.equal(s.stdout, "hi");
    assert.deepEqual(fake.execs.at(-1), { args: ["python3", "-c", "import sys; print(sys.stdin.read())"], stdin: "hi" });
  });

  it("streams output as it comes, a line split across reads included", async () => {
    const sb = await api.create({ template: "python" });
    const out: string[] = [];
    const err: string[] = [];
    const r = await sb.exec("make", { onStdout: (t) => out.push(t), onStderr: (t) => err.push(t) });
    assert.deepEqual(out, ["one\n", "two\n"]);
    assert.deepEqual(err, ["warn ünïcode\n"]);
    assert.equal(r.exitCode, 2);
    assert.equal(r.durationMs, 41);
    assert.equal(r.error, undefined);
  });

  it("says when the program is missing", async () => {
    const sb = await api.create({ template: "python" });
    await assert.rejects(sb.exec("missing"), isError(500, "failed"));
  });

  it("writes, reads and lists files", async () => {
    const sb = await api.create({ template: "python" });
    await sb.files.write("main.py", "print(1)\n", { mode: 0o755 });
    const bin = new Uint8Array([0, 1, 2, 255]);
    await sb.files.write("/work/data/blob.bin", bin);
    assert.equal(await sb.files.readText("main.py"), "print(1)\n");
    assert.deepEqual(await sb.files.read("/work/data/blob.bin"), bin);
    const list = await sb.files.list();
    assert.deepEqual(list.map((e) => [e.name, e.mode]).sort(), [["data/blob.bin", "644"], ["main.py", "755"]]);
    await assert.rejects(sb.files.read("nope.txt"), isError(404, "not_found"));
  });

  it("changes its time, and ends; then calls answer gone", async () => {
    const sb = await api.create({ template: "python" });
    assert.equal((await sb.setTimeout(900)).timeout_seconds, 900);
    await sb.kill();
    assert.equal(sb.state, "ended");
    await sb.kill(); // ending an ended sandbox is fine
    assert.equal((await sb.refresh()).end_reason, "deleted");
    await assert.rejects(sb.exec("true"), isError(410, "gone"));
    await assert.rejects((await api.get(sb.id)).waitUntilRunning(), isError(0, "gone"));
  });

  it("lists sandboxes and templates", async () => {
    assert.ok((await api.list()).length > 0);
    assert.equal((await api.templates())[0]?.name, "python");
    await assert.rejects(api.get("sbx_none"), isError(404, "not_found"));
  });
});
