import { strict as assert } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { CHECK_SECONDS, HostedLabs, LabsClient, LabsError, checkLab, runSteps, toSessionRequest } from "../src/index.ts";
import type { EdoraxLab } from "../src/index.ts";
import { startFake, type Fake } from "./fake-api.ts";

const lab: EdoraxLab = {
  slug: "ansible-inventory",
  topic: "ansible",
  minutes: 40,
  machine: { name: "control", image: "docker.io/library/ubuntu:24.04", packages: ["ansible"], memoryMb: 512 },
  machines: [{ name: "web1", image: "docker.io/library/ubuntu:24.04", sudo: true, setup: "useradd deploy" }],
  setup: "mkdir -p /etc/ansible",
  steps: [
    {
      id: "inventory",
      checks: [
        { id: "file", label: "The inventory exists", run: "test -f /etc/ansible/hosts", fail: "Create /etc/ansible/hosts" },
        { id: "user", on: "web1", label: "web1 has a deploy user", run: "id deploy", fail: "No deploy user on web1" },
      ],
      mistakes: [{ when: "test -f /root/hosts", say: "The inventory is in /root, not /etc/ansible" }],
    },
    { id: "quiz", quiz: { question: "Which file?" }, checks: [{ id: "q", label: "Answered", run: "true", fail: "" }] },
    { id: "ping", checks: [{ id: "ping", label: "Ansible reaches web1", run: "ansible all -m ping", fail: "The ping failed" }] },
  ],
};

const exitCodes: Record<string, number> = {
  "test -f /etc/ansible/hosts": 1,
  "id deploy": 0,
  true: 0,
  "ansible all -m ping": 0,
  "test -f /root/hosts": 0,
};

