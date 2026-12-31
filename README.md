# @community-cloud/labs

A client for Meshly's Labs API ([`contracts/labs-api.yaml`](https://github.com/devweekends/meshly-control-plane/blob/main/contracts/labs-api.yaml) in meshly-control-plane), with helpers for Edorax's shell labs, and for its agent sandboxes ([below](#agent-sandboxes)).

**Status: draft.** The package's tests run against a fake of the contract (`test/fake-api.ts`). The control plane's `/labs/v1` is built on the `feat/labs` branch and was tested end to end with Edorax running locally. Names and shapes may change when the team agrees the contract.

No runtime dependencies. Node 20 or newer on the server; any current browser for the browser part.

## Two parts

| Import | Where it runs | What it has |
|---|---|---|
| `@community-cloud/labs` | The platform's server | `LabsClient` (every API call, with the service key), `HostedLabs` (what the platform's routes call), `toSessionRequest`, `checkLab`, `runSteps` |
| `@community-cloud/labs/browser` | The learner's browser | `HostedLabRuntime` (same methods as Edorax's `BrowserLabRuntime`), `fetchApi`, `connectTerminal` |

The service key never reaches a browser. The browser talks to the platform's own routes, and opens the terminal with a single-use address those routes hand out.

## On Edorax's server

```ts
import { Router } from "express";
import { HostedLabs, LabsClient, LabsError } from "@community-cloud/labs";

const hosted = new HostedLabs({
  client: new LabsClient({ baseUrl: process.env.CC_LABS_URL!, key: process.env.CC_LABS_KEY! }),
  // The published lab, from your own database. Checks and solutions stay here.
  findLab: (slug) => findPublishedShellLab(slug),
});

const router = Router();
router.use(authenticate, requireVerified); // and check the learner may open the lab
const learner = (req: any) => String(req.user.id); // an opaque id, never an email

router.post("/hosted/:slug/start", async (req, res) => res.json(await hosted.start(learner(req), req.params.slug)));
router.get("/hosted/sessions/:id", async (req, res) => res.json(await hosted.status(learner(req), req.params.id)));
router.post("/hosted/sessions/:id/check", async (req, res) =>
  res.json(await hosted.check(learner(req), req.params.id, req.body.stepIds, { mistakes: req.body.mistakes !== false })),
);
router.post("/hosted/sessions/:id/terminal", async (req, res) =>
  res.json(await hosted.terminal(learner(req), req.params.id, { cols: req.body.cols, rows: req.body.rows })),
);
router.delete("/hosted/sessions/:id", async (req, res) => {
  await hosted.stop(learner(req), req.params.id);
  res.status(204).end();
});
```

- `HostedLabs` checks that every session id belongs to the learner who asks.
- Checks run on the server through the API's `exec`, so the server can save progress from the results instead of trusting the client: pass `onPassed(learner, slug, stepIds)` to save the steps that passed.
- A learner has one lab at a time by default: starting a lab ends their sessions of other labs, so machines are not held for a lab they left. `oneLabPerLearner: false` turns this off.
- A capacity error (503, `no_capacity`) means no lab machine has room right now: show its message and let the learner try again.
- Turn a `LabsError` into its HTTP status (`error.status`) and message in your error handler.

## On Edorax's lab page

Pick the runtime per lab; the rest of the page stays as it is, because both runtimes have `start(onStage)`, `openTerminal(cols, rows)`, `check(steps)` and `stop()`:

```ts
import { HostedLabRuntime, fetchApi } from "@community-cloud/labs/browser";

const runtime = lab.hosted
  ? new HostedLabRuntime(fetchApi("/api/v1/shell-labs/hosted", lab.slug))
  : new BrowserLabRuntime(lab);
```

- The page's live check every 4 seconds becomes a server call each time for hosted labs: check less often there.
- `stop()` ends the session, so the next `start()` gives fresh machines.

## Which labs can run here

Lab files run as they are: `toSessionRequest(lab)` turns one into a session. Every kind runs:

- one machine (it starts from a snapshot of the lab after its setup, in about half a second);
- up to five machines on a private network of their own, each reachable by its name (Ansible and networking labs);
- `vm: true` labs (Docker, systemd and storage labs): every lab machine is a VM already, so `edorax-labvm` becomes an Ubuntu image with systemd, LVM, Docker's engine (with compose and buildx) and the tools those labs use, booting its own systemd as Edorax's lab VM does; the container images Docker labs use are loaded before the setup, since labs have no network;
- firewall labs, with iptables or nftables (with the lab kernel from `scripts/labs-kernel`).

