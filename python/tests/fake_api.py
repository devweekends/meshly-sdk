"""A fake of the sandbox API (contracts/sandbox-api.yaml) for the tests, as the
JavaScript SDK's test/sandbox-fake.ts is: sandboxes in memory that run after
two looks, commands answered by a table, files in a dict. Not the real
server: the control plane's internal/cp/sandboxes_test.go tests that.

Templates for the tests: broken fails to start, slow never does.
Commands: "echo X" prints X, "exit 3" fails, "both" writes to stdout and
stderr; streamed, "lose" loses its connection and "cut" stops mid-way.
A paused sandbox is pausing until the next look, and resuming it while it
is pausing answers 409 pausing once, as the real one does while its machine
saves it.
"""

from __future__ import annotations

import json
import re
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlsplit

KEY = "sbk_test"

TEMPLATES = [
    {"name": "base", "description": "Ubuntu 24.04", "image": "docker.io/library/ubuntu:24.04", "memory_mb": 512, "cpus": 1},
    {
        "name": "python",
        "description": "Python 3.12 with numpy and pandas",
        "image": "docker.io/library/python:3.12-slim",
        "memory_mb": 512,
        "cpus": 1,
        "packages": ["numpy", "pandas"],
    },
    {
        "name": "browser",
        "description": "Chromium with Playwright for Python",
        "image": "mcr.microsoft.com/playwright/python",
        "memory_mb": 2048,
        "cpus": 2,
        "min_memory_mb": 1024,
    },
]

# What a script prints when it runs, by its text.
RUNS = {"print(1+1)": "2\n", "console.log(6*7)": "42\n"}

# Commands: stdout, stderr, exit code.
COMMANDS: Dict[str, Tuple[str, str, int]] = {"exit 3": ("", "boom\n", 3), "both": ("out\n", "err\n", 0)}


def _now(plus: float = 0) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + plus))


def _abs(path: str) -> str:
    return path if path.startswith("/") else "/work/" + path


