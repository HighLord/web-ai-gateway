/**
 * One error vocabulary for the whole gateway. Adapters throw ProviderError; the HTTP layer
 * renders it in whichever API dialect the caller used.
 */

export const PROVIDER_ERROR_CODES = Object.freeze({
  context_length_exceeded: { status: 400, type: 'invalid_request_error' },
  invalid_request: { status: 400, type: 'invalid_request_error' },
  queue_full: { status: 429, type: 'rate_limit_error' },
  usage_limit_reached: { status: 429, type: 'rate_limit_error' },
  captcha_required: { status: 503, type: 'provider_unavailable' },
  session_expired: { status: 503, type: 'provider_unavailable' },
  provider_auth_required: { status: 503, type: 'provider_unavailable' },
  provider_unavailable: { status: 503, type: 'provider_unavailable' },
  transport_not_implemented: { status: 503, type: 'provider_unavailable' },
  timeout: { status: 504, type: 'timeout_error' },
  empty_answer: { status: 502, type: 'provider_error' },
  chunk_not_acknowledged: { status: 502, type: 'provider_error' },
  provider_error: { status: 502, type: 'provider_error' },
});

const DEFAULT_RETRY_AFTER_SECONDS = 5;
const RETRYABLE_CODES = new Set(['queue_full', 'usage_limit_reached', 'captcha_required']);

export class ProviderError extends Error {
  /**
   * @param {string} code  key of PROVIDER_ERROR_CODES
   * @param {string} message  what happened, in plain words
   * @param {{action?: string, retryAfterSec?: number, provider?: string, status?: number}} [extra]
   *   action: what the user can do about it (shown in the dashboard and in the error body)
   */
  constructor(code, message, extra = {}) {
    super(message);
    const known = PROVIDER_ERROR_CODES[code] ?? PROVIDER_ERROR_CODES.provider_error;
    this.name = 'ProviderError';
    this.code = code;
    this.status = extra.status ?? known.status;
    this.type = known.type;
    this.action = extra.action;
    this.provider = extra.provider;
    if (RETRYABLE_CODES.has(code) || extra.retryAfterSec !== undefined) {
      this.retryAfterSec = extra.retryAfterSec ?? DEFAULT_RETRY_AFTER_SECONDS;
    }
  }
}

/** A malformed or unsupported client request (always the caller's fault). */
export class RequestError extends Error {
  constructor(message, { status = 400, code = 'invalid_request', param = null } = {}) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.type = 'invalid_request_error';
    this.code = code;
    this.param = param;
  }
}

const ANTHROPIC_TYPES_BY_STATUS = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  529: 'overloaded_error',
};

export function statusOf(error) {
  return Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500;
}

/** Response body for `error` in the shape the given dialect's SDKs expect. */
export function errorBody(error, dialect) {
  const status = statusOf(error);
  const message = error?.message || 'Internal error';
  if (dialect === 'anthropic') {
    return { type: 'error', error: { type: ANTHROPIC_TYPES_BY_STATUS[status] ?? 'api_error', message } };
  }
  const body = { message, type: error?.type ?? (status >= 500 ? 'server_error' : 'invalid_request_error'), param: error?.param ?? null, code: error?.code ?? null };
  if (error?.action) body.action = error.action;
  return { error: body };
}

/** Headers worth sending with an error response (Retry-After for rate limits). */
export function errorHeaders(error) {
  return error?.retryAfterSec ? { 'Retry-After': String(error.retryAfterSec) } : {};
}