`checkLab(lab)` lists what would stop Community Cloud from running a lab (at most 5 machines, memory, CPUs, processes, capabilities, pinned images, script sizes). It is empty when the lab can run. The limits follow Edorax's own (`SHELL_MACHINE_LIMITS`).

## Verifying labs

`verifyLab(client, lab)` runs one lab end to end, the way Edorax's `pnpm labs:verify` does for the browser: the lab starts (its setup runs), and for each step its checks must fail before the step's solution and pass after it. In a lab with more machines, a solution line ending in `# run on NAME` runs on that machine. A solution runs in the background on its machine and the verifier asks every second whether it has finished (up to 10 minutes): one exec call answers within about 25 seconds, and a `docker build` on a slow host takes longer. A check that fails right after a solution is asked again four times, 2.5 s apart (`recheckMs`), as a learner who checks a moment later would: a service the solution restarted may still be starting on a slow host. Then the lab is stopped and started again, and a check that passed before the stop and fails after it comes back as a warning: the learner's files must outlive a restart, but what lives only in memory (a cgroup made by hand, a process started by hand) is lost by any machine's restart, Edorax's own VM included. `strictRestart: true` makes those problems instead, to look for machines that lose files; `restart: false` skips the restart. A listed mistake that fires on a solved machine comes back as a warning too (`mistakes: false` skips asking). Edorax's own script can call it for every lab it loads:

```ts
import { LabsClient, verifyLab } from "@community-cloud/labs";

const client = new LabsClient({ baseUrl: process.env.CC_LABS_URL!, key: process.env.CC_LABS_KEY! });
for (const lab of labs) {
  const r = await verifyLab(client, lab);
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.slug}`, r.problems);
}
```

`examples/verify-labs.mjs` does the same for lab files in JSON, one lab at a time, and can run a whole catalog: convert Edorax-core's `labs/shell` with `scripts/labs-yaml-to-json.py` (it turns the key `on` back from the `true` YAML 1.1 readers make of it, and writes `index.json`, the app's order), then give it the folder:

```bash
python3 -I scripts/labs-yaml-to-json.py ~/Edorax-core/labs/shell /tmp/edorax-labs
npm run build
LABS_KEY=cck_... node examples/verify-labs.mjs --out /tmp/results.json /tmp/edorax-labs
```

`--topic` and `--only` choose labs, `--from SLUG` goes on after a stop, `--strict-restart` fails a lab over a check a restart undid, and `--no-restart` and `--no-mistakes` make a run shorter. Stopped with Ctrl-C, it deletes the session it was in. The lab files are Edorax's content: keep them out of this repository.

## The terminal

A WebSocket with binary messages: one type byte, then the payload. The same frames as the dashboard's VPS terminal:

| Byte | Direction | Payload |
|---|---|---|
| 0 | both | UTF-8 bytes typed or printed |
| 1 | browser to machine | JSON `{"cols": N, "rows": N}` |
| 3 | machine to browser | JSON `{"code": N}`; the shell ended. Code -1 with a `reason` when something else ended it: the platform restarting, or a sandbox's end |

## Agent sandboxes

`Sandboxes` is the client of the sandbox API ([`contracts/sandbox-api.yaml`](https://github.com/devweekends/meshly-control-plane/blob/main/contracts/sandbox-api.yaml) in meshly-control-plane): throw-away Linux microVMs for AI agents and scripts, with no internet unless you name the websites they may reach. Make a sandbox key (`sbk_...`) on the dashboard's Sandboxes page, which also shows the API's address. Keep the key on your server. For Python, the same client is in [`python/`](python).

```ts
import { Sandboxes, SandboxError } from "@community-cloud/labs";

const sandboxes = new Sandboxes({ baseUrl: process.env.SANDBOX_URL!, key: process.env.SANDBOX_KEY! });