class Fake:
    """The fake API on 127.0.0.1, at url."""

    def __init__(self) -> None:
        self.boxes: Dict[str, Dict[str, Any]] = {}
        # The API keys kept: name to {"value", "hosts"}.
        self.secrets: Dict[str, Dict[str, Any]] = {}
        # Your templates (decision 0065), by name: {"view", "polls"}. Each
        # version builds after two looks; a Dockerfile with "fail" in it fails.
        self.templates: Dict[str, Dict[str, Any]] = {}
        # Your volumes (decision 0066), by name: {"view", "files"}, files by
        # their path in the volume. In use while a live sandbox has one.
        self.volumes: Dict[str, Dict[str, Any]] = {}
        self.creates: List[Dict[str, Any]] = []
        self.execs: List[Dict[str, Any]] = []
        # The bodies terminal addresses were asked for with.
        self.terminals: List[Dict[str, Any]] = []
        # Pause and resume calls: {"pause": bool, "body", "state" before}.
        self.pauses: List[Dict[str, Any]] = []
        # Answers the next calls to a path with this status: {"path": regex,
        # "status", "times", and optionally "body" and "headers"}.
        self.fail_next: List[Dict[str, Any]] = []
        self._by_idem: Dict[str, str] = {}
        self._n = 0
        self._lock = threading.RLock()
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                with fake._lock:
                    fake._handle(self)

            do_POST = do_PUT = do_DELETE = do_GET

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}/sandbox/v1"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()

    def last_box(self) -> Dict[str, Any]:
        return list(self.boxes.values())[-1]["data"]

    def _handle(self, h: BaseHTTPRequestHandler) -> None:
        u = urlsplit(h.path)
        p = re.sub(r"^/sandbox/v1", "", u.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        length = int(h.headers.get("Content-Length") or 0)
        raw = h.rfile.read(length) if length else b""
        fail = next((f for f in self.fail_next if f["times"] > 0 and re.search(f["path"], p)), None)
        if fail is not None:
            fail["times"] -= 1
            body = fail.get("body") or {"error": "busy", "code": "no_capacity"}
            return _json(h, fail["status"], body, {"Retry-After": "0", **fail.get("headers", {})})
        if h.headers.get("Authorization") != f"Bearer {KEY}":
            return _json(h, 401, {"error": "a sandbox key is needed", "code": "unauthorized"})
        m = re.match(r"^/sandboxes/([^/]+)(/.*)?$", p)
        box = self.boxes.get(m.group(1)) if m else None
        if m and box is None:
            return _json(h, 404, {"error": "no such sandbox", "code": "not_found"})
        sm = re.match(r"^/secrets(?:/([^/]+))?$", p)
        if sm:
            return self._secret(h, sm.group(1) or "", json.loads(raw) if raw else {})
        vm = re.match(r"^/volumes(?:/([^/]+))?$", p)
        if vm:
            return self._volume(h, unquote(vm.group(1) or ""), json.loads(raw) if raw else {})
        tm = re.match(r"^/templates/([^/]+)$", p)
        if tm:
            return self._template(h, unquote(tm.group(1)), json.loads(raw) if raw else {})
        if h.command == "POST" and p == "/sandboxes":
            return self._create(h, json.loads(raw or b"{}"))
        if h.command == "GET" and p == "/sandboxes":
            live = ("starting", "running", "pausing", "paused")
            shown = [b["data"] for b in self.boxes.values() if q.get("all") == "1" or b["data"]["state"] in live]
            return _json(h, 200, {"sandboxes": shown})
        if h.command == "GET" and p == "/templates":
            short = ("dockerfile", "files", "start", "ready", "log", "versions")
            yours = [{k: v for k, v in t["view"].items() if k not in short} for t in self.templates.values()]
            return _json(h, 200, {"templates": [{**t, "kind": "built-in"} for t in TEMPLATES] + yours})
        if box is None or m is None:
            return _json(h, 404, {"error": "no such path", "code": "not_found"})
        rest = m.group(2) or ""
        data = box["data"]
        if rest == "" and h.command == "GET":
            self._look(box)
            return _json(h, 200, data)
        if rest == "" and h.command == "DELETE":
            if data["state"] in ("starting", "running", "pausing", "paused"):
                data.update(state="ended", end_reason="deleted", ended_at=_now())
                data.pop("progress", None)
            return _empty(h, 204)
        if h.command == "POST" and rest in ("/pause", "/resume"):
            return self._pause(h, box, rest == "/pause", json.loads(raw) if raw else {})
        if rest == "/previews" or rest.startswith("/previews/"):
            return self._preview(h, data, rest, json.loads(raw) if raw else {})
        if data["state"] in ("pausing", "paused"):
            return _json(h, 409, {"error": "the sandbox is paused: resume it first", "code": "paused"})
        if data["state"] not in ("starting", "running"):
            return _json(h, 410, {"error": "the sandbox has ended", "code": "gone"})
        body = json.loads(raw) if raw and rest in ("/timeout", "/internet", "/exec", "/terminals") else {}
        if h.command == "POST" and rest == "/terminals":
            if data["state"] != "running":
                return _json(h, 409, {"error": "the sandbox is still starting", "code": "not_ready"})
            self.terminals.append(body)
            return _json(h, 200, {"url": f"ws://fake/sandbox/v1/terminal?ticket=t{len(self.terminals)}", "expires_at": _now()})
        if h.command == "POST" and rest == "/timeout":
            data["timeout_seconds"] = body["timeout_seconds"]
            return _json(h, 200, data)
        if h.command == "POST" and rest == "/internet":
            allow = body.get("allow") or []
            if any(" " in a for a in allow):
                return _json(h, 400, {"error": "allow: not a website's name", "code": "invalid_request", "field": "allow"})
            if "conflict.example" in allow:
                return _json(h, 409, {"error": "this sandbox's machine doesn't give sandboxes the internet", "code": "conflict"})
            if allow:
                data["internet"] = {"allow": allow}
            else:
                data.pop("internet", None)
            return _json(h, 200, data)
        if h.command == "POST" and rest == "/exec":
            return self._exec(h, box, body, q.get("stream") == "1")
        if rest == "/files" and h.command == "PUT":
            path = _abs(q["path"])
            box["files"][path] = (raw, q.get("mode", "644"))
            # On a volume, it is kept there too.
            for vol in data.get("volumes") or ():
                if path.startswith(vol["path"] + "/") and vol["name"] in self.volumes:
                    self.volumes[vol["name"]]["files"][path[len(vol["path"]) :]] = (raw, q.get("mode", "644"))
            return _empty(h, 204)
        if rest == "/files" and h.command == "GET":
            f = box["files"].get(_abs(q["path"]))
            if f is None:
                return _json(h, 404, {"error": "no such file", "code": "not_found"})
            return _bytes(h, 200, f[0])
        if rest == "/files/list" and h.command == "GET":
            d = _abs(q.get("path", "/work")).rstrip("/")
            entries = [
                {"name": k[len(d) + 1 :], "path": k, "type": "file", "size": len(v[0]), "mode": v[1], "modified_at": _now()}
                for k, v in sorted(box["files"].items())
                if k.startswith(d + "/") and "/" not in k[len(d) + 1 :]
            ]
            return _json(h, 200, {"path": d, "entries": entries, "truncated": False})
        return _json(h, 404, {"error": "no such path", "code": "not_found"})

    def _create(self, h: BaseHTTPRequestHandler, b: Dict[str, Any]) -> None:
        idem = h.headers.get("Idempotency-Key")
        self.creates.append({"body": b, "idem": idem})
        if idem and idem in self._by_idem:
            return _json(h, 200, self.boxes[self._by_idem[idem]]["data"])
        if b.get("template") == "rust":
            return _json(h, 400, {"error": "template is base, python, node or browser", "code": "invalid_request", "field": "template"})
        own, _, pin = str(b.get("template") or "").partition(":")
        yours = (self.templates.get(own) or {}).get("view")
        if yours is not None:
            built = any(v["version"] == int(pin) and v["state"] == "ready" for v in yours["versions"]) if pin else yours["version"] > 0
            if not built:
                return _json(h, 409, {"error": f"your template {b['template']} isn't built", "code": "not_ready"})
        secrets = b.get("secrets") or []
        missing = next((s for s in secrets if s not in self.secrets), None)
        if missing:
            return _json(h, 400, {"error": f"you keep no key named {missing}", "code": "invalid_request", "field": "secrets"})
        volumes = b.get("volumes") or []
        for vol in volumes:
            v = self._volume_view(vol["name"])
            if v is None:
                return _json(h, 400, {"error": f"you keep no volume named {vol['name']}", "code": "invalid_request", "field": "volumes"})
            if v["state"] == "in_use":
                return _json(h, 409, {"error": f"the volume {vol['name']} is in use by the sandbox {v['sandbox']}", "code": "conflict", "field": "volumes"})
            if vol["path"].startswith("/etc"):
                return _json(h, 400, {"error": f"{vol['path']} is the sandbox's own", "code": "invalid_request", "field": "volumes"})
        if b.get("on_machine_loss", "fail") not in ("fail", "restart"):
            return _json(h, 400, {"error": 'on_machine_loss is "fail" or "restart"', "code": "invalid_request", "field": "on_machine_loss"})
        allow = (b.get("internet") or {}).get("allow") or []
        if any(" " in a for a in allow):
            return _json(h, 400, {"error": "internet.allow: not a website's name", "code": "invalid_request", "field": "internet"})
        self._n += 1
        sid = f"sbx_{self._n:06d}"
        browser = b.get("template") == "browser"
        data: Dict[str, Any] = {
            "id": sid,
            "template": f"{own}:{pin or yours['version']}" if yours is not None else b.get("template", "base"),
            "image": yours["image"] if yours is not None else "docker.io/library/python:3.12-slim",
            "state": "starting",
            "progress": {"step": "queued", "percent": 0},
            "memory_mb": b.get("memory_mb", 2048 if browser else 512),
            "cpus": b.get("cpus", 2 if browser else 1),
            "timeout_seconds": b.get("timeout_seconds", 300),
            "on_timeout": b.get("on_timeout", "end"),
            "on_machine_loss": b.get("on_machine_loss", "fail"),
            "created_at": _now(),
        }
        if b.get("metadata"):
            data["metadata"] = b["metadata"]
        if allow:
            data["internet"] = {"allow": allow}
        if secrets:
            data["secrets"] = list(dict.fromkeys(secrets))
        if b.get("fixed_address") is True:
            data["outgoing_address"] = "203.0.113.7"
        files: Dict[str, Any] = {}
        if volumes:
            data["volumes"] = [{"name": v["name"], "path": v["path"]} for v in volumes]
            # A volume's files show at its path.
            for vol in volumes:
                kept = self.volumes[vol["name"]]
                kept["used"] = True
                for rel, f in kept["files"].items():
                    files[vol["path"] + rel] = f
        polls = {"broken": -1, "slow": -2}.get(b.get("template", ""), 0)
        self.boxes[sid] = {"data": data, "polls": polls, "files": files}
        if idem:
            self._by_idem[idem] = sid
        return _json(h, 201, data)

    def _template(self, h: BaseHTTPRequestHandler, name: str, b: Dict[str, Any]) -> None:
        had = self.templates.get(name)
        if h.command == "PUT":
            from_ = re.search(r"(?im)^FROM\s+(\S+)", b.get("dockerfile") or "")
            if from_ is None:
                return _json(h, 400, {"error": "dockerfile: it has no FROM line", "code": "invalid_request", "field": "dockerfile"})
            if had is not None and had["view"]["latest"]["state"] == "building":
                v = had["view"]["latest"]["version"]
                return _json(h, 409, {"error": f"the template {name} is building its version {v}", "code": "conflict"})
            before = had["view"] if had is not None else {}
            latest = {"version": before.get("latest", {}).get("version", 0) + 1, "state": "building", "progress": {"step": "queued", "percent": 0}, "created_at": _now()}
            view = {
                "name": name, "kind": "yours", "description": b.get("description", ""), "image": from_.group(1),
                "memory_mb": b.get("memory_mb", 512), "cpus": b.get("cpus", 1),
                "state": "ready" if before.get("version") else "building", "version": before.get("version", 0), "latest": latest,
                "dockerfile": b["dockerfile"], "files": b.get("files") or {}, "start": b.get("start", ""), "ready": b.get("ready", ""),
                "versions": [latest] + before.get("versions", []), "created_at": before.get("created_at", _now()), "updated_at": _now(),
            }
            self.templates[name] = {"view": view, "polls": 0}
            return _json(h, 202, view)
        if had is None:
            return _json(h, 404, {"error": f"you keep no template named {name}", "code": "not_found"})
        if h.command == "DELETE":
            del self.templates[name]
            return _empty(h, 204)
        v = had["view"]
        if v["latest"]["state"] == "building":
            had["polls"] += 1
            if had["polls"] >= 2:
                v["latest"].pop("progress", None)
                if "fail" in v["dockerfile"]:
                    v["latest"].update(state="failed", error="its build failed: RUN exited with 1")
                    v["log"] = "STEP 2/2: RUN fail\n/bin/sh: fail: not found\n"
                    if not v["version"]:
                        v["state"] = "failed"
                else:
                    v["latest"].update(state="ready", built_at=_now())
                    v["log"] = "STEP 1/1: FROM " + v["image"] + "\n"
                    v.update(version=v["latest"]["version"], state="ready")
        return _json(h, 200, v)

    def _volume_view(self, name: str) -> Optional[Dict[str, Any]]:
        v = self.volumes.get(name)
        if v is None:
            return None
        live = ("starting", "running", "pausing", "paused")
        holder = next(
            (sid for sid, box in self.boxes.items() if box["data"]["state"] in live and any(x["name"] == name for x in box["data"].get("volumes") or ())),
            None,
        )
        view = dict(v["view"], state="in_use" if holder else "ready" if v.get("used") else "new")
        if holder:
            view["sandbox"] = holder
        return view

    def _volume(self, h: BaseHTTPRequestHandler, name: str, b: Dict[str, Any]) -> None:
        if h.command == "GET" and not name:
            return _json(h, 200, {"volumes": [self._volume_view(n) for n in sorted(self.volumes)]})
        if h.command == "POST" and not name:
            n = str(b.get("name", ""))
            if not re.match(r"^[a-z][a-z0-9-]{0,39}$", n):
                return _json(h, 400, {"error": "a volume's name is 1 to 40 small letters, digits and -", "code": "invalid_request", "field": "name"})
            if n in self.volumes:
                return _json(h, 409, {"error": f"you keep a volume named {n} already", "code": "conflict"})
            self.volumes[n] = {"view": {"name": n, "size_gb": b.get("size_gb", 5), "created_at": _now()}, "files": {}}
            return _json(h, 201, self._volume_view(n))
        v = self._volume_view(name)
        if v is None:
            return _json(h, 404, {"error": f"you keep no volume named {name}", "code": "not_found"})
        if h.command == "GET":
            return _json(h, 200, v)
        if h.command == "DELETE":
            if v["state"] == "in_use":
                return _json(h, 409, {"error": f"the volume {name} is in use by the sandbox {v['sandbox']}: end it first", "code": "conflict"})
            del self.volumes[name]
            return _empty(h, 204)
        return _json(h, 404, {"error": "no such path", "code": "not_found"})

    def _secret(self, h: BaseHTTPRequestHandler, name: str, b: Dict[str, Any]) -> None:
        def view(n: str) -> Dict[str, Any]:
            return {"name": n, "hosts": self.secrets[n]["hosts"], "created_at": _now(), "updated_at": _now()}

        if h.command == "GET" and not name:
            return _json(h, 200, {"secrets": [view(n) for n in sorted(self.secrets)]})
        if h.command == "DELETE" and name:
            if self.secrets.pop(name, None) is None:
                return _json(h, 404, {"error": f"you keep no key named {name}", "code": "not_found"})
            return _json(h, 200, {"deleted": name})
        if h.command == "PUT" and name:
            had = self.secrets.get(name)
            if had is None and ("value" not in b or "hosts" not in b):
                return _json(h, 400, {"error": "a new key needs its value and its websites", "code": "invalid_request"})
            if "*" in (b.get("hosts") or []):
                return _json(h, 400, {"error": "a key is for named websites, not *", "code": "invalid_request"})
            self.secrets[name] = {"value": b.get("value", (had or {}).get("value")), "hosts": b.get("hosts", (had or {}).get("hosts"))}
            return _json(h, 200 if had else 201, view(name))
        return _json(h, 404, {"error": "no such path", "code": "not_found"})

    def _preview(self, h: BaseHTTPRequestHandler, data: Dict[str, Any], rest: str, b: Dict[str, Any]) -> None:
        """Preview links (decision 0062): a paused sandbox keeps its links."""
        if data["state"] not in ("starting", "running", "pausing", "paused"):
            return _json(h, 410, {"error": "the sandbox has ended", "code": "gone"})
        if data["state"] == "starting":
            return _json(h, 409, {"error": "the sandbox is still starting", "code": "not_ready"})
        previews = data.setdefault("previews", [])
        if h.command == "GET":
            return _json(h, 200, {"previews": previews})
        if h.command == "DELETE":
            for i, x in enumerate(previews):
                if rest == f"/previews/{x['port']}":
                    del previews[i]
                    return _empty(h, 204)
            return _json(h, 404, {"error": "this sandbox shares no such port", "code": "not_found"})
        port = b.get("port")
        if not isinstance(port, int) or not 1 <= port <= 65535:
            return _json(h, 400, {"error": "a port is a number from 1 to 65535", "code": "invalid_request"})
        x = next((y for y in previews if y["port"] == port), None)
        if x is None:
            if len(previews) >= 10:
                return _json(h, 409, {"error": "a sandbox shares at most 10 ports", "code": "conflict"})
            x = {"port": port, "url": f"https://{port}-sbx{len(self.boxes)}{len(previews)}abc.preview.test/"}
            previews.append(x)
        if b.get("dev"):
            x["dev"] = True
        else:
            x.pop("dev", None)
        if b.get("allow") is not None:
            if b["allow"]:
                x["allow"] = b["allow"]
            else:
                x.pop("allow", None)
        return _json(h, 200, x)

    def _pause(self, h: BaseHTTPRequestHandler, box: Dict[str, Any], pause: bool, b: Dict[str, Any]) -> None:
        d = box["data"]
        self.pauses.append({"pause": pause, "body": b, "state": d["state"]})
        if d["state"] not in ("starting", "running", "pausing", "paused"):
            return _json(h, 410, {"error": "the sandbox has ended", "code": "gone"})
        if pause:
            if d["state"] == "starting":
                return _json(h, 409, {"error": "the sandbox is still starting", "code": "not_ready"})
            if d["state"] == "running":
                d.update(state="pausing", paused_at=_now(), expires_at=_now(7 * 86400))
            return _json(h, 200, d)
        if d["state"] == "pausing":
            d.update(state="paused", paused_mb=d["memory_mb"] + 8)  # saved by the time it is asked again
            return _json(h, 409, {"error": "the sandbox is still being paused", "code": "pausing"}, {"Retry-After": "0"})
        if d["state"] == "paused":
            if "timeout_seconds" in b:
                d["timeout_seconds"] = b["timeout_seconds"]
            for k in ("paused_at", "paused_mb", "expires_at"):
                d.pop(k, None)
            d.update(state="starting", progress={"step": "resume", "percent": 0})
            box["polls"] = 0
        return _json(h, 200, d)

    def _look(self, box: Dict[str, Any]) -> None:
        d = box["data"]
        if d["state"] == "pausing":
            d.update(state="paused", paused_mb=d["memory_mb"] + 8)
            return
        if d["state"] != "starting" or box["polls"] == -2:
            return
        if box["polls"] == -1:
            d.update(state="failed", error="the image could not be made: manifest unknown")
            d.pop("progress", None)
            return
        box["polls"] += 1
        if box["polls"] >= 2:
            d.update(state="running", expires_at=_now(d["timeout_seconds"]))
            d.pop("progress", None)
        else:
            d["progress"] = {"step": "image", "percent": 40, "detail": "making the template"}

    def _exec(self, h: BaseHTTPRequestHandler, box: Dict[str, Any], b: Dict[str, Any], stream: bool) -> None:
        self.execs.append(b)
        cmd: Optional[str] = b.get("command")
        args = b.get("args") or []
        if cmd == "missing":
            return _json(h, 500, {"error": "exec: no such program", "code": "failed"})
        out, err, code = "", "", 0
        if len(args) == 2 and args[1] in box["files"]:
            out = RUNS.get(box["files"][args[1]][0].decode("utf-8").strip(), f"ran {args[1]}\n")
        elif cmd is not None and cmd.startswith("echo "):
            out = cmd[5:] + "\n"
        elif cmd in COMMANDS:
            out, err, code = COMMANDS[cmd]
        elif cmd in ("lose", "cut"):
            out = "partial\n"
        if not stream:
            answer = {"exit_code": code, "stdout": out, "stderr": err, "stdout_truncated": False, "stderr_truncated": False, "timed_out": False, "duration_ms": 12}
            # Spaces first, as the API's keepalive while a long command runs.
            return _bytes(h, 200, b"    " + json.dumps(answer).encode(), "application/json")
        h.send_response(200)
        h.send_header("Content-Type", "application/x-ndjson")
        h.end_headers()
        events: List[Dict[str, Any]] = []
        if out:
            events.append({"type": "stdout", "data": out})
        events.append({"type": "keepalive"})
        if err:
            events.append({"type": "stderr", "data": err})
        if cmd == "lose":
            events.append({"type": "error", "error": "the run's connection was lost"})
        elif cmd != "cut":
            events.append({"type": "exit", "exit_code": code, "timed_out": False, "duration_ms": 12})
        for event in events:
            h.wfile.write((json.dumps(event) + "\n").encode())
            h.wfile.flush()
            time.sleep(0.005)


def _bytes(h: BaseHTTPRequestHandler, status: int, b: bytes, ctype: str = "application/octet-stream", headers: Optional[Dict[str, str]] = None) -> None:
    h.send_response(status)
    h.send_header("Content-Type", ctype)
    h.send_header("Content-Length", str(len(b)))
    for k, v in (headers or {}).items():
        h.send_header(k, v)
    h.end_headers()
    h.wfile.write(b)


def _json(h: BaseHTTPRequestHandler, status: int, v: Any, headers: Optional[Dict[str, str]] = None) -> None:
    _bytes(h, status, json.dumps(v).encode(), "application/json", headers)


def _empty(h: BaseHTTPRequestHandler, status: int) -> None:
    h.send_response(status)
    h.send_header("Content-Length", "0")
    h.end_headers()
