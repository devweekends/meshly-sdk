// An MCP server (Model Context Protocol) over the sandbox API: it gives an AI
// agent such as Claude Code tools to start sandboxes, run commands and code in
// them, see web pages in them, move files in and out, and end them. Its tools
// call the sandbox API with the person's sandbox key, through this SDK's
// Sandboxes client.
//
// It speaks MCP's stdio transport itself (JSON-RPC 2.0, one message a line on
// stdin and stdout) and offers tools only: initialize, ping, tools/list,
// tools/call and notifications/cancelled. So it needs no npm package, like the
// rest of this SDK (scripts/ci-guard.sh keeps it that way). main.ts starts it;
// the README's "Use sandboxes from an AI agent" says how to add it to Claude Code.

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { SandboxError } from "../src/index.ts";
import type { Sandbox, SandboxData, Sandboxes, SandboxTemplateName, SandboxVolume, YourTemplate } from "../src/index.ts";

export const SERVER_NAME = "meshly-sandboxes";
const VERSION = "0.1.0";

/** The MCP versions it knows, newest first: tools work the same in each. */
export const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/** What the agent is told about the tools when it connects. */
const INSTRUCTIONS = `Meshly sandboxes are throw-away Linux computers (microVMs) for running code and commands away from this computer.
Start one with sandbox_create. The templates are python (Python 3.12 with numpy, pandas, matplotlib, seaborn, scipy, scikit-learn, requests, pillow, openpyxl, beautifulsoup4, sympy), node (Node.js 22 with npm, TypeScript, tsx), base (Ubuntu 24.04 with bash, Python 3, git, curl, jq, sqlite3) and browser (Chromium with Playwright for Python).
For a project that needs its own setup, sandbox_build_template makes a template of the person's from a Dockerfile (once, taking minutes); sandboxes then start from it in a second with sandbox_create's template set to its name.
Run shell commands with sandbox_exec, or a whole script with sandbox_run_code. Commands run as root in /work.
A sandbox reaches every website by default, through Meshly's gateway (websites see the gateway's address), on ports 80 and 443: pip install, npm install, git clone over https and downloads work. sandbox_create's internet can limit it to some websites (pypi.org, *.github.com for its subdomains) or, with [], take it away; sandbox_set_internet changes it on a running sandbox. If a sandbox says it has no internet, the platform has no gateway running yet: use what its template has, or make a custom one with sandbox_create's image and packages (installed once, with internet, when the template is made).
For an API that needs a key (OpenAI, Anthropic, GitHub...), never ask for the key or put it in a sandbox: the person keeps it with Meshly (the dashboard's Sandboxes page), and sandbox_create's secrets names it. The sandbox's programs then find a placeholder in that variable (OPENAI_API_KEY, say), and their HTTPS calls to the key's websites carry the real key. sandbox_secrets lists the keys the person keeps.
To see a web page, start a browser sandbox and call sandbox_screenshot with its address: a website the sandbox may reach, a server running in the sandbox (http://localhost:8000) or an HTML file in it. It answers the picture. To click, type or read a page, run a Playwright for Python script in the browser sandbox with sandbox_run_code.
To show the person a website or app that runs in a sandbox, start its server in the background with its output going to a file (for example: nohup python3 -m http.server 8000 > /tmp/web.log 2>&1 &), then call sandbox_preview with its port: it answers a link anyone can open in a browser while the sandbox runs.
Move files from and to this computer with sandbox_upload and sandbox_download, or write and read text files with sandbox_write_file and sandbox_read_file.
Every minute a sandbox runs costs credits: end it with sandbox_end when the task is done. It also ends when its time runs out (sandbox_create's timeout_seconds, changed with sandbox_set_timeout) and when this server stops.
To keep a sandbox for later without paying for its CPUs, pause it with sandbox_pause: its machine saves it, and sandbox_resume carries on where it was, with the programs it ran, even after this server restarts. A paused sandbox is kept 7 days.
A sandbox's files go when it ends. To keep some for later sandboxes (a project, a database, downloaded models), put them on one of the person's volumes: sandbox_create_volume makes one (once), and sandbox_create's volumes puts it at a folder, such as /data. What sandboxes write in that folder is kept for the next sandbox made with the volume. sandbox_volumes lists the person's volumes. A volume is in one sandbox at a time. Its machine copies it off about every minute: if that machine dies, the volume moves to another as its newest copy left it.

A sandbox runs on someone's machine, which can go offline. For long work give sandbox_create on_machine_loss "restart": it then starts again on another machine (from its template; its volumes as their newest copies left them; what was in memory or outside its volumes is gone). Its state goes back to starting meanwhile: wait with sandbox_status, then carry on from what is on its volumes.`;

const DEFAULT_TIMEOUT = 600; // a sandbox's life, in seconds, unless the agent asks otherwise
const CREATE_WAIT_MS = 120_000; // how long sandbox_create waits for it to run
const MAX_STATUS_WAIT = 300;
const BUILD_WAIT = 600; // how long sandbox_build_template waits for its build, unless asked otherwise
const MAX_BUILD_WAIT = 1800;
const MAX_BUILD_LOG = 3000; // the end of a build's output an answer shows
const BUILD_POLL_MS = 2000; // how often a build is looked at
const MAX_STDOUT = 20_000; // characters of a command's output given back to the agent
const MAX_STDERR = 10_000;
const MAX_READ = 50_000;
const MAX_UPLOAD = 100 << 20; // the API's limit for one file
const RUNS_DIR = "/tmp/mcp-runs"; // sandbox_run_code's scripts, out of /work
const SHOT_HEIGHT = 4000; // a full-page screenshot is cut at this many pixels: a taller picture is too small to read
const SHOT_INLINE = 1_500_000; // a screenshot's PNG over this many bytes is shown as a JPEG instead

/** What a tool answers: text, or text and pictures. */
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

type Prop =
  | { type: "string"; description: string; enum?: string[] }
  | { type: "integer"; description: string; enum?: number[]; minimum?: number; maximum?: number }
  | { type: "boolean"; description: string }
  | { type: "array"; description: string; items: { type: "string" } }
  | { type: "object"; description: string; additionalProperties: { type: "string" } };

type Args = Record<string, unknown>;

interface Tool {
  name: string;
  title: string;
  description: string;
  properties: Record<string, Prop>;
  required: string[];
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run(args: Args, s: Session, signal: AbortSignal): Promise<string | Content[]>;
}

/** A tool's failure, told to the agent as it is. */
class ToolError extends Error {}

const id: Prop = { type: "string", description: "The sandbox's id (sbx_...), from sandbox_create or sandbox_list" };

const str = (a: Args, k: string): string | undefined => (typeof a[k] === "string" ? (a[k] as string) : undefined);
const num = (a: Args, k: string): number | undefined => (typeof a[k] === "number" ? (a[k] as number) : undefined);

/** A path in a sandbox as the API takes it: a relative one is under /work. */
const inBox = (path: string): string => (path.startsWith("/") ? path : `/work/${path.replace(/^\.\//, "")}`);