const sb = await sandboxes.create({ template: "python", timeoutSeconds: 600 }); // waits until it runs
try {
  await sb.files.write("data.csv", "x,y\n1,2\n3,4\n");
  const r = await sb.exec("python3 -c 'import pandas; print(pandas.read_csv(\"data.csv\").sum())'");
  console.log(r.exitCode, r.stdout);

  // Output as it comes, for a long command.
  await sb.exec(["pip", "list"], { onStdout: (t) => process.stdout.write(t), onStderr: (t) => process.stderr.write(t) });

  const png = await sb.files.read("out/chart.png"); // a file your code made, as a Uint8Array
} catch (e) {
  if (e instanceof SandboxError) console.error(e.status, e.code, e.message);
  throw e;
} finally {
  await sb.kill();
}
```

- `create` takes `template` (`base`, `python`, `node`, `browser`, or one of yours by name) or a custom `image` with `packages` and `build`; `memoryMb` (512 to 4096; the template's by default, 512, or 2048 for `browser`, which needs 1024 or more), `cpus` (1 or 2; 2 for `browser`), `timeoutSeconds` (10 to 86400, default 300), `onTimeout` (`"end"`, the default, or `"pause"`), `metadata` and `internet`. It sends an idempotency key, so a create tried again after a lost connection makes one sandbox. `{ wait: false }` answers while it still starts. When the wait stops early (it doesn't start within `waitTimeoutMs`, or its `signal` aborts), the sandbox is ended, so nothing runs with nobody holding it.
- `exec` runs a string with `bash -c`, or an array as a program and its arguments, with `cwd`, `env`, `stdin`, `timeoutSeconds` and `user`. It is never tried again on its own, since the command may already have run.
- `files.write`, `read`, `readText` and `list`; a relative path is under `/work`.
- `setTimeout(seconds)`, `setInternet(allow)`, `refresh()`, `kill()`; `sandboxes.get(id)`, `list()`, `templates()`.
- `pause()` saves its memory and its disk on its machine and switches it off; `resume({ timeoutSeconds })` carries on where it was, with the programs it ran ([decision 0061](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0061-pause-and-resume-sandboxes.md)). A paused sandbox costs no CPU or memory; the memory it saved (`data.paused_mb`) is billed as a snapshot, and it ends after 7 days paused. Calls to it fail with 409 `paused`. `resume` waits while its machine still saves it, and fails with `unavailable` (machine offline) or `no_capacity` (machine full): try again later.
- `preview(port, { dev, allow })` shares a port: it answers `{ port, url }`, a link that anyone with it can open while the sandbox runs, to see the website or app a program in the sandbox serves there (start it first, listening on 0.0.0.0 or localhost) ([decision 0062](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0062-sandbox-preview-links.md)). `dev: true` for a Vite or webpack dev server that answers only localhost. Sharing a shared port keeps its link. `previews()` lists them and `closePreview(port)` takes a link away at once. A paused sandbox keeps its links; they stop working when it ends. Where the platform or the machine can't carry previews, it fails with `not_supported`.
- `sandboxes.secrets.set(name, { value, hosts })` keeps an API key for your sandboxes, with the websites it is for (`hosts: ["api.openai.com"]`); `create({ secrets: [name] })` gives a sandbox the key's variable with a placeholder in it, and its machine puts the real key in the requests to those websites, so code in the sandbox uses a key it never sees ([decision 0063](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0063-sandbox-api-keys.md)). The same name again changes the value, the websites or both, and running sandboxes use the new value within seconds. `secrets.list()` answers names and websites, never values; `secrets.delete(name)` stops it. Keys need the internet, so the sandbox reaches their websites without listing them. Set keys from your own code, never from a prompt.
- `create({ fixedAddress: true })` sends the sandbox's internet out from its owner's gateway, so websites always see one address, `sb.data.outgoing_address`, wherever it runs ([decision 0064](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0064-sandbox-fixed-outgoing-address.md)): for an API that lets in only addresses it knows. With the gateway out of reach it has no internet, never its machine's. Without a gateway running, `create` fails with 409 (field `fixed_address`).
- `sandboxes.buildTemplate(name, { dockerfile, files, start, ready, memoryMb, cpus })` keeps a template of yours made from a Dockerfile, a new version each time, and waits while a machine builds it, which takes minutes ([decision 0065](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0065-sandbox-templates-from-a-dockerfile.md)). `files` are text files beside the Dockerfile, by path, for its `COPY` lines; `start` is a program started before the template is saved, so each sandbox starts with it running, and `ready` a command tried each second until it succeeds. Then `create({ template: name })` starts one in about a second (`"name:3"` for one version). A failed build throws `TemplateBuildError`, with `log`, the end of its output; the version before stays in use. `{ wait: false }` answers while it builds; `getTemplate(name)` shows it with its Dockerfile, output and versions, and `deleteTemplate(name)` deletes it. Each `FROM` needs a pinned tag and the image needs bash; its `ENV` is kept, its `CMD` and `ENTRYPOINT` are not.

  ```ts
  await sandboxes.buildTemplate("api-server", {
    dockerfile: "FROM docker.io/library/python:3.12-slim\nRUN pip install fastapi==0.115.6 uvicorn==0.34.0\nCOPY main.py /srv/main.py\n",
    files: { "main.py": "from fastapi import FastAPI\napp = FastAPI()\n" },
    start: "cd /srv && uvicorn main:app --port 8000",
    ready: "python3 -c \"import urllib.request; urllib.request.urlopen('http://localhost:8000/docs')\"",
  });
  const sb = await sandboxes.create({ template: "api-server" }); // the server already runs
  ```
- `sandboxes.volumes.create(name, { sizeGb })` makes a volume, an empty disk of 1 to 20 GB (5 by default) that outlives sandboxes ([decision 0066](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0066-sandbox-volumes.md)); `create({ volumes: { "/data": name } })` gives a sandbox it at `/data` (at most 2), and what it writes there is there for the next sandbox made with it. A volume is in one sandbox at a time (409 `conflict` while one that starts, runs or is paused has it), and stays on the machine of its first sandbox, so its sandboxes run there (503 `no_capacity` while it is offline or full). `volumes.list()` and `volumes.get(name)` answer its `state` (`new`, `ready` or `in_use` with its `sandbox`); `volumes.delete(name)` deletes it and what it holds, once no sandbox has it. On a community machine it is billed as storage for its size. When the platform keeps copies, a copy of it leaves its machine about once a minute (`copied_at`), and if that machine is offline for 5 minutes the volume moves to another as that copy left it ([decision 0067](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0067-surviving-a-dead-machine.md)).

  ```ts
  await sandboxes.volumes.create("my-project", { sizeGb: 5 }); // once
  const sb = await sandboxes.create({ template: "node", volumes: { "/work/app": "my-project" }, internet: { allow: ["github.com"] } });
  await sb.exec("test -d .git || git clone https://github.com/me/app .", { cwd: "/work/app" }); // the next sandbox finds it there
  ```
- `create({ onMachineLoss: "restart" })` starts the sandbox again on another machine if its own dies (offline for 2 minutes), at most 3 times ([decision 0067](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0067-surviving-a-dead-machine.md)): from its template, with the same id, links, secrets and volumes, the volumes as their newest copy left them. What it had in memory and outside its volumes is lost, so use it for work that keeps its state in a volume and can start over. `sandbox.data.restarts` counts the times. Without copies on the platform, `create` fails with 503 `no_capacity`.

  ```ts
  const sb = await sandboxes.create({ template: "python", volumes: { "/work": "my-project" }, onMachineLoss: "restart" });
  ```
- `terminal({ cols, rows })` answers `{ url, expiresAt }`: a `wss://` address of a root shell in the sandbox, which works once, within a minute ([decision 0053](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0053-sandbox-terminal.md)). Its messages are [the terminal's](#the-terminal). It needs no key, so a browser can open it (xterm.js, as the dashboard does): hand it only to someone who may use the sandbox. Closing it ends the shell, not the sandbox.
- Every failure is a `SandboxError` with the HTTP `status` (0 when there was no answer), a `code` such as `no_capacity`, `no_credits` or `gone`, and the `field` at fault.
- On a community machine a sandbox holds credits for its whole `timeoutSeconds` when it starts, on top of the time left on the account's other sandboxes ([decision 0052](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0052-real-billing.md)). When they aren't there, `create` (and `setTimeout`) fails with 402 `no_credits`, and the error carries the account's `balance`, the credits it `needed` and `addCreditsUrl`, the dashboard page that adds them. A shorter time limit may start where a long one can't.

