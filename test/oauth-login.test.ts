import { test } from "node:test";
import assert from "node:assert/strict";
import { connect } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lockPath, readOAuthEntry, withLock, writeOAuthEntry } from "../src/core/oauth.ts";
import type { HttpResponse, Transport } from "../src/core/http.ts";
import type { CliError } from "../src/core/errors.ts";
import { authorizationUrl, browserLogin, logout, removeStoredLogin, challengeFor, chooseScopes, scopesNotGranted, newState, newVerifier, revokeLogin, startLoopback } from "../src/core/oauth-login.ts";
import { ownsLegacyPat, resolveConfig } from "../src/core/config.ts";
import type { CredentialStore } from "../src/core/keychain.ts";
import type { OAuthEntry } from "../src/core/oauth.ts";
import { serving } from "./helpers.ts";

const ISSUER = "https://api.letsdeel.com";
// Login and logout take the refresh lock, which lives next to the log file: keep it out of the real one.
process.env.DEEL_LOG_DIR = mkdtempSync(join(tmpdir(), "deel-oauth-test-"));
const METADATA = {
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/oauth/authorize`,
  token_endpoint: `${ISSUER}/oauth/tokens`,
  revocation_endpoint: `${ISSUER}/oauth/revoke`,
  scopes_supported: ["people:read", "contracts:read"],
};

// ---------------- PKCE and the loopback listener ----------------


test("S256 challenge matches the RFC 7636 Appendix B vector", () => {
  assert.equal(challengeFor("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("verifiers are 43 base64url characters and never repeat", () => {
  const verifier = newVerifier();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(verifier, newVerifier());
  assert.notEqual(newState(), newState());
});

const get = (url: string, headers?: Record<string, string>) => fetch(url, { headers });

test("the listener accepts one callback, returns the code and then closes", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  assert.match(loopback.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const response = await get(`${loopback.redirectUri}?code=abc&state=s1&iss=${encodeURIComponent(ISSUER)}`);
  assert.equal(response.status, 200);
  const page = await response.text();
  assert.match(page, /You can close this window/);
  assert.deepEqual(await loopback.result, { code: "abc" });
  // The server is closed after the first callback: a second request is refused outright.
  await assert.rejects(() => get(`${loopback.redirectUri}?code=other&state=s1`));
});

test("the callback page never reflects input", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  const page = await (await get(`${loopback.redirectUri}?code=%3Cscript%3E&state=s1`)).text();
  assert.doesNotMatch(page, /script/);
  await loopback.result;
});

test("a wrong path is a 404 and does not consume the callback", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  const base = loopback.redirectUri.replace("/callback", "");
  assert.equal((await get(`${base}/other?code=x&state=s1`)).status, 404);
  assert.equal((await get(`${base}/`)).status, 404);
  assert.equal((await fetch(loopback.redirectUri, { method: "POST" })).status, 405);
  assert.equal((await get(`${loopback.redirectUri}?code=ok&state=s1`)).status, 200);
  assert.deepEqual(await loopback.result, { code: "ok" });
});

test("a request with a foreign Host header is refused", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  const { request } = await import("node:http");
  const status = await new Promise<number>((resolve, reject) => {
    const url = new URL(loopback.redirectUri);
    const req = request({ host: "127.0.0.1", port: url.port, path: "/callback?code=x&state=s1", headers: { host: "evil.example.test" } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 404);
  assert.equal((await get(`${loopback.redirectUri}?code=ok&state=s1`)).status, 200);
  await loopback.result;
});

// A raw request line, since fetch normalises the path; resolves with the status line, or fails after 2 s
// without an answer.
function rawRequest(port: string, target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
    let text = "";
    socket.setTimeout(2_000, () => {
      socket.destroy();
      reject(new Error(`no response to GET ${target}`));
    });
    socket.on("data", (chunk) => (text += chunk.toString()));
    socket.on("end", () => resolve(text.split("\r\n")[0]));
    socket.on("error", reject);
  });
}

test("a request target that is not a valid URL path is a 400 and does not end the login", async (t) => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  t.after(() => loopback.close());
  const port = new URL(loopback.redirectUri).port;
  assert.match(await rawRequest(port, "//"), /^HTTP\/1\.1 400 /);
  assert.equal((await get(`${loopback.redirectUri}?code=ok&state=s1`)).status, 200);
  assert.deepEqual(await loopback.result, { code: "ok" });
});

test("a wrong or missing state is ignored and the real callback still completes the login", async () => {
  let ignored = 0;
  const loopback = await startLoopback({ state: "expected", issuer: ISSUER, onIgnored: () => ignored++ });
  assert.equal((await get(`${loopback.redirectUri}?code=forged&state=forged`)).status, 400);
  assert.equal((await get(`${loopback.redirectUri}?code=forged`)).status, 400);
  assert.equal(ignored, 2);
  assert.equal((await get(`${loopback.redirectUri}?code=real&state=expected`)).status, 200);
  assert.deepEqual(await loopback.result, { code: "real" });
});

test("only wrong-state callbacks end in the timeout", async () => {
  const loopback = await startLoopback({ state: "expected", issuer: ISSUER, timeoutMs: 200 });
  const outcome = assert.rejects(loopback.result, (error: Error & { code?: string }) => error.code === "oauth.timeout");
  assert.equal((await get(`${loopback.redirectUri}?code=abc&state=forged`)).status, 400);
  await outcome;
});

test("an iss mismatch is rejected", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  const outcome = assert.rejects(loopback.result, (error: Error & { code?: string }) => error.code === "oauth.issuer");
  await get(`${loopback.redirectUri}?code=abc&state=s1&iss=${encodeURIComponent("https://evil.example.test")}`);
  await outcome;
});

test("an error parameter is reported with printable text only", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  const outcome = assert.rejects(loopback.result, (error: Error & { code?: string }) => {
    assert.equal(error.code, "oauth.denied");
    assert.match(error.message, /access_denied \(user said no/);
    assert.doesNotMatch(error.message, /\u001b/);
    return true;
  });
  await get(`${loopback.redirectUri}?error=access_denied&error_description=${encodeURIComponent("user said no\u001b[31m")}&state=s1`);
  await outcome;
});

test("a callback without a code is rejected", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER });
  const outcome = assert.rejects(loopback.result, (error: Error & { code?: string }) => error.code === "oauth.callback");
  await get(`${loopback.redirectUri}?state=s1`);
  await outcome;
});

test("the listener gives up after the timeout and frees the port", async () => {
  const loopback = await startLoopback({ state: "s1", issuer: ISSUER, timeoutMs: 40 });
  await assert.rejects(loopback.result, (error: Error & { code?: string }) => error.code === "oauth.timeout");
  await assert.rejects(() => get(`${loopback.redirectUri}?code=late&state=s1`));
});

// ---------------- scopes and the full flow ----------------

test("scope selection: none by default so the server applies its own, narrowed by --scopes, read-only by --read-only", () => {
  const supported = ["people:read", "people:write", "contracts:read"];
  assert.deepEqual(chooseScopes(supported, undefined, false), []);
  assert.deepEqual(chooseScopes(supported, "people:read, contracts:read", false), ["people:read", "contracts:read"]);
  assert.deepEqual(chooseScopes(supported, undefined, true), ["people:read", "contracts:read"]);
  assert.deepEqual(chooseScopes(supported, "people:write,people:read", true), ["people:read"]);
  assert.throws(() => chooseScopes(supported, "nope:read", false), /Unknown scope/);
  assert.throws(() => chooseScopes(["a:write"], undefined, true), /No scopes left/);
  assert.deepEqual(chooseScopes([], undefined, false), []);
});

test("--read-only leaves out the OIDC scopes", () => {
  const supported = ["openid", "openid-profile:read", "openid-email:read", "people:read", "people:write", "contracts:read"];
  assert.deepEqual(chooseScopes(supported, undefined, true), ["people:read", "contracts:read"]);
  assert.deepEqual(chooseScopes(supported, "openid,people:read", false), ["openid", "people:read"]);
});

test("the authorization URL carries PKCE S256 and the loopback redirect", () => {
  const url = new URL(
    authorizationUrl(
      { ...METADATA, token_endpoint: "https://x/t", scopes_supported: [] },
      { clientId: "cid", redirectUri: "http://127.0.0.1:5000/callback", scopes: ["a", "b"], state: "st", challenge: "ch" },
    ),
  );
  assert.equal(url.origin + url.pathname, METADATA.authorization_endpoint);
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:5000/callback");
  assert.equal(url.searchParams.get("scope"), "a b");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), "ch");
});

function memoryStore(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  const store: CredentialStore = {
    available: () => true,
    get: (account) => items.get(account) ?? null,
    set: (account, value) => (items.set(account, value), true),
    remove: (account) => items.delete(account),
  };
  return { store, items };
}

function loginTransport(tokenResponse: (form: URLSearchParams) => HttpResponse) {
  const forms: URLSearchParams[] = [];
  const transport: Transport = async (request) => {
    if (request.url.endsWith("/.well-known/oauth-authorization-server")) return { status: 200, headers: {}, text: "", json: METADATA };
    forms.push(new URLSearchParams(String(request.body)));
    return tokenResponse(forms[forms.length - 1]);
  };
  return { transport, forms };
}

const config = resolveConfig({ env: "prod" });

test("browserLogin runs the whole flow, stores the login and drops a legacy PAT", async () => {
  const { store, items } = memoryStore({ prod: "pat_legacy" });
  const { transport, forms } = loginTransport(() => ({
    status: 200,
    headers: {},
    text: "",
    json: { access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "people:read contracts:read" },
  }));
  let authorizeUrl = "";
  const said: string[] = [];
  const entry = await browserLogin({
    config,
    store,
    transport,
    say: (text) => said.push(text),
    now: () => 0,
    openUrl: (url) => {
      authorizeUrl = url;
      const parsed = new URL(url);
      // Stand in for the browser: follow the redirect back to the listener.
      void get(`${parsed.searchParams.get("redirect_uri")}?code=the-code&state=${parsed.searchParams.get("state")}&iss=${encodeURIComponent(ISSUER)}`);
    },
  });
  const challenge = new URL(authorizeUrl).searchParams.get("code_challenge");
  assert.equal(new URL(authorizeUrl).searchParams.has("scope"), false); // the server applies its default scopes
  assert.equal(forms.length, 1);
  assert.equal(forms[0].get("grant_type"), "authorization_code");
  assert.equal(forms[0].get("code"), "the-code");
  assert.equal(forms[0].get("client_id"), config.clientId);
  assert.equal(forms[0].get("redirect_uri"), new URL(authorizeUrl).searchParams.get("redirect_uri"));
  assert.equal(challengeFor(forms[0].get("code_verifier") as string), challenge);
  assert.equal(entry.refresh_token, "rt");
  assert.equal(readOAuthEntry(store, ISSUER)?.access_token, "at");
  assert.equal(items.has("prod"), false);
  assert.match(said.join(""), /Open this URL/);
});

const jwtWithScope = (scope: string) => `h.${Buffer.from(JSON.stringify({ scope })).toString("base64url")}.s`;

const entryOf = (access_token: string): OAuthEntry => ({ v: 2, access_token, refresh_token: "rt", expires_at: "2099-01-01T00:00:00.000Z" });

test("scopesNotGranted lists the requested scopes the token response left out, and is silent when all were granted", () => {
  const entry = entryOf("opaque");
  assert.deepEqual(scopesNotGranted(["people:read", "contracts:read"], { scope: "people:read" }, entry), ["contracts:read"]);
  assert.deepEqual(scopesNotGranted(["people:read", "contracts:read"], { scope: "contracts:read people:read extra:read" }, entry), []);
  assert.deepEqual(scopesNotGranted(["people:read"], { scope: "" }, entry), ["people:read"]); // nothing granted
  assert.deepEqual(scopesNotGranted([], { scope: "people:read" }, entry), []); // the default set was requested: nothing to compare
});

test("scopesNotGranted falls back to the access token's scope, and says nothing when neither names the granted scopes", () => {
  assert.deepEqual(scopesNotGranted(["a:read", "b:read"], {}, entryOf(jwtWithScope("a:read"))), ["b:read"]);
  assert.deepEqual(scopesNotGranted(["a:read", "b:read"], undefined, entryOf("opaque")), []);
});

async function loginWith(opts: { held?: string; addScopes?: string; scopes?: string; readOnly?: boolean; granted?: string; newToken?: string }) {
  const { store } = memoryStore();
  if (opts.held !== undefined) writeOAuthEntry(store, ISSUER, { v: 2, access_token: opts.held.startsWith("opaque") ? opts.held : jwtWithScope(opts.held), refresh_token: "rt0", expires_at: "2099-01-01T00:00:00.000Z" });
  const { transport } = loginTransport(() => ({
    status: 200,
    headers: {},
    text: "",
    json: { access_token: opts.newToken ?? "at", refresh_token: "rt", expires_in: 60, ...(opts.granted === undefined ? {} : { scope: opts.granted }) },
  }));
  let authorizeUrl = "";
  const notKept: string[][] = [];
  const notGranted: string[][] = [];
  await browserLogin({
    config,
    store,
    transport,
    say: () => {},
    addScopes: opts.addScopes,
    scopes: opts.scopes,
    readOnly: opts.readOnly,
    onNotKept: (scopes) => notKept.push(scopes),
    onNotGranted: (scopes) => notGranted.push(scopes),
    openUrl: (url) => {
      authorizeUrl = url;
      const parsed = new URL(url);
      void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}&iss=${encodeURIComponent(ISSUER)}`);
    },
  });
  const params = new URL(authorizeUrl).searchParams;
  return { scope: params.get("scope"), include: params.get("include_granted_scopes"), notKept, notGranted };
}

