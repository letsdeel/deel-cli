// Generic executor: descriptor + parsed flags -> HTTP request via the injected
// transport, error mapping, output. Auth/version/request-id/retry/logging are
// transport middlewares, so this stays focused on the request.

import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import type { Descriptor } from "../types.ts";
import type { Ctx } from "./context.ts";
import type { OutputOpts } from "./output.ts";
import type { HttpResponse } from "./http.ts";
import { CliError, withRequestId } from "./errors.ts";
import { flagOf, headerEnvName } from "./flags.ts";
import { apiBaseUrl } from "./config.ts";
import { missingScopeNext } from "./auth.ts";
import type { LoginKind } from "./auth.ts";
import { maskUrlQuery } from "./logging.ts";
import { envelope, render } from "./output.ts";
import { HEADER, OUTCOME_ROUTES, SEND_ONCE_ROUTES, WITHHELD_RESPONSE_FIELDS, withheldFieldFor } from "./constants.ts";
import type { VersionChoice, VersionFlags } from "./versions.ts";
import { API_VERSION_NONE, BETA_ACCESS_HINT, BETA_ACCESS_HINT_NONE, BETA_ERROR, betaFallback, chooseVersion } from "./versions.ts";

export type ParsedCall = {
  flags: Record<string, string | string[]>; // path + query values (arrays for repeatable query params)
  body?: unknown; // parsed --input
  files: Record<string, string[]>; // multipart field -> one or more file paths
  idempotencyKey?: string; // explicit override
};

export type ExecOpts = { output: OutputOpts; debug: boolean; form: boolean; version?: VersionFlags; login?: LoginKind };

// Wrap the user's body under `data` when the operation expects that envelope,
// unless they already provided it.
function wrapBody(descriptor: Descriptor, userBody: unknown): unknown {
  if (descriptor.bodyWrapper !== "data") return userBody;
  if (userBody && typeof userBody === "object" && !Array.isArray(userBody)) {
    const keys = Object.keys(userBody as object);
    if (keys.length === 1 && keys[0] === "data") return userBody; // already wrapped
  }
  return { data: userBody };
}

// Enforces the API's batch-size caps: a "json-array" body (each item is the whole
// request) checks descriptor.maxItems directly; a "json" body checks any array-typed
// field that carries its own maxItems (e.g. a nested `items` batch field).
function validateMaxItems(descriptor: Descriptor, userBody: unknown): void {
  if (descriptor.bodyKind === "json-array" && descriptor.maxItems !== undefined && Array.isArray(userBody)) {
    if (userBody.length > descriptor.maxItems) {
      throw new CliError(
        "usage.max_items",
        `--input has ${userBody.length} items; this operation accepts at most ${descriptor.maxItems} per request.`,
        `Split the input into batches of ${descriptor.maxItems} or fewer.`,
      );
    }
    return;
  }
  if (userBody && typeof userBody === "object" && !Array.isArray(userBody)) {
    for (const field of descriptor.bodyProps) {
      if (field.type !== "array" || field.maxItems === undefined) continue;
      const value = (userBody as Record<string, unknown>)[field.name];
      if (Array.isArray(value) && value.length > field.maxItems) {
        throw new CliError(
          "usage.max_items",
          `--input.${field.name} has ${value.length} items; this operation accepts at most ${field.maxItems} per request.`,
          `Send at most ${field.maxItems} items in --input.${field.name}.`,
        );
      }
    }
  }
}

function buildPath(descriptor: Descriptor, flags: ParsedCall["flags"]): string {
  // How the user typed this path param: an argument (<label>), a scope flag, or a flag of a hand-picked command.
  const flagFor = (name: string) => {
    const positional = descriptor.form?.positionals.find((p) => p.param === name);
    if (positional) return `<${positional.label}>`;
    const scope = descriptor.form?.scopes.find((s) => s.param === name);
    if (scope) return `--${scope.flag}`;
    const param = descriptor.params.find((p) => p.in === "path" && p.name === name);
    return `--${param ? flagOf(param) : name}`;
  };
  return descriptor.path
    .split("/")
    .map((segment) =>
      segment.replace(/\{([^}]+)\}/g, (_, name: string) => {
        const value = flags[name];
        if (value == null) throw new CliError("usage.path_param", `Missing required path parameter ${flagFor(name)}`);
        const text = String(value); // path params are always scalar
        // An empty value, a dot segment or a swallowed flag would send the request to another endpoint (the collection, or a parent path).
        const dots = segment === `{${name}}` && (text === "." || text === "..");
        // A flag's value that starts with -- is a flag that lost its value; an argument can only start with -- after a -- terminator, on purpose.
        const swallowed = text.startsWith("--") && !descriptor.form?.positionals.some((p) => p.param === name);
        if (text.trim() === "" || dots || swallowed) {
          throw new CliError("usage.path_param", `Invalid value for path parameter ${flagFor(name)}: "${text}"`, `Pass the id the endpoint expects; a value that starts with -- is taken for a flag that lost its value.`);
        }
        return encodeURIComponent(text);
      }),
    )
    .join("/");
}

