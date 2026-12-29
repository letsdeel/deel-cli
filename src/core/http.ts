// HTTP transport as a swappable interface with a composable middleware chain.
// Cross-cutting concerns (auth header, version, request-id, retry, logging) are
// middlewares — the executor just builds a request and calls the composed transport.

import { CliError, markNotSent } from "./errors.ts";
import { redactHeaders } from "./auth.ts";
import { isCertError, TLS_HINT, installCaTrust } from "./tls.ts";
import type { Logger } from "./logging.ts";
import { bodyLoggingEnabled, maskMarkedFields, maskUrlQuery } from "./logging.ts";
import type { CliParam } from "../types.ts";
import { HEADER, HTTP_TIMEOUT_MS, RETRY_MAX_ATTEMPTS, RETRY_BASE_DELAY_MS } from "./constants.ts";

export type HttpRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: BodyInit | null;
  timeoutMs?: number;
  retryable?: boolean;
  meta?: Record<string, unknown>; // extra fields for logging (command, idempotency key, ...)
  // Never log the response body, not even under --log-bodies: it carries data under keys the log can't mask.
  omitBodyFromLog?: boolean;
  responseFields?: CliParam[]; // the endpoint's response fields, so the log masks the ones the spec marks sensitive
};

export type HttpResponse = {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
};

export type Transport = (request: HttpRequest) => Promise<HttpResponse>;
export type Middleware = (next: Transport) => Transport;

// Compose so the first middleware is the outermost wrapper.
export function compose(base: Transport, ...middlewares: Middleware[]): Transport {
  return middlewares.reduceRight((next, middleware) => middleware(next), base);
}

function headersToObject(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, name) => (result[name] = value));
  return result;
}

// `cause.code` values of a fetch that failed before any byte reached the server.
const NOT_SENT_CAUSES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

// Base transport: one real fetch, with a timeout. No retries/headers here.
export const fetchTransport: Transport = async (request) => {
  installCaTrust(); // trust the OS store (once) before the first request
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? HTTP_TIMEOUT_MS);
  try {
    const response = await fetch(request.url, { method: request.method, headers: request.headers, body: request.body ?? undefined, signal: controller.signal });
    const text = await response.text();
    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    return { status: response.status, headers: headersToObject(response.headers), text, json };
  } catch (error) {
    const failure = error as Error;
    if (failure.name === "AbortError") throw new CliError("network.timeout", `Request timed out: ${request.method} ${maskUrlQuery(request.url)}`);
    if (isCertError(error)) throw new CliError("network.tls", `TLS verification failed: ${maskUrlQuery(request.url)}`, TLS_HINT);
    const networkError = new CliError("network.error", `Network error: ${failure.message}`);
    // The name didn't resolve or the connection was refused: nothing reached the server.
    if (NOT_SENT_CAUSES.has(String((failure as { cause?: { code?: unknown } }).cause?.code))) markNotSent(networkError);
    throw networkError;
  } finally {
    clearTimeout(timer);
  }
};

// ---------------- middlewares ----------------

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:";
  } catch {
    return false;
  }
}

// Resolves the bearer token at send time, so an OAuth access token can be refreshed first.
export type TokenProvider = () => Promise<string | null>;

// Attach the bearer token (a static string or an async provider), but never over a non-https URL
// (also guards redirects). The provider is only called when the request carries no credential yet, and the
// header goes on a copy, so a retry asks the provider again instead of resending a token that may have expired.
export function withAuth(token: string | TokenProvider | null): Middleware {
  return (next) => async (request) => {
    const hasHeader = Boolean(request.headers[HEADER.authorization]);
    const willSendCredential = Boolean(token) || hasHeader;
    if (willSendCredential && !isHttps(request.url)) {
      throw new CliError("network.insecure", `Refusing to send credentials over a non-https URL: ${maskUrlQuery(request.url)}`, "Only https endpoints are supported.");
    }
    if (token && !hasHeader) {
      const value = typeof token === "function" ? await token() : token;
      if (value) return next({ ...request, headers: { ...request.headers, [HEADER.authorization]: `Bearer ${value}` } });
    }
    return next(request);
  };
}

// --beta: opt in to beta API versions. Wired inside withRetry, so every attempt of a request carries the header.
export function withBeta(enabled: boolean | undefined): Middleware {
  return (next) => (request) => {
    if (enabled) request.headers[HEADER.beta] = "true";
    return next(request);
  };
}

export function withVersion(version: string): Middleware {
  return (next) => (request) => {
    if (!request.headers[HEADER.cliVersion]) request.headers[HEADER.cliVersion] = version;
    return next(request);
  };
}

export function withRequestId(newRequestId: () => string): Middleware {
  return (next) => (request) => {
    if (!request.headers[HEADER.requestId]) request.headers[HEADER.requestId] = newRequestId();
    return next(request);
  };
}

// Retry-After can be a delay in seconds or an HTTP date. Avoid treating a malformed number as a date.
function retryAfterMs(header: string | undefined, clock: () => number): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;

  // HTTP dates are always GMT, including the obsolete asctime form that omits the zone.
  const asctime = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/.test(value);
  const imf = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value);
  const rfc850 = /^[A-Z][a-z]+, \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT$/.test(value);
  if (!imf && !rfc850 && !asctime) return undefined;
  const date = Date.parse(asctime ? `${value} GMT` : value);
  return Number.isFinite(date) ? Math.max(0, date - clock()) : undefined;
}

// Retry idempotent requests on 429/5xx, honoring Retry-After.
export function withRetry(maxAttempts = RETRY_MAX_ATTEMPTS, clock: () => number = Date.now): Middleware {
  return (next) => async (request) => {
    const attempts = request.retryable ? maxAttempts : 1;
    let lastResponse: HttpResponse | null = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const response = await next(request);
      lastResponse = response;
      const retriable = response.status === 429 || response.status >= 500;
      if (!retriable || attempt >= attempts) return response;
      const backoffMs = retryAfterMs(response.headers[HEADER.retryAfter], clock) ?? RETRY_BASE_DELAY_MS * 2 ** (attempt - 1);
      // Node turns delays above the signed 32-bit limit into a 1 ms timer. Do not retry early.
      if (backoffMs > 2_147_483_647) return response;
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
    return lastResponse as HttpResponse;
  };
}

// Drop the query string (it can carry identifiers/PII) from a logged URL.
function urlPath(url: string): string {
  const query = url.indexOf("?");
  return query === -1 ? url : url.slice(0, query);
}

// Metadata only by default; the response body is included (redacted) only under --log-bodies.
export function withLogging(logger: Logger, clock: () => number): Middleware {
  return (next) => async (request) => {
    const startedAt = clock();
    const response = await next(request);
    const withBodies = bodyLoggingEnabled();
    const logBody = withBodies && !request.omitBodyFromLog;
    const entry: Record<string, unknown> = {
      kind: "request",
      ...(request.meta ?? {}),
      method: request.method,
      url: urlPath(request.url),
      request_id: request.headers[HEADER.requestId],
      status: response.status,
      duration_ms: clock() - startedAt,
      headers: redactHeaders(request.headers),
    };
    if (logBody) entry.response = maskMarkedFields(response.json, request.responseFields);
    logger(entry);
    return response;
  };
}
