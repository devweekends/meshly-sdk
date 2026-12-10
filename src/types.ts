// The Labs API's types, as in contracts/labs-api.yaml.

export type SessionState = "starting" | "ready" | "stopped" | "failed" | "expired" | "ended";
export type ProgressStep = "queued" | "image" | "place" | "boot" | "setup" | "ready";
export type MachineState = "creating" | "running" | "stopped" | "failed";
export type Capability = "SYS_CHROOT" | "NET_BIND_SERVICE" | "AUDIT_WRITE" | "NET_ADMIN";

export interface LabRef {
  slug: string;
  /** The platform's version or content hash of the lab. */
  version?: string;
}

export interface MachineSpec {
  /** Its hostname, also the name other machines reach it by. */
  name: string;
  /** The machine terminals and runs default to. Exactly one machine has it. */
  main?: boolean;
  /** An OCI image pinned by tag or digest, or an image id from bakeImage. */
  image: string;
  packages?: string[];
  /** Run as root once per image, after the packages, with network. */
  build?: string;
  /** Run as root once when the machine is first created. */
  setup?: string;
  /** Run as root each time the machine starts. */
  boot?: string;
  /** Run as root just before the machine stops. */
  shutdown?: string;
  memory_mb?: number;
  cpus?: number;
  pids?: number;
  capabilities?: Capability[];
  sudo?: boolean;
  /** The machine runs its own engines (Docker, Kubernetes). */
  vm?: boolean;
}

export interface SessionRequest {
  lab: LabRef;
  /** The platform's own id for the learner. Opaque: never a name or an email. */
  learner: string;
  machines: MachineSpec[];
  network?: "none" | "private";
  time_limit_seconds?: number;
  idle_seconds?: number;
  /** One lab at a time for this learner: their live sessions of other labs end first. */
  exclusive?: boolean;
}

export interface Progress {
  step: ProgressStep;
  percent: number;
  detail?: string;
}

export interface MachineStatus {
  name: string;
  main: boolean;
  state: MachineState;
}

export interface Session {
  id: string;
  lab: LabRef;
  learner: string;
  state: SessionState;
  progress?: Progress;
  machines: MachineStatus[];
  created_at: string;
  expires_at: string;
  last_active_at?: string;
  error?: string;
}

export interface ExecRun {
  /** The main machine when left out. */
  machine?: string;
  script: string;
  timeout_seconds?: number;
  user?: string;
}

export interface ExecResult {
  /** -1 when the run timed out, could not start or did not run. */
  exit_code: number;
  timed_out: boolean;
  /** Standard output and error together, at most 4096 bytes (the end is kept). */
  output: string;
  duration_ms: number;
  /**
   * Set when the call had too little of its 25 seconds left to start this run
   * with its whole time limit: it did not run, nor did any run after it. Send
   * them again in a new call (LabsClient.execAll does).
   */
  not_run?: boolean;
}

export interface TerminalRequest {
  machine?: string;
  cols?: number;
  rows?: number;
}

export interface Terminal {
  /** The wss:// address the browser opens. Works once, within 60 seconds. */
  url: string;
  expires_at: string;
}

export interface ImageRequest {
  image: string;
  packages?: string[];
  build?: string;
}

export interface Image {
  id: string;
  state: "building" | "ready" | "failed";
  arches?: ("amd64" | "arm64")[];
  error?: string;
}

export type ErrorCode =
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "not_ready"
  | "conflict"
  | "gone"
  | "rate_limited"
  | "no_capacity"
  | "not_implemented"
  | "internal";

/** The limits the API enforces. Machines follow Edorax's own (SHELL_MACHINE_LIMITS). */
export const LIMITS = {
  machines: 5,
  /** Memory in MB for a machine without vm. */
  memoryMb: [128, 2048] as const,
  /** Memory in MB for a machine with vm. */
  vmMemoryMb: [128, 4096] as const,
  cpus: [0.5, 2] as const,
  pids: [32, 1024] as const,
  capabilities: ["SYS_CHROOT", "NET_BIND_SERVICE", "AUDIT_WRITE", "NET_ADMIN"] as const,
  scriptBytes: 65536,
  execRuns: 64,
  execTimeoutSeconds: 60,
  timeLimitSeconds: [300, 14400] as const,
  idleSeconds: [60, 3600] as const,
};