// Query values may be a single string or, for array-typed params, several values
// (sent as repeated query keys: ?job_ids=a&job_ids=b).
function buildQuery(descriptor: Descriptor, flags: ParsedCall["flags"]): Record<string, string | string[]> {
  const query: Record<string, string | string[]> = {};
  for (const param of descriptor.params) {
    if (param.in !== "query") continue;
    if (flags[param.name] != null) query[param.name] = flags[param.name];
    else if (param.required) throw new CliError("usage.query_param", `Missing required --${param.flag ?? param.name}`);
  }
  return query;
}

// The header params of the endpoint (x-one-time-secret, x-upload-method): sent as given; a required one that is missing
// is refused here, before any request, since the flag itself is optional so that its environment variable can fill it.
function buildHeaders(descriptor: Descriptor, flags: ParsedCall["flags"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const param of descriptor.params) {
    if (param.in !== "header") continue;
    const value = flags[param.name];
    const text = Array.isArray(value) ? value.join(",") : value;
    if (typeof text === "string" && text !== "") out[param.name] = text;
    else if (param.required) throw new CliError("usage.header", `Missing required --${flagOf(param)}`, `Pass --${flagOf(param)} <value> or set ${headerEnvName(param)}.`);
  }
  return out;
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf", txt: "text/plain", csv: "text/csv",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};
function guessContentType(path: string): string {
  return MIME_BY_EXT[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
}

// Multipart is sent as FLAT form fields (first_name, cv, …), even when the JSON
// variant wraps the body in `data`. Deel's gateway maps the flat multipart fields
// back to `data` server-side; a `data` object or `data[...]` brackets are rejected.
// A field that is itself an object or a list is sent as `field[key]` / `field[0]`, the form the API reads back.
function appendFormField(form: FormData, name: string, value: unknown): void {
  const entries: [string, unknown][] | undefined = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : isPlainObject(value) ? Object.entries(value) : undefined;
  if (value === null || entries?.length === 0) {
    const what = value === null ? "null" : Array.isArray(value) ? "an empty list" : "an empty object";
    throw new CliError("usage.body", `A multipart form cannot send ${what} for ${name}.`, "Leave the field out.");
  }
  if (entries) for (const [key, item] of entries) appendFormField(form, `${name}[${key}]`, item);
  else form.append(name, String(value));
}

async function multipartBody(descriptor: Descriptor, call: ParsedCall): Promise<FormData> {
  const form = new FormData();
  const inner = (call.body ?? {}) as Record<string, unknown>;

  for (const field of descriptor.bodyProps) {
    if (field.nullable && inner[field.name] === null) {
      throw new CliError("usage.body", `--form cannot send null for ${field.name}: a multipart form has no null value.`, "Send JSON instead (omit --form) to clear the field.");
    }
    if (inner[field.name] != null) appendFormField(form, field.name, inner[field.name]);
    else if (field.required) throw new CliError("usage.body", `Missing required field --input ${field.name}=...`);
  }
  const unknown = Object.keys(call.files).find((name) => !descriptor.fileFields.includes(name));
  if (unknown !== undefined) {
    throw new CliError("usage.file", `Unknown --file field "${unknown}"`, descriptor.fileFields.length ? `This operation takes: ${descriptor.fileFields.map((name) => `--file ${name}=@<path>`).join("  ")}` : "This operation takes no file.");
  }
  for (const fileField of descriptor.fileFields) {
    const paths = call.files[fileField] ?? [];
    if (paths.length === 0 && !descriptor.optionalFiles?.includes(fileField)) throw new CliError("usage.file", `Missing --file ${fileField}=@<path>`);
    // Repeated --file <field>=@path appends multiple files under the same part name.
    for (const path of paths) form.append(fileField, new File([await readFile(path)], basename(path), { type: guessContentType(path) }));
  }
  return form;
}

export async function execute(descriptor: Descriptor, call: ParsedCall, ctx: Ctx, opts: ExecOpts): Promise<void> {
  const path = buildPath(descriptor, call.flags);
  const query = buildQuery(descriptor, call.flags);
  const url = new URL(apiBaseUrl(ctx.config.baseUrl, descriptor.api) + path);
  for (const [name, value] of Object.entries(query)) {
    if (Array.isArray(value)) for (const item of value) url.searchParams.append(name, item);
    else url.searchParams.set(name, value);
  }

  const mutating = descriptor.method !== "GET";
  // --form switches a dual JSON/multipart operation to multipart.
  const effectiveKind = opts.form && descriptor.supportsMultipart ? "multipart" : descriptor.bodyKind;
  // Generate the request id here so we can surface it (error envelope / meta / debug);
  // the transport's request-id middleware leaves an existing header untouched.
  let requestId = ctx.newRequestId();
  const headers: Record<string, string> = { [HEADER.accept]: "application/json", [HEADER.requestId]: requestId };
  const prod = ctx.config.env === "prod";
  let choice = chooseVersion(descriptor, opts.version ?? {}, ctx.clock(), (line) => {
    if (!opts.output.quiet) ctx.io.err(line);
  }, !prod);
  setVersionHeaders(headers, choice);
  Object.assign(headers, buildHeaders(descriptor, call.flags));

  let body: BodyInit | null = null;
  if (effectiveKind === "multipart") {
    body = await multipartBody(descriptor, call);
  } else if (effectiveKind === "json" || effectiveKind === "json-array") {
    if (call.body === undefined && (effectiveKind === "json-array" || descriptor.bodyProps.some((field) => field.required))) {
      throw new CliError("usage.body", "This operation requires --input (a body).", "Try --generate-input for a skeleton.");
    }
    validateMaxItems(descriptor, call.body);
    if (call.body !== undefined) {
      headers[HEADER.contentType] = "application/json";
      body = JSON.stringify(wrapBody(descriptor, call.body));
    }
  }

  // A new key per run (see idempotency.ts); the retries of this request share it through `headers`.
  // A send-once call is never retried, so it gets no automatic key.
  const route = routeOf(descriptor);
  const sendOnce = SEND_ONCE_ROUTES.has(route);
  let idempotencyKey: string | undefined;
  if (mutating) {
    idempotencyKey = call.idempotencyKey ?? (sendOnce ? undefined : ctx.newIdempotencyKey());
    if (idempotencyKey !== undefined) headers[HEADER.idempotencyKey] = idempotencyKey;
    if (opts.debug && idempotencyKey !== undefined) ctx.io.err(`[debug] idempotency-key: ${idempotencyKey}${call.idempotencyKey ? " (override)" : " (generated)"}\n`);
  }

  const send = (requestHeaders: Record<string, string>) =>
    ctx.http({
      method: descriptor.method,
      url: url.toString(),
      headers: requestHeaders,
      body,
      retryable: !sendOnce && (!mutating || Boolean(idempotencyKey)),
      meta: { command: descriptor.command.join(" "), idempotency_key: idempotencyKey },
      responseFields: descriptor.responseFields,
    });
  const debugSent = (status: number) => {
    if (!opts.debug) return;
    const version = `x-version=${choice.version ?? "(none)"}${choice.beta ? " x-beta=true" : ""}`;
    ctx.io.err(`[debug] ${descriptor.method} ${maskUrlQuery(String(url))} -> ${status}  ${version}  x-request-id=${requestId}\n`);
  };

  let response = await send(headers);
  debugSent(response.status);

  // A beta that graduated (or vanished) since the manifest was generated: the API rejects the request
  // before any service runs, so one retry is safe even for a POST. It keeps the idempotency key. A send-once route
  // (SEND_ONCE_ROUTES) is never sent twice, so its error is surfaced instead.
  const code = response.status >= 400 ? errorCode(response.json) : undefined;
  const fallback = sendOnce ? undefined : betaFallback(choice, code, prod ? descriptor.versions : undefined, ctx.clock(), opts.version?.apiVersion !== undefined, firstError(response.json)?.details?.latest_stable_version);
  if (fallback) {
    if (opts.debug) ctx.io.err(`[debug] ${code}: ${fallback.reason}; retrying once without x-beta\n`);
    choice = fallback.choice;
    requestId = ctx.newRequestId();
    const retryHeaders = { ...headers, [HEADER.requestId]: requestId };
    setVersionHeaders(retryHeaders, choice);
    response = await send(retryHeaders);
    debugSent(response.status);
  }

  if (response.status >= 400) {
    const error = errorFromResponse(response.status, response.json, requestId, opts.login);
    if (error.code === BETA_ERROR.required && !choice.beta) error.next ??= opts.version?.apiVersion?.trim() === API_VERSION_NONE ? BETA_ACCESS_HINT_NONE : BETA_ACCESS_HINT;
    throw error;
  }

  const payload = (response.json === undefined ? textBody(response) : response.json) as any;
  if (payload === undefined && response.text) {
    ctx.io.err(`[note] The response is not text (${response.headers[HEADER.contentType] ?? "no content type"}), so it can't be printed; data is null.\n`);
  }
  const hasDataEnvelope = isPlainObject(payload) && "data" in payload && !isBareResponse(descriptor, payload);
  const data = hasDataEnvelope ? (payload.data ?? null) : (payload ?? null);
  // Paginated list responses carry `page: { cursor, has_next_page }` next to `data`. Surface it in
  // the envelope (only when `data` was unwrapped from one) so the caller can page with --cursor.
  // A list can instead carry the next-page cursor at the top level (`{ data, cursor }` or `{ data, next_cursor, has_more }`);
  // it is reported as the same `page`. Every field next to `data` is also kept under its own name.
  const { data: _data, page: ownPage, meta: _meta, ...siblings } = hasDataEnvelope ? (payload as Record<string, unknown>) : {};
  const topLevelCursor = nextCursorOf(descriptor, siblings);
  const page = isPlainObject(ownPage) ? ownPage : topLevelCursor ? { cursor: topLevelCursor, has_next_page: true } : undefined;
  const nextPage = nextPageFlag(descriptor, page, siblings);
  // --jq, --fields and --quiet print only `data`, so the way to the next page is also told on stderr.
  if (nextPage) ctx.io.err(`next page: ${nextPage}\n`);
  const { kept, withheld } = withholdSecrets(data);
  const extra = withholdSecrets(ownPage !== undefined && !isPlainObject(ownPage) ? { page: ownPage, ...siblings } : siblings);
  for (const field of new Set([...withheld, ...extra.withheld])) ctx.io.err(`[note] ${field} is not printed: ${WITHHELD_RESPONSE_FIELDS[field]}.\n`);
  await render(ctx.io, envelope(kept, { request_id: requestId }, page, extra.kept as Record<string, unknown>), opts.output);
  // A 2xx can still report that the call didn't work (a test delivery that failed): print it, then fail.
  const outcome = Object.hasOwn(OUTCOME_ROUTES, route) ? OUTCOME_ROUTES[route] : undefined;
  if (outcome && isPlainObject(kept) && kept[outcome.field] === false) {
    throw withRequestId(new CliError("api.unsuccessful", `The response reports ${outcome.field}: false.`, outcome.hint), requestId);
  }
}

// A success response that is text but not JSON (a CSV report, an HTML preview, a plain "OK"), as it came. A binary file (a PDF) is not text.
function textBody(response: HttpResponse): string | undefined {
  return /^text\//i.test(response.headers[HEADER.contentType] ?? "") ? nonEmpty(response.text) : undefined;
}

// A documented response with no `data` wrapper can have a field of its own called `data`; unwrapping it would drop the rest.
// One of the documented fields must be there too, so a service that wraps the response after all is still unwrapped.
function isBareResponse(descriptor: Descriptor, payload: Record<string, unknown>): boolean {
  return descriptor.bareResponse === true && descriptor.responseFields.some((field) => field.name !== "data" && Object.hasOwn(payload, field.name));
}

const hasQueryParam = (descriptor: Descriptor, name: string) => descriptor.params.some((param) => param.in === "query" && param.name === name);
const nonEmpty = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

const isLastPage = (siblings: Record<string, unknown>): boolean => siblings.has_more === false || siblings.has_next_page === false;

// The next page's cursor among the fields next to `data`: none on the last page. `next_cursor` counts only where the endpoint takes --cursor.
function nextCursorOf(descriptor: Descriptor, siblings: Record<string, unknown>): string | undefined {
  if (isLastPage(siblings)) return undefined;
  return nonEmpty(siblings.cursor) ?? (hasQueryParam(descriptor, "cursor") ? nonEmpty(siblings.next_cursor) : undefined);
}

// The flag that fetches the next page: --cursor, or --next on the lists whose token is called `next` in and out.
function nextPageFlag(descriptor: Descriptor, page: Record<string, unknown> | undefined, siblings: Record<string, unknown>): string | undefined {
  const cursor = nonEmpty(page?.cursor);
  if (cursor) return `--cursor ${cursor}`;
  const next = hasQueryParam(descriptor, "next") && !isLastPage(siblings) ? nonEmpty(siblings.next) : undefined;
  return next && `--next ${next}`;
}

// The key SEND_ONCE_ROUTES and OUTCOME_ROUTES use: "METHOD /path" with the path params as {}.
export function routeOf(descriptor: Descriptor): string {
  return `${descriptor.method.toUpperCase()} ${descriptor.path.replace(/\{[^}]+\}/g, "{}")}`;
}

// Drop the secret response fields from one record or from each record of a list, without mutating the response.
export function withholdSecrets(data: unknown): { kept: unknown; withheld: string[] } {
  const withheld = new Set<string>();
  const strip = (item: unknown): unknown => {
    if (!isPlainObject(item)) return item;
    const secrets = Object.keys(item).filter((key) => withheldFieldFor(key) !== undefined);
    if (!secrets.length) return item;
    for (const key of secrets) withheld.add(withheldFieldFor(key)!);
    return Object.fromEntries(Object.entries(item).filter(([key]) => !secrets.includes(key)));
  };
  return { kept: Array.isArray(data) ? data.map(strip) : strip(data), withheld: [...withheld] };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function setVersionHeaders(headers: Record<string, string>, choice: VersionChoice): void {
  if (choice.version) headers[HEADER.apiVersion] = choice.version;
  else delete headers[HEADER.apiVersion];
  if (choice.beta) headers[HEADER.beta] = "true";
  else delete headers[HEADER.beta];
}

// `code`, or the older `error_code` some endpoints document, when `code` is absent.
function errorCodeOf(item: any): string | undefined {
  const code = item?.code ?? item?.error_code;
  return typeof code === "string" && code ? code : undefined;
}

// The list of an error response: `{ errors: [...] }`, or the nested `{ errors: { errors: [...] } }` some services answer.
function errorList(body: any): any[] | undefined {
  return Array.isArray(body?.errors) ? body.errors : Array.isArray(body?.errors?.errors) ? body.errors.errors : undefined;
}
// The error that names the failure: the first of the list, else the `errors` or `error` object, else the body itself.
function firstError(json: unknown): any {
  const body = json as any;
  const list = errorList(body);
  if (list?.length) return list[0];
  return [body?.errors, body?.error].find(isPlainObject) ?? body;
}

const textOf = (value: unknown): string | undefined =>
  Array.isArray(value) ? value.filter((item) => typeof item === "string" && item).join("; ") || undefined : nonEmpty(value);

// The message of one error, wherever the service puts it: `message`, a `messages` list, `{ responseMessage: { message } }`,
// `detail` / `title` (problem details, SCIM), or an `error` that is itself the text (`{ code, error: "Not found" }`).
function errorMessageOf(item: any): string | undefined {
  return textOf(item?.message) ?? textOf(item?.messages) ?? textOf(item?.responseMessage?.message) ?? textOf(item?.detail) ?? textOf(item?.title) ?? textOf(item?.error);
}
function errorCode(json: unknown): string | undefined {
  return errorCodeOf(firstError(json));
}

// Map an error response to a CliError. Most services answer a single `{ error: { code, message, next } }` object or the
// compliant `{ errors: [{ code, message, field }] }` array (per the API style guide); firstError and errorMessageOf read the
// other shapes. The field-level messages of a list are all surfaced, so a validation failure is actionable instead of a
// generic "Request failed with status 400".
export function errorFromResponse(status: number, json: unknown, requestId: string, login?: LoginKind): CliError {
  const first = firstError(json);
  const list = errorList(json);
  const code = errorCodeOf(first) ?? `http.${status}`;
  const next: string | undefined = first?.next;
  const listed = (list ?? [])
    .map((item) => {
      const field = item?.field ?? item?.property;
      const text = errorMessageOf(item) ?? item?.code;
      return field ? `${field}: ${text ?? "invalid"}` : text;
    })
    .filter(Boolean)
    .join("; ");
  const message = listed || errorMessageOf(first) || errorMessageOf(json) || `Request failed with status ${status}`;

  if (status === 403 && code === GATEWAY_INSUFFICIENT_SCOPES) return withRequestId(insufficientScope(message, next, login), requestId);

  return withRequestId(new CliError(code, message, next), requestId);
}

// The gateway's 403 for a token that holds none of the scopes the endpoint accepts. Its message ends with
// "... the following scopes: a, b", and holding any one of them is enough.
const GATEWAY_INSUFFICIENT_SCOPES = "INSUFFICIENT_SCOPES";

function insufficientScope(message: string, next: string | undefined, login: LoginKind | undefined): CliError {
  const named = /scopes?:\s*([\w:.,\s-]+?)\.?$/.exec(message)?.[1].split(",").map((scope) => scope.trim()).filter(Boolean) ?? [];
  return new CliError("auth.insufficient_scope", message, next ?? missingScopeNext(named, login));
}
