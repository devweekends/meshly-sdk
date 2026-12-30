import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { SandboxData, SandboxVolume, TemplateVersion, YourTemplate } from "../src/index.ts";

// A fake of the sandbox API (contracts/sandbox-api.yaml): sandboxes in memory
// that run after a few polls, commands answered by a table, files in a map.
// Not the real server: internal/cp/sandboxes_test.go tests that.

type Files = Map<string, { bytes: Buffer; mode: string }>;

export interface Fake {
  url: string;
  boxes: Map<string, { data: SandboxData; polls: number; files: Files }>;
  /** The API keys kept: name to value and websites. */
  secrets: Map<string, { value: string; hosts: string[] }>;
  /** Your templates (decision 0065): each version builds after two polls; a Dockerfile with "fail" in it fails. */
  templates: Map<string, { view: YourTemplate; polls: number }>;
  /** Your volumes (decision 0066): in use while a live sandbox has one; what a sandbox wrote at a volume's path is in files. */
  volumes: Map<string, { view: SandboxVolume; files: Files }>;
  creates: { body: Record<string, unknown>; idem: string | undefined }[];
  execs: Record<string, unknown>[];
  /** The bodies terminal addresses were asked for with. */
  terminals: Record<string, unknown>[];
  /** Answers the next calls to a path with this status, and body (by default a 503's). */
  failNext: { path: RegExp; status: number; times: number; body?: Record<string, unknown> }[];
  /** Plays a command's part, as a program in the sandbox would: its answer, or undefined for the usual one. */
  onExec?: (body: Record<string, unknown>, files: Files, sandbox: SandboxData) => { exit_code: number; stdout: string; stderr: string } | undefined;
  close(): Promise<void>;
}

export const KEY = "sbk_test";

async function body(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

function json(res: ServerResponse, status: number, v: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(v));
}

