"""Meshly's sandbox API from Python: throw-away Linux microVMs for AI agents
and scripts (contracts/sandbox-api.yaml).

A person makes a sandbox key (sbk_...) on the dashboard's Sandboxes page.
Code starts sandboxes with it, runs commands, moves files in and out, and
ends them. Only Python's standard library is used.
"""

from __future__ import annotations

import http.client
import json
import math
import os
import random
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, Iterable, Iterator, List, Mapping, Optional, Sequence, Tuple, Union

VERSION = "0.1.0"
DEFAULT_URL = "https://meshlycloud.com/sandbox/v1"

# A call that is not a command or a file gives up after this many seconds.
DEFAULT_TIMEOUT = 30.0
# A command or a file has no time limit of its own, but gives up when no byte
# comes for this long. While a command runs quietly the API sends a keepalive
# every 10 seconds.
QUIET_LIMIT = 120.0

Progress = Callable[[Dict[str, Any]], Any]
Output = Callable[[str], Any]


class SandboxError(Exception):
    """A call to the sandbox API that did not succeed.

    code is the API's (invalid_request, unauthorized, not_found, not_ready,
    conflict, gone, too_large, no_credits, rate_limited, no_capacity,
    unavailable, failed, internal), or network and timeout when no answer came.
    """

    def __init__(
        self,
        message: str,
        status: int = 0,
        code: str = "internal",
        field: Optional[str] = None,
        retry_after: Optional[float] = None,
        balance: Optional[float] = None,
        needed: Optional[float] = None,
        add_credits_url: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        #: The HTTP status, or 0 when there was no answer.
        self.status = status
        self.code = code
        #: The field at fault, for invalid_request.
        self.field = field
        #: Seconds to wait before trying again (429 and 503).
        self.retry_after = retry_after
        #: For no_credits: the account's credits now.
        self.balance = balance
        #: For no_credits: the credits the call needed, when the API says. A
        #: sandbox holds credits for its whole time limit, so a shorter
        #: timeout_seconds needs fewer.
        self.needed = needed
        #: For no_credits: the dashboard page where credits are added.
        self.add_credits_url = add_credits_url

    def __str__(self) -> str:
        return f"{self.message} ({self.code}{', ' + self.field if self.field else ''})"


@dataclass
class ExecResult:
    """What a command did."""

    exit_code: int
    stdout: str = ""
    stderr: str = ""
    #: More than 1 MiB of output: the rest was dropped (stream it to get it all).
    stdout_truncated: bool = False
    stderr_truncated: bool = False
    timed_out: bool = False
    duration_ms: int = 0
    #: The run's connection was lost: exit_code is -1.
    error: Optional[str] = None

    @property
    def ok(self) -> bool:
        """It ran to its end and exited 0."""
        return self.exit_code == 0 and not self.timed_out and self.error is None


@dataclass(frozen=True)
class FileEntry:
    """A file or folder in a sandbox."""

    name: str
    path: str
    #: file, dir, link or other.
    type: str
    size: int
    #: Octal, for example "644".
    mode: str
    modified_at: str

    @classmethod
    def _of(cls, d: Mapping[str, Any]) -> "FileEntry":
        return cls(
            name=str(d.get("name", "")),
            path=str(d.get("path", "")),
            type=str(d.get("type", "other")),
            size=int(d.get("size") or 0),
            mode=str(d.get("mode", "")),
            modified_at=str(d.get("modified_at", "")),
        )


@dataclass(frozen=True)
class SandboxTerminal:
    """An address for a terminal into a sandbox (Sandbox.terminal)."""

    #: The wss:// address of its WebSocket, with a ticket that works once.
    url: str
    #: When the ticket stops working: a minute after it was made.
    expires_at: str


@dataclass(frozen=True)
class Preview:
    """A shared port of a sandbox and its link (Sandbox.preview, decision
    0062): anyone with the link can open the website or API that listens on
    that port inside it, while it runs."""

    port: int
    #: The link, such as https://5173-sbx....meshlycloud.com/. Not to be
    #: guessed: share it with whoever should see the site.
    url: str
    #: A dev server: it sees localhost:PORT as the host it was asked for.
    dev: bool = False
    #: Only these addresses or ranges may open it; empty: anyone with the link.
    allow: Tuple[str, ...] = ()

    @staticmethod
    def _of(d: Dict[str, Any]) -> "Preview":
        return Preview(
            port=int(d.get("port") or 0),
            url=str(d.get("url", "")),
            dev=bool(d.get("dev")),
            allow=tuple(str(a) for a in d.get("allow") or ()),
        )


@dataclass(frozen=True)
class Secret:
    """One of your API keys (decision 0063), without its value: that is
    never shown again."""

    name: str
    #: The websites it is for: "api.openai.com", or "*.example.com".
    hosts: Tuple[str, ...] = ()
    created_at: str = ""
    updated_at: str = ""

    @staticmethod
    def _of(d: Dict[str, Any]) -> "Secret":
        return Secret(
            name=str(d.get("name", "")),
            hosts=tuple(str(h) for h in d.get("hosts") or ()),
            created_at=str(d.get("created_at", "")),
            updated_at=str(d.get("updated_at", "")),
        )


@dataclass(frozen=True)
class Volume:
    """One of your volumes (decision 0066): a disk that outlives sandboxes.
    A sandbox made with volumes={"/data": name} has it at /data, and what it
    writes there is kept for the next sandbox made with it."""

    name: str
    size_gb: int = 0
    #: "new": no sandbox has had it yet, so it holds nothing; "ready": it
    #: holds what sandboxes wrote to it; "in_use": the sandbox in sandbox has
    #: it now (a volume is in one sandbox at a time).
    state: str = ""
    sandbox: Optional[str] = None
    #: Why no sandbox can have it now (its machine is offline, say).
    unavailable: Optional[str] = None
    created_at: str = ""
    last_used_at: Optional[str] = None
    #: When its newest copy off its machine was made (decision 0067): if
    #: that machine dies, the volume moves to another as it was then.
    copied_at: Optional[str] = None

    @staticmethod
    def _of(d: Mapping[str, Any]) -> "Volume":
        return Volume(
            name=str(d.get("name", "")),
            size_gb=int(d.get("size_gb") or 0),
            state=str(d.get("state", "")),
            sandbox=d.get("sandbox") or None,
            unavailable=d.get("unavailable") or None,
            created_at=str(d.get("created_at", "")),
            last_used_at=d.get("last_used_at") or None,
            copied_at=d.get("copied_at") or None,
        )


@dataclass(frozen=True)
class TemplateVersion:
    """One build of one of your templates (decision 0065)."""

    version: int
    #: building, then ready or failed.
    state: str
    #: Why it failed.
    error: Optional[str] = None
    #: While it builds: its step (queued, image, boot, setup, snapshot) and how far.
    step: Optional[str] = None
    percent: Optional[int] = None
    created_at: str = ""
    built_at: Optional[str] = None

    @staticmethod
    def _of(d: Mapping[str, Any]) -> "TemplateVersion":
        progress = d.get("progress") or {}
        return TemplateVersion(
            version=int(d.get("version") or 0),
            state=str(d.get("state", "")),
            error=d.get("error") or None,
            step=progress.get("step"),
            percent=int(progress["percent"]) if progress.get("percent") is not None else None,
            created_at=str(d.get("created_at", "")),
            built_at=d.get("built_at") or None,
        )


@dataclass(frozen=True)
class Template:
    """A template, with the size its sandboxes get unless they ask for
    another: a built-in one (kind "built-in"), or one of yours made from a
    Dockerfile (kind "yours", decision 0065), which has a state and versions."""

    name: str
    description: str
    image: str
    memory_mb: int
    cpus: int
    packages: Tuple[str, ...] = ()
    #: The least memory it runs with (browser: 1024).
    min_memory_mb: Optional[int] = None
    kind: str = "built-in"
    #: Yours: ready when a version is (version), else its newest version's state.
    state: str = "ready"
    #: Yours: the version sandboxes get, the newest that built (0: none yet).
    version: int = 0
    #: Yours: the newest version, which may be building or have failed while an older one is in use.
    latest: Optional[TemplateVersion] = None
    #: Yours, from template() only: what its newest version was made from,
    #: its build's output and all its versions.
    dockerfile: Optional[str] = None
    files: Optional[Dict[str, str]] = field(default=None, hash=False, compare=False)
    start: Optional[str] = None
    ready: Optional[str] = None
    log: Optional[str] = None
    versions: Tuple[TemplateVersion, ...] = ()
    created_at: str = ""
    updated_at: str = ""

    @classmethod
    def _of(cls, d: Mapping[str, Any]) -> "Template":
        return cls(
            name=str(d.get("name", "")),
            description=str(d.get("description", "")),
            image=str(d.get("image", "")),
            memory_mb=int(d.get("memory_mb") or 0),
            cpus=int(d.get("cpus") or 0),
            packages=tuple(str(p) for p in d.get("packages") or ()),
            min_memory_mb=int(d["min_memory_mb"]) if d.get("min_memory_mb") is not None else None,
            kind=str(d.get("kind") or "built-in"),
            state=str(d.get("state") or "ready"),
            version=int(d.get("version") or 0),
            latest=TemplateVersion._of(d["latest"]) if d.get("latest") else None,
            dockerfile=d.get("dockerfile"),
            files=dict(d["files"]) if d.get("files") is not None else None,
            start=d.get("start") or None,
            ready=d.get("ready") or None,
            log=d.get("log"),
            versions=tuple(TemplateVersion._of(v) for v in d.get("versions") or ()),
            created_at=str(d.get("created_at", "")),
            updated_at=str(d.get("updated_at", "")),
        )


class TemplateBuildError(SandboxError):
    """A template's build that failed (code "failed"): template is the
    template as it then is (the version before, if any, stays in use) and
    log the end of the build's output."""

    def __init__(self, template: Template) -> None:
        latest = template.latest
        why = (latest.error if latest else None) or "no reason given"
        super().__init__(f"The template {template.name}'s version {latest.version if latest else 0} failed to build: {why}", 0, "failed")
        self.template = template
        self.log = template.log or ""


def _q(s: str) -> str:
    return urllib.parse.quote(s, safe="")


def _timed_out(e: BaseException) -> bool:
    reason = getattr(e, "reason", e)
    return isinstance(reason, (TimeoutError, socket.timeout)) or isinstance(e, (TimeoutError, socket.timeout))


def _number(v: Any) -> Optional[float]:
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    return v


def _error_of(status: int, headers: Any, body: bytes) -> SandboxError:
    message = f"The sandbox API answered {status}"
    code = {503: "no_capacity", 404: "not_found", 401: "unauthorized"}.get(status, "internal")
    field = add_credits_url = None
    balance = needed = None
    try:
        b = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        b = None  # Not JSON: keep the status's code.
    if isinstance(b, dict):
        if isinstance(b.get("error"), str) and b["error"]:
            message = b["error"]
        if isinstance(b.get("code"), str) and b["code"]:
            code = b["code"]
        if isinstance(b.get("field"), str):
            field = b["field"]
        balance = _number(b.get("balance"))
        needed = _number(b.get("needed"))
        if isinstance(b.get("add_credits_url"), str) and b["add_credits_url"]:
            add_credits_url = b["add_credits_url"]
    retry_after = None
    try:
        v = float(headers.get("Retry-After")) if headers is not None and headers.get("Retry-After") is not None else math.nan
        if math.isfinite(v) and v >= 0:
            retry_after = v
    except (TypeError, ValueError):
        pass
    return SandboxError(message, status, code, field, retry_after, balance, needed, add_credits_url)


def _read(res: Any) -> bytes:
    """A success's whole body."""
    try:
        with res:
            return res.read()
    except (http.client.HTTPException, OSError) as e:
        raise SandboxError(f"The sandbox API's answer was cut off: {e}", 0, "timeout" if _timed_out(e) else "network") from None


def _read_json(res: Any) -> Any:
    # Spaces may come first: the API's keepalive while a long command runs.
    return json.loads(_read(res).decode("utf-8"))


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    """The API never redirects. Following one would carry the sandbox key to
    another address, so a redirect is an error instead."""

    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        return None


class Sandboxes:
    """The sandbox API, for your server or your agent's.

    Every call carries your sandbox key: keep it out of browsers and out of the
    sandboxes themselves. base_url and key default to MESHLY_SANDBOX_URL (else
    https://meshlycloud.com/sandbox/v1) and MESHLY_SANDBOX_KEY.

    retries is how many times a call is tried again after 429, 503 or a lost
    connection, where that is safe; max_retry_delay the longest wait between
    tries, in seconds; timeout the time limit of a call that is not a command
    or a file, in seconds.
    """

    def __init__(
        self,
        base_url: Optional[str] = None,
        key: Optional[str] = None,
        *,
        retries: int = 2,
        max_retry_delay: float = 5.0,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> None:
        base = (base_url or os.environ.get("MESHLY_SANDBOX_URL", "")).strip() or DEFAULT_URL
        if not base.startswith(("https://", "http://")):
            raise ValueError(f"the sandbox API's address starts with https://, not {base!r}")
        key = (key or os.environ.get("MESHLY_SANDBOX_KEY", "")).strip()
        if not key:
            raise ValueError(
                "Sandboxes needs a sandbox key: pass key=, or set MESHLY_SANDBOX_KEY "
                "to a key (sbk_...) from the dashboard's Sandboxes page"
            )
        self.base_url = base.rstrip("/")
        self._key = key
        self._retries = max(0, retries)
        self._max_delay = max(0.0, max_retry_delay)
        self._timeout = max(0.001, timeout)
        self._opener = urllib.request.build_opener(_NoRedirects)

    def __repr__(self) -> str:
        return f"Sandboxes({self.base_url!r})"

    def create(
        self,
        template: Optional[str] = None,
        *,
        image: Optional[str] = None,
        packages: Optional[Sequence[str]] = None,
        build: Optional[str] = None,
        memory_mb: Optional[int] = None,
        cpus: Optional[int] = None,
        timeout_seconds: Optional[int] = None,
        on_timeout: Optional[str] = None,
        metadata: Optional[Mapping[str, str]] = None,
        internet: Union[bool, Iterable[str], Mapping[str, Iterable[str]], None] = None,
        secrets: Optional[Iterable[str]] = None,
        fixed_address: bool = False,
        volumes: Optional[Mapping[str, str]] = None,
        on_machine_loss: Optional[str] = None,
        wait: bool = True,
        wait_timeout: float = 1200.0,
        on_progress: Optional[Progress] = None,
        idempotency_key: Optional[str] = None,
    ) -> "Sandbox":
        """Starts a sandbox and, unless wait is False, waits until it runs.

        template is base (the default), python, node or browser; for a custom
        one leave it out and give image (any image with a tag or digest), with
        packages and a build script run once when it is made. memory_mb is
        512, 1024, 2048 or 4096 and cpus 1 or 2 (the template's by default).
        timeout_seconds is how long it lives once running, 10 to 86400 (300).
        on_timeout is what its time running out does: "end" (the default), or
        "pause", so resume() carries on later (decision 0061).
        internet names the websites it may reach: "pypi.org", "*.github.com"
        (its subdomains) or "*" for all; False (or []) for none. Left out, it
        reaches every website (decision 0081). Its internet always leaves
        from Meshly's gateway, never the machine it runs on; where no gateway
        runs, one made without saying has none. secrets names your
        API keys (set_secret) its programs may use (decision 0063): each
        one's variable holds a placeholder, never the key, and its machine
        puts the key in its HTTPS calls to the key's websites, which it may
        reach even when they aren't in internet. fixed_address=True makes sure
        it has the internet from its gateway's fixed address (outgoing_address,
        decision 0064), as every sandbox's is now, failing where none runs.
        volumes gives it your volumes (create_volume) by where it has them,
        {"/data": "my-project"}, at most 2: what it writes there is kept for
        the next sandbox made with them (decision 0066). A volume is in one
        sandbox at a time; if its machine dies, it moves to another as its
        newest copy left it, about a minute old (decision 0067).
        on_machine_loss is what losing its machine does to it: "fail" (the
        default), or "restart": it starts again on another machine, from its
        template, with its volumes as their newest copies left them; what it
        had in memory and outside its volumes is lost (decision 0067).

        It raises SandboxError when it fails to start. When waiting stops
        early (it doesn't start within wait_timeout seconds, or the wait is
        interrupted), the sandbox is ended, so nothing runs with nobody
        holding it.
        """
        body: Dict[str, Any] = {}
        if template is not None:
            body["template"] = template
        if image is not None:
            body["image"] = image
        if packages is not None:
            body["packages"] = list(packages)
        if build is not None:
            body["build"] = build
        if memory_mb is not None:
            body["memory_mb"] = memory_mb
        if cpus is not None:
            body["cpus"] = cpus
        if timeout_seconds is not None:
            body["timeout_seconds"] = timeout_seconds
        if on_timeout is not None:
            body["on_timeout"] = on_timeout
        if metadata is not None:
            body["metadata"] = dict(metadata)
        if isinstance(internet, bool):
            body["internet"] = internet
        elif internet is not None:
            allow = internet.get("allow", ()) if isinstance(internet, Mapping) else internet
            body["internet"] = {"allow": [str(a) for a in allow]}
        if secrets is not None:
            body["secrets"] = [str(s) for s in secrets]
        if fixed_address:
            body["fixed_address"] = True
        if volumes is not None:
            body["volumes"] = [{"name": str(name), "path": str(path)} for path, name in volumes.items()]
        if on_machine_loss is not None:
            body["on_machine_loss"] = on_machine_loss
        res = self._call(
            "POST",
            "/sandboxes",
            body=body,
            headers={"Idempotency-Key": idempotency_key or str(uuid.uuid4())},
            retry="always",
        )
        sandbox = Sandbox(self, _read_json(res))
        if not wait:
            return sandbox
        try:
            sandbox.wait_until_running(timeout=wait_timeout, on_progress=on_progress)
        except BaseException:
            # Timed out, interrupted or cut off while it starts. One that failed
            # or ended has nothing to end.
            if sandbox.state == "starting":
                try:
                    sandbox.kill()
                except Exception:
                    pass
            raise
        return sandbox

    def get(self, sandbox_id: str) -> "Sandbox":
        """A sandbox you made before, by its id."""
        return Sandbox(self, self._data(sandbox_id))

    def list(self, *, include_ended: bool = False) -> List["Sandbox"]:
        """Your sandboxes that run, start or are paused; with include_ended, also those that ended in the last 24 hours."""
        res = self._call("GET", "/sandboxes" + ("?all=1" if include_ended else ""), retry="always")
        return [Sandbox(self, d) for d in _read_json(res).get("sandboxes", [])]

    def templates(self) -> List[Template]:
        """The built-in templates, then yours (kind "yours")."""
        res = self._call("GET", "/templates", retry="always")
        return [Template._of(t) for t in _read_json(res).get("templates", [])]

    def build_template(
        self,
        name: str,
        dockerfile: str,
        *,
        files: Optional[Mapping[str, str]] = None,
        description: Optional[str] = None,
        memory_mb: Optional[int] = None,
        cpus: Optional[int] = None,
        start: Optional[str] = None,
        ready: Optional[str] = None,
        wait: bool = True,
        timeout: float = 2700.0,
        interval: float = 2.0,
        on_progress: Optional[Callable[[Template], Any]] = None,
    ) -> Template:
        """Makes a new version of one of your templates from a Dockerfile
        (decision 0065) and, unless wait is False, waits until it is built.
        Sandboxes then start from it with create(name), or create("name:3")
        for one version. files are text files beside the Dockerfile, by path,
        for its COPY and ADD lines. start is a program started (in /work)
        before its snapshot, so its sandboxes start with it running; ready a
        command tried each second until it succeeds, before the snapshot.
        Raises TemplateBuildError when the build fails, with the end of its
        output; the version before, if any, stays in use."""
        body: Dict[str, Any] = {"dockerfile": dockerfile}
        if files is not None:
            body["files"] = dict(files)
        for key, value in (("description", description), ("memory_mb", memory_mb), ("cpus", cpus), ("start", start), ("ready", ready)):
            if value is not None:
                body[key] = value
        # Never tried again: each call makes a new version.
        t = Template._of(_read_json(self._call("PUT", f"/templates/{_q(name)}", body=body, retry="never")))
        if not wait:
            return t
        version = t.latest.version if t.latest else 0
        deadline = time.monotonic() + timeout
        while True:
            latest = t.latest
            if latest is None or latest.version != version:
                raise SandboxError(f"The template {name} has a newer version than {version}: it was built again or deleted", 0, "conflict")
            if latest.state == "ready":
                return t
            if latest.state == "failed":
                raise TemplateBuildError(t if t.log is not None else self.template(name))
            if on_progress is not None:
                on_progress(t)
            if time.monotonic() + interval > deadline:
                raise SandboxError(f"The template {name}'s version {version} did not finish building in time", 0, "timeout")
            time.sleep(interval)
            t = self.template(name)

    def template(self, name: str) -> Template:
        """One of your templates, with its Dockerfile, its newest build's output and its versions."""
        return Template._of(_read_json(self._call("GET", f"/templates/{_q(name)}", retry="always")))

    def delete_template(self, name: str) -> None:
        """Deletes one of your templates, all its versions; sandboxes from it
        keep running. Deleting one you don't keep is fine."""
        try:
            _read(self._call("DELETE", f"/templates/{_q(name)}", retry="always"))
        except SandboxError as e:
            if e.code != "not_found":
                raise

    def set_secret(self, name: str, value: Optional[str] = None, *, hosts: Optional[Iterable[str]] = None) -> Secret:
        """Keeps an API key for sandboxes (decision 0063), or changes one: a
        new key needs its value and its hosts (the websites it is for, such
        as ["api.openai.com"]); a key you keep takes either or both. Running
        sandboxes with it use a new value within seconds. Set keys from your
        own code, never from a prompt."""
        body: Dict[str, Any] = {}
        if value is not None:
            body["value"] = value
        if hosts is not None:
            body["hosts"] = [str(h) for h in hosts]
        return Secret._of(_read_json(self._call("PUT", f"/secrets/{_q(name)}", body=body, retry="always")))

    def secrets(self) -> List[Secret]:
        """Your API keys' names and websites, by name."""
        return [Secret._of(s) for s in _read_json(self._call("GET", "/secrets", retry="always")).get("secrets") or ()]

    def delete_secret(self, name: str) -> None:
        """Deletes an API key: sandboxes with it no longer get it added.
        Deleting one you don't keep is fine."""
        try:
            _read(self._call("DELETE", f"/secrets/{_q(name)}", retry="always"))
        except SandboxError as e:
            if e.code != "not_found":
                raise

    def create_volume(self, name: str, *, size_gb: Optional[int] = None) -> Volume:
        """Makes a volume (decision 0066): an empty disk of size_gb (1 to 20,
        5 by default) that outlives sandboxes. Raises SandboxError with code
        conflict if you keep one by that name."""
        body: Dict[str, Any] = {"name": name}
        if size_gb is not None:
            body["size_gb"] = size_gb
        return Volume._of(_read_json(self._call("POST", "/volumes", body=body, retry="never")))

    def volumes(self) -> List[Volume]:
        """Your volumes, by name."""
        return [Volume._of(v) for v in _read_json(self._call("GET", "/volumes", retry="always")).get("volumes") or ()]

    def volume(self, name: str) -> Volume:
        """One of your volumes."""
        return Volume._of(_read_json(self._call("GET", f"/volumes/{_q(name)}", retry="always")))

    def delete_volume(self, name: str) -> None:
        """Deletes a volume and what it holds, for good. Raises SandboxError
        with code conflict while a sandbox has it. Deleting one you don't keep
        is fine."""
        try:
            _read(self._call("DELETE", f"/volumes/{_q(name)}", retry="always"))
        except SandboxError as e:
            if e.code != "not_found":
                raise

    def _data(self, sandbox_id: str) -> Dict[str, Any]:
        return _read_json(self._call("GET", f"/sandboxes/{_q(sandbox_id)}", retry="always"))

    def _call(
        self,
        method: str,
        path: str,
        *,
        body: Any = None,
        raw: Optional[bytes] = None,
        headers: Optional[Mapping[str, str]] = None,
        retry: str = "always",
        long: bool = False,
    ) -> Any:
        """One call, tried again where that is safe: retry "always" after 429,
        503 or a lost connection, "busy" after 429 or 503 only, "never" not at
        all. Answers the response of a success, whose body the caller reads."""
        attempt = 0
        while True:
            h = {"Authorization": f"Bearer {self._key}", "User-Agent": f"meshly-python/{VERSION}"}
            data = None
            if body is not None:
                data = json.dumps(body).encode("utf-8")
                h["Content-Type"] = "application/json"
            elif raw is not None:
                data = raw
                h["Content-Type"] = "application/octet-stream"
            if headers:
                h.update(headers)
            req = urllib.request.Request(self.base_url + path, data=data, method=method, headers=h)
            try:
                return self._opener.open(req, timeout=QUIET_LIMIT if long else self._timeout)
            except urllib.error.HTTPError as e:
                try:
                    answer = e.read()
                except Exception:
                    answer = b""
                finally:
                    e.close()
                error = _error_of(e.code, e.headers, answer)
                if e.code in (429, 503) and retry != "never" and attempt < self._retries:
                    wait = self._backoff(attempt) if error.retry_after is None else error.retry_after
                    time.sleep(min(self._max_delay, wait))
                    attempt += 1
                    continue
                raise error from None
            except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
                if retry == "always" and attempt < self._retries:
                    time.sleep(self._backoff(attempt))
                    attempt += 1
                    continue
                why = getattr(e, "reason", e)
                code = "timeout" if _timed_out(e) else "network"
                raise SandboxError(f"The sandbox API could not be reached: {why}", 0, code) from None

    def _backoff(self, attempt: int) -> float:
        base = min(self._max_delay, 0.25 * 2**attempt)
        return base / 2 + random.random() * (base / 2)


_RUNNERS = {"python": ("py", "python3"), "node": ("mjs", "node"), "bash": ("sh", "bash")}


class Sandbox:
    """One sandbox: run commands in it, move files, end it.

    It is a context manager: `with api.create("python") as sb:` ends it when
    the block does, also when the block raises.
    """

    def __init__(self, api: Sandboxes, data: Dict[str, Any]) -> None:
        self._api = api
        self.id: str = str(data["id"])
        #: How it was when last seen: refresh() looks again.
        self.data: Dict[str, Any] = data
        self.files = SandboxFiles(api, self.id)

    @classmethod
    def create(cls, template: Optional[str] = None, **options: Any) -> "Sandbox":
        """Starts one, as Sandboxes().create does, with the key in MESHLY_SANDBOX_KEY."""
        return Sandboxes().create(template, **options)

    @classmethod
    def connect(cls, sandbox_id: str) -> "Sandbox":
        """One you made before, by its id, with the key in MESHLY_SANDBOX_KEY."""
        return Sandboxes().get(sandbox_id)

    @property
    def state(self) -> str:
        """starting, running, pausing, paused, ended or failed."""
        return str(self.data.get("state", ""))

    @property
    def template(self) -> str:
        """The built-in template's name, one of yours as "name:version", or "custom"."""
        return str(self.data.get("template", ""))

    @property
    def memory_mb(self) -> int:
        return int(self.data.get("memory_mb") or 0)

    @property
    def cpus(self) -> int:
        return int(self.data.get("cpus") or 0)

    @property
    def timeout_seconds(self) -> int:
        return int(self.data.get("timeout_seconds") or 0)

    @property
    def on_timeout(self) -> str:
        """What its time running out does: end, or pause."""
        return str(self.data.get("on_timeout") or "end")

    @property
    def on_machine_loss(self) -> str:
        """What losing its machine does to it: fail, or restart (start again
        on another machine; decision 0067)."""
        return str(self.data.get("on_machine_loss") or "fail")

    @property
    def restarts(self) -> int:
        """How often it started again on another machine."""
        return int(self.data.get("restarts") or 0)

    @property
    def expires_at(self) -> Optional[str]:
        """A running sandbox: when its time runs out unless it is changed; a
        paused one: when it ends unless it is resumed (RFC 3339)."""
        return self.data.get("expires_at")

    @property
    def paused_mb(self) -> int:
        """A paused sandbox: the memory it saved, in MB, billed as a snapshot."""
        return int(self.data.get("paused_mb") or 0)

    @property
    def internet(self) -> List[str]:
        """The websites it may reach; empty when it has no internet."""
        return list((self.data.get("internet") or {}).get("allow") or [])

    @property
    def previews(self) -> List[Preview]:
        """Its shared ports' links, as it was last seen (list_previews() asks again)."""
        return [Preview._of(p) for p in self.data.get("previews") or ()]

    @property
    def secrets(self) -> List[str]:
        """The names of the API keys it was made with (decision 0063)."""
        return [str(s) for s in self.data.get("secrets") or ()]

    @property
    def volumes(self) -> Dict[str, str]:
        """Your volumes it has, by where it has them: {"/data": "my-project"}
        (decision 0066)."""
        return {str(v.get("path", "")): str(v.get("name", "")) for v in self.data.get("volumes") or ()}

    @property
    def outgoing_address(self) -> Optional[str]:
        """With a fixed outgoing address: the address websites see its
        connections come from, its gateway's (decision 0064); None otherwise."""
        return self.data.get("outgoing_address") or None

    @property
    def metadata(self) -> Dict[str, str]:
        return dict(self.data.get("metadata") or {})

    def __repr__(self) -> str:
        return f"<Sandbox {self.id} {self.template or 'custom'} {self.state}>"

    def __enter__(self) -> "Sandbox":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        # A sandbox paused in the block is kept on purpose: resume() it later.
        if self.state in ("ended", "failed", "pausing", "paused"):
            return
        try:
            self.kill()
        except SandboxError:
            if exc_type is None:
                raise

    def refresh(self) -> Dict[str, Any]:
        """Looks at it again."""
        self.data = self._api._data(self.id)
        return self.data

    def wait_until_running(
        self, timeout: float = 1200.0, *, interval: float = 1.0, on_progress: Optional[Progress] = None
    ) -> Dict[str, Any]:
        """Polls until it runs, calling on_progress with each state it reports
        while it starts. Raises SandboxError when it fails or ends first, or
        doesn't run within timeout seconds."""
        deadline = time.monotonic() + timeout
        delay = 0.2
        while True:
            if self.state == "running":
                return self.data
            if self.state in ("pausing", "paused"):
                raise SandboxError(f"The sandbox {self.id} is paused: resume() it first", 0, "paused")
            if self.state != "starting":
                why = f": {self.data['error']}" if self.data.get("error") else ""
                raise SandboxError(f"The sandbox {self.id} {'failed' if self.state == 'failed' else 'ended'}{why}", 0, "gone")
            if on_progress is not None:
                on_progress(self.data)
            if time.monotonic() + delay > deadline:
                raise SandboxError(f"The sandbox {self.id} did not start in time", 0, "timeout")
            time.sleep(delay)
            delay = min(interval, delay * 2)
            self.refresh()

    def exec(
        self,
        command: Union[str, Sequence[str]],
        *,
        cwd: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        stdin: Optional[str] = None,
        timeout_seconds: Optional[int] = None,
        user: Optional[str] = None,
        on_stdout: Optional[Output] = None,
        on_stderr: Optional[Output] = None,
    ) -> ExecResult:
        """Runs a command: a string with bash -c, a list as a program and its
        arguments. cwd is /work by default; timeout_seconds 60, at most the
        sandbox's time left; user root unless given.

        Answers its output and exit code. With on_stdout or on_stderr the
        output comes to them as it is written instead, and the result's stdout
        and stderr stay empty. It is not tried again after a lost connection,
        since it may already have run.
        """
        if isinstance(command, str):
            body: Dict[str, Any] = {"command": command}
        elif isinstance(command, (bytes, bytearray)):
            raise TypeError("command is a string or a list of strings, not bytes")
        else:
            body = {"args": [str(a) for a in command]}
        if cwd is not None:
            body["cwd"] = cwd
        if env is not None:
            body["env"] = dict(env)
        if stdin is not None:
            body["stdin"] = stdin
        if timeout_seconds is not None:
            body["timeout_seconds"] = timeout_seconds
        if user is not None:
            body["user"] = user
        stream = on_stdout is not None or on_stderr is not None
        res = self._api._call(
            "POST",
            f"/sandboxes/{_q(self.id)}/exec" + ("?stream=1" if stream else ""),
            body=body,
            retry="busy",
            long=True,
        )
        if not stream:
            r = _read_json(res)
            return ExecResult(
                exit_code=int(r.get("exit_code", -1)),
                stdout=str(r.get("stdout") or ""),
                stderr=str(r.get("stderr") or ""),
                stdout_truncated=bool(r.get("stdout_truncated")),
                stderr_truncated=bool(r.get("stderr_truncated")),
                timed_out=bool(r.get("timed_out")),
                duration_ms=int(r.get("duration_ms") or 0),
                error=str(r["error"]) if r.get("error") else None,
            )
        result = ExecResult(exit_code=-1)
        ended = False
        try:
            with res:
                for event in _ndjson(res):
                    kind = event.get("type")
                    if kind == "stdout" and on_stdout is not None:
                        on_stdout(str(event.get("data") or ""))
                    elif kind == "stderr" and on_stderr is not None:
                        on_stderr(str(event.get("data") or ""))
                    elif kind == "exit":
                        result.exit_code = int(event.get("exit_code", -1))
                        result.timed_out = bool(event.get("timed_out"))
                        result.duration_ms = int(event.get("duration_ms") or 0)
                        ended = True
                    elif kind == "error":
                        result.error = str(event.get("error") or "the run's connection was lost")
                        ended = True
        except (http.client.HTTPException, OSError) as e:
            if not ended:
                result.error = f"the stream was cut off: {e}"
                ended = True
        if not ended:
            result.error = "the stream ended before the command did"
        return result

    def run_code(
        self,
        code: str,
        language: str = "python",
        *,
        cwd: str = "/work",
        env: Optional[Mapping[str, str]] = None,
        timeout_seconds: Optional[int] = None,
        on_stdout: Optional[Output] = None,
        on_stderr: Optional[Output] = None,
    ) -> ExecResult:
        """Saves code as a script in the sandbox (under /tmp/sdk-runs, out of
        /work) and runs it with python3, node or bash. Easier than exec for
        more than one line: nothing needs quoting. The python template has
        python, the node template node, and every template bash."""
        try:
            ext, program = _RUNNERS[language]
        except KeyError:
            raise ValueError(f"language is python, node or bash, not {language!r}") from None
        path = f"/tmp/sdk-runs/run-{uuid.uuid4().hex[:12]}.{ext}"
        self.files.write(path, code)
        return self.exec(
            [program, path], cwd=cwd, env=env, timeout_seconds=timeout_seconds, on_stdout=on_stdout, on_stderr=on_stderr
        )

    def set_timeout(self, timeout_seconds: int) -> Dict[str, Any]:
        """Changes how long it lives: timeout_seconds from now (10 to 86400). On a
        community machine more time holds more credits."""
        res = self._api._call(
            "POST", f"/sandboxes/{_q(self.id)}/timeout", body={"timeout_seconds": timeout_seconds}, retry="always"
        )
        self.data = _read_json(res)
        return self.data

    def set_internet(self, allow: Iterable[str]) -> Dict[str, Any]:
        """Changes the websites it may reach, at once: names as create's
        internet, "*" for every website, or an empty list to cut it off. Giving
        one the internet fails with not_supported where no Meshly gateway runs,
        and with conflict when its machine can't give it."""
        res = self._api._call(
            "POST", f"/sandboxes/{_q(self.id)}/internet", body={"allow": [str(a) for a in allow]}, retry="always"
        )
        self.data = _read_json(res)
        return self.data

    def terminal(self, *, cols: Optional[int] = None, rows: Optional[int] = None) -> SandboxTerminal:
        """A single-use address for a terminal into it while it runs: a root
        login shell, so a person can watch what your code does there, or help.
        Open it as a WebSocket within a minute. It needs no key, so a browser
        can open it: hand it only to someone who may type in the sandbox.
        Every message is binary, one type byte and then the payload: 0 data
        (typed, or printed), 1 a resize as JSON {"cols", "rows"}, 3 the
        shell's end as JSON {"code", "reason"}. Ending the terminal ends the
        shell, not the sandbox (decision 0053)."""
        body: Dict[str, Any] = {}
        if cols is not None:
            body["cols"] = int(cols)
        if rows is not None:
            body["rows"] = int(rows)
        r = _read_json(self._api._call("POST", f"/sandboxes/{_q(self.id)}/terminals", body=body, retry="always"))
        return SandboxTerminal(url=str(r.get("url", "")), expires_at=str(r.get("expires_at", "")))

    def preview(self, port: int, *, dev: bool = False, allow: Optional[Iterable[str]] = None) -> Preview:
        """Shares a port: a link that opens the website or API listening on it
        inside the sandbox, from any browser (decision 0062). Start the
        program first, listening on 0.0.0.0 or localhost. The link works while
        the sandbox runs (paused, its visitors see a page that says so), and
        goes when the sandbox ends or close_preview() is called. Sharing a
        shared port again keeps its link and changes its options. At most 10
        per sandbox.

        dev: a dev server (Vite, webpack) that answers only localhost sees
        localhost:PORT as the host it was asked for. allow: only these
        addresses or ranges may open it; [] for anyone; None leaves it as it
        was. Raises SandboxError with not_supported where the platform or the
        sandbox's machine can't carry previews."""
        body: Dict[str, Any] = {"port": int(port), "dev": bool(dev)}
        if allow is not None:
            body["allow"] = [str(a) for a in allow]
        r = _read_json(self._api._call("POST", f"/sandboxes/{_q(self.id)}/previews", body=body, retry="always"))
        return Preview._of(r)

    def list_previews(self) -> List[Preview]:
        """Its shared ports and their links."""
        r = _read_json(self._api._call("GET", f"/sandboxes/{_q(self.id)}/previews", retry="always"))
        return [Preview._of(p) for p in r.get("previews") or ()]

    def close_preview(self, port: int) -> None:
        """Stops sharing a port: its link stops working at once. Closing a port
        that isn't shared is fine."""
        try:
            _read(self._api._call("DELETE", f"/sandboxes/{_q(self.id)}/previews/{int(port)}", retry="always"))
        except SandboxError as e:
            if e.code != "not_found":
                raise

    def pause(self, *, wait: bool = True, timeout: float = 180.0) -> Dict[str, Any]:
        """Pauses it (decision 0061): its machine saves its memory and its disk
        and switches it off, and resume() carries on where it was, with the
        programs it ran. Its CPUs and memory cost nothing while it is paused;
        the memory it saved is billed as a snapshot, and it is kept 7 days.
        Waits until it is saved, unless wait is False. Pausing a paused
        sandbox is fine."""
        self.data = _read_json(self._api._call("POST", f"/sandboxes/{_q(self.id)}/pause", retry="always"))
        if not wait:
            return self.data
        deadline = time.monotonic() + timeout
        delay = 0.25
        while self.state == "pausing":
            if time.monotonic() + delay > deadline:
                raise SandboxError(f"The sandbox {self.id} was not saved in time", 0, "timeout")
            time.sleep(delay)
            delay = min(2.0, delay * 2)
            self.refresh()
        if self.state != "paused":
            why = f": {self.data['error']}" if self.data.get("error") else ""
            what = "failed while pausing" if self.state == "failed" else "ended"
            raise SandboxError(f"The sandbox {self.id} {what}{why}", 0, "gone")
        return self.data

    def resume(self, *, timeout_seconds: Optional[int] = None, wait: bool = True, wait_timeout: float = 180.0) -> Dict[str, Any]:
        """Resumes a paused sandbox on the machine that keeps it, with
        timeout_seconds of time (default what it had), and waits until it runs
        unless wait is False. While its machine still saves it, this waits;
        when that machine is offline or full, it raises SandboxError with
        unavailable or no_capacity: try again later. Resuming a running
        sandbox is fine."""
        body: Dict[str, Any] = {} if timeout_seconds is None else {"timeout_seconds": timeout_seconds}
        deadline = time.monotonic() + wait_timeout
        while True:
            try:
                self.data = _read_json(self._api._call("POST", f"/sandboxes/{_q(self.id)}/resume", body=body, retry="always"))
                break
            except SandboxError as e:
                # Still being saved: it can resume once its machine says so.
                if e.code != "pausing" or time.monotonic() > deadline:
                    raise
                time.sleep(e.retry_after if e.retry_after is not None else 2.0)
        if not wait:
            return self.data
        return self.wait_until_running(timeout=max(1.0, deadline - time.monotonic()))

    def kill(self) -> None:
        """Ends it at once; its files are gone. Ending an ended sandbox is fine."""
        _read(self._api._call("DELETE", f"/sandboxes/{_q(self.id)}", retry="always"))
        self.data = {**self.data, "state": "ended", "end_reason": self.data.get("end_reason") or "deleted"}


class SandboxFiles:
    """A sandbox's files. A relative path is under /work."""

    def __init__(self, api: Sandboxes, sandbox_id: str) -> None:
        self._api = api
        self._id = sandbox_id

    def write(self, path: str, data: Union[str, bytes, bytearray, memoryview], *, mode: Optional[int] = None) -> None:
        """Writes a file (at most 100 MiB), making its folders. mode is octal,
        for example 0o755. A str is written as UTF-8."""
        payload = data.encode("utf-8") if isinstance(data, str) else bytes(data)
        q = f"?path={_q(path)}"
        if mode is not None:
            q += f"&mode={mode:o}"
        _read(self._api._call("PUT", f"/sandboxes/{_q(self._id)}/files{q}", raw=payload, retry="always", long=True))

    def read(self, path: str) -> bytes:
        return _read(self._api._call("GET", f"/sandboxes/{_q(self._id)}/files?path={_q(path)}", retry="always", long=True))

    def read_text(self, path: str, encoding: str = "utf-8") -> str:
        return self.read(path).decode(encoding)

    def list(self, path: str = "/work") -> List[FileEntry]:
        """What is in a folder (default /work), by name."""
        res = self._api._call("GET", f"/sandboxes/{_q(self._id)}/files/list?path={_q(path)}", retry="always")
        return [FileEntry._of(e) for e in _read_json(res).get("entries", [])]


def _ndjson(res: Any) -> Iterator[Dict[str, Any]]:
    """The events of a streamed response, one JSON object a line."""
    while True:
        line = res.readline()
        if not line:
            return
        line = line.strip()
        if line:
            event = json.loads(line.decode("utf-8"))
            if isinstance(event, dict):
                yield event
