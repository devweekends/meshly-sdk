// For a learning platform's server. The browser part is "@community-cloud/labs/browser".
export { LabsClient } from "./client.ts";
export type { LabsClientOptions, WaitOptions } from "./client.ts";
export { LabsError, errorFromResponse } from "./errors.ts";
export type { LabsErrorCode } from "./errors.ts";
export { LIMITS } from "./types.ts";
export type * from "./types.ts";
export { CHECK_SECONDS, HostedLabs, checkLab, runSteps, sessionView, toSessionRequest } from "./edorax.ts";
export { solutionRuns, verifyLab } from "./verify.ts";
export type { VerifyOptions, VerifyResult } from "./verify.ts";
export type {
  EdoraxCheck,
  EdoraxExtraMachine,
  EdoraxLab,
  EdoraxMachine,
  EdoraxMistake,
  EdoraxStep,
  HostedLabsOptions,
  SessionOptions,
  SessionView,
  StepResult,
} from "./edorax.ts";