/**
 * The page sandbox_screenshot opens: an address with a scheme as it is, a
 * path or an HTML file's name as a file in the sandbox, localhost over
 * http, and any other name as a website over https.
 */
export function pageOf(url: string): string {
  const u = url.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^(data|about):/i.test(u)) return u;
  if (u.startsWith("/") || u.startsWith(".") || /\.(html?|xhtml|svg)$/i.test(u)) return inBox(u);
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(u)) return `http://${u}`;
  return `https://${u}`;
}

/**
 * sandbox_screenshot's script, run with python3 in a browser sandbox. Its
 * settings come on stdin; it answers one line of JSON. The sandbox is its
 * own VM, so Chromium's own sandbox stays off, as Playwright leaves it.
 */
const SHOT_SCRIPT = `import json, os, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

a = json.load(sys.stdin)
url = a["url"]
if url.startswith("/"):
    if not os.path.isfile(url):
        print(json.dumps({"error": "there is no file " + url + " in the sandbox"}))
        sys.exit(0)
    url = Path(url).as_uri()
os.makedirs(os.path.dirname(a["png"]), exist_ok=True)
with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        page = browser.new_page(viewport={"width": a["width"], "height": a["height"]})
        try:
            page.goto(url, wait_until="load", timeout=45000)
        except Exception as e:
            print(json.dumps({"error": str(e).splitlines()[0]}))
            sys.exit(0)
        try:
            page.wait_for_load_state("networkidle", timeout=3000)
        except Exception:
            pass
        if a["wait_ms"]:
            page.wait_for_timeout(a["wait_ms"])
        shot = {}
        height, cut = a["height"], False
        if a["full_page"]:
            full = int(page.evaluate("Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)"))
            height, cut = min(max(full, a["height"]), a["max_height"]), full > a["max_height"]
            shot = {"full_page": True, "clip": {"x": 0, "y": 0, "width": a["width"], "height": height}}
        page.screenshot(path=a["png"], **shot)
        view = a["png"]
        if os.path.getsize(view) > a["max_png"]:
            view = a["view"]
            page.screenshot(path=view, type="jpeg", quality=70, **shot)
        out = {"url": page.url, "title": page.title(), "width": a["width"], "height": height, "cut": cut,
               "png_bytes": os.path.getsize(a["png"]), "view": view}
    finally:
        browser.close()
print(json.dumps(out))
`;

