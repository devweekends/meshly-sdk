import type { ErrorCode } from "./types.ts";

/** Why a call failed: an error answer from the API, or no answer at all. */
export type LabsErrorCode = ErrorCode | "network" | "timeout";

/** A call to the Labs API that did not succeed. */
export class LabsError extends Error {
  /** The HTTP status, or 0 when there was no answer. */
  readonly status: number;
  readonly code: LabsErrorCode;
  /** The field at fault, for invalid_request. */
  readonly field: string | undefined;
  /** Seconds to wait before trying again (429 and 503). */
  readonly retryAfter: number | undefined;

  constructor(message: string, status: number, code: LabsErrorCode, field?: string, retryAfter?: number) {
    super(message);
    this.name = "LabsError";
    this.status = status;
    this.code = code;
    this.field = field;
    this.retryAfter = retryAfter;
  }
}

const KNOWN: ReadonlySet<string> = new Set<ErrorCode>([
  "invalid_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "not_ready",
  "conflict",
  "gone",
  "rate_limited",
  "no_capacity",
  "not_implemented",
  "internal",
]);

function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return "invalid_request";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 410:
      return "gone";
    case 429:
      return "rate_limited";
    case 501:
      return "not_implemented";
    case 503:
      return "no_capacity";
    default:
      return "internal";
  }
}

/** The LabsError for an answer that was not a success. */
export async function errorFromResponse(res: Response): Promise<LabsError> {
  let message = `The Labs API answered ${res.status}`;
  let code: ErrorCode = codeForStatus(res.status);
  let field: string | undefined;
  try {
    const body: unknown = await res.json();
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      if (typeof b.error === "string" && b.error) message = b.error;
      if (typeof b.code === "string" && KNOWN.has(b.code)) code = b.code as ErrorCode;
      if (typeof b.field === "string") field = b.field;
    }
  } catch {
    // Not JSON: keep the status's code.
  }
  const header = res.headers.get("retry-after");
  const seconds = header === null ? NaN : Number(header);
  return new LabsError(message, res.status, code, field, Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined);
}