test("browserLogin with addScopes asks to include the granted scopes, and lists the held scopes plus the new ones", async () => {
  const first = await loginWith({ held: "people:read", addScopes: "contracts:read" });
  assert.equal(first.scope, "people:read contracts:read");
  assert.equal(first.include, "true");
  // A scope already held is not repeated.
  assert.equal((await loginWith({ held: "people:read contracts:read", addScopes: "people:read" })).scope, "people:read contracts:read");
  // Without --add-scopes the parameter is not sent.
  assert.equal((await loginWith({ scopes: "people:read" })).include, null);
});

test("browserLogin with addScopes asks for the new scopes alone when the stored scopes are not readable", async () => {
  for (const held of [undefined, "opaque-token", ""]) {
    const result = await loginWith({ held, addScopes: "people:read" });
    assert.equal(result.scope, "people:read");
    assert.equal(result.include, "true");
    assert.deepEqual(result.notKept, []); // nothing known to compare
  }
});

test("browserLogin with addScopes reports the held scopes a server that ignores include_granted_scopes dropped", async () => {
  // The server honoured it: the grant has everything.
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", granted: "people:read contracts:read" })).notKept, []);
  // The server ignored it and granted only some of the list.
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", granted: "contracts:read" })).notKept, [["people:read"]]);
  // No scope in the response and none in the token: nothing is reported.
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read" })).notKept, []);
});