const TOOLS: Tool[] = [
  {
    name: "sandbox_templates",
    title: "List sandbox templates",
    description:
      "Lists the templates a sandbox can start from: the built-in ones, with what each has installed, then the person's own (made with sandbox_build_template), with their state. " +
      "With name, says how one of the person's is: its versions, and its newest build's error and output; with wait_seconds, waits that long for a build to finish.",
    properties: {
      name: { type: "string", description: "One of the person's templates, to see in full." },
      wait_seconds: { type: "integer", minimum: 0, maximum: MAX_BUILD_WAIT, description: "With name: wait up to this long for its build to finish. Default 0." },
    },
    required: [],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const name = str(a, "name");
      if (name) return describeTemplate(await waitForBuild(s.sdk(), await s.sdk().getTemplate(name), (num(a, "wait_seconds") ?? 0) * 1000, signal));
      const ts = await s.sdk().templates();
      const sized = (t: { memory_mb?: number; cpus?: number }) => (t.memory_mb ? `; ${t.memory_mb} MB and ${t.cpus} CPU${t.cpus === 1 ? "" : "s"} unless asked otherwise` : "");
      const line = (t: (typeof ts)[number]) => {
        if (t.kind !== "yours") return `- ${t.name}: ${t.description} (${t.image}${sized(t)})`;
        const state = t.version ? `ready, version ${t.version}` : t.state;
        const newer = t.version && t.latest.version !== t.version ? `; its version ${t.latest.version} is ${t.latest.state}` : "";
        return `- ${t.name} (the person's, ${state}${newer}): ${t.description || "from a Dockerfile"} (FROM ${t.image}${sized(t)})`;
      };
      return ts.map(line).join("\n") || "No templates.";
    },
  },
  {
    name: "sandbox_build_template",
    title: "Build a template from a Dockerfile",
    description:
      "Makes a template of the person's from a Dockerfile, or a new version of one, and waits for its build (minutes: a machine builds the image, boots it and saves it). " +
      "Sandboxes then start from it in about a second: sandbox_create with template set to its name. Its RUN lines have the internet; its sandboxes have only what sandbox_create gives them. " +
      "Each FROM needs a pinned tag (python:3.12-slim, not python or :latest) and the image needs bash. Its ENV is kept; its CMD, ENTRYPOINT, USER and WORKDIR are not: use start for a program that should be running. " +
      "If the build fails, the answer has its error and the end of its output; the version before, if any, stays in use.",
    properties: {
      name: { type: "string", description: "Its name: lower-case letters, digits and -, starting with a letter, at most 40 (my-app)." },
      dockerfile: { type: "string", description: "The Dockerfile's text." },
      files: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Text files beside the Dockerfile for its COPY and ADD lines, by path (app/main.py) to their text. At most 100, 1 MB in all.",
      },
      start: { type: "string", description: "A shell command started in the background (in /work) before the template is saved, so each sandbox starts with it running: a server, for example." },
      ready: { type: "string", description: "A shell command tried each second (up to 2 minutes) before the template is saved, until it succeeds: curl -sf localhost:8000, for example." },
      description: { type: "string", description: "What it has, in a few words." },
      memory_mb: { type: "integer", enum: [512, 1024, 2048, 4096], description: "Its sandboxes' memory unless sandbox_create asks for another. Default 512." },
      cpus: { type: "integer", enum: [1, 2], description: "Its sandboxes' CPUs unless sandbox_create asks for another. Default 1." },
      wait_seconds: { type: "integer", minimum: 0, maximum: MAX_BUILD_WAIT, description: `How long to wait for its build. Default ${BUILD_WAIT}; sandbox_templates with its name waits more.` },
    },
    required: ["name", "dockerfile"],
    annotations: { openWorldHint: true },
    async run(a, s, signal) {
      const sdk = s.sdk();
      const t = await sdk.buildTemplate(
        str(a, "name") ?? "",
        {
          dockerfile: str(a, "dockerfile") ?? "",
          ...(a.files !== undefined ? { files: a.files as Record<string, string> } : {}),
          ...(str(a, "start") !== undefined ? { start: str(a, "start") } : {}),
          ...(str(a, "ready") !== undefined ? { ready: str(a, "ready") } : {}),
          ...(str(a, "description") !== undefined ? { description: str(a, "description") } : {}),
          ...(num(a, "memory_mb") !== undefined ? { memoryMb: num(a, "memory_mb") } : {}),
          ...(num(a, "cpus") !== undefined ? { cpus: num(a, "cpus") } : {}),
        },
        { wait: false, signal },
      );
      return describeTemplate(await waitForBuild(sdk, t, (num(a, "wait_seconds") ?? BUILD_WAIT) * 1000, signal));
    },
  },
  {
    name: "sandbox_secrets",
    title: "List API keys",
    description:
      "Lists the API keys the person keeps for sandboxes, by name, with the websites each is for; never their values. Name them in sandbox_create's secrets. " +
      "The person adds keys on the dashboard's Sandboxes page.",
    properties: {},
    required: [],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(_a, s) {
      const keys = await s.sdk().secrets.list();
      if (!keys.length) return "The person keeps no API keys for sandboxes. They add them on the dashboard's Sandboxes page (Secrets).";
      return keys.map((k) => `- ${k.name}: for ${k.hosts.join(", ")}`).join("\n");
    },
  },
  {
    name: "sandbox_volumes",
    title: "List volumes",
    description:
      "Lists the person's volumes: disks that outlive sandboxes, by name, with their size and whether a sandbox has one now. Give them to sandbox_create's volumes. " +
      "The person deletes volumes on the dashboard's Sandboxes page.",
    properties: {},
    required: [],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(_a, s) {
      const vols = await s.sdk().volumes.list();
      if (!vols.length) return "The person keeps no volumes. Make one with sandbox_create_volume.";
      return vols.map(describeVolume).join("\n");
    },
  },
  {
    name: "sandbox_create_volume",
    title: "Make a volume",
    description:
      "Makes one of the person's volumes: an empty disk that outlives sandboxes. Give it to sandbox_create's volumes with a folder ({\"/data\": name}); what sandboxes write there is kept for the next one made with it. " +
      "Make it once, then use it again: it is billed as storage while it is kept.",
    properties: {
      name: { type: "string", description: "Its name: lowercase letters, digits and dashes, starting with a letter, such as my-project." },
      size_gb: { type: "integer", minimum: 1, maximum: 20, description: "Its size in GB. Default 5." },
    },
    required: ["name"],
    annotations: { openWorldHint: true },
    async run(a, s) {
      const v = await s.sdk().volumes.create(str(a, "name") ?? "", num(a, "size_gb") !== undefined ? { sizeGb: num(a, "size_gb") } : {});
      return `${describeVolume(v)}\nGive it to sandbox_create's volumes, with the folder it goes at: {"/data": "${v.name}"}.`;
    },
  },
  {
    name: "sandbox_create",
    title: "Start a sandbox",
    description:
      "Starts a new sandbox (a throw-away Linux microVM that reaches every website unless internet says otherwise) and waits until it runs, usually about a second. " +
      "Give template for a built-in one or one of the person's (sandbox_build_template), or image (and packages or build) for a custom one; a custom template's first start takes minutes, later ones a second. " +
      "Answers its id, which the other tools take.",
    properties: {
      template: {
        type: "string",
        description:
          "A built-in template (python, node, base, or browser, which has Chromium and Playwright for Python), or one of the person's by name (my-app, or my-app:3 for that version). Default python, unless image is given.",
      },
      image: { type: "string", description: "A custom template: any container image with a tag, for example docker.io/library/golang:1.24. It needs bash." },
      packages: { type: "array", items: { type: "string" }, description: "A custom template: system packages installed into it (apt-get or dnf) when it is made." },
      build: { type: "string", description: "A custom template: a shell script run once, with internet, when it is made (for example pip install some-package)." },
      memory_mb: { type: "integer", enum: [512, 1024, 2048, 4096], description: "Memory. Default the template's: 512, and 2048 for browser (which needs 1024 or more)." },
      cpus: { type: "integer", enum: [1, 2], description: "CPUs. Default the template's: 1, and 2 for browser." },
      timeout_seconds: { type: "integer", minimum: 10, maximum: 86400, description: `How long it lives, in seconds. Default ${DEFAULT_TIMEOUT}.` },
      on_timeout: {
        type: "string",
        enum: ["end", "pause"],
        description: "What its time running out does: end it (the default), or pause it, so sandbox_resume carries on later.",
      },
      internet: {
        type: "array",
        items: { type: "string" },
        description:
          "Websites it may reach, by name: pypi.org (that name only), *.github.com (its subdomains, not github.com itself) or * (every website); at most 100, no IP addresses. " +
          "Default every website, through Meshly's gateway; [] for no internet.",
      },
      secrets: {
        type: "array",
        items: { type: "string" },
        description:
          "Names of API keys the person keeps (sandbox_secrets lists them), such as OPENAI_API_KEY. Its programs find a placeholder in each one's variable, and their HTTPS calls to the key's websites carry the real key; those websites are reachable without internet.",
      },
      fixed_address: {
        type: "boolean",
        description:
          "Its internet leaves from one fixed address (its gateway's), wherever it runs. Every sandbox's does now; true only makes sure it has the internet, failing where no gateway runs. The answer says the address. Default false.",
      },
      volumes: {
        type: "object",
        additionalProperties: { type: "string" },
        description:
          "The person's volumes it has, by folder: {\"/data\": \"my-project\"} (at most 2; sandbox_volumes lists them, sandbox_create_volume makes one). " +
          "What it writes in that folder is kept for the next sandbox made with the volume. A volume is in one sandbox at a time.",
      },
      on_machine_loss: {
        type: "string",
        enum: ["fail", "restart"],
        description:
          "What its machine going offline does to it: it fails (the default), or it starts again on another machine (restart), from its template, with its volumes as their newest copies left them. For long work: keep what matters on a volume.",
      },
    },
    required: [],
    annotations: { openWorldHint: true },
    async run(a, s, signal) {
      const image = str(a, "image");
      if (image && str(a, "template")) throw new ToolError("give template or image, not both");
      if (!image && (a.packages !== undefined || a.build !== undefined)) throw new ToolError("packages and build are for a custom template: give image too");
      const sb = await s.sdk().create(
        {
          ...(image ? { image } : { template: (str(a, "template") ?? "python") as SandboxTemplateName }),
          ...(Array.isArray(a.packages) ? { packages: a.packages as string[] } : {}),
          ...(str(a, "build") !== undefined ? { build: str(a, "build") } : {}),
          ...(num(a, "memory_mb") !== undefined ? { memoryMb: num(a, "memory_mb") } : {}),
          ...(num(a, "cpus") !== undefined ? { cpus: num(a, "cpus") } : {}),
          timeoutSeconds: num(a, "timeout_seconds") ?? DEFAULT_TIMEOUT,
          ...(str(a, "on_timeout") !== undefined ? { onTimeout: str(a, "on_timeout") as "end" | "pause" } : {}),
          metadata: { client: SERVER_NAME },
          ...(Array.isArray(a.internet) ? (a.internet.length ? { internet: { allow: a.internet as string[] } } : { internet: false }) : {}),
          ...(Array.isArray(a.secrets) && a.secrets.length ? { secrets: a.secrets as string[] } : {}),
          ...(a.fixed_address === true ? { fixedAddress: true } : {}),
          ...(a.volumes && typeof a.volumes === "object" && Object.keys(a.volumes).length ? { volumes: a.volumes as Record<string, string> } : {}),
          ...(str(a, "on_machine_loss") !== undefined ? { onMachineLoss: str(a, "on_machine_loss") as "fail" | "restart" } : {}),
        },
        { wait: false, signal },
      );
      s.made.add(sb.id);
      s.boxes.set(sb.id, sb);
      const started = await waitFor(sb, CREATE_WAIT_MS, signal);
      if (!started) return `${describe(sb.data)}\nIt is still starting (a custom template's first start makes the template). Call sandbox_status with wait_seconds to wait for it.`;
      return `${describe(sb.data)}\nFiles go in /work.${sb.data.internet || sb.data.secrets?.length ? "" : " It has no internet."} End it with sandbox_end when you are done.`;
    },
  },
  {
    name: "sandbox_status",
    title: "Look at a sandbox",
    description: "Says how a sandbox is: starting (and how far), running (and when it ends), pausing, paused, ended or failed. With wait_seconds, waits that long for a starting one to run.",
    properties: {
      sandbox_id: id,
      wait_seconds: { type: "integer", minimum: 0, maximum: MAX_STATUS_WAIT, description: "Wait up to this long for it to run. Default 0." },
    },
    required: ["sandbox_id"],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      await sb.refresh();
      const wait = num(a, "wait_seconds") ?? 0;
      if (wait > 0 && sb.state === "starting") await waitFor(sb, wait * 1000, signal);
      return describe(sb.data);
    },
  },
  {
    name: "sandbox_list",
    title: "List sandboxes",
    description: "Lists your sandboxes that run, start or are paused; with all, also those that ended in the last 24 hours.",
    properties: { all: { type: "boolean", description: "Also those that ended. Default false." } },
    required: [],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(a, s) {
      const list = await s.sdk().list({ all: a.all === true });
      if (!list.length) return a.all === true ? "No sandboxes in the last 24 hours." : "No sandboxes run or are paused now.";
      return list.map((d) => describe(d).replace(/\n/g, "; ")).join("\n");
    },
  },
  {
    name: "sandbox_exec",
    title: "Run a command in a sandbox",
    description:
      "Runs a shell command (bash -c) in a sandbox and answers its exit code, output and errors. It runs as root in /work unless cwd says otherwise. " +
      "Long output is cut: write it to a file and read parts of it.",
    properties: {
      sandbox_id: id,
      command: { type: "string", description: "The command, for example: python3 analyse.py data.csv" },
      cwd: { type: "string", description: "The folder it runs in. Default /work." },
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, description: "Its time limit. Default 60, at most the sandbox's time left." },
      env: { type: "object", additionalProperties: { type: "string" }, description: "Environment variables for it." },
      stdin: { type: "string", description: "Given to it on its standard input." },
    },
    required: ["sandbox_id", "command"],
    annotations: { openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const r = await sb.exec(str(a, "command") ?? "", {
        ...(str(a, "cwd") !== undefined ? { cwd: str(a, "cwd") } : {}),
        ...(num(a, "timeout_seconds") !== undefined ? { timeoutSeconds: num(a, "timeout_seconds") } : {}),
        ...(a.env !== undefined ? { env: a.env as Record<string, string> } : {}),
        ...(str(a, "stdin") !== undefined ? { stdin: str(a, "stdin") } : {}),
        signal,
      });
      return outcome(r);
    },
  },
  {
    name: "sandbox_run_code",
    title: "Run code in a sandbox",
    description:
      "Saves code as a script in the sandbox and runs it (python3, node or bash) in /work, answering its exit code, output and errors. " +
      "Easier than sandbox_exec for more than one line: nothing needs quoting. The python template has python, the node template node, and every template bash.",
    properties: {
      sandbox_id: id,
      language: { type: "string", enum: ["python", "node", "bash"], description: "The language of code." },
      code: { type: "string", description: "The whole script." },
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, description: "Its time limit. Default 60, at most the sandbox's time left." },
    },
    required: ["sandbox_id", "language", "code"],
    annotations: { openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const lang = str(a, "language") ?? "python";
      const [ext, program] = lang === "node" ? ["mjs", "node"] : lang === "bash" ? ["sh", "bash"] : ["py", "python3"];
      const path = `${RUNS_DIR}/run-${++s.runs}.${ext}`;
      await sb.files.write(path, str(a, "code") ?? "", { signal });
      const r = await sb.exec([program, path], {
        cwd: "/work",
        ...(num(a, "timeout_seconds") !== undefined ? { timeoutSeconds: num(a, "timeout_seconds") } : {}),
        signal,
      });
      return `${outcome(r)}\n(The script is saved as ${path}.)`;
    },
  },
  {
    name: "sandbox_screenshot",
    title: "See a web page",
    description:
      "Opens a web page in Chromium in a browser sandbox (sandbox_create with template browser) and answers a picture of it, to see how it looks. " +
      "url is a website the sandbox may reach (sandbox_create's internet), a server running in the sandbox (http://localhost:8000) or an HTML file in it (/work/index.html). " +
      "The picture is saved in the sandbox too, for sandbox_download.",
    properties: {
      sandbox_id: id,
      url: { type: "string", description: "https://example.com, http://localhost:3000, or a file in the sandbox such as /work/index.html (a relative path is under /work)." },
      width: { type: "integer", minimum: 320, maximum: 3840, description: "The window's width in pixels. Default 1280." },
      height: { type: "integer", minimum: 240, maximum: 2160, description: "The window's height in pixels. Default 800." },
      full_page: { type: "boolean", description: `The whole page, not only the window, up to ${SHOT_HEIGHT} pixels high. Default false.` },
      wait_ms: { type: "integer", minimum: 0, maximum: 30_000, description: "Wait this long after the page has loaded, for pages that draw late. Default 0." },
      save_as: { type: "string", description: "Where the picture goes in the sandbox. Default /work/screenshot-N.png." },
    },
    required: ["sandbox_id", "url"],
    annotations: { openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const n = ++s.shots;
      const png = inBox(str(a, "save_as") ?? `screenshot-${n}.png`);
      const script = `${RUNS_DIR}/screenshot.py`;
      await sb.files.write(script, SHOT_SCRIPT, { signal });
      const settings = {
        url: pageOf(str(a, "url") ?? ""),
        png,
        view: `${RUNS_DIR}/screenshot-${n}.jpg`,
        width: num(a, "width") ?? 1280,
        height: num(a, "height") ?? 800,
        full_page: a.full_page === true,
        wait_ms: num(a, "wait_ms") ?? 0,
        max_height: SHOT_HEIGHT,
        max_png: SHOT_INLINE,
      };
      const r = await sb.exec(["python3", script], { stdin: JSON.stringify(settings), cwd: "/work", timeoutSeconds: 120, signal });
      let out: { error?: string; url: string; title: string; width: number; height: number; cut: boolean; png_bytes: number; view: string } | undefined;
      try {
        out = JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
      } catch {
        out = undefined;
      }
      if (!out) {
        if (/No module named .?playwright/.test(r.stderr)) throw new ToolError("sandbox_screenshot needs a sandbox of the browser template, which has Chromium: start one with sandbox_create's template browser");
        throw new ToolError(`the screenshot failed (exit code ${r.exitCode}${r.timedOut ? ", out of time" : ""}): ${clip((r.stderr || r.stdout || r.error || "no output").trim(), 2000)}`);
      }
      if (out.error) {
        await sb.refresh().catch(() => undefined);
        throw new ToolError(pageProblem(out.error, sb.data));
      }
      const bytes = await sb.files.read(out.view, { signal });
      const text =
        `Screenshot of ${out.url}${out.title ? ` ("${out.title}")` : ""}, ${out.width}x${out.height} pixels${out.cut ? `, cut at ${SHOT_HEIGHT} pixels high` : ""}. ` +
        `Saved in the sandbox as ${png} (${size(out.png_bytes)}).`;
      return [
        { type: "text", text },
        { type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: out.view.endsWith(".jpg") ? "image/jpeg" : "image/png" },
      ];
    },
  },
  {
    name: "sandbox_write_file",
    title: "Write a file in a sandbox",
    description: "Writes a text file in a sandbox, making its folders; a relative path is under /work. To send a file from this computer, use sandbox_upload.",
    properties: {
      sandbox_id: id,
      path: { type: "string", description: "Where, for example analyse.py or /work/data/input.json." },
      content: { type: "string", description: "The file's whole text." },
      executable: { type: "boolean", description: "Make it executable (mode 755). Default false." },
    },
    required: ["sandbox_id", "path", "content"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const path = str(a, "path") ?? "";
      const content = str(a, "content") ?? "";
      await sb.files.write(path, content, { ...(a.executable === true ? { mode: 0o755 } : {}), signal });
      return `Wrote ${inBox(path)} (${Buffer.byteLength(content)} bytes).`;
    },
  },
  {
    name: "sandbox_read_file",
    title: "Read a file in a sandbox",
    description: "Reads a text file from a sandbox; a relative path is under /work. A binary file is not shown: use sandbox_download for it.",
    properties: {
      sandbox_id: id,
      path: { type: "string", description: "The file, for example out.txt or /work/results/summary.csv." },
      max_chars: { type: "integer", minimum: 100, maximum: 500_000, description: `At most this many characters are shown, from its start and its end. Default ${MAX_READ}.` },
    },
    required: ["sandbox_id", "path"],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const path = str(a, "path") ?? "";
      const bytes = await sb.files.read(path, { signal });
      const text = asText(bytes);
      if (text === undefined) return `${inBox(path)} is a binary file of ${bytes.length} bytes: use sandbox_download to save it on this computer.`;
      if (!text) return `${inBox(path)} is empty.`;
      return clip(text, num(a, "max_chars") ?? MAX_READ);
    },
  },
  {
    name: "sandbox_list_files",
    title: "List files in a sandbox",
    description: "Lists what is in a folder of a sandbox (default /work).",
    properties: { sandbox_id: id, path: { type: "string", description: "The folder. Default /work." } },
    required: ["sandbox_id"],
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(a, s) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const path = inBox(str(a, "path") ?? "/work");
      const entries = await sb.files.list(path);
      if (!entries.length) return `${path} is empty.`;
      return [`${path}:`, ...entries.map((e) => (e.type === "dir" ? `  ${e.name}/` : `  ${e.name}  ${e.type === "file" ? size(e.size) : e.type}`))].join("\n");
    },
  },
  {
    name: "sandbox_upload",
    title: "Upload a file to a sandbox",
    description: "Copies a file from this computer into a sandbox (at most 100 MiB). Without path it goes to /work under its own name.",
    properties: {
      sandbox_id: id,
      local_path: { type: "string", description: "The file on this computer; best an absolute path." },
      path: { type: "string", description: "Where in the sandbox. Default /work/<its name>." },
    },
    required: ["sandbox_id", "local_path"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const local = resolve(str(a, "local_path") ?? "");
      const st = await stat(local).catch(() => undefined);
      if (!st) throw new ToolError(`there is no file ${local} on this computer`);
      if (!st.isFile()) throw new ToolError(`${local} is not a file: upload its files one by one, or a zip of them`);
      if (st.size > MAX_UPLOAD) throw new ToolError(`${local} is ${size(st.size)}: a file can be at most 100 MiB`);
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const path = inBox(str(a, "path") ?? local.split(/[\\/]/).pop() ?? "upload");
      await sb.files.write(path, await readFile(local), { signal });
      return `Uploaded ${local} (${size(st.size)}) to ${path}.`;
    },
  },
  {
    name: "sandbox_download",
    title: "Download a file from a sandbox",
    description: "Copies a file from a sandbox to this computer, making its folders. It does not replace a file there unless overwrite is true.",
    properties: {
      sandbox_id: id,
      path: { type: "string", description: "The file in the sandbox; a relative path is under /work." },
      local_path: { type: "string", description: "Where on this computer; best an absolute path." },
      overwrite: { type: "boolean", description: "Replace a file already there. Default false." },
    },
    required: ["sandbox_id", "path", "local_path"],
    annotations: { openWorldHint: true },
    async run(a, s, signal) {
      const local = resolve(str(a, "local_path") ?? "");
      const there = await stat(local).catch(() => undefined);
      if (there?.isDirectory()) throw new ToolError(`${local} is a folder: give the file's whole path`);
      if (there && a.overwrite !== true) throw new ToolError(`${local} already exists: give another local_path, or overwrite true to replace it`);
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const path = str(a, "path") ?? "";
      const bytes = await sb.files.read(path, { signal });
      await mkdir(dirname(local), { recursive: true });
      await writeFile(local, bytes);
      return `Saved ${inBox(path)} (${size(bytes.length)}) as ${local}.`;
    },
  },
  {
    name: "sandbox_set_timeout",
    title: "Change a sandbox's time",
    description: "Changes when a running sandbox ends: timeout_seconds from now.",
    properties: { sandbox_id: id, timeout_seconds: { type: "integer", minimum: 10, maximum: 86400, description: "Seconds from now." } },
    required: ["sandbox_id", "timeout_seconds"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      return describe(await sb.setTimeout(num(a, "timeout_seconds") ?? DEFAULT_TIMEOUT));
    },
  },
  {
    name: "sandbox_set_internet",
    title: "Change a sandbox's internet",
    description:
      "Changes the websites a running sandbox may reach, at once: names such as pypi.org, *.github.com (its subdomains, not github.com itself), or * for every website; [] cuts it off. " +
      "The internet goes through Meshly's gateway: where none runs yet, giving it fails (not_supported).",
    properties: {
      sandbox_id: id,
      allow: { type: "array", items: { type: "string" }, description: "Every website it may reach from now on, by name; [] for none." },
    },
    required: ["sandbox_id", "allow"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const d = await sb.setInternet(a.allow as string[]);
      return d.internet ? describe(d) : `${describe(d)}\nIt has no internet now.`;
    },
  },
  {
    name: "sandbox_preview",
    title: "Share a sandbox's port as a link",
    description:
      "Gives a port of a running sandbox a link that anyone can open in a browser: the website or web API a program in the sandbox serves on that port. " +
      "Start the program first, in the background with its output going to a file, listening on 0.0.0.0 or localhost. Give the link to the person to show them. " +
      "dev: true for a dev server (Vite, webpack) that answers only localhost. The link works while the sandbox runs and goes when it ends; " +
      "sharing the port again keeps the same link. At most 10 ports per sandbox.",
    properties: {
      sandbox_id: id,
      port: { type: "integer", minimum: 1, maximum: 65535, description: "The port the program listens on inside the sandbox." },
      dev: { type: "boolean", description: "A dev server that answers only localhost (Vite, webpack). Default false." },
    },
    required: ["sandbox_id", "port"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const p = await sb.preview(num(a, "port") ?? 0, { dev: a.dev === true });
      return `Port ${p.port} of ${sb.id} is at ${p.url}${p.dev ? " (as a dev server: it sees localhost)" : ""}\nAnyone with this link can open it while the sandbox runs. If the page says nothing answers, start the program on port ${p.port} first.`;
    },
  },
  {
    name: "sandbox_close_preview",
    title: "Stop sharing a sandbox's port",
    description: "Takes a port's link away: it stops working at once.",
    properties: {
      sandbox_id: id,
      port: { type: "integer", minimum: 1, maximum: 65535, description: "The shared port." },
    },
    required: ["sandbox_id", "port"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      await sb.closePreview(num(a, "port") ?? 0);
      return `Port ${num(a, "port")} of ${sb.id} is no longer shared.`;
    },
  },
  {
    name: "sandbox_pause",
    title: "Pause a sandbox",
    description:
      "Pauses a running sandbox: its machine saves its memory and disk and switches it off, so nothing in it runs and its CPUs cost nothing. " +
      "sandbox_resume carries on where it was, with the programs it ran and its files. Its saved memory is billed as storage, and it is kept 7 days. " +
      "A paused sandbox is not ended when this server stops: end it with sandbox_end once it is no longer needed.",
    properties: { sandbox_id: id },
    required: ["sandbox_id"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const d = await sb.pause({ signal });
      s.made.delete(sb.id); // kept on purpose: not ended when this server stops
      return describe(d);
    },
  },
  {
    name: "sandbox_resume",
    title: "Resume a sandbox",
    description:
      "Resumes a paused sandbox where it was, on the machine that keeps it, and waits until it runs, usually a few seconds. " +
      "If that machine is offline or full, it says so: try again later.",
    properties: {
      sandbox_id: id,
      timeout_seconds: { type: "integer", minimum: 10, maximum: 86400, description: "How long it lives from now, in seconds. Default the time it had." },
    },
    required: ["sandbox_id"],
    annotations: { idempotentHint: true, openWorldHint: true },
    async run(a, s, signal) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      const d = await sb.resume({ ...(num(a, "timeout_seconds") !== undefined ? { timeoutSeconds: num(a, "timeout_seconds") } : {}), signal });
      s.made.add(sb.id); // ended when this server stops, unless paused again
      return `${describe(d)}\nIt carried on where it was paused.`;
    },
  },
  {
    name: "sandbox_end",
    title: "End a sandbox",
    description: "Ends a sandbox at once. Its files are gone, so download what you need first.",
    properties: { sandbox_id: id },
    required: ["sandbox_id"],
    annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    async run(a, s) {
      const sb = await s.box(str(a, "sandbox_id") ?? "");
      await sb.kill();
      s.made.delete(sb.id);
      return `Ended ${sb.id}.`;
    },
  },
];

