# @community-cloud/labs

A client for Community Cloud's Labs API ([`contracts/labs-api.yaml`](../../contracts/labs-api.yaml)), with helpers for Edorax's shell labs.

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
- `vm: true` labs (Docker, Kubernetes): every lab machine is a VM already, so `edorax-labvm` becomes a plain image with Docker's engine, started before the setup; the container images such labs use are loaded beforehand, since labs have no network;
- firewall labs, with iptables or nftables (with the lab kernel from `scripts/labs-kernel`).

`checkLab(lab)` lists what would stop Community Cloud from running a lab (at most 5 machines, memory, CPUs, processes, capabilities, pinned images, script sizes). It is empty when the lab can run. The limits follow Edorax's own (`SHELL_MACHINE_LIMITS`).

## Verifying labs

`verifyLab(client, lab)` runs one lab end to end, the way Edorax's `pnpm labs:verify` does for the browser: the lab starts (its setup runs), and for each step its checks must fail before the step's solution and pass after it. In a lab with more machines, a solution line ending in `# run on NAME` runs on that machine. Edorax's own script can call it for every lab it loads:

```ts
import { LabsClient, verifyLab } from "@community-cloud/labs";

const client = new LabsClient({ baseUrl: process.env.CC_LABS_URL!, key: process.env.CC_LABS_KEY! });
for (const lab of labs) {
  const r = await verifyLab(client, lab);
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.slug}`, r.problems);
}
```

`examples/verify-labs.mjs` does the same for lab files in JSON. When converting YAML, use a YAML 1.2 reader (js-yaml): YAML 1.1 readers turn the key `on` into `true`.

## The terminal

A WebSocket with binary messages: one type byte, then the payload. The same frames as the dashboard's VPS terminal:

| Byte | Direction | Payload |
|---|---|---|
| 0 | both | UTF-8 bytes typed or printed |
| 1 | browser to machine | JSON `{"cols": N, "rows": N}` |
| 3 | machine to browser | JSON `{"code": N}`; the shell ended |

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
