/**
 * The single place an exception becomes an HTTP response.
 *
 * Everything leaves the API as the shared `ApiErrorBody`:
 * `{ error: { code, message, details? } }`. Unknown failures are logged in
 * full and answered with a generic message, so internals never leak.
 */

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError, type ZodType } from 'zod';

import type { ApiErrorBody, ErrorCode } from '@ferrum-nexus/shared';

import { NexusError, isNexusError } from '../lib/errors.js';
import { findNulPath } from '../lib/nul-character.js';
import { sanitizeUrlForLog } from '../lib/sanitize-url-for-log.js';
import { isApiRequest } from './api-route.js';

/** Turn a `ZodError` into `VALIDATION_FAILED` with per-field issue details. */
export function fromZodError(error: ZodError, message = 'Request validation failed'): NexusError {
  const details = error.issues.flatMap((issue) => {
    // Zod attaches unknown keys to the containing object. Expand them so the
    // client can identify each rejected field, including nested array items.
    const paths =
      issue.code === 'unrecognized_keys'
        ? issue.keys.map((key) => [...issue.path, key])
        : [issue.path];
    return paths.map((path) => ({
      path: path.join('.'),
      code: issue.code,
      // Zod's unknown-key message lists every key; repeating it per path is quadratic.
      message: issue.code === 'unrecognized_keys' ? 'Unrecognized key' : issue.message,
    }));
  });
  return new NexusError('VALIDATION_FAILED', message, details);
}

/**
 * Request fields whose value is only ever hashed (or compared with a hash),
 * never stored as text, so U+0000 in them is no store's problem. Refusing it
 * would lock out an account whose password an earlier release accepted with
 * one.
 */
const HASHED_FIELDS: ReadonlySet<string> = new Set([
  'password',
  'current_password',
  'new_password',
]);

/** `VALIDATION_FAILED` for a value {@link findNulPath} found U+0000 in. */
export function nulCharacterError(path: string, message?: string): NexusError {
  return new NexusError('VALIDATION_FAILED', message ?? 'Request validation failed', [
    { path, code: 'invalid_string', message: 'Must not contain the NUL character (U+0000)' },
  ]);
}

/**
 * Validate `data` against `schema`, throwing `VALIDATION_FAILED` with
 * field-level details instead of a raw `ZodError`. Every route body, query and
 * params object goes through this, so it is also where U+0000 is refused in
 * any string or key ({@link findNulPath}): in the request as sent, before the
 * schema strips a key it does not know (so a misspelt filter carrying U+0000
 * is refused rather than silently dropped), and in the parsed result. Not in
 * the {@link HASHED_FIELDS}.
 */
export function parseOrThrow<T>(schema: ZodType<T>, data: unknown, message?: string): T {
  const sent = findNulPath(data, HASHED_FIELDS);
  if (sent !== null) throw nulCharacterError(sent, message);
  const result = schema.safeParse(data);
  if (!result.success) throw fromZodError(result.error, message);
  const nul = findNulPath(result.data, HASHED_FIELDS);
  if (nul !== null) throw nulCharacterError(nul, message);
  return result.data;
}

/**
 * {@link parseOrThrow} for a route that answers a malformed request itself
 * (a redirect rather than an error body): the parsed value, or `null` when it
 * fails the schema or carries U+0000.
 */
export function parseOrNull<T>(schema: ZodType<T>, data: unknown): T | null {
  if (findNulPath(data, HASHED_FIELDS) !== null) return null;
  const result = schema.safeParse(data);
  return result.success && findNulPath(result.data, HASHED_FIELDS) === null ? result.data : null;
}

/**
 * Whether a database refused a value for a character it cannot store:
 * PostgreSQL's SQLSTATE `22021` (`character_not_in_repertoire`, which U+0000
 * in `TEXT` raises), on the error or a cause it wraps.
 */
function isUnstorableCharacter(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    if ((current as { code?: unknown }).code === '22021') return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Map a Fastify/HTTP status onto the closest shared error code. */
function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
    case 413:
    case 415:
    case 422:
      return 'VALIDATION_FAILED';
    case 401:
      return 'UNAUTHORIZED';
    case 403:
      return 'FORBIDDEN';
    case 404:
      return 'NOT_FOUND';
    case 409:
      return 'CONFLICT';
    case 429:
      return 'RATE_LIMITED';
    default:
      return 'INTERNAL';
  }
}

