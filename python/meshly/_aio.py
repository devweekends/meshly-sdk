"""The sandbox API for asyncio code.

Each call runs in a worker thread (the event loop's default executor, or the
one given), so nothing else needs installing and the event loop never waits
on the network. Output callbacks and on_progress run on the event loop's
thread, in the order the output came, and all of them have run by the time
the call returns.

Cancelling an await stops waiting, not the call: a command goes on to its
end in the sandbox, and one that had not started yet does not run. A
cancelled create ends the sandbox it makes, so nothing runs (and costs
credits) with nobody holding it.
"""

from __future__ import annotations

import asyncio
import functools
import threading
from concurrent.futures import Executor
from typing import Any, Callable, Dict, Generator, Iterable, List, Mapping, Optional, Sequence, Union

from ._sandboxes import (
    DEFAULT_TIMEOUT,
    ExecResult,
    FileEntry,
    Preview,
    Sandbox,
    SandboxError,
    Sandboxes,
    SandboxFiles,
    SandboxTerminal,
    Secret,
    Template,
    Volume,
)


def _on_loop(loop: asyncio.AbstractEventLoop, fn: Optional[Callable[..., Any]]) -> Optional[Callable[..., None]]:
    """fn, called from a worker thread, runs on the event loop's thread instead."""
    if fn is None:
        return None
    return lambda *args: loop.call_soon_threadsafe(fn, *args)


def _settle(answer: "asyncio.Future[Any]", value: Any, error: Optional[BaseException]) -> None:
    if answer.done():  # the await was cancelled: nobody wants the answer now
        return
    if error is None:
        answer.set_result(value)
    else:
        answer.set_exception(error)


def _in_thread(loop: asyncio.AbstractEventLoop, executor: Optional[Executor], fn: Callable[[], Any]) -> "asyncio.Future[Any]":
    """Runs fn in a worker thread. The answer is what fn returns or raises.

    The answer comes through the event loop's queue, behind everything fn put
    there, so the output callbacks have all run by the time an await of it
    returns. Awaiting run_in_executor alone does not promise that: on Python
    3.14 a call that ends before the await starts is answered at once, ahead
    of its callbacks.
    """
    answer: "asyncio.Future[Any]" = loop.create_future()
    gave_up = threading.Event()
    answer.add_done_callback(lambda f: gave_up.set() if f.cancelled() else None)

    def work() -> None:
        if gave_up.is_set():
            return  # cancelled before it started, so it does not run at all
        value: Any = None
        error: Optional[BaseException] = None
        try:
            value = fn()
        except BaseException as e:
            error = e
        try:
            loop.call_soon_threadsafe(_settle, answer, value, error)
        except RuntimeError:
            pass  # the event loop is closed: nobody is left to answer

    loop.run_in_executor(executor, work)
    return answer


def _end(sandbox: Sandbox) -> None:
    try:
        sandbox.kill()
    except Exception:
        pass


def _end_if_made(job: "asyncio.Future[Optional[Sandbox]]") -> None:
    if job.cancelled() or job.exception() is not None or job.result() is None:
        return
    # Not a daemon: the program waits for the sandbox to be ended before it exits.
    threading.Thread(target=_end, args=(job.result(),), name="meshly-end-sandbox").start()