### The internet and the browser

A sandbox reaches no network unless `internet.allow` names websites: `pypi.org` is that name only, `*.github.com` its subdomains (not `github.com` itself), and `*` every website. A filter on the machine lets it reach those names over HTTPS and HTTP, and nothing else: no IP addresses, no other ports, nothing on the machine's own network ([decision 0049](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0049-sandbox-internet.md)). Only machines whose owner ran `meshly labs internet on` take such sandboxes; with none, `create` fails with 503 (`no_capacity`) and says so.

The `browser` template has Chromium and Playwright for Python:

```ts
const web = await sandboxes.create({ template: "browser", internet: { allow: ["example.com"] } });
await web.files.write("shot.py", [
  "from playwright.sync_api import sync_playwright",
  "with sync_playwright() as p:",
  "    page = p.chromium.launch().new_page()",
  "    page.goto('https://example.com')",
  "    page.screenshot(path='/work/shot.png')",
  "    print(page.title())",
].join("\n"));
console.log((await web.exec("python3 shot.py")).stdout); // Example Domain
const png = await web.files.read("shot.png");

console.log((await web.refresh()).internet?.blocked); // names its filter turned away lately
await web.setInternet(["example.com", "*.wikipedia.org"]); // at once, while it runs; [] cuts it off
await web.kill();
```