/** The sandboxes this server knows of, while it runs. */
class Session {
  /** Those it started: ended when it stops. */
  readonly made = new Set<string>();
  readonly boxes = new Map<string, Sandbox>();
  runs = 0;
  shots = 0;
  readonly #api: Sandboxes | undefined;

  constructor(api: Sandboxes | undefined) {
    this.#api = api;
  }

  sdk(): Sandboxes {
    if (!this.#api) throw new ToolError(`${SERVER_NAME} has no sandbox key: set MESHLY_SANDBOX_KEY to a key (sbk_...) from the dashboard's Sandboxes page, then restart it`);
    return this.#api;
  }

  async box(sandboxId: string): Promise<Sandbox> {
    let sb = this.boxes.get(sandboxId);
    if (!sb) {
      sb = await this.sdk().get(sandboxId);
      this.boxes.set(sandboxId, sb);
    }
    return sb;
  }
}

/** Waits up to ms for a template's newest version to finish building: the template as it then is. */
async function waitForBuild(sdk: Sandboxes, t: YourTemplate, ms: number, signal: AbortSignal): Promise<YourTemplate> {
  const deadline = Date.now() + ms;
  while (t.latest.state === "building" && Date.now() + BUILD_POLL_MS <= deadline) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, BUILD_POLL_MS);
      signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
    });
    t = await sdk.getTemplate(t.name);
  }
  if (t.latest.state === "failed" && t.log === undefined) t = await sdk.getTemplate(t.name);
  return t;
}

