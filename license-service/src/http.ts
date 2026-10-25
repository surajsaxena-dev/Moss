/**
 * The answers of the service, its errors, and the checks of each input.
 *
 * - An answer is JSON, never cached.
 * - An error is { error: { code, message } }, with a short message in plain words.
 * - Each input is checked here, at the edge. A bad input is E_INPUT (400).
 */

export type ErrorCode =
  | 'E_INPUT'
  | 'E_RATE'
  | 'E_SESSION'
  | 'E_FORBIDDEN'
  | 'E_NOT_FOUND'
  | 'E_EXISTS'
  | 'E_ADMIN'
  | 'E_EXPIRED'
  | 'E_METHOD'
  | 'E_SERVER';

const BASE_HEADERS: Record<string, string> = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

/** An error that the router turns into an answer. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  readonly headers: Record<string, string>;
  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    headers: Record<string, string> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8' },
  });
}

export function empty(status = 204): Response {
  return new Response(null, { status, headers: BASE_HEADERS });
}

export function errorResponse(e: HttpError): Response {
  return new Response(JSON.stringify({ error: { code: e.code, message: e.message } }), {
    status: e.status,
    headers: { ...BASE_HEADERS, ...e.headers, 'content-type': 'application/json; charset=utf-8' },
  });
}

/** A small HTML page. It loads nothing, runs no script and cannot sit in a frame. */
export function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      ...BASE_HEADERS,
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
      'x-frame-options': 'DENY',
    },
  });
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export const bad = (message: string) => new HttpError(400, 'E_INPUT', message);

/** The largest body that the service reads. Each body of the API is small. */
const MAX_BODY = 4096;

/** The JSON object of a request body. Each key must be in `allowed`. */
export async function readBody(
  request: Request,
  allowed: readonly string[],
): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get('content-length') ?? '0');
  if (length > MAX_BODY) throw bad('The body is too large.');
  const text = await request.text();
  if (text.length > MAX_BODY) throw bad('The body is too large.');
  let body: unknown;
  try {
    body = text === '' ? {} : JSON.parse(text);
  } catch {
    throw bad('The body is not JSON.');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw bad('The body is not a JSON object.');
  }
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw bad(`The body has an unknown field: ${key.slice(0, 40)}.`);
  }
  return body as Record<string, unknown>;
}

// The shapes of the ids and the secrets.
export const ACCOUNT_ID = /^acc_[0-9a-f]{24}$/;
export const REQUEST_ID = /^req_[A-Za-z0-9_-]{22}$/;
/** A random secret: 32 bytes in base64url, with no padding. */
export const SECRET = /^[A-Za-z0-9_-]{43}$/;
export const APP_ID = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const EMAIL = /^[a-z0-9._%+-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;

/** A lowercase email of a sane shape, or E_INPUT. */
export function emailOf(value: unknown): string {
  if (typeof value !== 'string') throw bad('The email is missing.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) throw bad('The email is not valid.');
  return email;
}

/** One value of a list, or E_INPUT. */
export function oneOf<T extends string>(value: unknown, list: readonly T[], name: string): T {
  if (typeof value !== 'string' || !(list as readonly string[]).includes(value)) {
    throw bad(`The ${name} must be one of: ${list.join(', ')}.`);
  }
  return value as T;
}

/** A string that matches a shape, or E_INPUT. */
export function shaped(value: unknown, shape: RegExp, name: string): string {
  if (typeof value !== 'string' || !shape.test(value)) throw bad(`The ${name} is not valid.`);
  return value;
}

/** Printable text, with no control characters, of at most `max` characters. */
export function textOf(value: unknown, name: string, max: number, min = 0): string {
  if (typeof value !== 'string') throw bad(`The ${name} is missing.`);
  const text = value.trim();
  // biome-ignore lint/suspicious/noControlCharactersInRegex: this rejects control characters.
  if (text.length < min || text.length > max || /[\u0000-\u001f\u007f]/.test(text)) {
    throw bad(`The ${name} must be ${min}-${max} plain characters.`);
  }
  return text;
}

/** The page size of a list: 1-100, 50 when it is not given. */
export function limitOf(value: string | null): number {
  if (value === null || value === '') return 50;
  if (!/^\d{1,3}$/.test(value)) throw bad('The limit must be a number from 1 to 100.');
  const n = Number(value);
  if (n < 1 || n > 100) throw bad('The limit must be a number from 1 to 100.');
  return n;
}

/** A list cursor: a positive whole number, or null. */
export function cursorOf(value: string | null): number | null {
  if (value === null || value === '') return null;
  if (!/^[1-9]\d{0,15}$/.test(value)) throw bad('The cursor is not valid.');
  return Number(value);
}

/** The session token of the Authorization header, or null. */
export function bearerOf(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
  return match?.[1] ?? null;
}
