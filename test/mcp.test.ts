import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { Sandboxes } from "../src/index.ts";
import { PROTOCOLS, clip, pageOf, serve } from "../mcp/server.ts";
import { KEY, startFake, type Fake } from "./sandbox-fake.ts";

// The sandbox MCP server (mcp/server.ts), spoken to as an MCP client does,
// against the fake sandbox API.

type Reply = { jsonrpc: string; id: number | string | null; result?: any; error?: { code: number; message: string } };

interface Client {
  /** Sends a request and answers its reply. */
  call(method: string, params?: unknown): Promise<Reply>;
  /** Sends a raw line; replies come to replies(). */
  raw(line: string): void;
  replies: Reply[];
  /** Calls a tool and answers its text, failing the test on a protocol error. */
  tool(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  /** Calls a tool and answers all it gave back, pictures too. */
  content(name: string, args?: Record<string, unknown>): Promise<{ content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError: boolean }>;
  /** Ends the input, as an agent that goes away; resolves when the server has stopped. */
  close(): Promise<void>;
}

function connect(api: Sandboxes | undefined): Client {
  const input = new PassThrough();
  const output = new PassThrough();
  const logs: string[] = [];
  const done = serve({ input, output, api, log: (m) => logs.push(m) });
  const waiting = new Map<number | string, (r: Reply) => void>();
  const replies: Reply[] = [];
  let buf = "";
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString();
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const msg = JSON.parse(line) as Reply | Reply[];
      for (const r of Array.isArray(msg) ? msg : [msg]) {
        replies.push(r);
        if (r.id !== null && waiting.has(r.id)) waiting.get(r.id)?.(r);
      }
    }
  });
  let n = 0;
  const call = (method: string, params?: unknown) =>
    new Promise<Reply>((resolve) => {
      const id = ++n;
      waiting.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }) + "\n");
    });
  return {
    call,
    raw: (line) => input.write(line + "\n"),
    replies,
    async tool(name, args = {}) {
      const r = await call("tools/call", { name, arguments: args });
      assert.equal(r.error, undefined, `tools/call ${name}: ${JSON.stringify(r.error)}`);
      const content = r.result.content as { type: string; text: string }[];
      assert.equal(content.length, 1);
      assert.equal(content[0]?.type, "text");
      return { text: content[0]?.text ?? "", isError: r.result.isError === true };
    },
    async content(name, args = {}) {
      const r = await call("tools/call", { name, arguments: args });
      assert.equal(r.error, undefined, `tools/call ${name}: ${JSON.stringify(r.error)}`);
      return { content: r.result.content, isError: r.result.isError === true };
    },
    async close() {
      input.end();
      await done;
    },
  };
}

const sbxId = (text: string) => text.match(/sbx_\w+/)?.[0] ?? assert.fail(`no sandbox id in ${text}`);