function describeTemplate(t: YourTemplate): string {
  const l = t.latest;
  const lines = [`Template ${t.name} (FROM ${t.image}, ${t.memory_mb} MB, ${t.cpus} CPU${t.cpus === 1 ? "" : "s"}):`];
  if (l.state === "building") {
    const step = l.progress ? ` (${l.progress.step}${l.progress.percent !== undefined ? `, ${l.progress.percent}%` : ""}${l.progress.detail ? `: ${l.progress.detail}` : ""})` : "";
    lines.push(`its version ${l.version} is still building${step}. Call sandbox_templates with name ${t.name} and wait_seconds to wait for it.`);
  } else if (l.state === "ready") lines.push(`its version ${l.version} is built. Start sandboxes from it with sandbox_create's template ${t.name}.`);
  else lines.push(`its version ${l.version} failed to build: ${l.error ?? "no reason given"}. Fix the Dockerfile and call sandbox_build_template again.`);
  if (t.version && t.version !== l.version) lines.push(`Sandboxes start from its version ${t.version}, the newest that built.`);
  if (l.state === "failed" && t.log) lines.push(`--- the end of its build's output ---\n${t.log.length > MAX_BUILD_LOG ? "[...]\n" + t.log.slice(-MAX_BUILD_LOG) : t.log}`);
  return lines.join("\n");
}

