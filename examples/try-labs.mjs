// End to end: this SDK, used as Edorax's server would use it, against a real
// control plane and lab machine (meshly-control-plane's scripts/labs-dev-up.sh
// starts both in a
// Linux VM with KVM and prints the service key). Build the SDK first
// (npm run build), then, from this repository's root:
//
//   node examples/try-labs.mjs "$PWD/dist" cck_...
//
// LABS_URL (default http://127.0.0.1:9080/labs/v1) and LABS_IMAGE (default
// the dev image labs-dev-up.sh puts in place) change where and what it runs.
const [dist, key] = process.argv.slice(2);
if (!dist || !key) {
  console.error("usage: node examples/try-labs.mjs SDK_DIST_FOLDER SERVICE_KEY");
  process.exit(2);
}
const { LabsClient, HostedLabs } = await import(`${dist}/index.js`);
const { connectTerminal } = await import(`${dist}/browser.js`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const secs = (t) => `${((Date.now() - t) / 1000).toFixed(1)} s`;
const client = new LabsClient({ baseUrl: process.env.LABS_URL ?? "http://127.0.0.1:9080/labs/v1", key });
const lab = {
  slug: "linux-users",
  topic: "linux",
  minutes: 20,
  machine: { name: "main", image: process.env.LABS_IMAGE ?? "file:///var/lib/labs-dev/images/ubuntu:24.04", memoryMb: 512 },
  setup: "useradd -m deploy && echo prepared > /root/setup-done",
  steps: [
    { id: "user", checks: [{ id: "deploy", label: "deploy exists", run: "id deploy", fail: "no deploy user" }] },
    {
      id: "answer",
      checks: [{ id: "file", label: "/root/answer exists", run: "test -f /root/answer", fail: "create /root/answer" }],
      mistakes: [{ when: "test -f /tmp/answer", say: "the answer is in /tmp, not /root" }],
    },
  ],
};
const hosted = new HostedLabs({ client, findLab: (slug) => (slug === lab.slug ? lab : null), versionOf: () => "e2e-1" });

async function untilReady(learner, view, every) {
  const t = Date.now();
  let last = "";
  while (view.state === "starting") {
    await sleep(every);
    view = await hosted.status(learner, view.id);
    const now = view.progress ? `${view.progress.step} ${view.progress.percent}% ${view.progress.detail ?? ""}` : view.state;
    if (now !== last) console.log(`    +${secs(t)} ${now}`);
    last = now;
  }
  return view;
}

let t = Date.now();
console.log("1. First session of the lab (makes its template):");
let one = await untilReady("learner-1", await hosted.start("learner-1", lab.slug), 500);
console.log(`   ${one.state} after ${secs(t)} ${one.error ?? ""}`);
if (one.state !== "ready") process.exit(1);

let r = await hosted.check("learner-1", one.id, ["user", "answer"]);
console.log("2. Checks on the server:", JSON.stringify(r.map((x) => ({ step: x.stepId, passed: x.passed }))));

const { url } = await hosted.terminal("learner-1", one.id, { cols: 100, rows: 30 });
const pty = await connectTerminal(url);
const reader = pty.output.getReader();
const dec = new TextDecoder();
let out = "";
const until = async (text) => {
  const deadline = Date.now() + 15000;
  while (!out.includes(text)) {
    if (Date.now() > deadline) throw new Error(`no ${text} in ${JSON.stringify(out.slice(-300))}`);
    const { value, done } = await reader.read();
    if (done) throw new Error("the terminal ended");
    out += dec.decode(value, { stream: true });
  }
};
await pty.write("touch /tmp/answer; echo step-$((40+2))\r");
await until("step-42");
r = await hosted.check("learner-1", one.id, ["answer"]);
console.log("3. Terminal: answer put in /tmp; the check says:", JSON.stringify(r[0].mistake));
pty.resize(120, 40);
await pty.write("touch /root/answer; echo host-$(hostname); cat /root/setup-done; stty size; exit 0\r");
const code = await pty.exited;
for (;;) {
  const { value, done } = await reader.read();
  if (done) break;
  out += dec.decode(value, { stream: true });
}
console.log(`   terminal exit ${code}; hostname main: ${out.includes("host-main")}; setup ran: ${out.includes("prepared")}; resized: ${out.includes("40 120")}`);
r = await hosted.check("learner-1", one.id, ["user", "answer"]);
console.log("   checks now:", JSON.stringify(r.map((x) => ({ step: x.stepId, passed: x.passed }))));

t = Date.now();
let two = await untilReady("learner-2", await hosted.start("learner-2", lab.slug), 200);
console.log(`4. Second learner, from the template: ${two.state} after ${secs(t)}`);
const iso = await hosted.check("learner-2", two.id, ["answer"]);
console.log("   learner 2 has learner 1's answer file:", iso[0].passed);
t = Date.now();
const ex = await client.exec(two.id, [{ script: "true" }, { script: "echo hi; exit 3" }]);
console.log(`   exec, 2 runs: ${Date.now() - t} ms`, JSON.stringify(ex.map((e) => [e.exit_code, e.output.trim()])));
try {
  await hosted.status("learner-2", one.id);
  console.log("   ownership: NOT refused");
} catch (e) {
  console.log("   learner 2 using learner 1's session id:", e.code);
}

t = Date.now();
let reset = await client.resetSession(one.id);
while (reset.state === "starting") {
  await sleep(200);
  reset = await client.getSession(one.id);
}
r = await hosted.check("learner-1", one.id, ["answer"]);
console.log(`5. Reset learner 1: ${reset.state} after ${secs(t)}; the answer file is gone: ${!r[0].passed}`);

t = Date.now();
let stopped = await client.stopSession(two.id);
await sleep(1500);
let again = await client.startSession(two.id);
while (again.state === "starting") {
  await sleep(200);
  again = await client.getSession(two.id);
}
console.log(`6. Stop and start learner 2 (boots its own disk): ${stopped.state} then ${again.state} after ${secs(t)}`);

await hosted.stop("learner-1", one.id);
await hosted.stop("learner-2", two.id);
console.log("7. Ended:", (await client.getSession(one.id)).state, (await client.getSession(two.id)).state);