test("browserLogin reports the requested scopes that were not granted, and stays silent otherwise", async () => {
  assert.deepEqual((await loginWith({ scopes: "people:read,contracts:read", granted: "people:read" })).notGranted, [["contracts:read"]]);
  assert.deepEqual((await loginWith({ scopes: "people:read,contracts:read", granted: "people:read contracts:read" })).notGranted, []);
  assert.deepEqual((await loginWith({ granted: "people:read" })).notGranted, []); // the default set was requested
});

test("browserLogin with addScopes checks only the scopes it added: carried-over scopes are not reported as not granted", async () => {
  // The held scope is missing from the grant: that is reported as not kept, never as not granted.
  const dropped = await loginWith({ held: "people:read", addScopes: "contracts:read", granted: "contracts:read" });
  assert.deepEqual(dropped.notGranted, []);
  assert.deepEqual(dropped.notKept, [["people:read"]]);
  // The added scope is missing from the grant: that one is reported as not granted.
  const unticked = await loginWith({ held: "people:read", addScopes: "contracts:read", granted: "people:read" });
  assert.deepEqual(unticked.notGranted, [["contracts:read"]]);
  assert.deepEqual(unticked.notKept, []);
});

test("browserLogin with addScopes reads the new login's scopes from its access token when the response has no scope", async () => {
  // Held: people:read. The new token's claim lacks it: reported. The claim has it: not reported.
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", newToken: jwtWithScope("contracts:read") })).notKept, [["people:read"]]);
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", newToken: jwtWithScope("people:read contracts:read") })).notKept, []);
  // The response's scope wins over the claim.
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", newToken: jwtWithScope("people:read contracts:read"), granted: "contracts:read" })).notKept, [["people:read"]]);
});