/** Waits until it runs, up to ms: false if it still starts. Throws if it failed or ended. */
async function waitFor(sb: Sandbox, ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await sb.waitUntilRunning({ timeoutMs: ms, signal });
    return true;
  } catch (e) {
    if (e instanceof SandboxError && e.code === "timeout") return false;
    throw e;
  }
}

function describeVolume(v: SandboxVolume): string {
  const used = v.last_used_at ? `, last used ${v.last_used_at}` : "";
  const state =
    v.state === "in_use" ? `in the sandbox ${v.sandbox}` : v.state === "new" ? "new: empty, no sandbox has had it yet" : `ready, with what sandboxes wrote to it${used}`;
  const copied = v.copied_at ? `. Newest copy off its machine: ${v.copied_at}` : "";
  return `- ${v.name} (${v.size_gb} GB): ${state}${copied}${v.unavailable ? `. Not usable now: ${v.unavailable}` : ""}`;
}

function describe(d: SandboxData): string {
  const what = `${d.template === "custom" ? d.image : d.template}, ${d.memory_mb} MB, ${d.cpus} CPU${d.cpus === 1 ? "" : "s"}`;
  const lines = [`Sandbox ${d.id} (${what}) is ${d.state}.`];
  if (d.state === "starting" && d.progress) lines.push(`Step: ${d.progress.step}, ${d.progress.percent}%${d.progress.detail ? ` (${d.progress.detail})` : ""}.`);
  if (d.state === "running" && d.expires_at) {
    const left = Math.max(0, Math.round((Date.parse(d.expires_at) - Date.now()) / 1000));
    lines.push(`It ends in ${left >= 120 ? `${Math.round(left / 60)} minutes` : `${left} seconds`} unless its time is changed.`);
  }
  if (d.state === "pausing") lines.push("Its machine is saving it.");
  if (d.state === "paused") {
    const saved = d.paused_mb ? ` (${d.paused_mb} MB of memory saved)` : "";
    lines.push(`It is paused${saved}: sandbox_resume carries on where it was.${d.expires_at ? ` It ends ${d.expires_at} unless it is resumed.` : ""}`);
  }
  if (d.state === "ended")
    lines.push(
      d.end_reason === "timeout" ? "Its time ran out." : d.end_reason === "paused_too_long" ? "It was paused for 7 days." : d.end_reason === "no_credits" ? "The account ran out of credits." : "It was ended.",
    );
  if (d.error) lines.push(`Why: ${d.error}`);
  if (d.previews?.length && d.state !== "ended" && d.state !== "failed")
    lines.push(`Shared ports: ${d.previews.map((p) => `${p.port} at ${p.url}`).join(", ")}.`);
  if (d.secrets?.length && d.state !== "ended" && d.state !== "failed")
    lines.push(`API keys: ${d.secrets.join(", ")} (each variable holds a placeholder; calls to the key's websites carry the key).`);
  if (d.volumes?.length && d.state !== "ended" && d.state !== "failed")
    lines.push(`Volumes: ${d.volumes.map((v) => `${v.name} at ${v.path}`).join(", ")} (what it writes there is kept for later sandboxes).`);
  if (d.on_machine_loss === "restart" && d.state !== "ended" && d.state !== "failed")
    lines.push(
      `If its machine goes offline it starts again on another one (from its template; its volumes as their newest copies left them).${d.restarts ? ` It has done so ${d.restarts} time${d.restarts === 1 ? "" : "s"}: what was in memory or outside its volumes then is gone.` : ""}`,
    );
  if (d.outgoing_address && d.state !== "ended" && d.state !== "failed")
    lines.push(`Outgoing address: ${d.outgoing_address} (websites see its connections come from there).`);
  if (d.internet && (d.state === "running" || d.state === "starting")) {
    lines.push(d.internet.allow.includes("*") ? "It may reach every website." : `It may reach these websites: ${d.internet.allow.join(", ")}.`);
    if (d.internet.blocked?.length) lines.push(`Names its filter turned away lately (not in its list, or with only private addresses): ${d.internet.blocked.join(", ")}.`);
  }
  return lines.join("\n");
}

