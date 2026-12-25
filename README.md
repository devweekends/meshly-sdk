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
| 3 | machine to browser | JSON `{"code": N}`; the shell ended |

## Agent sandboxes

`Sandboxes` is the client of the sandbox API ([`contracts/sandbox-api.yaml`](https://github.com/devweekends/meshly-control-plane/blob/main/contracts/sandbox-api.yaml) in meshly-control-plane): throw-away Linux microVMs for AI agents and scripts, with no internet. Make a sandbox key (`sbk_...`) on the dashboard's Sandboxes page, which also shows the API's address. Keep the key on your server.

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

- `create` takes `template` (`base`, `python`, `node`) or a custom `image` with `packages` and `build`; `memoryMb` (512 to 4096), `cpus` (1 or 2), `timeoutSeconds` (10 to 3600, default 300) and `metadata`. It sends an idempotency key, so a create tried again after a lost connection makes one sandbox. `{ wait: false }` answers while it still starts.
- `exec` runs a string with `bash -c`, or an array as a program and its arguments, with `cwd`, `env`, `stdin`, `timeoutSeconds` and `user`. It is never tried again on its own, since the command may already have run.
- `files.write`, `read`, `readText` and `list`; a relative path is under `/work`.
- `setTimeout(seconds)`, `refresh()`, `kill()`; `sandboxes.get(id)`, `list()`, `templates()`.
- Every failure is a `SandboxError` with the HTTP `status` (0 when there was no answer), a `code` such as `no_capacity`, `no_credits` or `gone`, and the `field` at fault.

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
