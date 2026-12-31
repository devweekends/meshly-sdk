import asyncio
import threading
import unittest
from concurrent.futures import Executor, Future, ThreadPoolExecutor
from typing import Any, Callable, List

from meshly import AsyncSandboxes, SandboxError

from .fake_api import KEY, Fake


class _AtOnce(Executor):
    """Runs each call as it is handed over, so the call has ended before the
    event loop looks for its answer."""

    def submit(self, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> "Future[Any]":
        f: "Future[Any]" = Future()
        try:
            f.set_result(fn(*args, **kwargs))
        except BaseException as e:
            f.set_exception(e)
        return f


class AsyncSandboxesTest(unittest.IsolatedAsyncioTestCase):
    fake: Fake

    @classmethod
    def setUpClass(cls) -> None:
        cls.fake = Fake()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.fake.close()

    def setUp(self) -> None:
        self.api = AsyncSandboxes(self.fake.url, KEY, max_retry_delay=0.02)

    async def test_async_with_starts_one_runs_it_and_ends_it(self) -> None:
        async with self.api.create("python", timeout_seconds=600) as sb:
            self.assertEqual(sb.state, "running")
            self.assertEqual((await sb.exec("echo hi")).stdout, "hi\n")
            await sb.files.write("a.txt", "hello")
            self.assertEqual(await sb.files.read_text("a.txt"), "hello")
            self.assertEqual(await sb.files.read("a.txt"), b"hello")
            self.assertEqual([e.name for e in await sb.files.list()], ["a.txt"])
            self.assertEqual((await sb.run_code("print(1+1)")).stdout, "2\n")
            self.assertEqual((await sb.set_timeout(900))["timeout_seconds"], 900)
            await sb.set_internet(["pypi.org"])
            self.assertEqual(sb.internet, ["pypi.org"])
            self.assertTrue((await sb.terminal(cols=100, rows=30)).url.startswith("ws://fake/sandbox/v1/terminal?ticket="))
        self.assertEqual(self.fake.boxes[sb.id]["data"]["state"], "ended")

    async def test_await_starts_one_and_several_start_at_once(self) -> None:
        boxes = await asyncio.gather(*(self.api.create("node") for _ in range(3)))
        self.assertEqual(len({b.id for b in boxes}), 3)
        self.assertEqual({b.state for b in boxes}, {"running"})
        await asyncio.gather(*(b.kill() for b in boxes))
        self.assertEqual({self.fake.boxes[b.id]["data"]["state"] for b in boxes}, {"ended"})

    async def test_output_and_progress_come_on_the_event_loop_thread_in_order(self) -> None:
        loop_thread = threading.get_ident()
        threads = set()
        steps = []
        got = []

        def step(d: dict) -> None:
            threads.add(threading.get_ident())
            steps.append(d["progress"]["step"])

        def out(t: str) -> None:
            threads.add(threading.get_ident())
            got.append(t)

        sb = await self.api.create(on_progress=step)
        r = await sb.exec("both", on_stdout=out, on_stderr=out)
        self.assertEqual((got, r.exit_code), (["out\n", "err\n"], 0))
        self.assertEqual(steps[0], "queued")
        self.assertEqual(threads, {loop_thread})
        await sb.kill()

    async def test_output_has_all_come_when_a_call_returns_even_one_that_ended_at_once(self) -> None:
        api = AsyncSandboxes(self.fake.url, KEY, max_retry_delay=0.02, executor=_AtOnce())
        steps: List[str] = []
        sb = await api.create(on_progress=lambda d: steps.append(d["progress"]["step"]))
        self.assertEqual(steps[:1], ["queued"])
        got: List[str] = []
        r = await sb.exec("both", on_stdout=got.append, on_stderr=got.append)
        self.assertEqual((got, r.exit_code), (["out\n", "err\n"], 0))
        got.clear()
        r = await sb.run_code("print(1+1)", on_stdout=got.append)
        self.assertEqual((got, r.exit_code), (["2\n"], 0))
        await sb.kill()

    async def test_a_call_cancelled_before_it_starts_does_not_run(self) -> None:
        one = ThreadPoolExecutor(max_workers=1)
        self.addCleanup(one.shutdown)
        api = AsyncSandboxes(self.fake.url, KEY, max_retry_delay=0.02, executor=one)
        sb = await api.create()
        free = threading.Event()
        one.submit(free.wait, 5)  # the only worker is busy
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(sb.exec("echo never"), timeout=0.05)
        free.set()
        self.assertEqual((await sb.exec("echo after")).stdout, "after\n")
        self.assertNotIn("echo never", [e.get("command") for e in self.fake.execs])
        await sb.kill()

    async def test_errors_are_as_without_async(self) -> None:
        self.fake.fail_next.append({
            "path": r"^/sandboxes$", "status": 402, "times": 1,
            "body": {"code": "no_credits", "error": "your account has no credits", "balance": 0, "add_credits_url": "https://dash.example/credits"},
        })
        with self.assertRaises(SandboxError) as cm:
            await self.api.create("python")
        self.assertEqual((cm.exception.code, cm.exception.balance, cm.exception.needed), ("no_credits", 0, None))

    async def test_a_cancelled_create_ends_the_sandbox_it_makes(self) -> None:
        before = len(self.fake.boxes)
        with self.assertRaises(asyncio.TimeoutError):
            await asyncio.wait_for(self.api.create("python"), timeout=0.05)
        # The create goes on in its thread; once the sandbox runs, it is ended.
        made = None
        for _ in range(100):
            boxes = list(self.fake.boxes.values())[before:]
            made = boxes[0]["data"] if boxes else None
            if made is not None and made["state"] == "ended":
                break
            await asyncio.sleep(0.05)
        self.assertIsNotNone(made)
        assert made is not None
        self.assertEqual((made["state"], made.get("end_reason")), ("ended", "deleted"))

    async def test_pauses_and_resumes_and_async_with_keeps_a_paused_one(self) -> None:
        async with self.api.create("python", on_machine_loss="restart") as sb:
            self.assertEqual(sb.on_machine_loss, "restart")
            self.assertEqual(sb.restarts, 0)
        async with self.api.create("python", on_timeout="pause") as sb:
            self.assertEqual(sb.on_timeout, "pause")
            await sb.pause()
            self.assertEqual((sb.state, sb.paused_mb), ("paused", 520))
        self.assertEqual(self.fake.boxes[sb.id]["data"]["state"], "paused")
        await sb.resume(timeout_seconds=600)
        self.assertEqual((sb.state, sb.timeout_seconds), ("running", 600))
        await sb.kill()

    async def test_shares_a_port_as_a_preview_link(self) -> None:
        sb = await self.api.create("node")
        p = await sb.preview(8000, dev=True)
        self.assertTrue(p.url.startswith("https://8000-sbx") and p.dev)
        self.assertEqual([x.url for x in await sb.list_previews()], [p.url])
        await sb.refresh()
        self.assertEqual(sb.previews, [p])
        await sb.close_preview(8000)
        self.assertEqual(await sb.list_previews(), [])
        await sb.kill()

    async def test_keeps_api_keys(self) -> None:
        k = await self.api.set_secret("GITHUB_TOKEN", "ghp_x", hosts=("github.com", "*.github.com"))
        self.assertEqual(k.hosts, ("github.com", "*.github.com"))
        sb = await self.api.create("base", secrets=["GITHUB_TOKEN"])
        self.assertEqual(sb.secrets, ["GITHUB_TOKEN"])
        await sb.kill()
        self.assertEqual([s.name for s in await self.api.secrets()], ["GITHUB_TOKEN"])
        await self.api.delete_secret("GITHUB_TOKEN")
        self.assertEqual(await self.api.secrets(), [])

    async def test_asks_for_a_fixed_outgoing_address(self) -> None:
        sb = await self.api.create("base", fixed_address=True)
        self.assertEqual(sb.outgoing_address, "203.0.113.7")
        self.assertIsNone((await self.api.create("base")).outgoing_address)

    async def test_keeps_files_on_a_volume(self) -> None:
        v = await self.api.create_volume("cache", size_gb=1)
        self.assertEqual(v.state, "new")
        async with self.api.create("base", volumes={"/cache": "cache"}) as sb:
            self.assertEqual(sb.volumes, {"/cache": "cache"})
            self.assertEqual((await self.api.volume("cache")).state, "in_use")
            await sb.files.write("/cache/a.txt", "x")
        async with self.api.create("base", volumes={"/cache": "cache"}) as sb:
            self.assertEqual(await sb.files.read_text("/cache/a.txt"), "x")
        self.assertEqual([x.name for x in await self.api.volumes()], ["cache"])
        await self.api.delete_volume("cache")
        self.assertEqual(await self.api.volumes(), [])

    async def test_builds_a_template_and_starts_one_from_it(self) -> None:
        t = await self.api.build_template("web", "FROM docker.io/library/node:22-slim\n", interval=0.05)
        self.assertEqual((t.state, t.version), ("ready", 1))
        self.assertEqual((await self.api.template("web")).dockerfile, "FROM docker.io/library/node:22-slim\n")
        self.assertIn("web", [x.name for x in await self.api.templates() if x.kind == "yours"])
        async with self.api.create("web") as sb:
            self.assertEqual(sb.data["image"], "docker.io/library/node:22-slim")
        await self.api.delete_template("web")
        await self.api.delete_template("web")

    async def test_gets_lists_and_tells_the_templates(self) -> None:
        sb = await self.api.create()
        self.assertEqual((await self.api.get(sb.id)).id, sb.id)
        self.assertIn(sb.id, [s.id for s in await self.api.list()])
        self.assertIn("python", [t.name for t in await self.api.templates()])
        await sb.kill()
        self.assertIn(sb.id, [s.id for s in await self.api.list(include_ended=True)])


if __name__ == "__main__":
    unittest.main()