test("browserLogin with addScopes accepts a comma-separated scope in the token response", async () => {
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", granted: "people:read,contracts:read" })).notKept, []);
  assert.deepEqual((await loginWith({ held: "people:read", addScopes: "contracts:read", granted: "contracts:read," })).notKept, [["people:read"]]);
});

test("browserLogin with addScopes refuses before opening anything when the request is invalid", async () => {
  const refused = (opts: Parameters<typeof loginWith>[0], code: string, pattern: RegExp) =>
    assert.rejects(() => loginWith(opts), (error: CliError) => error.code === code && pattern.test(error.message));
  await refused({ held: "people:read", addScopes: "nope:read" }, "usage.scopes", /Unknown scope/);
  await refused({ held: "people:read", addScopes: "contracts:read", scopes: "contracts:read" }, "usage.scopes", /cannot be combined/);
  await refused({ held: "people:read", addScopes: "contracts:read", readOnly: true }, "usage.scopes", /cannot be combined/);
});

test("browserLogin with --no-browser only prints the URL", async () => {
  const { store } = memoryStore();
  const { transport } = loginTransport(() => ({ status: 200, headers: {}, text: "", json: { access_token: "at", refresh_token: "rt", expires_in: 60 } }));
  let opened = false;
  const entry = await browserLogin({
    config,
    store,
    transport,
    open: false,
    openUrl: () => (opened = true),
    say: (text) => {
      const match = /(https:\/\/\S+)/.exec(text);
      if (!match) return;
      const parsed = new URL(match[1]);
      void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}`);
    },
  });
  assert.equal(opened, false);
  assert.equal(entry.access_token, "at");
});

test("browserLogin surfaces a token endpoint error and stores nothing", async () => {
  const { store, items } = memoryStore();
  const { transport } = loginTransport(() => ({ status: 400, headers: {}, text: "", json: { error: "invalid_grant", error_description: "bad code" } }));
  await assert.rejects(
    () =>
      browserLogin({
        config,
        store,
        transport,
        say: () => {},
        openUrl: (url) => {
          const parsed = new URL(url);
          void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}`);
        },
      }),
    /invalid_grant: bad code/,
  );
  assert.equal(items.size, 0);
});

