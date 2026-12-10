import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { LabsClient, LabsError } from "../src/index.ts";
import type { SessionRequest } from "../src/index.ts";
import { startFake, type Fake } from "./fake-api.ts";

const request = (learner: string, slug = "linux-basics"): SessionRequest => ({
  lab: { slug },
  learner,
  machines: [{ name: "main", main: true, image: "docker.io/library/ubuntu:24.04" }],
});

const isLabsError = (status: number, code: string) => (error: unknown) =>
  error instanceof LabsError && error.status === status && error.code === code;

describe("LabsClient", () => {
  let fake: Fake;
  let client: LabsClient;
  before(async () => {
    fake = await startFake({ pollsToReady: 3 });
    client = new LabsClient({ baseUrl: fake.url, key: "cck_test", maxRetryDelayMs: 20 });
  });
  after(() => fake.close());

  it("starts a session, and the same idempotency key answers the same session", async () => {
    const first = await client.createSession(request("u-idem"), { idempotencyKey: "key-idem-0001" });
    assert.equal(first.created, true);
    assert.equal(first.session.state, "starting");
    assert.match(first.session.id, /^lab_[a-z0-9]{24}$/);
    const again = await client.createSession(request("u-idem"), { idempotencyKey: "key-idem-0001" });
    assert.equal(again.session.id, first.session.id);
  });

  it("refuses an idempotency key used with a different body", async () => {
    await client.createSession(request("u-conflict"), { idempotencyKey: "key-conflict-1" });
    await assert.rejects(client.createSession(request("u-conflict", "other-lab"), { idempotencyKey: "key-conflict-1" }), isLabsError(409, "conflict"));
  });

  it("answers the learner's live session of the same lab instead of a new one", async () => {
    const a = await client.createSession(request("u-live"));
    const b = await client.createSession(request("u-live"));
    assert.equal(b.created, false);
    assert.equal(b.session.id, a.session.id);
  });

  it("reports a wrong key as unauthorized", async () => {
    const wrong = new LabsClient({ baseUrl: fake.url, key: "cck_wrong" });
    await assert.rejects(wrong.getSession("lab_abc"), isLabsError(401, "unauthorized"));
  });

  it("tries again after 503, and gives up with Retry-After when told not to retry", async () => {
    const { session } = await client.createSession(request("u-retry"));
    fake.failNext(/^\/labs\/v1\/sessions\/lab_/, 503, 2, 0);
    assert.equal((await client.getSession(session.id)).id, session.id);
    const strict = new LabsClient({ baseUrl: fake.url, key: "cck_test", retries: 0 });
    fake.failNext(/^\/labs\/v1\/sessions\/lab_/, 503, 1, 7);
    await assert.rejects(strict.getSession(session.id), (error: unknown) => isLabsError(503, "no_capacity")(error) && (error as LabsError).retryAfter === 7);
  });

  it("waits until the session is ready and reports its progress", async () => {
    const { session } = await client.createSession(request("u-wait"));
    const seen: string[] = [];
    const ready = await client.waitUntilReady(session.id, { intervalMs: 100, onProgress: (s) => seen.push(s.progress?.step ?? s.state) });
    assert.equal(ready.state, "ready");
    assert.deepEqual(seen, ["image", "boot", "ready"]);
  });

  it("refuses exec before the session is ready", async () => {
    const { session } = await client.createSession(request("u-early"));
    await assert.rejects(client.exec(session.id, [{ script: "true" }]), isLabsError(409, "not_ready"));
  });

  it("runs scripts in order, then ends the session", async () => {
    const { session } = await client.createSession(request("u-exec"));
    await client.waitUntilReady(session.id, { intervalMs: 100 });
    const results = await client.exec(session.id, [{ script: "true" }, { script: "false" }]);
    assert.deepEqual(
      results.map((r) => r.exit_code),
      [0, 1],
    );
    await client.deleteSession(session.id);
    await assert.rejects(client.exec(session.id, [{ script: "true" }]), isLabsError(410, "gone"));
    await client.deleteSession(session.id);
  });

  it("sends again, in order, the runs a call had no time left to start", async () => {
    const { session } = await client.createSession(request("u-budget"));
    await client.waitUntilReady(session.id, { intervalMs: 100 });
    const before = fake.execCalls.length;
    fake.runsPerCall = 2;
    try {
      const scripts = ["true", "false", "true", "true", "false"];
      const results = await client.execAll(session.id, scripts.map((script) => ({ script })));
      assert.deepEqual(
        results.map((r) => r.exit_code),
        [0, 1, 0, 0, 1],
      );
      assert.ok(results.every((r) => !r.not_run));
      assert.deepEqual(
        fake.execCalls.slice(before).map((call) => call.length),
        [5, 3, 1],
      );
      fake.runsPerCall = 0;
      await assert.rejects(client.execAll(session.id, [{ script: "true" }]), isLabsError(200, "internal"));
    } finally {
      fake.runsPerCall = Infinity;
    }
  });

  it("gives a terminal address with a ticket", async () => {
    const { session } = await client.createSession(request("u-term"));
    await client.waitUntilReady(session.id, { intervalMs: 100 });
    const terminal = await client.createTerminal(session.id, { cols: 100, rows: 30 });
    assert.match(terminal.url, /^ws:\/\/127\.0\.0\.1:\d+\/labs\/v1\/terminal\?ticket=[0-9a-f]{32}$/);
  });
});