function body(error: NexusError): ApiErrorBody {
  return { error: error.toBody() };
}

/** JSON 404 shared by unmatched API routes and missing SPA assets. */
function sendNotFound(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply
    .status(404)
    .header('cache-control', 'no-store')
    .send(body(new NexusError('NOT_FOUND', `Route ${request.method} ${request.url} not found`)));
}

/**
 * Let Fastify match the API boundary even when no endpoint matches. Register
 * after the platform hooks so these routes inherit CSRF and cache controls.
 * Static and parameter routes take priority over the wildcard. No independent
 * URL decoder can turn encoded separators, double encoding or dot segments
 * into a different routing decision here.
 */
export function registerApiNotFoundRoutes(app: FastifyInstance): void {
  app.all('/api', sendNotFound);
  app.all('/api/*', sendNotFound);
}

/** Router errors occur before the ordinary request hooks can run. */
export function handleFrameworkError(
  error: FastifyError,
  _request: FastifyRequest,
  reply: FastifyReply,
): void {
  reply.header('cache-control', 'no-store');
  if (error.code === 'FST_ERR_BAD_URL') {
    reply.status(400).send(body(new NexusError('VALIDATION_FAILED', 'Malformed request path')));
    return;
  }
  reply.send(error);
}

/** Normalise any thrown value into a {@link NexusError}. */
export function toNexusError(error: unknown): NexusError {
  if (isNexusError(error)) return error;
  if (error instanceof ZodError) return fromZodError(error);
  // A backstop: a request value that reached PostgreSQL without passing
  // `parseOrThrow` is the client's error, not the server's.
  if (isUnstorableCharacter(error)) {
    return new NexusError(
      'VALIDATION_FAILED',
      'Request contains a character that cannot be stored',
    );
  }

  const fastifyError = error as Partial<FastifyError> & { statusCode?: number };
  const status = typeof fastifyError.statusCode === 'number' ? fastifyError.statusCode : 500;
  if (status < 500) {
    const code = codeForStatus(status);
    const message =
      typeof fastifyError.message === 'string' && fastifyError.message.length > 0
        ? fastifyError.message
        : 'Request could not be processed';
    return new NexusError(code, message);
  }
  return new NexusError('INTERNAL', 'Internal server error', undefined, { cause: error });
}

/** Options for {@link registerErrorHandler}. */
export interface ErrorHandlerOptions {
  /**
   * Called for non-`/api` 404s when the SPA is being served, so client-side
   * routes fall back to `index.html`. `/api` 404s always answer with JSON.
   */
  spaFallback?: (request: FastifyRequest, reply: FastifyReply) => unknown;
}

/**
 * Install the error and not-found handlers.
 *
 * `/api/*` 404s answer with the JSON error body; everything else falls through
 * to `options.spaFallback` when one is supplied.
 */
export function registerErrorHandler(
  app: FastifyInstance,
  options: ErrorHandlerOptions = {},
): void {
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    const nexusError = toNexusError(error);

    if (nexusError.statusCode >= 500) {
      request.log.error(
        { err: error, url: sanitizeUrlForLog(request.url) },
        'Unhandled server error',
      );
    } else {
      request.log.debug(
        {
          code: nexusError.code,
          status: nexusError.statusCode,
          url: sanitizeUrlForLog(request.url),
        },
        'Request failed',
      );
    }

    return reply
      .status(nexusError.statusCode)
      .header('cache-control', 'no-store')
      .send(body(nexusError));
  });

  app.setNotFoundHandler((request: FastifyRequest, reply: FastifyReply) => {
    // The SPA fallback only applies to navigations (GET, no file extension in
    // the last path segment); a missing hashed asset must 404 so a stale
    // index.html fails fast instead of executing HTML as a module script.
    const path = request.url.split('?')[0] ?? '';
    const lastSegment = path.slice(path.lastIndexOf('/') + 1);
    const looksLikeAsset = lastSegment.includes('.');
    if (
      options.spaFallback &&
      request.method === 'GET' &&
      !isApiRequest(request) &&
      !looksLikeAsset
    ) {
      return options.spaFallback(request, reply);
    }
    return sendNotFound(request, reply);
  });
}