test("browserLogin fails when the keychain refuses the login, instead of reporting a sign-in", async () => {
  const { store } = memoryStore();
  const refusing: CredentialStore = { ...store, set: () => false };
  const { transport } = loginTransport(() => ({ status: 200, headers: {}, text: "", json: { access_token: "at", refresh_token: "rt", expires_in: 60 } }));
  await assert.rejects(
    () =>
      browserLogin({
        config,
        store: refusing,
        transport,
        say: () => {},
        openUrl: (url) => {
          const parsed = new URL(url);
          void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}`);
        },
      }),
    (error: CliError) => error.code === "auth.keychain",
  );
  assert.equal(readOAuthEntry(store, ISSUER), null);
});

test("browserLogin rejects discovery whose issuer differs, before opening anything", async () => {
  const { store } = memoryStore();
  let opened = false;
  await assert.rejects(
    () =>
      browserLogin({
        config,
        store,
        transport: serving({ ...METADATA, issuer: "https://evil.example.test" }),
        say: () => {},
        openUrl: () => (opened = true),
      }),
    (error: Error & { code?: string }) => error.code === "oauth.issuer",
  );
  assert.equal(opened, false);
});

test("browserLogin needs an issuer", async () => {
  const unknown = { ...config, issuer: null };
  await assert.rejects(() => browserLogin({ config: unknown, store: memoryStore().store, transport: serving(METADATA), say: () => {} }), /No OAuth issuer/);
});

const SERVER = { issuer: ISSUER, clientId: "c" };
const sample: OAuthEntry = {
  v: 2,
  access_token: "at",
  refresh_token: "rt",
  expires_at: "2030-01-01T00:00:00.000Z",
};

test("revokeLogin posts the refresh token to the revocation endpoint", async () => {
  const forms: URLSearchParams[] = [];
  const transport: Transport = async (request) => {
    if (request.url.endsWith("/.well-known/oauth-authorization-server")) return { status: 200, headers: {}, text: "", json: METADATA };
    assert.equal(request.url, METADATA.revocation_endpoint);
    forms.push(new URLSearchParams(String(request.body)));
    return { status: 200, headers: {}, text: "", json: undefined };
  };
  assert.deepEqual(await revokeLogin(sample, SERVER, transport), { revoked: true });
  assert.equal(forms[0].get("token"), "rt");
  assert.equal(forms[0].get("token_type_hint"), "refresh_token");
  assert.equal(forms[0].get("client_id"), "c");
});

test("revokeLogin reports unsupported, failed and unreachable servers, with the reason a revocation failed", async () => {
  const { revocation_endpoint: _omit, ...without } = METADATA;
  assert.deepEqual(await revokeLogin(sample, SERVER, serving(without)), { revoked: "unsupported" });
  const failing: Transport = async (request) =>
    request.url.endsWith("/.well-known/oauth-authorization-server")
      ? { status: 200, headers: {}, text: "", json: METADATA }
      : { status: 500, headers: {}, text: "", json: {} };
  assert.deepEqual(await revokeLogin(sample, SERVER, failing), { revoked: false, reason: "HTTP 500" });
  assert.deepEqual(await revokeLogin(sample, SERVER, async () => Promise.reject(new Error("offline\u001b[31m"))), { revoked: false, reason: "network error: offline[31m" });
  assert.deepEqual(await revokeLogin(sample, SERVER, serving({ ...METADATA, issuer: "https://evil.example.test" })), { revoked: false, reason: "oauth.issuer" });
});

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
};

test("logout waits for a refresh in flight and revokes the refresh token that refresh stored", async () => {
  const { store, items } = memoryStore();
  writeOAuthEntry(store, ISSUER, { ...sample, refresh_token: "rt-old" });
  const revokedTokens: string[] = [];
  const transport: Transport = async (request) => {
    if (request.url.endsWith("/.well-known/oauth-authorization-server")) return { status: 200, headers: {}, text: "", json: METADATA };
    revokedTokens.push(new URLSearchParams(String(request.body)).get("token") as string);
    return { status: 200, headers: {}, text: "", json: undefined };
  };
  const inRefresh = deferred();
  const refresh = withLock(lockPath(ISSUER), async () => {
    inRefresh.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeOAuthEntry(store, ISSUER, { ...sample, refresh_token: "rt-rotated" });
  });
  await inRefresh.promise;
  const result = await logout(store, config, transport);
  await refresh;
  assert.deepEqual(result, { removed: true, revoked: true, hadLogin: true });
  assert.deepEqual(revokedTokens, ["rt-rotated"]);
  assert.equal(items.size, 0);
});

test("logout without a stored login revokes nothing", async () => {
  const { store } = memoryStore();
  const transport: Transport = async () => assert.fail("no request expected");
  assert.deepEqual(await logout(store, config, transport), { removed: false, revoked: false, hadLogin: false });
});

test("browserLogin stores its login after a refresh in flight, so the refresh cannot overwrite it", async () => {
  const { store } = memoryStore();
  const { transport } = loginTransport(() => ({ status: 200, headers: {}, text: "", json: { access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 } }));
  const inRefresh = deferred();
  const refresh = withLock(lockPath(ISSUER), async () => {
    inRefresh.resolve();
    await new Promise((resolve) => setTimeout(resolve, 100));
    writeOAuthEntry(store, ISSUER, { ...sample, access_token: "at-refreshed-old-login" });
  });
  await inRefresh.promise;
  await browserLogin({
    config,
    store,
    transport,
    say: () => {},
    openUrl: (url) => {
      const parsed = new URL(url);
      void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}&iss=${encodeURIComponent(ISSUER)}`);
    },
  });
  await refresh;
  assert.equal(readOAuthEntry(store, ISSUER)?.access_token, "at-new");
});

