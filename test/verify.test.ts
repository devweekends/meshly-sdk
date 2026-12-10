import { strict as assert } from "node:assert";
import { after, before, describe, it } from "node:test";
import { LabsClient, solutionRuns, verifyLab } from "../src/index.ts";
import type { EdoraxLab } from "../src/index.ts";
import { startFake, type Fake } from "./fake-api.ts";

describe("verifyLab", () => {
  let fake: Fake;
  let client: LabsClient;
  // The fake machine: a file exists once the solution made it.
  const files = new Set<string>();
  let slowChecks = 0;
  before(async () => {
    fake = await startFake({
      pollsToReady: 1,
      exec: (run) => {
        const script = run.script.replace(/#.*$/gm, "").trim(); // bash ignores comments
        const made = /^touch (\S+)$/.exec(script);
        if (made?.[1]) files.add(`${run.machine ?? "main"}:${made[1]}`);
        const test = /^test -f (\S+)$/.exec(script);
        // /tmp/slow is a service that answers only from its third check on.
        if (test?.[1] === "/tmp/slow") return { exit_code: ++slowChecks >= 3 ? 0 : 1 };
        if (test?.[1]) return { exit_code: files.has(`${run.machine ?? "main"}:${test[1]}`) ? 0 : 1 };
        return { exit_code: 0 };
      },
    });
    client = new LabsClient({ baseUrl: fake.url, key: "cck_test", maxRetryDelayMs: 20 });
  });
  after(() => fake.close());

  it("splits a solution by the machine each line names", () => {
    assert.deepEqual(solutionRuns("touch /tmp/a\ntouch /tmp/b   # run on web1\necho done", ["main", "web1"]), [
      { script: "touch /tmp/a", timeout_seconds: 60 },
      { machine: "web1", script: "touch /tmp/b   # run on web1", timeout_seconds: 60 },
      { script: "echo done", timeout_seconds: 60 },
    ]);
    assert.equal(solutionRuns("ls # run on nowhere", ["main"])[0]?.machine, undefined);
  });

  it("passes a lab whose checks fail before and pass after its solutions", async () => {
    const lab: EdoraxLab = {
      slug: "two-steps",
      machine: { name: "main", image: "ubuntu:24.04" },
      machines: [{ name: "web1", image: "ubuntu:24.04" }],
      steps: [
        { id: "a", checks: [{ id: "a1", label: "", run: "test -f /tmp/a", fail: "" }], solution: "touch /tmp/a" },
        { id: "b", checks: [{ id: "b1", on: "web1", label: "", run: "test -f /tmp/b", fail: "" }], solution: "touch /tmp/b   # run on web1" },
        { id: "q", quiz: { question: "?" } },
      ],
    };
    const r = await verifyLab(client, lab, { recheckMs: 10, pollMs: 5 });
    assert.deepEqual(r.problems, []);
    assert.equal(r.ok, true);
  });

  it("reports a step that passes early, and one whose solution doesn't make it pass", async () => {
    const lab: EdoraxLab = {
      slug: "broken",
      machine: { name: "main", image: "ubuntu:24.04" },
      steps: [
        { id: "early", checks: [{ id: "e1", label: "", run: "true", fail: "" }], solution: "echo nothing" },
        { id: "wrong", checks: [{ id: "w1", label: "", run: "test -f /tmp/never", fail: "" }], solution: "touch /tmp/other" },
      ],
    };
    const r = await verifyLab(client, lab, { recheckMs: 10, pollMs: 5 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ["early: passes before the work is done", "wrong: check w1 fails after the solution"]);
  });
  it("asks a failing check again after the solution, as a learner who checks a moment later", async () => {
    const lab: EdoraxLab = {
      slug: "slow-service",
      machine: { name: "main", image: "ubuntu:24.04" },
      steps: [{ id: "s", checks: [{ id: "answers", label: "", run: "test -f /tmp/slow", fail: "" }], solution: "systemctl restart slow" }],
    };
    const r = await verifyLab(client, lab, { restart: false, recheckMs: 10, pollMs: 5 });
    assert.deepEqual(r.problems, []);
  });

  it("runs a solution with any text in it, through the background run", async () => {
    const lab: EdoraxLab = {
      slug: "unicode",
      machine: { name: "main", image: "ubuntu:24.04" },
      steps: [{ id: "u", checks: [{ id: "made", label: "", run: "test -f /tmp/café-ü", fail: "" }], solution: "touch /tmp/café-ü" }],
    };
    const r = await verifyLab(client, lab, { restart: false, recheckMs: 10, pollMs: 5 });
    assert.deepEqual(r.problems, []);
  });

  it("warns about a listed mistake that fires on the solved machine", async () => {
    const lab: EdoraxLab = {
      slug: "noisy-mistake",
      machine: { name: "main", image: "ubuntu:24.04" },
      steps: [
        {
          id: "m",
          checks: [{ id: "m1", label: "", run: "test -f /tmp/m", fail: "" }],
          solution: "touch /tmp/m",
          mistakes: [
            { when: "test -f /tmp/m", say: "Fires once the file is there, which is the solved state" },
            { when: "test -f /tmp/wrong", say: "Quiet" },
          ],
        },
      ],
    };
    const r = await verifyLab(client, lab, { recheckMs: 10, pollMs: 5 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.warnings, ['m: the mistake "Fires once the file is there, which is the solved state" fires on the solved machine']);
    assert.ok(r.restartSeconds > 0, "the lab was stopped and started again");
  });
});

describe("verifyLab across a restart", () => {
  let fake: Fake;
  let client: LabsClient;
  // A file in /run is gone after a restart, as on a real machine.
  const files = new Set<string>();
  before(async () => {
    fake = await startFake({
      pollsToReady: 1,
      startRefusals: 4, // more than the client's own two tries again
      onStart: () => {
        for (const f of [...files]) if (f.startsWith("/run/")) files.delete(f);
      },
      // A tiny shell: lines of touch, rm and test -f.
      exec: (run) => {
        let code = 0;
        for (const line of run.script.split("\n").map((l) => l.trim())) {
          const [cmd, arg] = line.split(/\s+/);
          if (cmd === "touch" && arg) files.add(arg);
          if (cmd === "rm" && arg) files.delete(arg);
          if (cmd === "test" && arg === "-f") code = files.has(line.split(/\s+/)[2] ?? "") ? 0 : 1;
        }
        return { exit_code: code };
      },
    });
    client = new LabsClient({ baseUrl: fake.url, key: "cck_test", maxRetryDelayMs: 20 });
  });
  after(() => fake.close());

  const lab = (path: string): EdoraxLab => ({
    slug: `keeps-${path.split("/")[1]}`,
    machine: { name: "main", image: "ubuntu:24.04" },
    steps: [{ id: "s", checks: [{ id: "s1", label: "", run: `test -f ${path}`, fail: "" }], solution: `touch ${path}` }],
  });

  it("passes when the work outlives a restart, waiting while the machines stop", async () => {
    const r = await verifyLab(client, lab("/srv/kept"), { recheckMs: 10, pollMs: 5 });
    assert.deepEqual(r.problems, []);
    assert.ok(r.restartSeconds >= 1, "it asked again after the API's 503s");
  });

  it("warns when a restart loses the work, fails with strictRestart, and skips the restart when asked", async () => {
    const r = await verifyLab(client, lab("/run/lost"), { recheckMs: 10, pollMs: 5 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.warnings, ["after a restart: s: check s1 fails, and passed before the stop"]);
    files.clear();
    const strict = await verifyLab(client, lab("/run/lost"), { strictRestart: true, recheckMs: 10, pollMs: 5 });
    assert.deepEqual(strict.problems, ["after a restart: s: check s1 fails, and passed before the stop"]);
    files.clear();
    const quick = await verifyLab(client, lab("/run/lost"), { restart: false, recheckMs: 10, pollMs: 5 });
    assert.equal(quick.ok, true);
    assert.equal(quick.restartSeconds, 0);
  });

  it("doesn't ask an early step's check to pass after a restart when a later step undid it on purpose", async () => {
    files.clear();
    const grows: EdoraxLab = {
      slug: "grows",
      machine: { name: "main", image: "ubuntu:24.04" },
      steps: [
        { id: "small", checks: [{ id: "is-small", label: "", run: "test -f /srv/small", fail: "" }], solution: "touch /srv/small" },
        // A later step replaces what the first made: the first's check fails by the end.
        { id: "big", checks: [{ id: "is-big", label: "", run: "test -f /srv/big", fail: "" }], solution: "touch /srv/big\nrm /srv/small" },
      ],
    };
    const r = await verifyLab(client, grows, { recheckMs: 10, pollMs: 5 });
    assert.deepEqual(r.problems, []);
  });
});
