import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { SandboxError, Sandboxes, TemplateBuildError } from "../src/index.ts";
import { KEY, startFake, type Fake } from "./sandbox-fake.ts";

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

  it("ends one that does not start in time, so nothing runs with nobody holding it", async () => {
    await assert.rejects(api.create({ template: "slow" as "base" }, { waitTimeoutMs: 500 }), isError(0, "timeout"));
    const made = [...fake.boxes.values()].at(-1)?.data;
    assert.equal(made?.state, "ended");
    assert.equal(made?.end_reason, "deleted");
  });

  it("names the field the API refused", async () => {
    await assert.rejects(api.create({ template: "rust" as "base" }), (e: unknown) => isError(400, "invalid_request")(e) && (e as SandboxError).field === "template");
  });

  it("says what credits a sandbox needs when the account is short, without trying again", async () => {
    const creates = fake.creates.length;
    fake.failNext.push({
      path: /^\/sandboxes$/, status: 402, times: 1,
      body: {
        code: "no_credits", error: "this sandbox could cost up to 240 credits (an hour at 4 a minute), and your account has 100",
        balance: 100, needed: 240, add_credits_url: "https://dash.example/credits",
      },
    });
    await assert.rejects(api.create({ template: "python", timeoutSeconds: 3600 }), (e: unknown) => {
      const s = e as SandboxError;
      return isError(402, "no_credits")(e) && s.balance === 100 && s.needed === 240 && s.addCreditsUrl === "https://dash.example/credits";
    });
    assert.equal(fake.creates.length, creates, "a 402 is not tried again");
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

  it("gives a terminal's address while it runs, at the size asked for", async () => {
    const starting = await api.create({}, { wait: false });
    await assert.rejects(starting.terminal(), isError(409, "not_ready"));
    await starting.waitUntilRunning();
    const t = await starting.terminal({ cols: 120, rows: 40 });
    assert.match(t.url, /^ws:\/\/fake\/sandbox\/v1\/terminal\?ticket=t\d+$/);
    assert.ok(Date.parse(t.expiresAt) > Date.now());
    assert.deepEqual(fake.terminals.at(-1), { cols: 120, rows: 40 });
    await starting.terminal();
    assert.deepEqual(fake.terminals.at(-1), {}, "no size: the server's own");
    await starting.kill();
    await assert.rejects(starting.terminal(), isError(410, "gone"));
  });

  it("pauses one and resumes it, waiting while it is saved", async () => {
    const sb = await api.create({ template: "python", onTimeout: "pause" });
    assert.equal(fake.creates.at(-1)?.body.on_timeout, "pause");
    assert.equal(sb.data.on_timeout, "pause");
    const paused = await sb.pause();
    assert.equal(paused.state, "paused");
    assert.equal(paused.paused_mb, 520);
    await assert.rejects(sb.exec("true"), isError(409, "paused"));
    await assert.rejects(sb.waitUntilRunning(), isError(0, "paused"));
    assert.equal((await sb.pause()).state, "paused", "pausing a paused sandbox is fine");
    const running = await sb.resume({ timeoutSeconds: 900 });
    assert.equal(running.state, "running");
    assert.equal(running.timeout_seconds, 900);
    assert.equal((await sb.exec("true")).exitCode, 3);

    // A resume while its machine still saves it waits, and goes on.
    await sb.pause({ wait: false });
    assert.equal(sb.state, "pausing");
    assert.equal((await sb.resume({ wait: false })).state, "starting");
    assert.equal((await sb.waitUntilRunning()).state, "running");
    await sb.kill();
  });

  it("lists sandboxes and templates", async () => {
    assert.ok((await api.list()).length > 0);
    const templates = await api.templates();
    assert.equal(templates[0]?.name, "python");
    const browser = templates.find((t) => t.name === "browser");
    assert.deepEqual([browser?.memory_mb, browser?.min_memory_mb, browser?.cpus], [2048, 1024, 2]);
    await assert.rejects(api.get("sbx_none"), isError(404, "not_found"));
  });

  it("builds a template from a Dockerfile, and starts sandboxes from it", async () => {
    const seen: string[] = [];
    const dockerfile = "FROM docker.io/library/python:3.12-slim\nCOPY app.py /srv/app.py\n";
    const t = await api.buildTemplate(
      "my-app",
      { dockerfile, files: { "app.py": "print(1)\n" }, memoryMb: 1024, start: "python /srv/app.py", ready: "true" },
      { intervalMs: 50, onProgress: (v) => seen.push(v.latest.state) },
    );
    assert.deepEqual([t.state, t.version, t.latest.state, t.image], ["ready", 1, "ready", "docker.io/library/python:3.12-slim"]);
    assert.ok(seen.includes("building"));
    assert.equal(fake.templates.get("my-app")?.view.files?.["app.py"], "print(1)\n");
    const listed = (await api.templates()).find((x) => x.name === "my-app");
    assert.equal(listed?.kind, "yours");
    assert.equal(listed && "dockerfile" in listed, false, "the list leaves the Dockerfile out");
    assert.equal((await api.getTemplate("my-app")).dockerfile, dockerfile);
    const sb = await api.create({ template: "my-app" });
    assert.deepEqual([sb.data.template, sb.data.image], ["my-app:1", "docker.io/library/python:3.12-slim"]);
    await sb.kill();

    // A failing build: its error and log; the version before stays in use.
    const failed = await api.buildTemplate("my-app", { dockerfile: dockerfile + "RUN fail\n" }, { intervalMs: 50 }).catch((e: unknown) => e);
    assert.ok(failed instanceof TemplateBuildError);
    assert.match(failed.message, /version 2 failed to build: its build failed/);
    assert.match(failed.log, /fail: not found/);
    assert.deepEqual([failed.template.version, failed.template.state], [1, "ready"]);
    await assert.rejects(api.create({ template: "my-app:2" }), isError(409, "not_ready"));

    // Not waiting; one build at a time.
    const building = await api.buildTemplate("my-app", { dockerfile }, { wait: false });
    assert.equal(building.latest.state, "building");
    await assert.rejects(api.buildTemplate("my-app", { dockerfile }), isError(409, "conflict"));
    await assert.rejects(api.buildTemplate("other", { dockerfile: "RUN true" }), isError(400, "invalid_request"));

    await api.deleteTemplate("my-app");
    await api.deleteTemplate("my-app");
    await assert.rejects(api.getTemplate("my-app"), isError(404, "not_found"));
  });

  it("starts one with websites it may reach, and changes them while it runs", async () => {
    const sb = await api.create({ template: "browser", internet: { allow: ["pypi.org", "*.github.com"] } });
    assert.deepEqual(fake.creates.at(-1)?.body, { template: "browser", internet: { allow: ["pypi.org", "*.github.com"] } });
    assert.deepEqual([sb.data.memory_mb, sb.data.cpus], [2048, 2], "the browser template's own size");
    assert.deepEqual(sb.data.internet, { allow: ["pypi.org", "*.github.com"] });

    assert.deepEqual((await sb.setInternet(["*"])).internet, { allow: ["*"] });
    assert.deepEqual(sb.data.internet, { allow: ["*"] }, "it keeps what the API answered");
    assert.equal((await sb.setInternet([])).internet, undefined, "an empty list cuts it off");
    await assert.rejects(sb.setInternet(["not a name"]), (e: unknown) => isError(400, "invalid_request")(e) && (e as SandboxError).field === "allow");
    await assert.rejects(sb.setInternet(["conflict.example"]), isError(409, "conflict"));
    await assert.rejects(api.create({ internet: { allow: ["bad name"] } }), (e: unknown) => (e as SandboxError).field === "internet");

    const none = await api.create({ template: "python" });
    assert.equal(none.data.internet, undefined, "none unless asked for");
    assert.equal("internet" in (fake.creates.at(-1)?.body ?? {}), false);
    await api.create({ template: "python", internet: false });
    assert.equal(fake.creates.at(-1)?.body.internet, false, "false asks for no internet (left out, the platform gives every website)");
    await sb.kill();
    await assert.rejects(sb.setInternet(["pypi.org"]), isError(410, "gone"));
  });

  it("shares a port as a preview link, and closes it", async () => {
    const sb = await api.create({ template: "node" }, { wait: false });
    await assert.rejects(sb.preview(5173), isError(409, "not_ready"));
    await sb.waitUntilRunning();
    const p = await sb.preview(5173);
    assert.match(p.url, /^https:\/\/5173-sbx[a-z0-9]+\.preview\.test\/$/);
    assert.equal(p.dev, undefined);
    const again = await sb.preview(5173, { dev: true });
    assert.deepEqual([again.url, again.dev], [p.url, true], "shared again: the same link, a dev server now");
    await sb.preview(3000);
    assert.deepEqual((await sb.previews()).map((x) => x.port), [5173, 3000]);
    assert.equal((await sb.refresh()).previews?.length, 2, "the sandbox shows them");
    await assert.rejects(sb.preview(0), isError(400, "invalid_request"));

    await sb.pause();
    assert.equal((await sb.previews()).length, 2, "a paused sandbox keeps its links");
    await sb.closePreview(3000);
    await sb.closePreview(3000); // closing a closed one is fine
    assert.deepEqual((await sb.previews()).map((x) => x.port), [5173]);
    await sb.kill();
    await assert.rejects(sb.preview(5173), isError(410, "gone"));
  });

  it("keeps API keys a sandbox uses without holding them", async () => {
    await assert.rejects(api.secrets.set("OPENAI_API_KEY", { value: "sk-x" }), isError(400, "invalid_request"), "a new key needs its websites");
    const k = await api.secrets.set("OPENAI_API_KEY", { value: "sk-x", hosts: ["api.openai.com"] });
    assert.deepEqual([k.name, k.hosts], ["OPENAI_API_KEY", ["api.openai.com"]]);
    assert.equal(fake.secrets.get("OPENAI_API_KEY")?.value, "sk-x");
    await api.secrets.set("OPENAI_API_KEY", { value: "sk-new" });
    assert.deepEqual(fake.secrets.get("OPENAI_API_KEY"), { value: "sk-new", hosts: ["api.openai.com"] }, "a new value keeps its websites");
    assert.deepEqual((await api.secrets.list()).map((x) => x.name), ["OPENAI_API_KEY"]);
    assert.equal(JSON.stringify(await api.secrets.list()).includes("sk-new"), false, "the list never shows a value");

    await assert.rejects(api.create({ secrets: ["NOPE"] }), isError(400, "invalid_request"));
    const sb = await api.create({ template: "python", secrets: ["OPENAI_API_KEY"] });
    assert.deepEqual(fake.creates.at(-1)?.body.secrets, ["OPENAI_API_KEY"]);
    assert.deepEqual(sb.data.secrets, ["OPENAI_API_KEY"]);
    await sb.kill();

    await api.secrets.delete("OPENAI_API_KEY");
    await api.secrets.delete("OPENAI_API_KEY"); // deleting a deleted one is fine
    assert.deepEqual(await api.secrets.list(), []);
  });

  it("asks for a fixed outgoing address only when told to", async () => {
    const fixed = await api.create({ template: "python", internet: { allow: ["api.stripe.com"] }, fixedAddress: true });
    assert.equal(fake.creates.at(-1)?.body.fixed_address, true);
    assert.equal(fixed.data.outgoing_address, "203.0.113.7");
    await fixed.kill();
    const plain = await api.create({ template: "python" });
    assert.equal("fixed_address" in (fake.creates.at(-1)?.body ?? {}), false);
    assert.equal(plain.data.outgoing_address, undefined);
    await plain.kill();
  });

  it("asks to start again on another machine only when told to", async () => {
    const restarts = await api.create({ template: "python", onMachineLoss: "restart" });
    assert.equal(fake.creates.at(-1)?.body.on_machine_loss, "restart");
    assert.equal(restarts.data.on_machine_loss, "restart");
    await restarts.kill();
    const plain = await api.create({ template: "python" });
    assert.equal("on_machine_loss" in (fake.creates.at(-1)?.body ?? {}), false);
    assert.equal(plain.data.on_machine_loss, "fail");
    await plain.kill();
    await assert.rejects(api.create({ template: "python", onMachineLoss: "move" as "restart" }), isError(400, "invalid_request"));
  });

  it("keeps a volume's files for the next sandbox made with it", async () => {
    const v = await api.volumes.create("data", { sizeGb: 2 });
    assert.deepEqual([v.name, v.size_gb, v.state], ["data", 2, "new"]);
    await assert.rejects(api.volumes.create("data"), isError(409, "conflict"), "a second volume by one name");
    await assert.rejects(api.create({ volumes: { "/data": "nope" } }), isError(400, "invalid_request"));

    const first = await api.create({ template: "python", volumes: { "/data": "data" } });
    assert.deepEqual(fake.creates.at(-1)?.body.volumes, [{ name: "data", path: "/data" }]);
    assert.deepEqual(first.data.volumes, [{ name: "data", path: "/data" }]);
    assert.equal((await api.volumes.get("data")).state, "in_use");
    await assert.rejects(api.create({ volumes: { "/data": "data" } }), isError(409, "conflict"), "one sandbox at a time");
    await assert.rejects(api.volumes.delete("data"), isError(409, "conflict"), "deleting it in use");
    await first.files.write("/data/notes.txt", "kept\n");
    await first.kill();

    const next = await api.create({ template: "python", volumes: { "/srv/data": "data" } });
    assert.equal(new TextDecoder().decode(await next.files.read("/srv/data/notes.txt")), "kept\n");
    await next.kill();
    const [listed] = await api.volumes.list();
    assert.equal(listed?.state, "ready");
    await api.volumes.delete("data");
    await api.volumes.delete("data"); // deleting a deleted one is fine
    assert.deepEqual(await api.volumes.list(), []);
  });
});