/** Why a page did not open, and what to do about it. */
function pageProblem(error: string, d: SandboxData): string {
  if (!/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(error)) return `the page did not open: ${error}`;
  if (!d.internet) return `the page did not open: ${error}. This sandbox has no internet: give it the website's name with sandbox_set_internet`;
  if (d.internet.allow.includes("*")) return `the page did not open: ${error}. The website's name was not found`;
  return `the page did not open: ${error}. This sandbox may reach only ${d.internet.allow.join(", ")}: add the website's name with sandbox_set_internet`;
}

function outcome(r: { exitCode: number; stdout: string; stderr: string; stdoutTruncated: boolean; stderrTruncated: boolean; timedOut: boolean; durationMs: number; error?: string }): string {
  const head = r.error
    ? `The connection to the command was lost: ${r.error}. It may have run.`
    : r.timedOut
      ? `It ran out of time after ${(r.durationMs / 1000).toFixed(1)} s and was stopped (exit code ${r.exitCode}).`
      : `Exit code ${r.exitCode} (${(r.durationMs / 1000).toFixed(2)} s).`;
  const part = (name: string, text: string, max: number, dropped: boolean) =>
    text ? `--- ${name} ---\n${clip(text, max)}${dropped ? "\n[more than 1 MiB: the rest was dropped]" : ""}` : `--- ${name}: empty ---`;
  return [head, part("stdout", r.stdout, MAX_STDOUT, r.stdoutTruncated), part("stderr", r.stderr, MAX_STDERR, r.stderrTruncated)].join("\n");
}

