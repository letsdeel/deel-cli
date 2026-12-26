// Credential resolution. Precedence: --token-stdin > DEEL_TOKEN > OS keychain (OAuth login, then a legacy PAT).
// stdin/env are pass-through (never persisted); the keychain holds the browser login.

import { readFileSync } from "node:fs";
import { CliError } from "./errors.ts";
import { HEADER } from "./constants.ts";
import { isSensitiveKey } from "./logging.ts";
import { credentialStore } from "./keychain.ts";
import type { CredentialStore } from "./keychain.ts";
import { ENVIRONMENTS, assertIssuerOverride, ownsLegacyPat } from "./config.ts";
import type { Config } from "./config.ts";
import { fetchTransport } from "./http.ts";
import { shellQuote } from "./shell.ts";
import type { TokenProvider, Transport } from "./http.ts";
import { createOAuthSource, printable, readOAuthEntry } from "./oauth.ts";
import type { OAuthSource } from "./oauth.ts";

// "oauth" is the browser login; "keychain" is a PAT stored by an earlier release.
export type TokenSource = "stdin" | "env" | "keychain" | "oauth" | "none";

export type ResolvedToken = {
  token: string | null; // for oauth: the stored access token (possibly expired; send it through authFor)
  source: TokenSource;
  oauth?: OAuthSource;
};

export type ResolveOpts = {
  tokenStdin?: boolean;
  // Required: a stored login is only sent to the server of this config's environment.
  config: Config;
  store?: CredentialStore;
  transport?: Transport; // for OAuth refresh; tests inject a fake
  now?: () => number;
};

export function resolveToken(opts: ResolveOpts): ResolvedToken {
  if (opts.tokenStdin) {
    const token = readFileSync(0, "utf8").trim();
    return { token: token || null, source: "stdin" };
  }
  const envToken = process.env.DEEL_TOKEN;
  if (envToken) return { token: envToken.trim() || null, source: "env" };
  const { config } = opts;
  const store = opts.store ?? credentialStore();
  if (!store.available()) return { token: null, source: "none" };
  assertIssuerOverride(config);
  const entry = config.issuer ? readOAuthEntry(store, config.issuer) : null;
  if (entry && config.issuer) {
    // OAuth tokens only travel to the environment that issued them.
    if (!config.oauthBaseUrlOk) throw baseUrlRefused(config);
    const oauth = createOAuthSource({ store, issuer: config.issuer, clientId: config.clientId, entry, transport: opts.transport ?? fetchTransport, now: opts.now });
    return { token: entry.access_token, source: "oauth", oauth };
  }
  const token = ENVIRONMENTS[config.env] ? store.get(config.env) : null; // a PAT saved by an earlier release
  if (token) {
    if (!ownsLegacyPat(config)) throw baseUrlRefused(config);
    return { token, source: "keychain" };
  }
  return { token: null, source: "none" };
}

// Saved logins only travel to their own environment's server; say how to reach another one instead.
export function baseUrlRefused(config: Config): CliError {
  const known = ENVIRONMENTS[config.env];
  const host = new URL(config.baseUrl).host;
  const allowed = new URL(known ? known.baseUrl : (config.issuer ?? config.baseUrl)).host;
  if (known && host === allowed) {
    // Same host, so the cause is DEEL_OAUTH_ISSUER pointing the login at another server.
    return new CliError(
      "auth.base_url",
      `The "${config.env}" PAT saved by an earlier release is not sent while DEEL_OAUTH_ISSUER points at ${config.issuer ?? "another server"}.`,
      "Unset DEEL_OAUTH_ISSUER, or use DEEL_TOKEN or --token-stdin with a PAT.",
    );
  }
  const next = known
    ? `To use ${host} as its own environment, run without --env ${config.env} or DEEL_ENV. Otherwise use DEEL_TOKEN or --token-stdin with a PAT.`
    : `Use a --base-url on ${allowed}, or unset DEEL_OAUTH_ISSUER.`;
  return new CliError("auth.base_url", `The "${config.env}" login is only sent to ${allowed}, not to ${host}.`, next);
}

// What to hand to the HTTP layer: a provider for OAuth (refreshes on demand), the plain token otherwise.
export function authFor(resolved: ResolvedToken): string | TokenProvider {
  const oauth = resolved.oauth;
  if (oauth) return () => oauth.token();
  return requireToken(resolved);
}

export function requireToken(resolved: ResolvedToken): string {
  if (!resolved.token) {
    throw new CliError(
      "auth.missing",
      "No API token found.",
      "Run 'deel auth login', set DEEL_TOKEN, or pipe a PAT with --token-stdin.",
    );
  }
  return resolved.token;
}

