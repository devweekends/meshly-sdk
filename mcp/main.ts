// Starts the sandbox MCP server (server.ts) on stdin and stdout, for an AI
// agent such as Claude Code. Node 22.18 or later runs it as it is:
//
//   claude mcp add meshly-sandboxes --env MESHLY_SANDBOX_KEY=sbk_... -- node /path/to/sdk/labs-js/mcp/main.ts
//
// MESHLY_SANDBOX_KEY is a sandbox key from the dashboard's Sandboxes page.
// MESHLY_SANDBOX_URL is the API's address, https://meshlycloud.com/sandbox/v1
// unless it says otherwise. Its own messages go to stderr: stdout carries MCP.

import { Sandboxes } from "../src/index.ts";
import { SERVER_NAME, serve } from "./server.ts";

const key = process.env.MESHLY_SANDBOX_KEY?.trim() ?? "";
const baseUrl = process.env.MESHLY_SANDBOX_URL?.trim() || "https://meshlycloud.com/sandbox/v1";
const log = (m: string) => process.stderr.write(m + "\n");

if (!key) log(`${SERVER_NAME}: MESHLY_SANDBOX_KEY is not set: its tools will say so until it is`);
// A stop signal ends the input, so the sandboxes it started are ended first.
for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => process.stdin.destroy());

await serve({ input: process.stdin, output: process.stdout, api: key ? new Sandboxes({ baseUrl, key }) : undefined, log });
process.exit(0);
