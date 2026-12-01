import { strict as assert } from "node:assert";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { HostedLabRuntime, fetchApi, type HostedLabStage } from "../src/browser.ts";
import { HostedLabs, LabsClient, LabsError, type EdoraxLab } from "../src/index.ts";
import { startFake, type Fake } from "./fake-api.ts";

const lab: EdoraxLab = {
  slug: "linux-basics",
  machine: { name: "main", image: "docker.io/library/ubuntu:24.04" },
  steps: [{ id: "s1", checks: [{ id: "c1", label: "It works", run: "true", fail: "It does not" }] }],
};

/**
 * Edorax's side, as small as it can be: routes in the layout fetchApi expects,
 * each calling HostedLabs. The learner comes from a header here; Edorax would
 * take it from the signed-in session and check enrollment first.
 */
function startPlatform(hosted: HostedLabs): Promise<{ server: Server; base: string }> {
  const server = createServer(async (req, res) => {
    const learner = String(req.headers["x-learner"] ?? "");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    const path = new URL(req.url ?? "/", "http://platform").pathname;
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    try {
      let m: RegExpExecArray | null;
      if (req.method === "POST" && (m = /^\/hosted\/([^/]+)\/start$/.exec(path))) return send(200, await hosted.start(learner, m[1] ?? ""));
      if (!(m = /^\/hosted\/sessions\/([^/]+)(?:\/(check|terminal))?$/.exec(path))) return send(404, { error: "No such route" });
      const id = m[1] ?? "";
      if (req.method === "GET" && !m[2]) return send(200, await hosted.status(learner, id));
      if (req.method === "DELETE" && !m[2]) return send(204, await hosted.stop(learner, id));
      if (req.method === "POST" && m[2] === "check") {
        return send(200, await hosted.check(learner, id, body.stepIds as string[], { mistakes: body.mistakes !== false }));
      }
      if (req.method === "POST" && m[2] === "terminal") {
        return send(200, await hosted.terminal(learner, id, { cols: Number(body.cols), rows: Number(body.rows) }));
      }
      return send(404, { error: "No such route" });
    } catch (error) {
      return send(error instanceof LabsError && error.status ? error.status : 500, { error: String((error as Error).message) });
    }
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hosted` })),
  );
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, seen: { text: string }, want: string): Promise<void> {
  const decoder = new TextDecoder();
  while (!seen.text.includes(want)) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`The terminal ended before printing ${JSON.stringify(want)}`);
    seen.text += decoder.decode(value, { stream: true });
  }
}

describe("HostedLabRuntime", () => {
  let fake: Fake;
  let platform: { server: Server; base: string };
  before(async () => {
    fake = await startFake({ pollsToReady: 3 });
    const client = new LabsClient({ baseUrl: fake.url, key: "cck_test" });
    platform = await startPlatform(new HostedLabs({ client, findLab: (slug) => (slug === lab.slug ? lab : null) }));
  });
  after(async () => {
    platform.server.closeAllConnections();
    await new Promise<void>((resolve) => platform.server.close(() => resolve()));
    await fake.close();
  });

  it("starts a lab, checks a step, runs a terminal and stops", async () => {
    const runtime = new HostedLabRuntime(fetchApi(platform.base, lab.slug, { headers: () => ({ "x-learner": "u-browser" }) }), { pollMs: 100 });
    const stages: HostedLabStage[] = [];
    await runtime.start((stage) => stages.push(stage));
    assert.deepEqual(stages, ["support", "download", "boot", "ready"]);
    assert.equal(runtime.running, true);
    assert.equal(runtime.mode, "hosted");

    const [result] = await runtime.check([{ id: "s1" }]);
    assert.equal(result?.passed, true);

    const pty = await runtime.openTerminal(100, 30);
    const reader = pty.output.getReader();
    const seen = { text: "" };
    await readUntil(reader, seen, "root@main:~# ");
    await pty.write("ls -la\r");
    await readUntil(reader, seen, "ls -la\r");
    pty.resize(120, 40);
    await pty.write("exit\r");
    assert.equal(await pty.exited, 0);
    const { done } = await reader.read();
    assert.equal(done, true);
    assert.deepEqual(fake.resizes, [{ cols: 120, rows: 40 }]);

    const id = runtime.sessionId ?? "";
    await runtime.stop();
    assert.equal(runtime.running, false);
    assert.equal(fake.sessions.get(id)?.session.state, "ended");
  });

  it("refuses a terminal address twice", async () => {
    const runtime = new HostedLabRuntime(fetchApi(platform.base, lab.slug, { headers: () => ({ "x-learner": "u-twice" }) }), { pollMs: 100 });
    await runtime.start(() => undefined);
    const res = await fetch(`${platform.base}/sessions/${runtime.sessionId}/terminal`, {
      method: "POST",
      headers: { "x-learner": "u-twice", "content-type": "application/json" },
      body: JSON.stringify({ cols: 80, rows: 24 }),
    });
    const { url } = (await res.json()) as { url: string };
    const first = await new Promise<string>((resolve) => {
      const socket = new WebSocket(url);
      socket.onopen = () => {
        socket.close();
        resolve("open");
      };
      socket.onerror = () => resolve("error");
    });
    const second = await new Promise<string>((resolve) => {
      const socket = new WebSocket(url);
      socket.onopen = () => resolve("open");
      socket.onerror = () => resolve("error");
    });
    assert.deepEqual([first, second], ["open", "error"]);
    await runtime.stop();
  });

  it("does not let another learner use a session id", async () => {
    const owner = new HostedLabRuntime(fetchApi(platform.base, lab.slug, { headers: () => ({ "x-learner": "u-a" }) }), { pollMs: 100 });
    await owner.start(() => undefined);
    const stranger = fetchApi(platform.base, lab.slug, { headers: () => ({ "x-learner": "u-b" }) });
    await assert.rejects(stranger.check(owner.sessionId ?? "", ["s1"], { mistakes: true }), /No such lab session/);
    await owner.stop();
  });
});
