/**
 * The error of a call to Enigma. It has the code of the engine ("E_DENIED",
 * "E_NOT_FOUND", "E_TIMEOUT" ...), a message for people, and details that a
 * screen can read, for example `{ consent: 'needed', scope: 'write' }`.
 */
export class KernelCallError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown> | undefined;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** The error that a transport gives: `{ code, message, details }`. */
export interface WireError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

function isWireError(value: unknown): value is WireError {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.code === 'string' && typeof v.message === 'string';
}

/** Any failure of a transport, as a KernelCallError. */
export function toCallError(error: unknown): KernelCallError {
  if (error instanceof KernelCallError) return error;
  if (isWireError(error)) {
    const d = (error as { details?: unknown }).details;
    return new KernelCallError(
      error.code,
      error.message,
      d && typeof d === 'object' ? (d as Record<string, unknown>) : undefined,
    );
  }
  if (error instanceof Error) return new KernelCallError('E_INTERNAL', error.message);
  return new KernelCallError('E_INTERNAL', typeof error === 'string' ? error : 'The call failed.');
}
