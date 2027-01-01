import os
import socket
import unittest
from unittest import mock

from meshly import Sandbox, SandboxError, Sandboxes, TemplateBuildError

from .fake_api import KEY, Fake


class SandboxesTest(unittest.TestCase):
    fake: Fake
    api: Sandboxes

    @classmethod
    def setUpClass(cls) -> None:
        cls.fake = Fake()
        cls.api = Sandboxes(cls.fake.url, KEY, max_retry_delay=0.02)

    @classmethod
    def tearDownClass(cls) -> None:
        cls.fake.close()

    def test_needs_a_key_and_takes_it_and_the_address_from_the_environment(self) -> None:
        with mock.patch.dict(os.environ, {"MESHLY_SANDBOX_KEY": "", "MESHLY_SANDBOX_URL": ""}):
            with self.assertRaisesRegex(ValueError, "MESHLY_SANDBOX_KEY"):
                Sandboxes()
            self.assertEqual(Sandboxes(key=KEY).base_url, "https://meshlycloud.com/sandbox/v1")
        with self.assertRaises(ValueError):
            Sandboxes("ftp://example.com/sandbox/v1", KEY)
        with mock.patch.dict(os.environ, {"MESHLY_SANDBOX_KEY": KEY, "MESHLY_SANDBOX_URL": self.fake.url}):
            self.assertEqual([t.name for t in Sandboxes().templates()], ["base", "python", "browser"])
            sb = Sandbox.create("python")
            self.assertEqual(Sandbox.connect(sb.id).state, "running")
            sb.kill()

    def test_starts_one_and_waits_until_it_runs_reporting_its_progress(self) -> None:
        seen = []
        sb = self.api.create(
            "python", memory_mb=1024, timeout_seconds=600, metadata={"user": "u1"},
            on_progress=lambda d: seen.append(d["progress"]["step"]),
        )
        self.assertEqual(sb.state, "running")
        self.assertRegex(sb.id, r"^sbx_")
        self.assertEqual(seen[0], "queued")
        last = self.fake.creates[-1]
        self.assertEqual(last["body"], {"template": "python", "memory_mb": 1024, "timeout_seconds": 600, "metadata": {"user": "u1"}})
        self.assertGreaterEqual(len(last["idem"] or ""), 8, "every create carries an idempotency key")
        self.assertIsNotNone(sb.expires_at)
        self.assertEqual((sb.memory_mb, sb.cpus, sb.timeout_seconds, sb.metadata), (1024, 1, 600, {"user": "u1"}))
        sb.kill()

    def test_can_answer_at_once_without_waiting(self) -> None:
        sb = self.api.create(wait=False)
        self.assertEqual(sb.state, "starting")
        self.assertEqual(sb.wait_until_running()["state"], "running")
        sb.kill()

    def test_tries_a_create_again_after_503_with_the_same_key_making_one_sandbox(self) -> None:
        before = len(self.fake.boxes)
        self.fake.fail_next.append({"path": r"^/sandboxes$", "status": 503, "times": 1})
        sb = self.api.create("node", idempotency_key="idem-0001-retry")
        self.assertEqual(sb.state, "running")
        self.assertEqual(len(self.fake.boxes), before + 1)
        self.assertEqual(self.api.create("node", idempotency_key="idem-0001-retry").id, sb.id)
        sb.kill()

    def test_raises_when_it_fails_to_start_with_why(self) -> None:
        with self.assertRaisesRegex(SandboxError, "image could not be made") as cm:
            self.api.create("broken")
        self.assertEqual(cm.exception.code, "gone")

    def test_ends_one_that_does_not_start_in_time_so_nothing_runs_unheld(self) -> None:
        with self.assertRaises(SandboxError) as cm:
            self.api.create("slow", wait_timeout=0.5)
        self.assertEqual(cm.exception.code, "timeout")
        self.assertEqual((self.fake.last_box()["state"], self.fake.last_box()["end_reason"]), ("ended", "deleted"))

    def test_names_the_field_the_api_refused(self) -> None:
        with self.assertRaises(SandboxError) as cm:
            self.api.create("rust")
        e = cm.exception
        self.assertEqual((e.status, e.code, e.field), (400, "invalid_request", "template"))
        self.assertEqual(str(e), "template is base, python, node or browser (invalid_request, template)")

    def test_refuses_a_wrong_key(self) -> None:
        with self.assertRaises(SandboxError) as cm:
            Sandboxes(self.fake.url, "sbk_wrong").list()
        self.assertEqual((cm.exception.status, cm.exception.code), (401, "unauthorized"))

    def test_says_what_credits_a_sandbox_needs_without_trying_again(self) -> None:
        creates = len(self.fake.creates)
        self.fake.fail_next.append({
            "path": r"^/sandboxes$", "status": 402, "times": 1,
            "body": {
                "code": "no_credits",
                "error": "this sandbox could cost up to 240 credits (an hour at 4 a minute), and your account has 100",
                "balance": 100, "needed": 240, "add_credits_url": "https://dash.example/credits",
            },
        })
        with self.assertRaises(SandboxError) as cm:
            self.api.create("python", timeout_seconds=3600)
        e = cm.exception
        self.assertEqual((e.status, e.code, e.balance, e.needed, e.add_credits_url), (402, "no_credits", 100, 240, "https://dash.example/credits"))
        self.assertEqual(len(self.fake.creates), creates, "a 402 is not tried again")

    def test_runs_commands_and_answers_their_output_and_exit_code(self) -> None:
        with self.api.create("python") as sb:
            r = sb.exec("echo hi")
            self.assertEqual((r.exit_code, r.stdout, r.ok, r.duration_ms), (0, "hi\n", True, 12))
            r = sb.exec("exit 3", cwd="/tmp", env={"A": "1"}, stdin="x", timeout_seconds=5, user="nobody")
            self.assertEqual((r.exit_code, r.stderr, r.ok), (3, "boom\n", False))
            self.assertEqual(self.fake.execs[-1], {"command": "exit 3", "cwd": "/tmp", "env": {"A": "1"}, "stdin": "x", "timeout_seconds": 5, "user": "nobody"})
            sb.exec(["ls", "-la", "/work"])
            self.assertEqual(self.fake.execs[-1], {"args": ["ls", "-la", "/work"]})
            with self.assertRaises(TypeError):
                sb.exec(b"echo hi")  # type: ignore[arg-type]

    def test_streams_output_as_it_comes(self) -> None:
        with self.api.create() as sb:
            got = []
            r = sb.exec("both", on_stdout=lambda t: got.append(("out", t)), on_stderr=lambda t: got.append(("err", t)))
            self.assertEqual(got, [("out", "out\n"), ("err", "err\n")])
            self.assertEqual((r.exit_code, r.stdout, r.stderr, r.duration_ms, r.ok), (0, "", "", 12, True))
            lost = sb.exec("lose", on_stdout=got.append)
            self.assertEqual((lost.exit_code, lost.error, lost.ok), (-1, "the run's connection was lost", False))
            cut = sb.exec("cut", on_stdout=got.append)
            self.assertEqual((cut.exit_code, cut.error), (-1, "the stream ended before the command did"))

    def test_tries_a_command_again_only_when_the_api_was_busy(self) -> None:
        with self.api.create() as sb:
            execs = len(self.fake.execs)
            self.fake.fail_next.append({"path": r"/exec$", "status": 503, "times": 1})
            self.assertEqual(sb.exec("echo again").stdout, "again\n")
            self.assertEqual(len(self.fake.execs), execs + 1)
            with self.assertRaises(SandboxError) as cm:
                sb.exec("missing")
            self.assertEqual((cm.exception.status, cm.exception.code), (500, "failed"))

    def test_runs_code_saved_as_a_script(self) -> None:
        with self.api.create("python") as sb:
            self.assertEqual(sb.run_code("print(1+1)").stdout, "2\n")
            program, script = self.fake.execs[-1]["args"]
            self.assertEqual(program, "python3")
            self.assertRegex(script, r"^/tmp/sdk-runs/run-[0-9a-f]+\.py$")
            self.assertEqual(self.fake.execs[-1]["cwd"], "/work")
            self.assertEqual(sb.run_code("console.log(6*7)", "node").stdout, "42\n")
            self.assertEqual(self.fake.execs[-1]["args"][0], "node")
            with self.assertRaises(ValueError):
                sb.run_code("puts 1", "ruby")

    def test_moves_files_in_and_out(self) -> None:
        with self.api.create() as sb:
            sb.files.write("data.csv", "a,b\n1,2\n")
            sb.files.write("/work/bin/run.sh", b"#!/bin/sh\necho hi\n", mode=0o755)
            sb.files.write("blob.bin", bytes(range(256)))
            sb.files.write("odd name & more?.txt", "ok")
            self.assertEqual(sb.files.read_text("data.csv"), "a,b\n1,2\n")
            self.assertEqual(sb.files.read("/work/blob.bin"), bytes(range(256)))
            self.assertEqual(sb.files.read_text("/work/odd name & more?.txt"), "ok")
            entries = {e.name: e for e in sb.files.list()}
            self.assertEqual(sorted(entries), ["blob.bin", "data.csv", "odd name & more?.txt"])
            self.assertEqual((entries["data.csv"].size, entries["data.csv"].mode, entries["data.csv"].type), (8, "644", "file"))
            self.assertEqual(sb.files.list("/work/bin")[0].mode, "755")
            with self.assertRaises(SandboxError) as cm:
                sb.files.read("nope.txt")
            self.assertEqual(cm.exception.code, "not_found")

    def test_changes_its_time_and_its_internet(self) -> None:
        with self.api.create(internet=["pypi.org", "*.github.com"]) as sb:
            self.assertEqual(self.fake.creates[-1]["body"]["internet"], {"allow": ["pypi.org", "*.github.com"]})
            self.assertEqual(sb.internet, ["pypi.org", "*.github.com"])
            self.assertEqual(sb.set_timeout(1200)["timeout_seconds"], 1200)
            sb.set_internet(["*"])
            self.assertEqual(sb.internet, ["*"])
            sb.set_internet([])
            self.assertEqual(sb.internet, [])
            with self.assertRaises(SandboxError) as cm:
                sb.set_internet(["conflict.example"])
            self.assertEqual((cm.exception.status, cm.exception.code), (409, "conflict"))
            with self.assertRaises(SandboxError) as cm:
                sb.set_internet(["not a name"])
            self.assertEqual(cm.exception.field, "allow")
        with self.assertRaises(SandboxError) as cm:
            self.api.create(internet={"allow": ["bad name"]})
        self.assertEqual(cm.exception.field, "internet")
        # Left out, the platform gives every website (decision 0081); False asks for none.
        with self.api.create():
            self.assertNotIn("internet", self.fake.creates[-1]["body"])
        with self.api.create(internet=False):
            self.assertIs(self.fake.creates[-1]["body"]["internet"], False)

    def test_gives_a_terminals_address_while_it_runs(self) -> None:
        sb = self.api.create(wait=False)
        with self.assertRaises(SandboxError) as cm:
            sb.terminal()
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "not_ready"))
        sb.wait_until_running(interval=0.01)
        t = sb.terminal(cols=120, rows=40)
        self.assertRegex(t.url, r"^ws://fake/sandbox/v1/terminal\?ticket=t\d+$")
        self.assertTrue(t.expires_at)
        self.assertEqual(self.fake.terminals[-1], {"cols": 120, "rows": 40})
        sb.terminal()
        self.assertEqual(self.fake.terminals[-1], {})  # no size: the server's own
        sb.kill()
        with self.assertRaises(SandboxError) as cm:
            sb.terminal()
        self.assertEqual(cm.exception.code, "gone")

    def test_ends_it_and_then_it_is_gone(self) -> None:
        sb = self.api.create()
        sb.kill()
        self.assertEqual(sb.state, "ended")
        sb.kill()  # Ending an ended sandbox is fine.
        with self.assertRaises(SandboxError) as cm:
            sb.exec("echo hi")
        self.assertEqual((cm.exception.status, cm.exception.code), (410, "gone"))

    def test_a_with_block_ends_it_even_when_the_block_fails(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "broke"):
            with self.api.create() as sb:
                raise RuntimeError("the agent's code broke")
        self.assertEqual(self.fake.boxes[sb.id]["data"]["state"], "ended")

    def test_asks_to_start_again_elsewhere_only_when_told_to(self) -> None:
        with self.api.create("python", on_machine_loss="restart") as sb:
            self.assertEqual(self.fake.creates[-1]["body"]["on_machine_loss"], "restart")
            self.assertEqual(sb.on_machine_loss, "restart")
            self.assertEqual(sb.restarts, 0)
        with self.api.create("python") as sb:
            self.assertNotIn("on_machine_loss", self.fake.creates[-1]["body"])
            self.assertEqual(sb.on_machine_loss, "fail")
        with self.assertRaises(SandboxError) as e:
            self.api.create("python", on_machine_loss="move")
        self.assertEqual(e.exception.code, "invalid_request")

    def test_pauses_one_keeps_it_out_of_a_with_block_and_resumes_it(self) -> None:
        with self.api.create("python", on_timeout="pause") as sb:
            self.assertEqual(self.fake.creates[-1]["body"]["on_timeout"], "pause")
            self.assertEqual(sb.on_timeout, "pause")
            sb.files.write("a.txt", "kept")
            sb.pause()
            self.assertEqual(sb.state, "paused")
            self.assertEqual(sb.paused_mb, 520)
            self.assertIsNotNone(sb.expires_at)
            sb.pause()  # Pausing a paused sandbox is fine.
        # A paused sandbox is kept when the block ends: it costs only its saved memory.
        self.assertEqual(self.fake.boxes[sb.id]["data"]["state"], "paused")
        self.assertIn(sb.id, [s.id for s in self.api.list()])
        with self.assertRaises(SandboxError) as cm:
            sb.exec("echo hi")
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "paused"))
        with self.assertRaises(SandboxError) as cm:
            sb.wait_until_running()
        self.assertEqual(cm.exception.code, "paused")
        sb.resume(timeout_seconds=900)
        self.assertEqual((sb.state, sb.timeout_seconds), ("running", 900))
        self.assertEqual(self.fake.pauses[-1]["body"], {"timeout_seconds": 900})
        self.assertEqual(sb.paused_mb, 0)
        self.assertEqual(sb.files.read_text("a.txt"), "kept")
        sb.resume()  # Resuming a running sandbox is fine.
        sb.kill()

    def test_resume_waits_while_its_machine_still_saves_it(self) -> None:
        sb = self.api.create()
        self.assertEqual(sb.pause(wait=False)["state"], "pausing")
        before = len(self.fake.pauses)
        sb.resume()
        self.assertEqual([p["state"] for p in self.fake.pauses[before:]], ["pausing", "paused"])
        self.assertEqual(sb.state, "running")
        sb.kill()

    def test_pausing_one_still_starting_says_so_and_a_paused_one_can_be_ended(self) -> None:
        sb = self.api.create("slow", wait=False)
        with self.assertRaises(SandboxError) as cm:
            sb.pause()
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "not_ready"))
        sb.kill()
        sb = self.api.create()
        sb.pause()
        sb.kill()
        self.assertEqual((sb.state, sb.data.get("end_reason")), ("ended", "deleted"))
        with self.assertRaises(SandboxError) as cm:
            sb.resume()
        self.assertEqual((cm.exception.status, cm.exception.code), (410, "gone"))

    def test_shares_a_port_as_a_preview_link_and_closes_it(self) -> None:
        sb = self.api.create("slow", wait=False)
        with self.assertRaises(SandboxError) as cm:
            sb.preview(5173)
        self.assertEqual((cm.exception.status, cm.exception.code), (409, "not_ready"))
        sb.kill()
        sb = self.api.create("node")
        p = sb.preview(5173)
        self.assertRegex(p.url, r"^https://5173-sbx[a-z0-9]+\.preview\.test/$")
        self.assertEqual((p.port, p.dev, p.allow), (5173, False, ()))
        again = sb.preview(5173, dev=True, allow=["203.0.113.7"])
        self.assertEqual((again.url, again.dev, again.allow), (p.url, True, ("203.0.113.7",)))
        self.assertEqual(self.fake.last_box()["previews"][0]["dev"], True)
        sb.preview(3000)
        self.assertEqual([x.port for x in sb.list_previews()], [5173, 3000])
        sb.refresh()
        self.assertEqual([x.port for x in sb.previews], [5173, 3000])
        with self.assertRaises(SandboxError) as cm:
            sb.preview(0)
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "invalid_request"))
        sb.pause()
        self.assertEqual(len(sb.list_previews()), 2)  # A paused sandbox keeps its links.
        sb.close_preview(3000)
        sb.close_preview(3000)  # Closing a closed one is fine.
        self.assertEqual([x.port for x in sb.list_previews()], [5173])
        sb.kill()
        with self.assertRaises(SandboxError) as cm:
            sb.preview(5173)
        self.assertEqual((cm.exception.status, cm.exception.code), (410, "gone"))

    def test_keeps_api_keys_a_sandbox_uses_without_holding_them(self) -> None:
        with self.assertRaises(SandboxError) as cm:
            self.api.set_secret("OPENAI_API_KEY", "sk-x")  # A new key needs its websites.
        self.assertEqual((cm.exception.status, cm.exception.code), (400, "invalid_request"))
        k = self.api.set_secret("OPENAI_API_KEY", "sk-x", hosts=["api.openai.com"])
        self.assertEqual((k.name, k.hosts), ("OPENAI_API_KEY", ("api.openai.com",)))
        self.api.set_secret("OPENAI_API_KEY", "sk-new")
        self.assertEqual(self.fake.secrets["OPENAI_API_KEY"], {"value": "sk-new", "hosts": ["api.openai.com"]})
        self.assertEqual([s.name for s in self.api.secrets()], ["OPENAI_API_KEY"])
        self.assertNotIn("sk-new", repr(self.api.secrets()))
        with self.assertRaises(SandboxError) as cm:
            self.api.create("python", secrets=["NOPE"])
        self.assertEqual((cm.exception.code, cm.exception.field), ("invalid_request", "secrets"))
        sb = self.api.create("python", secrets=["OPENAI_API_KEY"])
        self.assertEqual(self.fake.creates[-1]["body"]["secrets"], ["OPENAI_API_KEY"])
        self.assertEqual(sb.secrets, ["OPENAI_API_KEY"])
        sb.kill()
        self.api.delete_secret("OPENAI_API_KEY")
        self.api.delete_secret("OPENAI_API_KEY")  # Deleting a deleted one is fine.
        self.assertEqual(self.api.secrets(), [])

    def test_asks_for_a_fixed_outgoing_address_only_when_told_to(self) -> None:
        sb = self.api.create("python")
        self.assertNotIn("fixed_address", self.fake.creates[-1]["body"])
        self.assertIsNone(sb.outgoing_address)
        sb = self.api.create("python", fixed_address=True)
        self.assertIs(self.fake.creates[-1]["body"]["fixed_address"], True)
        self.assertEqual(sb.outgoing_address, "203.0.113.7")

    def test_keeps_a_volumes_files_for_the_next_sandbox_made_with_it(self) -> None:
        v = self.api.create_volume("data", size_gb=2)
        self.assertEqual((v.name, v.size_gb, v.state), ("data", 2, "new"))
        with self.assertRaises(SandboxError) as cm:
            self.api.create_volume("data")  # A second volume by one name.
        self.assertEqual(cm.exception.code, "conflict")
        with self.assertRaises(SandboxError) as cm:
            self.api.create("python", volumes={"/data": "nope"})
        self.assertEqual((cm.exception.code, cm.exception.field), ("invalid_request", "volumes"))

        first = self.api.create("python", volumes={"/data": "data"})
        self.assertEqual(self.fake.creates[-1]["body"]["volumes"], [{"name": "data", "path": "/data"}])
        self.assertEqual(first.volumes, {"/data": "data"})
        self.assertEqual((self.api.volume("data").state, self.api.volume("data").sandbox), ("in_use", first.id))
        with self.assertRaises(SandboxError) as cm:
            self.api.create("python", volumes={"/data": "data"})  # One sandbox at a time.
        self.assertEqual(cm.exception.code, "conflict")
        with self.assertRaises(SandboxError) as cm:
            self.api.delete_volume("data")  # Not while a sandbox has it.
        self.assertEqual(cm.exception.code, "conflict")
        first.files.write("/data/notes.txt", "kept\n")
        first.kill()

        nxt = self.api.create("python", volumes={"/srv/data": "data"})
        self.assertEqual(nxt.files.read_text("/srv/data/notes.txt"), "kept\n")
        nxt.kill()
        self.assertEqual([(x.name, x.state) for x in self.api.volumes()], [("data", "ready")])
        self.api.delete_volume("data")
        self.api.delete_volume("data")  # Deleting a deleted one is fine.
        self.assertEqual(self.api.volumes(), [])

    def test_builds_a_template_from_a_dockerfile_and_starts_sandboxes_from_it(self) -> None:
        dockerfile = "FROM docker.io/library/python:3.12-slim\nCOPY app.py /srv/app.py\n"
        seen = []
        t = self.api.build_template(
            "my-app", dockerfile, files={"app.py": "print(1)\n"}, memory_mb=1024, start="python /srv/app.py", ready="true",
            interval=0.05, on_progress=lambda v: seen.append(v.latest.state if v.latest else ""),
        )
        self.assertEqual((t.kind, t.state, t.version, t.image, t.memory_mb), ("yours", "ready", 1, "docker.io/library/python:3.12-slim", 1024))
        self.assertIn("building", seen)
        self.assertEqual(self.fake.templates["my-app"]["view"]["files"], {"app.py": "print(1)\n"})
        listed = next(x for x in self.api.templates() if x.name == "my-app")
        self.assertEqual((listed.kind, listed.dockerfile), ("yours", None))
        full = self.api.template("my-app")
        self.assertEqual((full.dockerfile, full.start, [v.version for v in full.versions]), (dockerfile, "python /srv/app.py", [1]))
        with self.api.create("my-app") as sb:
            self.assertEqual((sb.template, sb.data["image"]), ("my-app:1", "docker.io/library/python:3.12-slim"))

        with self.assertRaises(TemplateBuildError) as failed:
            self.api.build_template("my-app", dockerfile + "RUN fail\n", interval=0.05)
        self.assertEqual(failed.exception.code, "failed")
        self.assertRegex(str(failed.exception), "version 2 failed to build: its build failed")
        self.assertIn("fail: not found", failed.exception.log)
        self.assertEqual((failed.exception.template.version, failed.exception.template.state), (1, "ready"))
        with self.assertRaises(SandboxError) as pinned:
            self.api.create("my-app:2")
        self.assertEqual(pinned.exception.code, "not_ready")

        building = self.api.build_template("my-app", dockerfile, wait=False)
        self.assertEqual((building.latest.state, building.latest.step) if building.latest else None, ("building", "queued"))
        with self.assertRaises(SandboxError) as twice:
            self.api.build_template("my-app", dockerfile)
        self.assertEqual(twice.exception.code, "conflict")
        with self.assertRaises(SandboxError) as bad:
            self.api.build_template("other", "RUN true")
        self.assertEqual((bad.exception.code, bad.exception.field), ("invalid_request", "dockerfile"))

        self.api.delete_template("my-app")
        self.api.delete_template("my-app")
        with self.assertRaises(SandboxError) as gone:
            self.api.template("my-app")
        self.assertEqual(gone.exception.code, "not_found")

    def test_lists_gets_and_tells_the_templates(self) -> None:
        a, b = self.api.create(), self.api.create()
        b.kill()
        self.assertIn(a.id, [s.id for s in self.api.list()])
        self.assertNotIn(b.id, [s.id for s in self.api.list()])
        self.assertIn(b.id, [s.id for s in self.api.list(include_ended=True)])
        self.assertEqual(self.api.get(a.id).state, "running")
        browser = next(t for t in self.api.templates() if t.name == "browser")
        self.assertEqual((browser.memory_mb, browser.cpus, browser.min_memory_mb), (2048, 2, 1024))
        self.assertEqual(next(t for t in self.api.templates() if t.name == "python").packages, ("numpy", "pandas"))
        a.kill()

    def test_says_when_the_api_cannot_be_reached(self) -> None:
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        with self.assertRaises(SandboxError) as cm:
            Sandboxes(f"http://127.0.0.1:{port}/sandbox/v1", KEY, retries=0).list()
        self.assertEqual((cm.exception.status, cm.exception.code), (0, "network"))

    def test_a_redirect_is_an_error_not_a_trip_elsewhere_with_the_key(self) -> None:
        self.fake.fail_next.append({"path": r"^/templates$", "status": 302, "times": 1, "body": {"error": "moved"}, "headers": {"Location": "http://127.0.0.1:9/"}})
        with self.assertRaises(SandboxError) as cm:
            self.api.templates()
        self.assertEqual((cm.exception.status, cm.exception.message), (302, "moved"))


if __name__ == "__main__":
    unittest.main()