`chromium --headless --screenshot=/work/page.png https://example.com` does the same in one command.

### Use sandboxes from an AI agent (MCP)

[`mcp/`](mcp/) is an MCP server over the same API: an agent that speaks the Model Context Protocol, such as Claude Code, gets tools to start sandboxes, run commands and code in them, move files between them and your computer, and end them. It is this SDK and Node 22.18 or later, nothing to install. Add it to Claude Code with your sandbox key:

```bash
claude mcp add meshly-sandboxes --scope user --env MESHLY_SANDBOX_KEY=sbk_... -- node /path/to/meshly-sdk/mcp/main.ts
```

Then ask the agent for work that needs a computer, for example "In a Meshly sandbox, make 1,000 rows of sample sales data, chart the sales per month with pandas and download the chart", or "Start a Meshly browser sandbox that may reach example.com, take a screenshot of https://example.com and tell me what it shows". Its tools: `sandbox_templates`, `sandbox_build_template`, `sandbox_secrets`, `sandbox_create`, `sandbox_status`, `sandbox_list`, `sandbox_exec`, `sandbox_run_code`, `sandbox_screenshot`, `sandbox_write_file`, `sandbox_read_file`, `sandbox_list_files`, `sandbox_upload`, `sandbox_download`, `sandbox_set_timeout`, `sandbox_set_internet`, `sandbox_preview`, `sandbox_close_preview`, `sandbox_pause`, `sandbox_resume` and `sandbox_end`. Ask it to build a small website in a sandbox and show it to you: it starts the site there and gives you a preview link.

- `sandbox_screenshot` opens a page in a browser sandbox (a website it may reach, `http://localhost:PORT` in the sandbox, or an HTML file in it) and answers the picture, so the agent sees it. The picture stays in the sandbox too.
- `sandbox_create`'s `internet` and `sandbox_set_internet` name the websites a sandbox may reach; without them it has none.
- `sandbox_secrets` lists the API keys the person keeps (names and websites), and `sandbox_create`'s `secrets` gives a sandbox some: its code calls the API with the variable as it is, and the key is added on the way out. There is no tool to add a key, so keys never pass through the agent: the person adds them on the dashboard's Sandboxes page (**Secrets**).
- `sandbox_create`'s `fixed_address` sends the sandbox's internet out from the person's gateway, and its answer says the address websites see: ask for it when an API lets in only addresses it knows.
- `sandbox_create_volume` makes a volume of the person's, and `sandbox_create`'s `volumes` (`{"/data": "my-project"}`) gives a sandbox it: what the agent keeps there is there for its next sandbox. `sandbox_volumes` lists them. There is no tool to delete one: the person does that on the dashboard (**Volumes**).
- `sandbox_build_template` makes a template of the person's from a Dockerfile and waits for its build (up to 10 minutes; `sandbox_templates` with its name waits longer). A failed build's answer has its error and the end of its output, so the agent can fix the Dockerfile and try again. `sandbox_create` then takes the template's name.
- A sandbox it starts lives 10 minutes unless it asks for longer, and ends when the agent goes away (the server's input closes), unless the agent paused it with `sandbox_pause`: that one is kept for `sandbox_resume` later, up to 7 days.
- Long output is cut to its start and end; `sandbox_read_file` says when a file is binary, for `sandbox_download`.
- `MESHLY_SANDBOX_URL` points it at another API than `https://meshlycloud.com/sandbox/v1`.
- It speaks MCP's stdio transport itself (JSON-RPC, tools only), so it adds no npm package.

## Develop

```bash
npm install
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run build
```

`npm test` runs the TypeScript tests directly with Node 22.18 or newer.

## Where this fits

Meshly is a DevWeekends project, open source under the MIT license. Its code lives in four repositories, each with its full history:

| Repository | What is in it |
| --- | --- |
| [meshly-control-plane](https://github.com/devweekends/meshly-control-plane) | the API (including the Labs API this SDK calls), the database, the scheduler, the VPS gateway, the contracts and the docs |
| [meshly-agent](https://github.com/devweekends/meshly-agent) | what runs on shared machines: the agent, the `meshly` CLI and the desktop app |
| [meshly-frontend](https://github.com/devweekends/meshly-frontend) | the dashboard and landing page |
| [meshly-sdk](https://github.com/devweekends/meshly-sdk) (this one) | the JavaScript SDK for the Labs API |

Run `bash scripts/ci-guard.sh` after every pull and before any npm command, and install with `npm ci --ignore-scripts`. The guard fails on the signs of the worm that hit Meshly's repository in October and November 2026.
