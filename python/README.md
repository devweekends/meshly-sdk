# Meshly sandboxes for Python

Throw-away Linux computers for AI agents and scripts, from Python. Start one, run commands and code in it, move files in and out, and end it. It talks to the sandbox API ([contracts/sandbox-api.yaml](https://github.com/devweekends/meshly-control-plane/blob/main/contracts/sandbox-api.yaml) in meshly-control-plane) as the [JavaScript SDK](../README.md#agent-sandboxes) in this repository does, with the same behaviour: the same retries, idempotent creates and errors.

It uses only Python's standard library (Python 3.9 or newer), so it installs nothing else.

## Install

It is not on PyPI yet. From a checkout of this repository:

```bash
pip install ./python
```

or from GitHub:

```bash
pip install "git+https://github.com/devweekends/meshly-sdk#subdirectory=python"
```

## Start

Make a sandbox key on the dashboard's **Sandboxes** page. Keep it on your server: anyone with it can start sandboxes on your credits.

```bash
export MESHLY_SANDBOX_KEY=sbk_...
# MESHLY_SANDBOX_URL is https://meshlycloud.com/sandbox/v1 unless you set it
```

```python
from meshly import Sandboxes

api = Sandboxes()  # or Sandboxes("https://meshlycloud.com/sandbox/v1", "sbk_...")

with api.create("python", timeout_seconds=600) as sb:  # ended when the block ends
    sb.files.write("scores.csv", "name,score\nada,9\nlin,7\n")
    r = sb.run_code("import pandas as pd; print(pd.read_csv('scores.csv').score.mean())")
    print(r.stdout)  # 8.0
    print(sb.exec("ls -la").stdout)
```

`examples/quickstart.py` is the same as a script.

## What it does

- `api.create(template, ...)` starts a sandbox and waits until it runs. `template` is `base` (the default), `python`, `node`, `browser` or one of yours by name; for a custom one give `image` (with `packages` and a `build` script). It also takes `memory_mb` (512 to 4096), `cpus` (1 or 2), `timeout_seconds` (10 to 86400, default 300), `on_timeout` (`"end"`, the default, or `"pause"`, so its time running out pauses it), `metadata` and `internet`, the websites it may reach (`["pypi.org", "*.github.com"]`, or `["*"]` for all; none by default).
  - `wait=False` answers while it still starts; `on_progress` is called with each state it reports while it starts.
  - It sends an idempotency key, so a create tried again after a lost connection makes one sandbox.
  - If waiting stops early (it doesn't start within `wait_timeout` seconds, or you press Ctrl-C), the sandbox is ended, so nothing runs with nobody holding it.
- `sb.exec(command, ...)` runs a string with `bash -c`, or a list as a program and its arguments, with `cwd`, `env`, `stdin`, `timeout_seconds` and `user`. It answers an `ExecResult`: `exit_code`, `stdout`, `stderr`, `timed_out`, `duration_ms` and `ok`. With `on_stdout` or `on_stderr` the output comes to them as it is written. A command is never tried again after a lost connection, since it may already have run.
- `sb.run_code(code, language)` saves the code as a script and runs it with `python3`, `node` or `bash`. Nothing needs quoting.
- `sb.files.write(path, data, mode=0o755)`, `read`, `read_text` and `list`. A relative path is under `/work`; a file can be up to 100 MiB.
- `sb.set_timeout(seconds)`, `sb.set_internet(names)`, `sb.refresh()`, `sb.kill()`.
- `sb.pause()` saves its memory and its disk on its machine and switches it off; `sb.resume(timeout_seconds=None)` carries on where it was, with the programs it ran ([decision 0061](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0061-pause-and-resume-sandboxes.md)). A paused sandbox costs no CPU or memory; the memory it saved (`sb.paused_mb`) is billed as a snapshot, and it ends after 7 days paused. A `with` block keeps a sandbox paused in it. Calls to a paused sandbox fail with 409 `paused`. `resume` waits while its machine still saves it, and fails with `unavailable` when that machine is offline or `no_capacity` when it is full: try again later. It is the same machine, since the saved memory is there.
- `sb.preview(port, dev=False, allow=None)` shares a port and returns a `Preview` (`port`, `url`, `dev`, `allow`): a link that anyone with it can open while the sandbox runs, to see the website or app a program in the sandbox serves there (start it first, listening on 0.0.0.0 or localhost) ([decision 0062](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0062-sandbox-preview-links.md)). `dev=True` for a Vite or webpack dev server. Sharing a shared port keeps its link. `sb.list_previews()` asks for them, `sb.previews` is what the sandbox last said, and `sb.close_preview(port)` takes a link away at once.
- `api.set_secret(name, value, hosts=[...])` keeps an API key for your sandboxes, with the websites it is for (`hosts=["api.openai.com"]`); `api.create(..., secrets=[name])` gives a sandbox the key's variable with a placeholder in it, and its machine puts the real key in the requests to those websites, so code in the sandbox uses a key it never sees ([decision 0063](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0063-sandbox-api-keys.md)). The same name again changes the value, the websites or both, and running sandboxes use the new value within seconds. `api.secrets()` answers `Secret`s (name and hosts, never the value); `api.delete_secret(name)` stops it; `sb.secrets` is the names a sandbox has. Keys need the internet, so the sandbox reaches their websites without listing them. Set keys from your own code, never from a prompt.
- `api.create(..., fixed_address=True)` sends the sandbox's internet out from its owner's gateway, so websites always see one address, `sb.outgoing_address`, wherever it runs ([decision 0064](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0064-sandbox-fixed-outgoing-address.md)): for an API that lets in only addresses it knows. With the gateway out of reach it has no internet, never its machine's. Without a gateway running, `create` raises a 409 `SandboxError` (field `fixed_address`).
- `api.build_template(name, dockerfile, files=None, start=None, ready=None, memory_mb=None, cpus=None)` keeps a template of yours made from a Dockerfile, a new version each time, and waits while a machine builds it, which takes minutes ([decision 0065](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0065-sandbox-templates-from-a-dockerfile.md)). `files` are text files beside the Dockerfile, by path, for its `COPY` lines; `start` is a program started before the template is saved, so each sandbox starts with it running, and `ready` a command tried each second until it succeeds. Then `api.create(name)` starts one in about a second (`"name:3"` for one version). A failed build raises `TemplateBuildError`, with `log`, the end of its output; the version before stays in use. `wait=False` answers while it builds; `api.template(name)` shows it with its Dockerfile, output and versions, and `api.delete_template(name)` deletes it. Each `FROM` needs a pinned tag and the image needs bash; its `ENV` is kept, its `CMD` and `ENTRYPOINT` are not.
- `api.create_volume(name, size_gb=None)` makes a `Volume`, an empty disk of 1 to 20 GB (5 by default) that outlives sandboxes ([decision 0066](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0066-sandbox-volumes.md)); `api.create(..., volumes={"/data": name})` gives a sandbox it at `/data` (at most 2), and what it writes there is there for the next sandbox made with it. A volume is in one sandbox at a time (409 `conflict` while one that starts, runs or is paused has it), and stays on the machine of its first sandbox, so its sandboxes run there (503 `no_capacity` while it is offline or full). `api.volumes()` and `api.volume(name)` answer its `state` (`new`, `ready` or `in_use` with its `sandbox`); `api.delete_volume(name)` deletes it and what it holds, once no sandbox has it; `sb.volumes` is `{path: name}`. On a community machine it is billed as storage for its size. When the platform keeps copies, a copy of it leaves its machine about once a minute (`Volume.copied_at`), and if that machine is offline for 5 minutes the volume moves to another as that copy left it ([decision 0067](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0067-surviving-a-dead-machine.md)).

  ```python
  api.create_volume("my-data", size_gb=5)  # once
  with api.create("python", volumes={"/data": "my-data"}, internet=["example.com"]) as sb:
      sb.exec("test -f /data/model.bin || curl -so /data/model.bin https://example.com/model.bin")  # the next sandbox finds it there
  ```
- `api.create(..., on_machine_loss="restart")` starts the sandbox again on another machine if its own dies (offline for 2 minutes), at most 3 times ([decision 0067](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0067-surviving-a-dead-machine.md)): from its template, with the same id, links, secrets and volumes, the volumes as their newest copy left them. What it had in memory and outside its volumes is lost, so use it for work that keeps its state in a volume and can start over. `sb.restarts` counts the times, `sb.on_machine_loss` says which it has. Without copies on the platform, `create` raises a 503 `SandboxError`.

  ```python
  sb = api.create("python", volumes={"/work": "my-project"}, on_machine_loss="restart")
  ```
- `sb.terminal(cols=None, rows=None)` answers a `SandboxTerminal`: `url`, a `wss://` address of a root shell in the sandbox, and `expires_at`, a minute later ([decision 0053](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0053-sandbox-terminal.md)). The address works once and needs no key, so a browser can open it (xterm.js, as the dashboard does): hand it only to someone who may use the sandbox. Every message is binary, one type byte and then the payload: 0 data typed or printed, 1 a resize as JSON `{"cols": N, "rows": N}`, 3 the shell's end as JSON `{"code": N}` (with a `reason` when the sandbox ended it). Closing it ends the shell, not the sandbox.
- `api.get(id)`, `api.list(include_ended=False)`, `api.templates()`.
- `Sandbox.create(...)` and `Sandbox.connect(id)` do the same with the key in `MESHLY_SANDBOX_KEY`, for short scripts.

## Async

`AsyncSandboxes` and `AsyncSandbox` do the same for asyncio code:

```python
import asyncio
from meshly import AsyncSandboxes

async def main():
    api = AsyncSandboxes()
    async with api.create("python") as sb:
        r = await sb.exec("python3 -c 'print(2 + 2)'")
        print(r.stdout)
    # Several at once:
    boxes = await asyncio.gather(*(api.create("node") for _ in range(3)))
    await asyncio.gather(*(b.kill() for b in boxes))

asyncio.run(main())
```

Each call runs in a worker thread, so the event loop never waits on the network and nothing else needs installing. Output callbacks run on the event loop's thread, in order, and all of them have run by the time the call returns. Cancelling an await stops the waiting, not the call: a command goes on to its end, and one that had not started yet does not run. A cancelled create ends the sandbox it makes.

## Errors and credits

Every failure is a `SandboxError` with `status` (0 when there was no answer), `code` (such as `no_capacity`, `no_credits`, `gone`, `network`) and `field`, the field at fault for `invalid_request`. A call that found the API busy (429 or 503) or lost its connection is tried again where that is safe.

On a community machine a sandbox costs credits. When the account can't pay for it, `create` fails with 402 `no_credits`, and the error also has `balance`, `needed` and `add_credits_url` when the API gives them. A sandbox holds credits for its whole time limit when it starts ([0052](https://github.com/devweekends/meshly-control-plane/blob/main/docs/decisions/0052-real-billing.md)), so a shorter `timeout_seconds` may start where a long one can't.

The client never follows a redirect, since that would send your key to another address.

## Tests

```bash
cd python
python -m unittest discover -s tests -t .
```

The tests run against a fake of the API (`tests/fake_api.py`), so they need no server and no network.