test("browserLogin exchanges the code only once it holds the lock, so a busy lock cannot spend the code and lose the login", async () => {
  const { store } = memoryStore();
  const order: string[] = [];
  const { transport } = loginTransport(() => {
    order.push("exchange");
    return { status: 200, headers: {}, text: "", json: { access_token: "at-new", refresh_token: "rt-new", expires_in: 3600 } };
  });
  const inRefresh = deferred();
  const refresh = withLock(lockPath(ISSUER), async () => {
    inRefresh.resolve();
    await new Promise((resolve) => setTimeout(resolve, 100));
    order.push("refresh released");
  });
  await inRefresh.promise;
  await browserLogin({
    config,
    store,
    transport,
    say: () => {},
    openUrl: (url) => {
      const parsed = new URL(url);
      void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}&iss=${encodeURIComponent(ISSUER)}`);
    },
  });
  await refresh;
  assert.deepEqual(order, ["refresh released", "exchange"]);
});

// ---------------- the legacy PAT belongs to the environment's own server ----------------

function withEnvVar(name: string, value: string, body: () => Promise<void> | void) {
  return async () => {
    const saved = process.env[name];
    process.env[name] = value;
    try {
      await body();
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  };
}

test("ownsLegacyPat is true only for the built-in issuer on its own API host", () => {
  assert.equal(ownsLegacyPat(resolveConfig({ env: "prod" })), true);
  assert.equal(ownsLegacyPat(resolveConfig({ env: "prod", baseUrl: "https://other.example.test/rest" })), false);
});

test("logout on the built-in issuer removes the login and the legacy PAT", () => {
  const { store, items } = memoryStore({ prod: "pat_legacy" });
  writeOAuthEntry(store, ISSUER, { v: 2, access_token: "a", refresh_token: "r", expires_at: "2030-01-01T00:00:00.000Z" });
  assert.equal(removeStoredLogin(store, resolveConfig({ env: "prod" })), true);
  assert.equal(items.size, 0);
});

test(
  "with an issuer override, logout keeps the legacy PAT and does not count it as removed",
  withEnvVar("DEEL_OAUTH_ISSUER", "https://idp.example.test", () => {
    const { store, items } = memoryStore({ prod: "pat_legacy" });
    assert.equal(removeStoredLogin(store, resolveConfig({ env: "prod" })), false);
    assert.equal(items.get("prod"), "pat_legacy");
    writeOAuthEntry(store, "https://idp.example.test", { v: 2, access_token: "a", refresh_token: "r", expires_at: "2030-01-01T00:00:00.000Z" });
    assert.equal(removeStoredLogin(store, resolveConfig({ env: "prod" })), true);
    assert.equal(items.get("prod"), "pat_legacy");
  }),
);

test(
  "with an issuer override, login keeps the legacy PAT",
  withEnvVar("DEEL_OAUTH_ISSUER", "https://idp.example.test", async () => {
    const { store, items } = memoryStore({ prod: "pat_legacy" });
    const meta = { ...METADATA, issuer: "https://idp.example.test", authorization_endpoint: "https://idp.example.test/oauth/authorize", token_endpoint: "https://idp.example.test/oauth/tokens" };
    const transport: Transport = async (request) =>
      request.url.endsWith("/.well-known/oauth-authorization-server")
        ? { status: 200, headers: {}, text: "", json: meta }
        : { status: 200, headers: {}, text: "", json: { access_token: "at", refresh_token: "rt", expires_in: 60 } };
    await browserLogin({
      config: resolveConfig({ env: "prod" }),
      store,
      transport,
      say: () => {},
      openUrl: (url) => {
        const parsed = new URL(url);
        void get(`${parsed.searchParams.get("redirect_uri")}?code=c&state=${parsed.searchParams.get("state")}`);
      },
    });
    assert.equal(items.get("prod"), "pat_legacy");
    assert.equal(readOAuthEntry(store, "https://idp.example.test")?.access_token, "at");
  }),
);

test(
  "an invalid issuer override fails login and logout without touching the keychain",
  withEnvVar("DEEL_OAUTH_ISSUER", "http://idp.example.test", async () => {
    const { store, items } = memoryStore({ prod: "pat_legacy" });
    const config = resolveConfig({ env: "prod" });
    const invalid = (error: Error & { code?: string }) => error.code === "config.oauth" && /must be an https URL/.test(error.message);
    await assert.rejects(() => browserLogin({ config, store, transport: serving(METADATA), say: () => {} }), invalid);
    await assert.rejects(() => logout(store, config, serving(METADATA)), invalid);
    assert.equal(items.get("prod"), "pat_legacy");
  }),
);
