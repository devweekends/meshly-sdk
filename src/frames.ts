// The terminal WebSocket's frames: one type byte, then the payload. The same
// frames as the dashboard's VPS terminal (proto.TermData, TermResize, TermExit
// in meshly-control-plane's pkg/proto/proto.go).

/** Bytes typed (browser to machine) or printed (machine to browser). */
export const TERM_DATA = 0;
/** Browser to machine: JSON {"cols": N, "rows": N}. */
export const TERM_RESIZE = 1;
/** Machine to browser: JSON {"code": N}. The shell ended. */
export const TERM_EXIT = 3;

export function encodeFrame(type: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(1 + payload.length);
  frame[0] = type;
  frame.set(payload, 1);
  return frame;
}

export function decodeFrame(data: ArrayBuffer | Uint8Array): { type: number; payload: Uint8Array } | null {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const type = bytes[0];
  if (type === undefined) return null;
  return { type, payload: bytes.subarray(1) };
}
