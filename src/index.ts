// For a learning platform's server. The browser part is "@community-cloud/labs/browser".
// Sandboxes is the sandbox API's client: throw-away microVMs for AI agents.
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
export { Sandbox, SandboxError, SandboxFiles, Sandboxes, SandboxSecrets, SandboxVolumes, TemplateBuildError } from "./sandbox.ts";
export type {
  CreateOptions,
  CreateSandboxRequest,
  ExecOptions as SandboxExecOptions,
  ExecResult as SandboxExecResult,
  FileEntry,
  PreviewOptions,
  SandboxData,
  SandboxErrorCode,
  SandboxesOptions,
  SandboxInternet,
  SandboxPreview,
  SandboxSecret,
  SandboxState,
  SandboxTemplate,
  SandboxTemplateName,
  SandboxVolume,
  SandboxTerminal,
  BuildTemplateRequest,
  TemplateVersion,
  YourTemplate,
} from "./sandbox.ts";