// Never render a token: mask everything but the last 4 chars.
export function maskToken(token: string): string {
  return token.length <= 4 ? "****" : `****${token.slice(-4)}`;
}

export type Identity = {
  id?: number;
  email?: string;
  full_name?: string;
  profile_type?: string;
  organization_id?: number;
  organization_name?: string;
};

export function extractIdentity(json: unknown): Identity {
  const source = (json ?? {}) as Record<string, unknown>;
  return {
    id: source.id,
    email: source.email,
    full_name: source.full_name,
    profile_type: source.profile_type,
    organization_id: source.organization_id,
    organization_name: source.organization_name,
  } as Identity;
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const redacted: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    // Authorization keeps its scheme; any other header that names a credential (a cookie, an API key) is masked whole.
    redacted[name] = name.toLowerCase() === HEADER.authorization ? "Bearer ***" : isSensitiveKey(name) ? "***" : value;
  }
  return redacted;
}

// The payload of a JWT, decoded without verifying the signature: the server verifies the token, so the CLI only
// uses claims to display them or to give a better error before a call. Null when the token is not a JWT.
export function accessTokenClaims(token: string): Record<string, unknown> | null {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    if (claims && typeof claims === "object" && !Array.isArray(claims)) return claims as Record<string, unknown>;
  } catch {
    /* not a JWT */
  }
  return null;
}

// The scope claim of an access token, for display only (`deel auth status`).
// The scopes a stored access token holds, one name each; empty where the claim is missing, blank or unreadable.
export function heldScopes(token: string): string[] {
  return (accessTokenScope(token) ?? "").split(/[\s,]+/).filter(Boolean);
}

export function accessTokenScope(token: string): string | null {
  const scope = accessTokenClaims(token)?.scope;
  if (typeof scope === "string") return scope;
  if (Array.isArray(scope) && scope.every((item) => typeof item === "string")) return scope.join(" ");
  return null;
}

// The command that signs in again with `scopes` added to the ones the login holds, for an error's next step. The
// scope names come from the server, so they are quoted for the shell.
export function addScopesCommand(scopes: string[], where: string[] = []): string {
  const login = ["deel auth login", ...where].join(" ");
  return scopes.length > 0 ? `${login} --add-scopes ${shellQuote(scopes.join(","))}` : `${login} --add-scopes <scope>`;
}

// What the credential in use means for a missing-scope error: a stored OAuth login can be extended with
// `deel auth login --add-scopes`, and says its other scopes stay only when its token shows them. A token from
// DEEL_TOKEN or stdin is not extended by it.
export type LoginKind = { keepsScopes: boolean; scopesKnown: boolean; where?: string[] };

// The flags that say which login a command used (--env, --base-url, --ca-cert), as shell words, to repeat in a command
// the user is told to run: without them it would act on the default environment instead.
export function whereFlags(opts: { env?: unknown; baseUrl?: string; caCerts?: string[] }): string[] {
  return [
    ...(typeof opts.env === "string" ? [`--env ${shellQuote(opts.env)}`] : []),
    ...(opts.baseUrl !== undefined ? [`--base-url ${shellQuote(opts.baseUrl)}`] : []),
    ...(opts.caCerts ?? []).map((path) => `--ca-cert ${shellQuote(path)}`),
  ];
}

export function loginKind(resolved: ResolvedToken): LoginKind {
  const oauth = resolved.oauth;
  return { keepsScopes: oauth !== undefined, scopesKnown: oauth !== undefined && heldScopes(oauth.current().access_token).length > 0 };
}

// The next step of a missing-scope error, the same for generated commands and web-app actions. `scopes` are the
// ones the server names (holding any one is enough). The command is the last thing in the text, unquoted, because
// the scope names in it come from the server and are already quoted for the shell.
export function missingScopeNext(scopes: string[], login: Partial<LoginKind> = {}): string {
  if (login.keepsScopes) {
    return login.scopesKnown
      ? `To add a scope it needs (your other scopes stay), run: ${addScopesCommand(scopes, login.where)}`
      : `This login's scopes can't be read here, so check afterwards that the others you use are still there. To add a scope it needs, run: ${addScopesCommand(scopes, login.where)}`;
  }
  return `Use a login or token that holds ${scopes.length > 0 ? scopes.map((scope) => printable(scope)).join(" or ") : "the scope it needs"}: 'deel auth login --scopes <scopes>' signs in with exactly the scopes you list, so include the ones you already use.`;
}