/** At most max characters: its start and its end, with how much was cut between. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}\n[... ${text.length - max} characters cut; write the output to a file and read parts of it ...]\n${text.slice(-tail)}`;
}

/** UTF-8 text, or undefined for a binary file. */
function asText(bytes: Uint8Array): string | undefined {
  if (bytes.subarray(0, 8192).includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function size(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1 << 20) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1 << 20)).toFixed(1)} MiB`;
}

/** What to do next, by the API's error code. */
const HINTS: Record<string, string> = {
  unauthorized: "The sandbox key is wrong or was deleted: make a new one on the dashboard's Sandboxes page and set MESHLY_SANDBOX_KEY",
  not_found: "Check the sandbox's id with sandbox_list, or the path with sandbox_list_files",
  not_ready: "It is still starting: call sandbox_status with wait_seconds",
  paused: "It is paused: resume it with sandbox_resume",
  pausing: "Its machine is still saving it: try again in a moment",
  not_supported: "Its machine can't pause sandboxes yet: end it with sandbox_end when you are done, or keep it running",
  gone: "This sandbox has ended and its files are gone: start a new one with sandbox_create",
  no_capacity: "No machine has room for it now: try again in a minute, or with less memory",
  unavailable: "No machine can run it now; if this goes on, the platform's admin has to look at the sandbox machines",
  no_credits: "Credits are added on the dashboard's Credits page",
  rate_limited: "Too many calls at once: wait a little and try again",
  too_large: "A file can be at most 100 MiB",
};

function problem(e: unknown): string {
  if (e instanceof ToolError) return e.message;
  if (e instanceof SandboxError) {
    // No machine that gives sandboxes the internet: the message says so, and room is not the problem.
    // Short of credits: the message says how many it needs and what else would do (a shorter time
    // limit, ending another sandbox); the hint gives the page that adds them.
    const hint =
      (e.code === "no_capacity" && /internet/.test(e.message)) || (e.code === "not_ready" && /template/.test(e.message))
        ? undefined
        : e.code === "conflict" && /building/.test(e.message)
          ? "Wait for that build with sandbox_templates's name and wait_seconds"
          : e.code === "conflict" && /in use by the sandbox/.test(e.message)
            ? "End the sandbox that has it with sandbox_end (or wait for it), or use another volume"
            : e.code === "invalid_request" && /no volume named/.test(e.message)
              ? "Make it with sandbox_create_volume, or see the person's with sandbox_volumes"
              : e.code === "gone" && /volume/.test(e.message)
                ? "What it held is lost: make another with sandbox_create_volume"
                : e.code === "no_capacity" && /volume/.test(e.message)
                  ? undefined
          : e.code === "no_credits" && e.addCreditsUrl
            ? `Credits are added at ${e.addCreditsUrl}`
            : HINTS[e.code];
    return `${e.message} (${e.code}${e.field ? `, ${e.field}` : ""})${hint ? `. ${hint}.` : ""}`;
  }
  if (e instanceof Error && (e.name === "AbortError" || e.name === "TimeoutError")) return "cancelled";
  return e instanceof Error ? e.message : String(e);
}

/** Why args don't fit the tool's schema, or undefined when they do. */
function check(tool: Tool, args: Args): string | undefined {
  for (const k of tool.required) if (args[k] === undefined || args[k] === null) return `${k} is needed`;
  for (const [k, v] of Object.entries(args)) {
    const p = tool.properties[k];
    if (!p) return `${tool.name} takes no ${k}; it takes ${Object.keys(tool.properties).join(", ") || "nothing"}`;
    if (v === undefined || v === null) continue;
    switch (p.type) {
      case "string":
        if (typeof v !== "string") return `${k} must be a string`;
        if (p.enum && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join(", ")}`;
        break;
      case "integer":
        if (typeof v !== "number" || !Number.isInteger(v)) return `${k} must be a whole number`;
        if (p.enum && !p.enum.includes(v)) return `${k} must be one of ${p.enum.join(", ")}`;
        if (p.minimum !== undefined && v < p.minimum) return `${k} must be at least ${p.minimum}`;
        if (p.maximum !== undefined && v > p.maximum) return `${k} must be at most ${p.maximum}`;
        break;
      case "boolean":
        if (typeof v !== "boolean") return `${k} must be true or false`;
        break;
      case "array":
        if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) return `${k} must be a list of strings`;
        break;
      case "object":
        if (typeof v !== "object" || Array.isArray(v) || !Object.values(v).every((x) => typeof x === "string")) return `${k} must be an object of strings`;
        break;
    }
  }
  return undefined;
}

export interface ServeOptions {
  input: Readable;
  output: Writable;
  /** The sandbox API; without it every tool says to set MESHLY_SANDBOX_KEY. */
  api?: Sandboxes;
  /** Where its own messages go (stderr): never the output, which carries MCP. */
  log?: (message: string) => void;
}

type Id = string | number;
type Message = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

const rpcError = (id: Id | null, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

/**
 * Serves MCP on input and output until input ends, then ends the sandboxes it
 * started that still run and resolves.
 */
export async function serve(o: ServeOptions): Promise<void> {
  const s = new Session(o.api);
  const log = o.log ?? (() => {});
  const running = new Map<Id, AbortController>();
  const inflight = new Set<Promise<void>>();
  const send = (m: unknown) => {
    if (o.output.writable) o.output.write(JSON.stringify(m) + "\n");
  };

  async function one(m: Message): Promise<unknown> {
    const hasId = typeof m?.id === "string" || typeof m?.id === "number";
    const rid = hasId ? (m.id as Id) : null;
    if (typeof m !== "object" || m === null || m.jsonrpc !== "2.0") return hasId ? rpcError(rid, -32600, "not a JSON-RPC 2.0 message") : undefined;
    if (typeof m.method !== "string") return undefined; // a response: it sends no requests, so none is awaited
    const params = (typeof m.params === "object" && m.params !== null ? m.params : {}) as Record<string, unknown>;
    if (!hasId) {
      if (m.method === "notifications/cancelled") running.get(params.requestId as Id)?.abort();
      return undefined;
    }
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: rid, result });
    switch (m.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: "Meshly sandboxes", version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case "ping":
        return ok({});
      case "tools/list":
        return ok({
          tools: TOOLS.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: { type: "object", properties: t.properties, required: t.required, additionalProperties: false },
            annotations: { title: t.title, ...t.annotations },
          })),
        });
      case "tools/call": {
        const tool = TOOLS.find((t) => t.name === params.name);
        if (!tool) return rpcError(rid, -32602, `there is no tool ${String(params.name)}`);
        const raw = params.arguments ?? {};
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return ok({ content: [{ type: "text", text: "the arguments must be an object" }], isError: true });
        const args = raw as Args;
        const bad = check(tool, args);
        if (bad) return ok({ content: [{ type: "text", text: bad }], isError: true });
        const ctl = new AbortController();
        running.set(rid as Id, ctl);
        try {
          const out = await tool.run(args, s, ctl.signal);
          return ok({ content: typeof out === "string" ? [{ type: "text", text: out }] : out });
        } catch (e) {
          if (ctl.signal.aborted) return undefined; // cancelled: MCP sends no answer then
          log(`${SERVER_NAME}: ${tool.name}: ${problem(e)}`);
          return ok({ content: [{ type: "text", text: problem(e) }], isError: true });
        } finally {
          running.delete(rid as Id);
        }
      }
      default:
        return rpcError(rid, -32601, `there is no method ${m.method}`);
    }
  }

  async function handle(line: string): Promise<void> {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return send(rpcError(null, -32700, "not JSON"));
    }
    if (Array.isArray(msg)) {
      // A batch (MCP 2025-03-26): the answers go back together.
      const replies = (await Promise.all(msg.map((m) => one(m as Message)))).filter((r) => r !== undefined);
      if (replies.length) send(replies);
      return;
    }
    const reply = await one(msg as Message);
    if (reply !== undefined) send(reply);
  }

  const lines = createInterface({ input: o.input, crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const p = handle(line).catch((e) => log(`${SERVER_NAME}: ${problem(e)}`));
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  }

  // Input ended: the agent has gone. Stop what runs, then end what it started.
  for (const ctl of running.values()) ctl.abort();
  await Promise.allSettled(inflight);
  const left = [...s.made].filter((sid) => {
    const st = s.boxes.get(sid)?.state;
    return st === "running" || st === "starting" || st === undefined;
  });
  if (left.length && o.api) {
    const api = o.api;
    const ends = left.map(async (sid) => {
      await (s.boxes.get(sid) ?? (await api.get(sid))).kill();
      log(`${SERVER_NAME}: ended ${sid}, which it started`);
    });
    await Promise.race([Promise.allSettled(ends), new Promise((r) => setTimeout(r, 10_000).unref())]);
  }
}