class AsyncSandboxes:
    """The sandbox API, for asyncio code. It takes what Sandboxes takes, and
    an executor for its worker threads (the event loop's default otherwise).
    sync is the same API for code that isn't async."""

    def __init__(
        self,
        base_url: Optional[str] = None,
        key: Optional[str] = None,
        *,
        retries: int = 2,
        max_retry_delay: float = 5.0,
        timeout: float = DEFAULT_TIMEOUT,
        executor: Optional[Executor] = None,
    ) -> None:
        self.sync = Sandboxes(base_url, key, retries=retries, max_retry_delay=max_retry_delay, timeout=timeout)
        self._executor = executor

    def __repr__(self) -> str:
        return f"AsyncSandboxes({self.sync.base_url!r})"

    async def _run(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        loop = asyncio.get_running_loop()
        return await _in_thread(loop, self._executor, functools.partial(fn, *args, **kwargs))

    def create(self, template: Optional[str] = None, **options: Any) -> "_Creating":
        """Starts a sandbox, as Sandboxes.create does. Await the answer for the
        sandbox, or use it with `async with`, which ends the sandbox when the
        block does."""
        return _Creating(self, template, options)

    async def get(self, sandbox_id: str) -> "AsyncSandbox":
        """A sandbox you made before, by its id."""
        return AsyncSandbox(self, await self._run(self.sync.get, sandbox_id))

    async def list(self, *, include_ended: bool = False) -> List["AsyncSandbox"]:
        """Your sandboxes that run, start or are paused; with include_ended, also those that ended in the last 24 hours."""
        return [AsyncSandbox(self, s) for s in await self._run(self.sync.list, include_ended=include_ended)]

    async def templates(self) -> List[Template]:
        """The built-in templates, then yours (kind "yours")."""
        return await self._run(self.sync.templates)

    async def build_template(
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
        """Makes a new version of one of your templates from a Dockerfile, as Sandboxes.build_template does."""
        loop = asyncio.get_running_loop()
        return await self._run(
            self.sync.build_template,
            name,
            dockerfile,
            files=None if files is None else dict(files),
            description=description,
            memory_mb=memory_mb,
            cpus=cpus,
            start=start,
            ready=ready,
            wait=wait,
            timeout=timeout,
            interval=interval,
            on_progress=_on_loop(loop, on_progress),
        )

    async def template(self, name: str) -> Template:
        """One of your templates, with its Dockerfile, its newest build's output and its versions."""
        return await self._run(self.sync.template, name)

    async def delete_template(self, name: str) -> None:
        """Deletes one of your templates; deleting one you don't keep is fine."""
        await self._run(self.sync.delete_template, name)

    async def set_secret(self, name: str, value: Optional[str] = None, *, hosts: Optional[Iterable[str]] = None) -> Secret:
        """Keeps an API key for sandboxes, or changes one, as Sandboxes.set_secret does."""
        return await self._run(self.sync.set_secret, name, value, hosts=None if hosts is None else list(hosts))

    async def secrets(self) -> List[Secret]:
        """Your API keys' names and websites, by name."""
        return await self._run(self.sync.secrets)

    async def create_volume(self, name: str, *, size_gb: Optional[int] = None) -> Volume:
        """Makes a volume, as Sandboxes.create_volume does."""
        return await self._run(self.sync.create_volume, name, size_gb=size_gb)

    async def volumes(self) -> List[Volume]:
        """Your volumes, by name."""
        return await self._run(self.sync.volumes)

    async def volume(self, name: str) -> Volume:
        """One of your volumes."""
        return await self._run(self.sync.volume, name)

    async def delete_volume(self, name: str) -> None:
        """Deletes a volume and what it holds, as Sandboxes.delete_volume does."""
        await self._run(self.sync.delete_volume, name)

    async def delete_secret(self, name: str) -> None:
        """Deletes an API key; deleting one you don't keep is fine."""
        await self._run(self.sync.delete_secret, name)


class _Creating:
    """AsyncSandboxes.create's answer: await it for the sandbox, or `async with` it."""

    def __init__(self, api: AsyncSandboxes, template: Optional[str], options: Dict[str, Any]) -> None:
        self._api = api
        self._template = template
        self._options = options
        self._sandbox: Optional[AsyncSandbox] = None

    def __await__(self) -> Generator[Any, None, "AsyncSandbox"]:
        return self._start().__await__()

    async def __aenter__(self) -> "AsyncSandbox":
        return await self._start()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self._sandbox is not None:
            await self._sandbox.__aexit__(exc_type, exc, tb)

    async def _start(self) -> "AsyncSandbox":
        if self._sandbox is not None:
            return self._sandbox
        loop = asyncio.get_running_loop()
        options = dict(self._options)
        options["on_progress"] = _on_loop(loop, options.get("on_progress"))
        abandoned = threading.Event()
        sync = self._api.sync

        def create() -> Optional[Sandbox]:
            if abandoned.is_set():
                return None  # given up on before it started
            sandbox = sync.create(self._template, **options)
            if abandoned.is_set():
                _end(sandbox)
                return None
            return sandbox

        job = _in_thread(loop, self._api._executor, create)
        try:
            made = await asyncio.shield(job)
        except asyncio.CancelledError:
            # The create goes on in its thread. Whichever sees it first ends
            # what it makes: the thread, or this once the answer is in.
            abandoned.set()
            job.add_done_callback(_end_if_made)
            raise
        self._sandbox = AsyncSandbox(self._api, made)
        return self._sandbox


class AsyncSandbox:
    """One sandbox, for asyncio code: what Sandbox does, awaited. sync is the
    same sandbox for code that isn't async."""

    def __init__(self, api: AsyncSandboxes, sandbox: Sandbox) -> None:
        self._api = api
        self.sync = sandbox
        self.id = sandbox.id
        self.files = AsyncSandboxFiles(api, sandbox.files)

    @classmethod
    def create(cls, template: Optional[str] = None, **options: Any) -> _Creating:
        """Starts one, as AsyncSandboxes().create does, with the key in MESHLY_SANDBOX_KEY."""
        return AsyncSandboxes().create(template, **options)

    @classmethod
    async def connect(cls, sandbox_id: str) -> "AsyncSandbox":
        """One you made before, by its id, with the key in MESHLY_SANDBOX_KEY."""
        return await AsyncSandboxes().get(sandbox_id)

    @property
    def data(self) -> Dict[str, Any]:
        """How it was when last seen: refresh() looks again."""
        return self.sync.data

    @property
    def state(self) -> str:
        return self.sync.state

    @property
    def template(self) -> str:
        return self.sync.template

    @property
    def memory_mb(self) -> int:
        return self.sync.memory_mb

    @property
    def cpus(self) -> int:
        return self.sync.cpus

    @property
    def timeout_seconds(self) -> int:
        return self.sync.timeout_seconds

    @property
    def expires_at(self) -> Optional[str]:
        return self.sync.expires_at

    @property
    def on_timeout(self) -> str:
        return self.sync.on_timeout

    @property
    def on_machine_loss(self) -> str:
        return self.sync.on_machine_loss

    @property
    def restarts(self) -> int:
        return self.sync.restarts

    @property
    def paused_mb(self) -> int:
        return self.sync.paused_mb

    @property
    def internet(self) -> List[str]:
        return self.sync.internet

    @property
    def previews(self) -> List[Preview]:
        return self.sync.previews

    @property
    def secrets(self) -> List[str]:
        return self.sync.secrets

    @property
    def volumes(self) -> Dict[str, str]:
        return self.sync.volumes

    @property
    def outgoing_address(self) -> Optional[str]:
        return self.sync.outgoing_address

    @property
    def metadata(self) -> Dict[str, str]:
        return self.sync.metadata

    def __repr__(self) -> str:
        return f"<AsyncSandbox {self.id} {self.template or 'custom'} {self.state}>"

    async def __aenter__(self) -> "AsyncSandbox":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if self.state in ("ended", "failed", "pausing", "paused"):  # paused: kept on purpose
            return
        try:
            await self.kill()
        except SandboxError:
            if exc_type is None:
                raise

    async def refresh(self) -> Dict[str, Any]:
        return await self._api._run(self.sync.refresh)

    async def wait_until_running(
        self, timeout: float = 1200.0, *, interval: float = 1.0, on_progress: Optional[Callable[[Dict[str, Any]], Any]] = None
    ) -> Dict[str, Any]:
        loop = asyncio.get_running_loop()
        return await self._api._run(
            self.sync.wait_until_running, timeout, interval=interval, on_progress=_on_loop(loop, on_progress)
        )

    async def exec(
        self,
        command: Union[str, Sequence[str]],
        *,
        cwd: Optional[str] = None,
        env: Optional[Mapping[str, str]] = None,
        stdin: Optional[str] = None,
        timeout_seconds: Optional[int] = None,
        user: Optional[str] = None,
        on_stdout: Optional[Callable[[str], Any]] = None,
        on_stderr: Optional[Callable[[str], Any]] = None,
    ) -> ExecResult:
        loop = asyncio.get_running_loop()
        return await self._api._run(
            self.sync.exec,
            command,
            cwd=cwd,
            env=env,
            stdin=stdin,
            timeout_seconds=timeout_seconds,
            user=user,
            on_stdout=_on_loop(loop, on_stdout),
            on_stderr=_on_loop(loop, on_stderr),
        )

    async def run_code(
        self,
        code: str,
        language: str = "python",
        *,
        cwd: str = "/work",
        env: Optional[Mapping[str, str]] = None,
        timeout_seconds: Optional[int] = None,
        on_stdout: Optional[Callable[[str], Any]] = None,
        on_stderr: Optional[Callable[[str], Any]] = None,
    ) -> ExecResult:
        loop = asyncio.get_running_loop()
        return await self._api._run(
            self.sync.run_code,
            code,
            language,
            cwd=cwd,
            env=env,
            timeout_seconds=timeout_seconds,
            on_stdout=_on_loop(loop, on_stdout),
            on_stderr=_on_loop(loop, on_stderr),
        )

    async def set_timeout(self, timeout_seconds: int) -> Dict[str, Any]:
        return await self._api._run(self.sync.set_timeout, timeout_seconds)

    async def set_internet(self, allow: Iterable[str]) -> Dict[str, Any]:
        return await self._api._run(self.sync.set_internet, list(allow))

    async def terminal(self, *, cols: Optional[int] = None, rows: Optional[int] = None) -> SandboxTerminal:
        """A single-use address for a terminal into it, as Sandbox.terminal gives."""
        return await self._api._run(self.sync.terminal, cols=cols, rows=rows)

    async def preview(self, port: int, *, dev: bool = False, allow: Optional[Iterable[str]] = None) -> Preview:
        """Shares a port as a link, as Sandbox.preview does."""
        return await self._api._run(self.sync.preview, port, dev=dev, allow=None if allow is None else list(allow))

    async def list_previews(self) -> List[Preview]:
        return await self._api._run(self.sync.list_previews)

    async def close_preview(self, port: int) -> None:
        await self._api._run(self.sync.close_preview, port)

    async def pause(self, *, wait: bool = True, timeout: float = 180.0) -> Dict[str, Any]:
        """Pauses it, as Sandbox.pause does."""
        return await self._api._run(self.sync.pause, wait=wait, timeout=timeout)

    async def resume(self, *, timeout_seconds: Optional[int] = None, wait: bool = True, wait_timeout: float = 180.0) -> Dict[str, Any]:
        """Resumes it, as Sandbox.resume does."""
        return await self._api._run(self.sync.resume, timeout_seconds=timeout_seconds, wait=wait, wait_timeout=wait_timeout)

    async def kill(self) -> None:
        await self._api._run(self.sync.kill)


class AsyncSandboxFiles:
    """A sandbox's files, for asyncio code. A relative path is under /work."""

    def __init__(self, api: AsyncSandboxes, files: SandboxFiles) -> None:
        self._api = api
        self._files = files

    async def write(self, path: str, data: Union[str, bytes, bytearray, memoryview], *, mode: Optional[int] = None) -> None:
        await self._api._run(self._files.write, path, data, mode=mode)

    async def read(self, path: str) -> bytes:
        return await self._api._run(self._files.read, path)

    async def read_text(self, path: str, encoding: str = "utf-8") -> str:
        return await self._api._run(self._files.read_text, path, encoding)

    async def list(self, path: str = "/work") -> List[FileEntry]:
        return await self._api._run(self._files.list, path)
