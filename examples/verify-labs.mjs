// Runs labs end to end on Community Cloud and says which pass, the way
// Edorax's own `pnpm labs:verify` does for the browser: setup, then each
// step's checks before and after its solution. Lab files are JSON here (this
// package reads no YAML); Edorax's script can call verifyLab with the labs it
// loads itself. From sdk/labs-js, after npm run build:
//
//   node examples/verify-labs.mjs "$PWD/dist" cck_... lab1.json lab2.json ...
//
// LABS_URL changes the API's address (default http://127.0.0.1:9080/labs/v1).
import { readFileSync } from "node:fs";

const [dist, key, ...files] = process.argv.slice(2);
if (!dist || !key || !files.length) {
  console.error("usage: node examples/verify-labs.mjs SDK_DIST_FOLDER SERVICE_KEY LAB.json ...");
  process.exit(2);
}
const { LabsClient, verifyLab } = await import(`${dist}/index.js`);
const client = new LabsClient({ baseUrl: process.env.LABS_URL ?? "http://127.0.0.1:9080/labs/v1", key });

let failed = 0;
for (const file of files) {
  const lab = JSON.parse(readFileSync(file, "utf8"));
  const r = await verifyLab(client, lab, { log: process.env.VERBOSE ? (line) => console.log(`  ${line}`) : undefined });
  if (!r.ok) failed += 1;
  const times = `started in ${r.startSeconds.toFixed(1)} s, done in ${r.seconds.toFixed(1)} s`;
  console.log(`${r.ok ? "PASS" : "FAIL"} ${r.slug} (${times})${r.problems.map((p) => `\n  - ${p}`).join("")}`);
}
console.log(`${files.length - failed} of ${files.length} labs pass on Community Cloud`);
process.exit(failed ? 1 : 0);