describe("the sandbox MCP server", () => {
  let fake: Fake;
  let api: Sandboxes;
  let dir: string;
  before(async () => {
    fake = await startFake();
    api = new Sandboxes({ baseUrl: fake.url, key: KEY, maxRetryDelayMs: 20 });
    dir = await mkdtemp(join(tmpdir(), "sandbox-mcp-"));
  });
  after(async () => {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("answers initialize with the version asked for, or its newest", async () => {
    const c = connect(api);
    const r = await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(r.result.protocolVersion, "2025-06-18");
    assert.deepEqual(r.result.capabilities, { tools: { listChanged: false } });
    assert.equal(r.result.serverInfo.name, "meshly-sandboxes");
    assert.match(r.result.instructions, /every website by default/);
    const newer = await c.call("initialize", { protocolVersion: "2099-01-01" });
    assert.equal(newer.result.protocolVersion, PROTOCOLS[0]);
    assert.deepEqual((await c.call("ping")).result, {});
    await c.close();
  });

  it("lists its tools with schemas that name only their own arguments", async () => {
    const c = connect(api);
    const tools = (await c.call("tools/list")).result.tools as { name: string; description: string; inputSchema: any; annotations: any }[];
    assert.deepEqual(tools.map((t) => t.name), [
      "sandbox_templates", "sandbox_build_template", "sandbox_secrets", "sandbox_volumes", "sandbox_create_volume", "sandbox_create", "sandbox_status", "sandbox_list", "sandbox_exec", "sandbox_run_code",
      "sandbox_screenshot", "sandbox_write_file", "sandbox_read_file", "sandbox_list_files", "sandbox_upload", "sandbox_download",
      "sandbox_set_timeout", "sandbox_set_internet", "sandbox_preview", "sandbox_close_preview", "sandbox_pause", "sandbox_resume", "sandbox_end",
    ]);
    for (const t of tools) {
      assert.ok(t.description.length > 20, t.name);
      assert.equal(t.inputSchema.type, "object");
      assert.equal(t.inputSchema.additionalProperties, false);
      for (const r of t.inputSchema.required) assert.ok(r in t.inputSchema.properties, `${t.name}: ${r}`);
    }
    assert.equal(tools.find((t) => t.name === "sandbox_end")?.annotations.destructiveHint, true);
    assert.equal(tools.find((t) => t.name === "sandbox_list")?.annotations.readOnlyHint, true);
    await c.close();
  });

  it("starts a sandbox, runs commands and code in it, moves files and ends it", async () => {
    const c = connect(api);
    assert.match((await c.tool("sandbox_templates")).text, /- python: Python/);

    const made = await c.tool("sandbox_create", { template: "python", memory_mb: 1024 });
    assert.equal(made.isError, false);
    assert.match(made.text, /is running/);
    const sid = sbxId(made.text);
    assert.deepEqual(fake.creates.at(-1)?.body, { template: "python", memory_mb: 1024, timeout_seconds: 600, metadata: { client: "meshly-sandboxes" } });

    const ran = await c.tool("sandbox_exec", { sandbox_id: sid, command: "echo out; exit 3", cwd: "/tmp", env: { A: "1" }, timeout_seconds: 9 });
    assert.equal(ran.isError, false, "a failed command is an answer, not a tool error");
    assert.match(ran.text, /^Exit code 3 /);
    assert.match(ran.text, /--- stdout ---\nout\n/);
    assert.match(ran.text, /--- stderr: empty ---/);
    assert.deepEqual(fake.execs.at(-1), { command: "echo out; exit 3", cwd: "/tmp", env: { A: "1" }, timeout_seconds: 9 });

    const code = "import pandas\nprint('it\\'s \"quoted\"')\n";
    const script = await c.tool("sandbox_run_code", { sandbox_id: sid, language: "python", code });
    assert.match(script.text, /saved as \/tmp\/mcp-runs\/run-1\.py/);
    assert.deepEqual(fake.execs.at(-1), { args: ["python3", "/tmp/mcp-runs/run-1.py"], cwd: "/work" });
    assert.equal(fake.boxes.get(sid)?.files.get("/tmp/mcp-runs/run-1.py")?.bytes.toString(), code);
    await c.tool("sandbox_run_code", { sandbox_id: sid, language: "node", code: "console.log(1)" });
    assert.deepEqual(fake.execs.at(-1)?.args, ["node", "/tmp/mcp-runs/run-2.mjs"]);

    assert.match((await c.tool("sandbox_write_file", { sandbox_id: sid, path: "notes/a.txt", content: "héllo\n" })).text, /Wrote \/work\/notes\/a\.txt \(7 bytes\)/);
    await c.tool("sandbox_write_file", { sandbox_id: sid, path: "/work/run.sh", content: "#!/bin/sh\n", executable: true });
    assert.equal(fake.boxes.get(sid)?.files.get("/work/run.sh")?.mode, "755");
    assert.equal((await c.tool("sandbox_read_file", { sandbox_id: sid, path: "notes/a.txt" })).text, "héllo\n");
    assert.match((await c.tool("sandbox_list_files", { sandbox_id: sid })).text, /notes\/a\.txt  7 bytes/);
    assert.match((await c.tool("sandbox_read_file", { sandbox_id: sid, path: "nope.txt" })).text, /no such file \(not_found\)\. Check/);

    // From and to this computer.
    const local = join(dir, "data.csv");
    await writeFile(local, "a,b\n1,2\n");
    assert.match((await c.tool("sandbox_upload", { sandbox_id: sid, local_path: local })).text, /to \/work\/data\.csv/);
    assert.equal(fake.boxes.get(sid)?.files.get("/work/data.csv")?.bytes.toString(), "a,b\n1,2\n");
    const bin = join(dir, "pic.bin");
    await writeFile(bin, Buffer.from([0x89, 0x50, 0x00, 0xff]));
    await c.tool("sandbox_upload", { sandbox_id: sid, local_path: bin, path: "img/pic.bin" });
    assert.match((await c.tool("sandbox_read_file", { sandbox_id: sid, path: "img/pic.bin" })).text, /binary file of 4 bytes/);
    const back = join(dir, "out", "copy.csv");
    assert.match((await c.tool("sandbox_download", { sandbox_id: sid, path: "data.csv", local_path: back })).text, /Saved \/work\/data\.csv/);
    assert.equal(await readFile(back, "utf8"), "a,b\n1,2\n");
    const again = await c.tool("sandbox_download", { sandbox_id: sid, path: "data.csv", local_path: back });
    assert.equal(again.isError, true);
    assert.match(again.text, /already exists/);
    assert.equal((await c.tool("sandbox_download", { sandbox_id: sid, path: "data.csv", local_path: back, overwrite: true })).isError, false);
    assert.match((await c.tool("sandbox_upload", { sandbox_id: sid, local_path: join(dir, "missing.txt") })).text, /there is no file/);
    assert.match((await c.tool("sandbox_upload", { sandbox_id: sid, local_path: dir })).text, /is not a file/);

    assert.match((await c.tool("sandbox_set_timeout", { sandbox_id: sid, timeout_seconds: 1200 })).text, /is running/);
    assert.equal(fake.boxes.get(sid)?.data.timeout_seconds, 1200);
    assert.match((await c.tool("sandbox_list")).text, new RegExp(sid));
    assert.match((await c.tool("sandbox_status", { sandbox_id: sid })).text, /is running\.\nIt ends in/);

    assert.equal((await c.tool("sandbox_end", { sandbox_id: sid })).text, `Ended ${sid}.`);
    assert.equal(fake.boxes.get(sid)?.data.state, "ended");
    const late = await c.tool("sandbox_exec", { sandbox_id: sid, command: "true" });
    assert.equal(late.isError, true);
    assert.match(late.text, /has ended \(gone\)\. This sandbox has ended/);
    await c.close();
  });

  it("tells the agent what credits a sandbox needs, what else would do, and where to add them", async () => {
    const c = connect(api);
    fake.failNext.push({
      path: /^\/sandboxes$/, status: 402, times: 1,
      body: {
        code: "no_credits",
        error: "this sandbox could cost up to 240 credits (an hour at 4 a minute), and your account has 100: add credits on the dashboard's Credits page, give it a shorter timeout_seconds, or end another sandbox",
        balance: 100, needed: 240, add_credits_url: "https://dash.example/credits",
      },
    });
    const short = await c.tool("sandbox_create", { template: "python", timeout_seconds: 3600 });
    assert.equal(short.isError, true);
    assert.match(short.text, /could cost up to 240 credits .*a shorter timeout_seconds.* \(no_credits\)\. Credits are added at https:\/\/dash\.example\/credits\.$/);
    assert.doesNotMatch(short.text, /no credits left/, "the account may have some: just not enough for this");
    await c.close();
  });

  it("gives a sandbox the websites asked for, changes them, and says so", async () => {
    const c = connect(api);
    const made = await c.tool("sandbox_create", { template: "browser", internet: ["pypi.org", "*.github.com"] });
    assert.equal(made.isError, false);
    const sid = sbxId(made.text);
    assert.deepEqual(fake.creates.at(-1)?.body, {
      template: "browser", timeout_seconds: 600, metadata: { client: "meshly-sandboxes" }, internet: { allow: ["pypi.org", "*.github.com"] },
    });
    assert.match(made.text, /\(browser, 2048 MB, 2 CPUs\)/, "the browser template's own size");
    assert.match(made.text, /It may reach these websites: pypi\.org, \*\.github\.com\./);
    assert.doesNotMatch(made.text, /no internet/);

    assert.match((await c.tool("sandbox_set_internet", { sandbox_id: sid, allow: ["*"] })).text, /It may reach every website\./);
    assert.deepEqual(fake.boxes.get(sid)?.data.internet, { allow: ["*"] });
    assert.match((await c.tool("sandbox_set_internet", { sandbox_id: sid, allow: [] })).text, /It has no internet now\./);
    assert.equal(fake.boxes.get(sid)?.data.internet, undefined);
    const refused = await c.tool("sandbox_set_internet", { sandbox_id: sid, allow: ["conflict.example"] });
    assert.equal(refused.isError, true);
    assert.match(refused.text, /doesn't give sandboxes the internet \(conflict\)/);

    const box = fake.boxes.get(sid);
    assert.ok(box);
    box.data.internet = { allow: ["pypi.org"], blocked: ["evil.com"] };
    assert.match((await c.tool("sandbox_status", { sandbox_id: sid })).text, /turned away lately \(not in its list, or with only private addresses\): evil\.com\./);

    const plain = await c.tool("sandbox_create", { template: "python", internet: [] });
    assert.match(plain.text, /It has no internet\./);
    assert.equal(fake.creates.at(-1)?.body.internet, false, "an empty list asks for none");
    await c.tool("sandbox_create", { template: "python" });
    assert.equal("internet" in (fake.creates.at(-1)?.body ?? {}), false, "left out, the platform's default: every website");
    assert.match((await c.tool("sandbox_templates")).text, /- browser: Chromium with Playwright \(ubuntu:24\.04; 2048 MB and 2 CPUs unless asked otherwise\)/);
    await c.close();
  });

  it("shows a web page it opened in a browser sandbox, and says why one did not open", async () => {
    const c = connect(api);
    const sid = sbxId((await c.tool("sandbox_create", { template: "browser", internet: ["example.com"] })).text);
    const other = sbxId((await c.tool("sandbox_create", { template: "python" })).text);
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"); // a PNG's first bytes
    const jpg = Buffer.from("ffd8ffe000104a464946", "hex");
    fake.onExec = (b, files, d) => {
      if (!Array.isArray(b.args) || b.args[1] !== "/tmp/mcp-runs/screenshot.py") return undefined;
      if (d.template !== "browser") return { exit_code: 1, stdout: "", stderr: "Traceback (most recent call last):\nModuleNotFoundError: No module named 'playwright'\n" };
      const set = JSON.parse(String(b.stdin)) as Record<string, unknown>;
      const url = String(set.url);
      if (url.includes("evil.com")) return { exit_code: 0, stdout: JSON.stringify({ error: `Page.goto: net::ERR_NAME_NOT_RESOLVED at ${url}/` }) + "\n", stderr: "" };
      if (url.includes("crash")) return { exit_code: 1, stdout: "", stderr: "playwright._impl._errors.Error: Browser closed\n" };
      files.set(String(set.png), { bytes: png, mode: "644" });
      const big = url.includes("long");
      if (big) files.set(String(set.view), { bytes: jpg, mode: "644" });
      const out = { url: url + "/", title: "Example Domain", width: set.width, height: big ? 4000 : set.height, cut: big, png_bytes: big ? 3_000_000 : png.length, view: big ? set.view : set.png };
      return { exit_code: 0, stdout: "warming up\n" + JSON.stringify(out) + "\n", stderr: "" };
    };
    try {
      const shot = await c.content("sandbox_screenshot", { sandbox_id: sid, url: "example.com", width: 1024 });
      assert.equal(shot.isError, false);
      const ran = fake.execs.at(-1);
      assert.deepEqual([ran?.args, ran?.cwd, ran?.timeout_seconds], [["python3", "/tmp/mcp-runs/screenshot.py"], "/work", 120]);
      assert.deepEqual(JSON.parse(String(ran?.stdin)), {
        url: "https://example.com", png: "/work/screenshot-1.png", view: "/tmp/mcp-runs/screenshot-1.jpg",
        width: 1024, height: 800, full_page: false, wait_ms: 0, max_height: 4000, max_png: 1_500_000,
      });
      assert.match(fake.boxes.get(sid)?.files.get("/tmp/mcp-runs/screenshot.py")?.bytes.toString() ?? "", /sync_playwright/);
      assert.equal(shot.content.length, 2);
      assert.equal(shot.content[0]?.type, "text");
      assert.equal(shot.content[0]?.text, 'Screenshot of https://example.com/ ("Example Domain"), 1024x800 pixels. Saved in the sandbox as /work/screenshot-1.png (16 bytes).');
      assert.deepEqual(shot.content[1], { type: "image", data: png.toString("base64"), mimeType: "image/png" });

      // A long page: cut, and shown as the smaller JPEG; the PNG stays where it was asked to go.
      const long = await c.content("sandbox_screenshot", { sandbox_id: sid, url: "https://example.com/long", full_page: true, wait_ms: 500, save_as: "shots/long.png" });
      assert.equal(JSON.parse(String(fake.execs.at(-1)?.stdin)).full_page, true);
      assert.match(long.content[0]?.text ?? "", /1280x4000 pixels, cut at 4000 pixels high\. Saved in the sandbox as \/work\/shots\/long\.png \(2\.9 MiB\)\./);
      assert.deepEqual(long.content[1], { type: "image", data: jpg.toString("base64"), mimeType: "image/jpeg" });

      const away = await c.tool("sandbox_screenshot", { sandbox_id: sid, url: "https://evil.com" });
      assert.equal(away.isError, true);
      assert.match(away.text, /ERR_NAME_NOT_RESOLVED at https:\/\/evil\.com\/\. This sandbox may reach only example\.com: add the website's name with sandbox_set_internet/);
      const crashed = await c.tool("sandbox_screenshot", { sandbox_id: sid, url: "https://example.com/crash" });
      assert.match(crashed.text, /the screenshot failed \(exit code 1\): playwright\._impl\._errors\.Error: Browser closed/);
      const noBrowser = await c.tool("sandbox_screenshot", { sandbox_id: other, url: "index.html" });
      assert.equal(noBrowser.isError, true);
      assert.match(noBrowser.text, /needs a sandbox of the browser template/);
    } finally {
      fake.onExec = undefined;
    }
    await c.close();
  });

  it("opens what the agent names: an address, a file in the sandbox, localhost or a website", () => {
    assert.equal(pageOf("https://example.com/a?b=1"), "https://example.com/a?b=1");
    assert.equal(pageOf("http://localhost:8000"), "http://localhost:8000");
    assert.equal(pageOf("localhost:3000/app"), "http://localhost:3000/app");
    assert.equal(pageOf("127.0.0.1:5173"), "http://127.0.0.1:5173");
    assert.equal(pageOf("/work/site/index.html"), "/work/site/index.html");
    assert.equal(pageOf("index.html"), "/work/index.html");
    assert.equal(pageOf("./out/report.htm"), "/work/out/report.htm");
    assert.equal(pageOf("example.com"), "https://example.com");
    assert.equal(pageOf(" docs.python.org/3/ "), "https://docs.python.org/3/");
    assert.equal(pageOf("data:text/html,<h1>hi</h1>"), "data:text/html,<h1>hi</h1>");
    assert.equal(pageOf("file:///etc/hostname"), "file:///etc/hostname");
  });

  it("tells the agent what was wrong with its arguments, as tool errors it can fix", async () => {
    const c = connect(api);
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ["sandbox_exec", { command: "ls" }, /sandbox_id is needed/],
      ["sandbox_exec", { sandbox_id: "sbx_1", command: 5 }, /command must be a string/],
      ["sandbox_create", { template: "rust" }, /template is base, python, node or browser \(invalid_request, template\)/],
      ["sandbox_build_template", { name: "web" }, /dockerfile is needed/],
      ["sandbox_create", { memory_mb: 300 }, /memory_mb must be one of 512, 1024, 2048, 4096/],
      ["sandbox_create", { timeout_seconds: 5 }, /at least 10/],
      ["sandbox_create", { template: "python", image: "golang:1.24" }, /template or image, not both/],
      ["sandbox_create", { packages: ["git"] }, /give image too/],
      ["sandbox_create", { size: "big" }, /takes no size/],
      ["sandbox_create", { internet: "pypi.org" }, /internet must be a list of strings/],
      ["sandbox_create", { internet: ["two words"] }, /not a website's name \(invalid_request, internet\)/],
      ["sandbox_exec", { sandbox_id: "sbx_1", command: "ls", env: { A: 1 } }, /env must be an object of strings/],
      ["sandbox_status", { sandbox_id: "sbx_nope" }, /no such sandbox \(not_found\)/],
      ["sandbox_set_internet", { sandbox_id: "sbx_1" }, /allow is needed/],
      ["sandbox_screenshot", { sandbox_id: "sbx_1", url: "example.com", width: 100 }, /width must be at least 320/],
      ["sandbox_screenshot", { sandbox_id: "sbx_1" }, /url is needed/],
    ];
    for (const [name, args, want] of cases) {
      const r = await c.tool(name, args);
      assert.equal(r.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(r.text, want);
    }
    const unknown = await c.call("tools/call", { name: "sandbox_fly", arguments: {} });
    assert.equal(unknown.error?.code, -32602);
    await c.close();
  });

  it("follows JSON-RPC: errors for unknown methods and bad JSON, nothing for notifications, batches answered together", async () => {
    const c = connect(api);
    assert.equal((await c.call("resources/list")).error?.code, -32601);
    c.raw("{not json");
    c.raw(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    c.raw(JSON.stringify([{ jsonrpc: "2.0", id: "b1", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "b2", method: "ping" }]));
    await c.call("ping");
    assert.ok(c.replies.some((r) => r.id === null && r.error?.code === -32700));
    assert.deepEqual(c.replies.filter((r) => r.id === "b1" || r.id === "b2").map((r) => r.id).sort(), ["b1", "b2"]);
    assert.ok(!c.replies.some((r) => r.id === undefined), "no answer to a notification");
    await c.close();
  });

  it("ends the sandboxes it started when the agent goes away, and no others", async () => {
    const other = await api.create({ template: "python" });
    const c = connect(api);
    const a = sbxId((await c.tool("sandbox_create", {})).text);
    const b = sbxId((await c.tool("sandbox_create", { template: "node" })).text);
    await c.tool("sandbox_end", { sandbox_id: b });
    await c.tool("sandbox_exec", { sandbox_id: other.id, command: "true" });
    await c.close();
    assert.equal(fake.boxes.get(a)?.data.state, "ended");
    assert.equal(fake.boxes.get(a)?.data.end_reason, "deleted");
    assert.equal(fake.boxes.get(other.id)?.data.state, "running", "one it only used stays");
    await other.kill();
  });

  it("pauses a sandbox, keeps it when the agent goes away, and resumes it", async () => {
    const c = connect(api);
    const sid = sbxId((await c.tool("sandbox_create", { on_timeout: "pause", timeout_seconds: 86400 })).text);
    assert.equal(fake.creates.at(-1)?.body.on_timeout, "pause");
    assert.equal(fake.creates.at(-1)?.body.timeout_seconds, 86400);
    const paused = await c.tool("sandbox_pause", { sandbox_id: sid });
    assert.match(paused.text, /is paused \(520 MB of memory saved\): sandbox_resume/);
    const exec = await c.tool("sandbox_exec", { sandbox_id: sid, command: "true" });
    assert.equal(exec.isError, true);
    assert.match(exec.text, /\(paused\)\. It is paused: resume it with sandbox_resume/);
    assert.match((await c.tool("sandbox_list", {})).text, new RegExp(`${sid}.*paused`));
    await c.close();
    assert.equal(fake.boxes.get(sid)?.data.state, "paused", "a paused sandbox stays when the agent goes");

    const again = connect(api);
    const resumed = await again.tool("sandbox_resume", { sandbox_id: sid, timeout_seconds: 600 });
    assert.match(resumed.text, /is running[\s\S]*carried on where it was paused/);
    assert.equal(fake.boxes.get(sid)?.data.timeout_seconds, 600);
    await again.close();
    assert.equal(fake.boxes.get(sid)?.data.state, "ended", "resumed, it ends with the server again");
  });

  it("shares a port as a link the person can open, and stops", async () => {
    const c = connect(api);
    const sid = sbxId((await c.tool("sandbox_create", { template: "node" })).text);
    const shared = await c.tool("sandbox_preview", { sandbox_id: sid, port: 5173, dev: true });
    assert.match(shared.text, /^Port 5173 of sbx_\S+ is at https:\/\/5173-sbx[a-z0-9]+\.preview\.test\/ \(as a dev server/);
    assert.equal(fake.boxes.get(sid)?.data.previews?.[0]?.dev, true);
    assert.match((await c.tool("sandbox_status", { sandbox_id: sid })).text, /Shared ports: 5173 at https:\/\/5173-sbx/);
    const bad = await c.tool("sandbox_preview", { sandbox_id: sid, port: 70000 });
    assert.equal(bad.isError, true);
    assert.equal((await c.tool("sandbox_close_preview", { sandbox_id: sid, port: 5173 })).text, `Port 5173 of ${sid} is no longer shared.`);
    assert.deepEqual(fake.boxes.get(sid)?.data.previews, []);
    await c.close();
  });

  it("names the person's API keys, and starts a sandbox with one", async () => {
    const c = connect(api);
    assert.match((await c.tool("sandbox_secrets", {})).text, /keeps no API keys/);
    await api.secrets.set("OPENAI_API_KEY", { value: "sk-x", hosts: ["api.openai.com"] });
    const list = await c.tool("sandbox_secrets", {});
    assert.equal(list.text, "- OPENAI_API_KEY: for api.openai.com");
    assert.equal(list.text.includes("sk-x"), false);
    const made = await c.tool("sandbox_create", { template: "python", secrets: ["OPENAI_API_KEY"] });
    assert.match(made.text, /API keys: OPENAI_API_KEY/);
    assert.doesNotMatch(made.text, /no internet/);
    assert.deepEqual(fake.creates.at(-1)?.body.secrets, ["OPENAI_API_KEY"]);
    await c.close();
    await api.secrets.delete("OPENAI_API_KEY");
  });

  it("makes a volume, and keeps its files from one sandbox to the next", async () => {
    const c = connect(api);
    assert.match((await c.tool("sandbox_volumes", {})).text, /keeps no volumes/);
    const made = await c.tool("sandbox_create_volume", { name: "work", size_gb: 3 });
    assert.equal(made.isError, false, made.text);
    assert.match(made.text, /- work \(3 GB\): new/);
    assert.match(made.text, /\{"\/data": "work"\}/);

    const first = await c.tool("sandbox_create", { template: "python", volumes: { "/data": "work" } });
    assert.match(first.text, /Volumes: work at \/data/);
    assert.deepEqual(fake.creates.at(-1)?.body.volumes, [{ name: "work", path: "/data" }]);
    const sid = sbxId(first.text);
    assert.match((await c.tool("sandbox_volumes", {})).text, new RegExp(`- work \\(3 GB\\): in the sandbox ${sid}`));
    const busy = await c.tool("sandbox_create", { template: "python", volumes: { "/data": "work" } });
    assert.equal(busy.isError, true);
    assert.match(busy.text, /in use by the sandbox .*End the sandbox that has it/);
    assert.equal((await c.tool("sandbox_write_file", { sandbox_id: sid, path: "/data/a.txt", content: "kept" })).isError, false);
    await c.tool("sandbox_end", { sandbox_id: sid });

    const next = await c.tool("sandbox_create", { template: "python", volumes: { "/data": "work" } });
    const nid = sbxId(next.text);
    assert.equal((await c.tool("sandbox_read_file", { sandbox_id: nid, path: "/data/a.txt" })).text, "kept");
    await c.tool("sandbox_end", { sandbox_id: nid });
    const unknown = await c.tool("sandbox_create", { template: "python", volumes: { "/data": "nope" } });
    assert.match(unknown.text, /Make it with sandbox_create_volume/);
    assert.match((await c.tool("sandbox_create", { volumes: ["/data"] })).text, /volumes must be an object of strings/);
    await c.close();
    await api.volumes.delete("work");
  });

  it("starts a sandbox that starts again elsewhere if its machine dies, and says it", async () => {
    const c = connect(api);
    const made = await c.tool("sandbox_create", { template: "python", on_machine_loss: "restart" });
    assert.match(made.text, /If its machine goes offline it starts again on another one/);
    assert.equal(fake.creates.at(-1)?.body.on_machine_loss, "restart");
    const plain = await c.tool("sandbox_create", { template: "python" });
    assert.doesNotMatch(plain.text, /starts again on another/);
    assert.equal("on_machine_loss" in (fake.creates.at(-1)?.body ?? {}), false);
    await c.close();
  });

  it("starts a sandbox with a fixed outgoing address, and says it", async () => {
    const c = connect(api);
    const made = await c.tool("sandbox_create", { template: "python", internet: ["api.stripe.com"], fixed_address: true });
    assert.match(made.text, /Outgoing address: 203\.0\.113\.7/);
    assert.equal(fake.creates.at(-1)?.body.fixed_address, true);
    await c.close();
  });

  it("builds a template from a Dockerfile, says why a build failed, and starts sandboxes from it", async () => {
    const c = connect(api);
    const dockerfile = "FROM docker.io/library/node:22-slim\nCOPY server.js /srv/\n";
    const built = await c.tool("sandbox_build_template", { name: "web", dockerfile, files: { "server.js": "// hi\n" }, start: "node /srv/server.js", wait_seconds: 30 });
    assert.equal(built.isError, false, built.text);
    assert.match(built.text, /version 1 is built\. Start sandboxes from it with sandbox_create's template web/);
    assert.deepEqual(fake.templates.get("web")?.view.files, { "server.js": "// hi\n" });
    assert.match((await c.tool("sandbox_templates")).text, /- web \(the person's, ready, version 1\): from a Dockerfile \(FROM docker\.io\/library\/node:22-slim; 512 MB/);
    const made = await c.tool("sandbox_create", { template: "web" });
    assert.match(made.text, /is running/);
    assert.equal(fake.creates.at(-1)?.body.template, "web");

    const failed = await c.tool("sandbox_build_template", { name: "web", dockerfile: dockerfile + "RUN fail\n", wait_seconds: 30 });
    assert.match(failed.text, /version 2 failed to build: its build failed: RUN exited with 1\. Fix the Dockerfile/);
    assert.match(failed.text, /Sandboxes start from its version 1/);
    assert.match(failed.text, /--- the end of its build's output ---\nSTEP 2\/2: RUN fail/);
    const pinned = await c.tool("sandbox_create", { template: "web:2" });
    assert.equal(pinned.isError, true);
    assert.match(pinned.text, /isn't built \(not_ready\)$/);

    const waiting = await c.tool("sandbox_build_template", { name: "web", dockerfile, wait_seconds: 0 });
    assert.match(waiting.text, /version 3 is still building \(queued, 0%\)\. Call sandbox_templates with name web/);
    const again = await c.tool("sandbox_build_template", { name: "web", dockerfile, wait_seconds: 0 });
    assert.equal(again.isError, true);
    assert.match(again.text, /Wait for that build with sandbox_templates's name/);
    assert.match((await c.tool("sandbox_templates", { name: "web", wait_seconds: 30 })).text, /version 3 is built/);
    await c.close();
    await api.deleteTemplate("web");
  });

  it("says to set the key when it has none", async () => {
    const c = connect(undefined);
    const r = await c.tool("sandbox_create", {});
    assert.equal(r.isError, true);
    assert.match(r.text, /MESHLY_SANDBOX_KEY/);
    await c.close();
  });

  it("cuts long output from the middle, saying how much", () => {
    assert.equal(clip("short", 10), "short");
    const cut = clip("a".repeat(60) + "b".repeat(40), 50);
    assert.ok(cut.startsWith("a".repeat(30)));
    assert.ok(cut.endsWith("b".repeat(20)));
    assert.match(cut, /50 characters cut/);
  });

  it("runs as a program on stdin and stdout, as Claude Code starts it", async () => {
    const main = fileURLToPath(new URL("../mcp/main.ts", import.meta.url));
    const child = spawn(process.execPath, [main], { env: { ...process.env, MESHLY_SANDBOX_KEY: KEY, MESHLY_SANDBOX_URL: fake.url }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise<number | null>((r) => child.on("exit", r));
    const lines = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sandbox_create", arguments: { template: "python" } } },
    ];
    child.stdin.write(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    for (let i = 0; i < 100 && out.split("\n").filter(Boolean).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    child.stdin.end();
    assert.equal(await exited, 0);
    const replies = out.trim().split("\n").map((l) => JSON.parse(l) as Reply);
    assert.equal(replies[0]?.result.protocolVersion, "2025-11-25");
    const sid = sbxId(replies[1]?.result.content[0].text);
    assert.equal(fake.boxes.get(sid)?.data.state, "ended", "ended when its input closed");
  });
});
