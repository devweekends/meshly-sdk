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
  before(async () => {
    fake = await startFake({
      pollsToReady: 1,
      exec: (run) => {
        const script = run.script.replace(/#.*$/gm, "").trim(); // bash ignores comments
        const made = /^touch (\S+)$/.exec(script);
        if (made?.[1]) files.add(`${run.machine ?? "main"}:${made[1]}`);
        const test = /^test -f (\S+)$/.exec(script);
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
    const r = await verifyLab(client, lab);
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
    const r = await verifyLab(client, lab);
    assert.equal(r.ok, false);
    assert.deepEqual(r.problems, ["early: passes before the work is done", "wrong: check w1 fails after the solution"]);
  });
});
