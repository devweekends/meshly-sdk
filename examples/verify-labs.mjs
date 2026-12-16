// Runs labs end to end on Community Cloud and says which pass, the way
// Edorax's own `pnpm labs:verify` does for the browser: setup, then each
// step's checks before and after its solution; then (unless told not to) a
// stop and a start, after which every step must still pass, and a warning for
// any listed mistake that fires on a solved machine. One lab at a time.
//
// Lab files are JSON (this package reads no YAML): convert Edorax-core's
// labs/shell with scripts/labs-yaml-to-json.py, and give the folder it wrote
// to run the labs in the app's order (its index.json). From this repository's
// root, after
// npm run build:
//
//   LABS_KEY=cck_... node examples/verify-labs.mjs [options] FOLDER|LAB.json ...
//
//   --topic linux,docker   only these topics
//   --only SLUG,SLUG       only these labs
//   --from SLUG            start at this lab (to go on after a stop)
//   --out FILE             write every lab's result to FILE as JSON, after each lab
//   --no-restart           don't stop and start each lab at the end
//   --strict-restart       a check a restart undid fails the lab (else a warning)
//   --no-mistakes          don't ask the listed mistakes
//   --start-minutes N      the longest a lab may take to start (default 15:
//                          a lab's first start makes its template)
//
// LABS_URL changes the API's address (default http://127.0.0.1:9080/labs/v1).
// VERBOSE=1 prints each step's progress.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const usage = "usage: LABS_KEY=cck_... node examples/verify-labs.mjs [--topic T,T] [--only S,S] [--from S] [--out FILE] [--no-restart] [--strict-restart] [--no-mistakes] [--start-minutes N] FOLDER|LAB.json ...";
const args = process.argv.slice(2);
const opts = { topics: null, only: null, from: "", out: "", restart: true, strictRestart: false, mistakes: true, startMinutes: 15 };
const paths = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const value = () => {
    const v = args[++i];
    if (v === undefined) {
      console.error(`${a} needs a value\n${usage}`);
      process.exit(2);
    }
    return v;
  };
  if (a === "--topic") opts.topics = new Set(value().split(","));
  else if (a === "--only") opts.only = new Set(value().split(","));
  else if (a === "--from") opts.from = value();
  else if (a === "--out") opts.out = value();
  else if (a === "--no-restart") opts.restart = false;
  else if (a === "--strict-restart") opts.strictRestart = true;
  else if (a === "--no-mistakes") opts.mistakes = false;
  else if (a === "--start-minutes") opts.startMinutes = Number(value());
  else if (a.startsWith("--")) {
    console.error(`unknown option ${a}\n${usage}`);
    process.exit(2);
  } else paths.push(a);
}
const key = process.env.LABS_KEY ?? "";
if (!key || !paths.length) {
  console.error(usage);
  process.exit(2);
}

// The labs, in order: a folder's index.json when it has one, else its files by name.
const files = [];
for (const path of paths) {
  if (!statSync(path).isDirectory()) {
    files.push(path);
    continue;
  }
  const index = join(path, "index.json");
  const slugs = existsSync(index)
    ? JSON.parse(readFileSync(index, "utf8"))
    : readdirSync(path).filter((f) => f.endsWith(".json")).sort().map((f) => f.slice(0, -5));
  for (const slug of slugs) files.push(join(path, `${slug}.json`));
}
let labs = files.map((file) => JSON.parse(readFileSync(file, "utf8")));
if (opts.topics) labs = labs.filter((lab) => opts.topics.has(lab.topic));
if (opts.only) labs = labs.filter((lab) => opts.only.has(lab.slug));
if (opts.from) {
  const at = labs.findIndex((lab) => lab.slug === opts.from);
  if (at < 0) {
    console.error(`--from: no lab ${opts.from} among the chosen labs`);
    process.exit(2);
  }
  labs = labs.slice(at);
}

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const { LabsClient, verifyLab } = await import(join(dist, "index.js"));
const client = new LabsClient({ baseUrl: process.env.LABS_URL ?? "http://127.0.0.1:9080/labs/v1", key });

// Stopped (Ctrl-C), the run deletes the session it is in, so the lab machine
// doesn't keep it.
let current = "";
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    if (current) await client.deleteSession(current).catch(() => undefined);
    console.log(`\nstopped${current ? `; deleted the session ${current}` : ""}`);
    process.exit(130);
  });
}

const results = [];
const began = Date.now();
for (const [i, lab] of labs.entries()) {
  process.stdout.write(`[${i + 1}/${labs.length}] ${lab.slug} ... `);
  const r = await verifyLab(client, lab, {
    restart: opts.restart,
    strictRestart: opts.strictRestart,
    mistakes: opts.mistakes,
    startTimeoutMs: opts.startMinutes * 60_000,
    log: process.env.VERBOSE ? (line) => console.log(`\n  ${line}`) : undefined,
    onSession: (id) => (current = id),
  });
  results.push({ ...r, topic: lab.topic ?? "" });
  const restart = r.restartSeconds ? `, restarted in ${r.restartSeconds.toFixed(1)} s` : "";
  console.log(
    `${r.ok ? "PASS" : "FAIL"} (started in ${r.startSeconds.toFixed(1)} s${restart}, done in ${r.seconds.toFixed(1)} s)` +
      r.problems.map((p) => `\n  - ${p}`).join("") +
      r.warnings.map((w) => `\n  ! ${w}`).join(""),
  );
  if (opts.out) writeFileSync(opts.out, JSON.stringify(results, null, 2) + "\n");
}

const byTopic = new Map();
for (const r of results) {
  const t = byTopic.get(r.topic) ?? { pass: 0, all: 0 };
  t.all += 1;
  if (r.ok) t.pass += 1;
  byTopic.set(r.topic, t);
}
const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed} of ${results.length} labs pass on Community Cloud, in ${((Date.now() - began) / 60_000).toFixed(1)} minutes`);
for (const [topic, t] of byTopic) console.log(`  ${topic || "(no topic)"}: ${t.pass} of ${t.all}`);
process.exit(passed === results.length ? 0 : 1);