export async function startFake(): Promise<Fake> {
  const fake: Fake = {
    url: "", boxes: new Map(), secrets: new Map(), templates: new Map(), volumes: new Map(), creates: [], execs: [], terminals: [], failNext: [], close: async () => {},
  };
  // A volume's view now: in use while a live sandbox has it.
  const volumeView = (name: string): SandboxVolume | undefined => {
    const v = fake.volumes.get(name);
    if (!v) return undefined;
    const holder = [...fake.boxes.values()].find((b) => ["starting", "running", "pausing", "paused"].includes(b.data.state) && b.data.volumes?.some((x) => x.name === name));
    const view = { ...v.view };
    if (holder) Object.assign(view, { state: "in_use", sandbox: holder.data.id });
    return view;
  };
  const byIdem = new Map<string, string>();
  // Each sandbox's volumes: where it has them, and what they keep.
  const boxVolumes = new Map<string, { path: string; kept: Files }[]>();
  let n = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname.replace(/^\/sandbox\/v1/, "");
    const fail = fake.failNext.find((f) => f.times > 0 && f.path.test(p));
    if (fail) {
      fail.times--;
      res.writeHead(fail.status, { "content-type": "application/json", "retry-after": "0" });
      return res.end(JSON.stringify(fail.body ?? { error: "busy", code: "no_capacity" }));
    }
    if (req.headers.authorization !== `Bearer ${KEY}`) return json(res, 401, { error: "a sandbox key is needed", code: "unauthorized" });
    const m = p.match(/^\/sandboxes\/([^/]+)(\/.*)?$/);
    const box = m ? fake.boxes.get(m[1] ?? "") : undefined;
    if (m && !box) return json(res, 404, { error: "no such sandbox", code: "not_found" });
    const live = () => box && ["running", "starting", "pausing", "paused"].includes(box.data.state);
    const sm = p.match(/^\/secrets(?:\/([^/]+))?$/);
    if (sm) {
      const view = (name: string) => ({ name, hosts: fake.secrets.get(name)?.hosts ?? [], created_at: "2026-12-30T00:00:00Z", updated_at: "2026-12-30T00:00:00Z" });
      const name = decodeURIComponent(sm[1] ?? "");
      if (req.method === "GET" && !name) return json(res, 200, { secrets: [...fake.secrets.keys()].sort().map(view) });
      if (req.method === "DELETE" && name) {
        if (!fake.secrets.delete(name)) return json(res, 404, { error: "you keep no key named " + name, code: "not_found" });
        return json(res, 200, { deleted: name });
      }
      if (req.method === "PUT" && name) {
        const b = JSON.parse((await body(req)).toString()) as { value?: string; hosts?: string[] };
        const had = fake.secrets.get(name);
        if (!had && (b.value === undefined || b.hosts === undefined))
          return json(res, 400, { error: "a new key needs its value and its websites", code: "invalid_request" });
        if (b.hosts?.includes("*")) return json(res, 400, { error: "a key is for named websites, not *", code: "invalid_request" });
        fake.secrets.set(name, { value: b.value ?? had?.value ?? "", hosts: b.hosts ?? had?.hosts ?? [] });
        return json(res, had ? 200 : 201, view(name));
      }
    }
    const vm = p.match(/^\/volumes(?:\/([^/]+))?$/);
    if (vm) {
      const name = decodeURIComponent(vm[1] ?? "");
      if (req.method === "GET" && !name) return json(res, 200, { volumes: [...fake.volumes.keys()].sort().map(volumeView) });
      if (req.method === "POST" && !name) {
        const b = JSON.parse((await body(req)).toString()) as { name?: string; size_gb?: number };
        const n = String(b.name ?? "");
        if (!/^[a-z][a-z0-9-]{0,39}$/.test(n)) return json(res, 400, { error: "a volume's name is 1 to 40 small letters, digits and -", code: "invalid_request" });
        if (fake.volumes.has(n)) return json(res, 409, { error: "you keep a volume named " + n + " already", code: "conflict" });
        const view: SandboxVolume = { name: n, size_gb: b.size_gb ?? 5, state: "new", created_at: new Date().toISOString() };
        fake.volumes.set(n, { view, files: new Map() });
        return json(res, 201, view);
      }
      const v = volumeView(name);
      if (!v) return json(res, 404, { error: "you keep no volume named " + name, code: "not_found" });
      if (req.method === "GET") return json(res, 200, v);
      if (req.method === "DELETE") {
        if (v.state === "in_use") return json(res, 409, { error: `the volume ${name} is in use by the sandbox ${v.sandbox}: end it first`, code: "conflict" });
        fake.volumes.delete(name);
        res.writeHead(204).end();
        return;
      }
    }
    const tm = p.match(/^\/templates\/([^/]+)$/);
    if (tm) {
      const name = decodeURIComponent(tm[1] ?? "");
      const had = fake.templates.get(name);
      if (req.method === "PUT") {
        const b = JSON.parse((await body(req)).toString()) as Record<string, unknown>;
        const dockerfile = String(b.dockerfile ?? "");
        const from = dockerfile.match(/^FROM\s+(\S+)/im)?.[1];
        if (!from) return json(res, 400, { error: "dockerfile: it has no FROM line", code: "invalid_request", field: "dockerfile" });
        if (had?.view.latest.state === "building") return json(res, 409, { error: `the template ${name} is building its version ${had.view.latest.version}`, code: "conflict" });
        const now = new Date().toISOString();
        const latest: TemplateVersion = { version: (had?.view.latest.version ?? 0) + 1, state: "building", progress: { step: "queued", percent: 0 }, created_at: now };
        const view: YourTemplate = {
          name, kind: "yours", description: String(b.description ?? ""), image: from, memory_mb: Number(b.memory_mb ?? 512), cpus: Number(b.cpus ?? 1),
          state: had?.view.version ? "ready" : "building", version: had?.view.version ?? 0, latest,
          dockerfile, files: (b.files as Record<string, string> | undefined) ?? {}, start: b.start as string | undefined, ready: b.ready as string | undefined,
          versions: [latest, ...(had?.view.versions ?? [])], created_at: had?.view.created_at ?? now, updated_at: now,
        };
        fake.templates.set(name, { view, polls: 0 });
        return json(res, 202, view);
      }
      if (!had) return json(res, 404, { error: "you keep no template named " + name, code: "not_found" });
      if (req.method === "DELETE") {
        fake.templates.delete(name);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        const v = had.view;
        if (v.latest.state === "building" && ++had.polls >= 2) {
          const failed = /fail/.test(v.dockerfile ?? "");
          Object.assign(v.latest, failed ? { state: "failed", error: "its build failed: RUN exited with 1" } : { state: "ready", built_at: new Date().toISOString() });
          delete v.latest.progress;
          v.log = failed ? "STEP 2/2: RUN fail\n/bin/sh: fail: not found\n" : "STEP 1/1: FROM " + v.image + "\n";
          if (!failed) Object.assign(v, { version: v.latest.version, state: "ready" });
          else if (!v.version) v.state = "failed";
        }
        return json(res, 200, v);
      }
    }
    if (req.method === "POST" && p === "/sandboxes") {
      const b = JSON.parse((await body(req)).toString()) as Record<string, unknown>;
      const [own, pin] = String(b.template ?? "").split(":");
      const yours = fake.templates.get(own ?? "")?.view;
      if (yours && (pin ? !yours.versions?.some((v) => v.version === Number(pin) && v.state === "ready") : !yours.version))
        return json(res, 409, { error: `your template ${b.template} isn't built`, code: "not_ready" });
      const idem = req.headers["idempotency-key"] as string | undefined;
      fake.creates.push({ body: b, idem });
      if (idem && byIdem.has(idem)) return json(res, 200, fake.boxes.get(byIdem.get(idem) ?? "")?.data);
      if (b.template === "rust") return json(res, 400, { error: "template is base, python, node or browser", code: "invalid_request", field: "template" });
      const allow = (b.internet as { allow?: string[] } | undefined)?.allow ?? [];
      if (allow.some((a) => a.includes(" "))) return json(res, 400, { error: "internet.allow: not a website's name", code: "invalid_request", field: "internet" });
      const secrets = (b.secrets as string[] | undefined) ?? [];
      const missing = secrets.find((s) => !fake.secrets.has(s));
      if (missing) return json(res, 400, { error: "you keep no key named " + missing, code: "invalid_request", field: "secrets" });
      const volumes = (b.volumes as { name: string; path: string }[] | undefined) ?? [];
      for (const vol of volumes) {
        const v = volumeView(vol.name);
        if (!v) return json(res, 400, { error: "you keep no volume named " + vol.name, code: "invalid_request", field: "volumes" });
        if (v.state === "in_use") return json(res, 409, { error: `the volume ${vol.name} is in use by the sandbox ${v.sandbox}`, code: "conflict", field: "volumes" });
        if (vol.path.startsWith("/etc")) return json(res, 400, { error: vol.path + " is the sandbox's own", code: "invalid_request", field: "volumes" });
      }
      if (b.on_machine_loss !== undefined && b.on_machine_loss !== "fail" && b.on_machine_loss !== "restart")
        return json(res, 400, { error: 'on_machine_loss is "fail" or "restart"', code: "invalid_request", field: "on_machine_loss" });
      const browser = b.template === "browser";
      const id = `sbx_${String(++n).padStart(20, "0")}`;
      const data: SandboxData = {
        id, template: yours ? `${own}:${pin || yours.version}` : String(b.template ?? "base"), image: yours?.image ?? "docker.io/library/python:3.12-slim", state: "starting",
        progress: { step: "queued", percent: 0 }, memory_mb: Number(b.memory_mb ?? (browser ? 2048 : 512)), cpus: Number(b.cpus ?? (browser ? 2 : 1)),
        timeout_seconds: Number(b.timeout_seconds ?? 300), on_timeout: b.on_timeout === "pause" ? "pause" : "end", created_at: new Date().toISOString(),
        ...(allow.length ? { internet: { allow } } : {}),
        ...(secrets.length ? { secrets: [...new Set(secrets)] } : {}),
        ...(b.fixed_address === true ? { outgoing_address: "203.0.113.7" } : {}),
        ...(volumes.length ? { volumes } : {}),
        on_machine_loss: b.on_machine_loss === "restart" ? "restart" : "fail",
      };
      // A volume's files show at its path (the sandbox's own files are a map of their own).
      const files: Files = new Map();
      for (const vol of volumes) {
        const kept = fake.volumes.get(vol.name);
        if (!kept) continue;
        Object.assign(kept.view, { state: "ready", last_used_at: new Date().toISOString() });
        for (const [rel, f] of kept.files) files.set(vol.path + rel, f);
        boxVolumes.set(id, [...(boxVolumes.get(id) ?? []), { path: vol.path, kept: kept.files }]);
      }
      // broken fails to start; slow never does.
      fake.boxes.set(id, { data, polls: b.template === "broken" ? -1 : b.template === "slow" ? -2 : 0, files });
      if (idem) byIdem.set(idem, id);
      return json(res, 201, data);
    }
    if (req.method === "GET" && p === "/sandboxes") return json(res, 200, { sandboxes: [...fake.boxes.values()].map((b) => b.data) });
    if (req.method === "GET" && p === "/templates")
      return json(res, 200, {
        templates: [
          { name: "python", kind: "built-in", description: "Python", image: "python:3.12-slim", memory_mb: 512, cpus: 1 },
          { name: "browser", kind: "built-in", description: "Chromium with Playwright", image: "ubuntu:24.04", memory_mb: 2048, min_memory_mb: 1024, cpus: 2 },
          ...[...fake.templates.values()].map(({ view: { dockerfile, files, start, ready, log, versions, ...short } }) => short),
        ],
      });
    if (!box || !m) return json(res, 404, { error: "no such path", code: "not_found" });
    const rest = m[2] ?? "";
    if (req.method === "GET" && rest === "") {
      if (box.data.state === "pausing") Object.assign(box.data, { state: "paused", paused_mb: 520 });
      if (box.data.state === "starting" && box.polls !== -2) {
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
    // Pausing (decision 0061): it is saved by the next look; a resume while it
    // is still saved answers pausing once.
    if (req.method === "POST" && rest === "/pause") {
      if (box.data.state === "starting") return json(res, 409, { error: "the sandbox is still starting", code: "not_ready" });
      if (box.data.state === "running") Object.assign(box.data, { state: "pausing", paused_at: new Date().toISOString(), expires_at: new Date(Date.now() + 7 * 86400_000).toISOString() });
      return json(res, 200, box.data);
    }
    if (req.method === "POST" && rest === "/resume") {
      const raw = (await body(req)).toString();
      const b = (raw ? JSON.parse(raw) : {}) as { timeout_seconds?: number };
      if (box.data.state === "pausing") {
        Object.assign(box.data, { state: "paused", paused_mb: 520 });
        res.writeHead(409, { "content-type": "application/json", "retry-after": "0" });
        return res.end(JSON.stringify({ error: "the sandbox is still pausing", code: "pausing" }));
      }
      if (box.data.state === "paused") {
        Object.assign(box.data, { state: "starting", polls: 0, timeout_seconds: b.timeout_seconds ?? box.data.timeout_seconds });
        delete box.data.paused_at;
        delete box.data.paused_mb;
        box.polls = 0;
      }
      return json(res, 200, box.data);
    }
    // Preview links (decision 0062): a paused sandbox keeps its links.
    if (rest === "/previews" || rest.startsWith("/previews/")) {
      if (box.data.state === "starting") return json(res, 409, { error: "the sandbox is still starting", code: "not_ready" });
      const previews = (box.data.previews ??= []);
      if (req.method === "GET") return json(res, 200, { previews });
      if (req.method === "DELETE") {
        const i = previews.findIndex((x) => `/previews/${x.port}` === rest);
        if (i < 0) return json(res, 404, { error: "this sandbox shares no such port", code: "not_found" });
        previews.splice(i, 1);
        res.writeHead(204);
        return res.end();
      }
      const b = JSON.parse((await body(req)).toString()) as { port?: number; dev?: boolean };
      const port = Number(b.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return json(res, 400, { error: "a port is a number from 1 to 65535", code: "invalid_request" });
      let x = previews.find((y) => y.port === port);
      if (!x) {
        if (previews.length >= 10) return json(res, 409, { error: "a sandbox shares at most 10 ports", code: "conflict" });
        x = { port, url: `https://${port}-sbx${Math.random().toString(36).slice(2, 12)}.preview.test/` };
        previews.push(x);
      }
      if (b.dev) x.dev = true;
      else delete x.dev;
      return json(res, 200, x);
    }
    if (box.data.state === "pausing" || box.data.state === "paused")
      return json(res, 409, { error: "the sandbox is paused: resume it first", code: "paused" });
    if (req.method === "POST" && rest === "/timeout") {
      const b = JSON.parse((await body(req)).toString()) as { timeout_seconds: number };
      box.data.timeout_seconds = b.timeout_seconds;
      return json(res, 200, box.data);
    }
    if (req.method === "POST" && rest === "/internet") {
      const b = JSON.parse((await body(req)).toString()) as { allow?: unknown };
      if (!Array.isArray(b.allow) || b.allow.some((a) => typeof a !== "string" || a.includes(" ")))
        return json(res, 400, { error: "allow: not a website's name", code: "invalid_request", field: "allow" });
      if (b.allow.includes("conflict.example"))
        return json(res, 409, { error: "this sandbox's machine doesn't give sandboxes the internet", code: "conflict" });
      if (b.allow.length) box.data.internet = { allow: b.allow as string[] };
      else delete box.data.internet;
      return json(res, 200, box.data);
    }
    if (req.method === "POST" && rest === "/terminals") {
      if (box.data.state !== "running") return json(res, 409, { error: "the sandbox is still starting", code: "not_ready" });
      const raw = (await body(req)).toString();
      fake.terminals.push(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      return json(res, 200, { url: `ws://fake/sandbox/v1/terminal?ticket=t${fake.terminals.length}`, expires_at: new Date(Date.now() + 60_000).toISOString() });
    }
    if (req.method === "POST" && rest === "/exec") {
      const b = JSON.parse((await body(req)).toString()) as Record<string, unknown>;
      fake.execs.push(b);
      if (b.command === "missing") return json(res, 500, { error: "exec: no such program", code: "failed" });
      const played = fake.onExec?.(b, box.files, box.data);
      if (played) return json(res, 200, { ...played, timed_out: false, duration_ms: 900 });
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
        const f = { bytes: await body(req), mode: url.searchParams.get("mode") ?? "644" };
        box.files.set(path, f);
        // On a volume, it is kept there too.
        for (const v of boxVolumes.get(box.data.id) ?? []) if (path.startsWith(v.path + "/")) v.kept.set(path.slice(v.path.length), f);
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