describe("Edorax labs", () => {
  let fake: Fake;
  let client: LabsClient;
  before(async () => {
    fake = await startFake({ pollsToReady: 1, exec: (run) => ({ exit_code: exitCodes[run.script] ?? 1 }) });
    client = new LabsClient({ baseUrl: fake.url, key: "cck_test", maxRetryDelayMs: 20 });
  });
  after(() => fake.close());
  beforeEach(() => {
    fake.execCalls.length = 0;
  });

  it("turns a lab file into a session request", () => {
    const request = toSessionRequest(lab, { learner: "u-42", version: "v7" });
    assert.deepEqual(request, {
      lab: { slug: "ansible-inventory", version: "v7" },
      learner: "u-42",
      network: "private",
      time_limit_seconds: 4800,
      machines: [
        { name: "control", main: true, image: "docker.io/library/ubuntu:24.04", packages: ["ansible"], setup: "mkdir -p /etc/ansible", memory_mb: 512 },
        { name: "web1", image: "docker.io/library/ubuntu:24.04", setup: "useradd deploy", sudo: true },
      ],
    });
    const single = toSessionRequest({ ...lab, machines: [], minutes: 5 }, { learner: "u-1" });
    assert.equal(single.network, "none");
    assert.equal(single.time_limit_seconds, 1800);
  });

  it("accepts a lab within the limits and lists what is wrong with one outside them", () => {
    const single: EdoraxLab = { ...lab, machines: [], steps: lab.steps.map((s) => ({ ...s, checks: s.checks?.filter((c) => !c.on) })) };
    assert.deepEqual(checkLab(single), []);
    assert.deepEqual(checkLab(lab), []);
    const bad: EdoraxLab = {
      slug: "bad",
      machine: { name: "Main", image: "ubuntu", memoryMb: 3000, capabilities: ["SYS_ADMIN"], cpus: 0.7 },
      machines: Array.from({ length: 5 }, (_, i) => ({ name: `m${i}`, image: "debian:12" })),
      steps: [{ id: "s", checks: [{ id: "c", on: "nowhere", label: "", run: "true", fail: "" }] }],
    };
    const problems = checkLab(bad).join("\n");
    for (const expected of ["at most 5 machines", "lowercase hostname", "pinned", "128 to 2048 MB", "SYS_ADMIN", "in halves", "nowhere"]) {
      assert.match(problems, new RegExp(expected));
    }
  });

  it("evaluates steps the way Edorax's runtimes do", async () => {
    const { session } = await client.createSession(toSessionRequest(lab, { learner: "u-steps" }));
    await client.waitUntilReady(session.id, { intervalMs: 100 });
    const results = await runSteps(client, session.id, lab.steps);
    assert.deepEqual(results, [
      {
        stepId: "inventory",
        passed: false,
        checks: [
          { id: "file", label: "The inventory exists", passed: false, message: "Create /etc/ansible/hosts" },
          { id: "user", label: "web1 has a deploy user", passed: true, message: "" },
        ],
        mistake: "The inventory is in /root, not /etc/ansible",
      },
      { stepId: "quiz", passed: false, checks: [{ id: "q", label: "Answered", passed: true, message: "" }] },
      { stepId: "ping", passed: true, checks: [{ id: "ping", label: "Ansible reaches web1", passed: true, message: "" }] },
    ]);
    assert.equal(fake.execCalls.length, 2);
    assert.deepEqual(fake.execCalls[0]?.[1], { machine: "web1", script: "id deploy", timeout_seconds: CHECK_SECONDS });
    assert.deepEqual(fake.execCalls[1], [{ script: "test -f /root/hosts", timeout_seconds: CHECK_SECONDS }]);

    fake.execCalls.length = 0;
    await runSteps(client, session.id, lab.steps, { mistakes: false });
    assert.equal(fake.execCalls.length, 1);

    // Calls with time for one run each, as when every check is slow: every
    // check still runs, in order, and the answer is the same.
    fake.execCalls.length = 0;
    fake.runsPerCall = 1;
    try {
      assert.deepEqual(await runSteps(client, session.id, lab.steps), results);
    } finally {
      fake.runsPerCall = Infinity;
    }
    assert.deepEqual(
      fake.execCalls.map((call) => call.length),
      [4, 3, 2, 1, 1],
    );
  });

  it("serves hosted labs only to the learner who started them", async () => {
    const easy = { id: "easy", checks: [{ id: "t", label: "Always", run: "true", fail: "" }] };
    const single: EdoraxLab = { ...lab, machines: [], steps: [...lab.steps.map((s) => ({ ...s, checks: s.checks?.filter((c) => !c.on) })), easy] };
    const saved: [string, string, string[]][] = [];
    const hosted = new HostedLabs({
      client,
      findLab: (slug) => (slug === lab.slug ? single : null),
      versionOf: () => "v7",
      onPassed: (learner, slug, stepIds) => {
        saved.push([learner, slug, stepIds]);
      },
    });
    const view = await hosted.start("u-owner", lab.slug);
    assert.equal("learner" in view, false);
    assert.equal(fake.sessions.get(view.id)?.session.lab.version, "v7");
    await assert.rejects(hosted.status("u-other", view.id), (e: unknown) => e instanceof LabsError && e.code === "not_found");
    await assert.rejects(hosted.start("u-owner", "no-such-lab"), (e: unknown) => e instanceof LabsError && e.code === "not_found");
    assert.equal((await hosted.status("u-owner", view.id)).state, "ready");
    const [inventory] = await hosted.check("u-owner", view.id, ["inventory"]);
    assert.equal(inventory?.passed, false);
    assert.deepEqual(saved, []);
    const both = await hosted.check("u-owner", view.id, ["inventory", "easy"]);
    assert.deepEqual(both.map((r) => r.passed), [false, true]);
    assert.deepEqual(saved, [["u-owner", lab.slug, ["easy"]]]);
    await assert.rejects(hosted.check("u-owner", view.id, ["missing"]), (e: unknown) => e instanceof LabsError && e.code === "invalid_request");
    assert.match((await hosted.terminal("u-owner", view.id, { cols: 90, rows: 25 })).url, /ticket=/);
    await hosted.stop("u-owner", view.id);
    assert.equal(fake.sessions.get(view.id)?.session.state, "ended");
  });

  it("starts a session its idle limit stopped again when the learner starts the lab", async () => {
    const alone: EdoraxLab = {
      ...lab,
      machines: [],
      steps: lab.steps.map((s) => ({ ...s, checks: s.checks?.filter((c) => !c.on), mistakes: s.mistakes?.filter((m) => !m.on) })),
    };
    const hosted = new HostedLabs({ client, findLab: (slug) => (slug === lab.slug ? alone : null) });
    const first = await hosted.start("u-idle", lab.slug);
    await client.stopSession(first.id); // what the idle limit does: the machines stop, their disks stay
    assert.equal(fake.sessions.get(first.id)?.session.state, "stopped");
    const again = await hosted.start("u-idle", lab.slug);
    assert.equal(again.id, first.id);
    assert.equal(again.state, "starting");
  });

  it("gives a learner one lab at a time unless told otherwise", async () => {
    const alone: EdoraxLab = {
      ...lab,
      machines: [],
      steps: lab.steps.map((s) => ({ ...s, checks: s.checks?.filter((c) => !c.on), mistakes: s.mistakes?.filter((m) => !m.on) })),
    };
    const other: EdoraxLab = { ...alone, slug: "other-lab" };
    const find = (slug: string) => (slug === "other-lab" ? other : slug === lab.slug ? alone : null);
    const one = new HostedLabs({ client, findLab: find });
    const a = await one.start("u-one", lab.slug);
    const b = await one.start("u-one", "other-lab");
    assert.equal(fake.sessions.get(a.id)?.session.state, "ended");
    assert.equal(fake.sessions.get(b.id)?.session.state, "starting");
    const many = new HostedLabs({ client, findLab: find, oneLabPerLearner: false });
    const c = await many.start("u-many", lab.slug);
    await many.start("u-many", "other-lab");
    assert.notEqual(fake.sessions.get(c.id)?.session.state, "ended");
  });
});
