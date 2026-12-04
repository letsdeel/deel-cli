// Helpers that several test files used to define for themselves, line for line.
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { MapEntry } from "../scripts/public-api/command-map.ts";
import { run } from "../src/cli.ts";
import { createContext } from "../src/core/context.ts";
import type { HttpRequest, HttpResponse, Transport } from "../src/core/http.ts";
import { captureIO } from "../src/core/io.ts";
import type { CredentialStore } from "../src/core/keychain.ts";
import { setGeneratedDescriptorsForTests } from "../src/public-api/commands.ts";
import type { Descriptor } from "../src/types.ts";
import { tempDir } from "./stubs.ts";

/** Finds one descriptor by method and path in `descriptors`, and fails the test when there is none. */
export const descriptorIn = (descriptors: Descriptor[]) => (method: string, path: string) => {
  const found = descriptors.find((d) => d.method === method && d.path === path);
  assert.ok(found, `descriptor ${method} ${path} exists`);
  return found;
};

/** A context whose transport records every request and answers it with `handler`. */
export function ctxWith(handler: (req: HttpRequest) => HttpResponse) {
  const io = captureIO({});
  const seen: HttpRequest[] = [];
  const ctx = createContext({
    config: { env: "demo", baseUrl: "https://example.test/rest", issuer: "https://example.test", clientId: "cli", oauthBaseUrlOk: true },
    token: "tok_SECRET",
    io,
    clock: () => 1000,
    rng: () => "req-fixed-id",
    logger: () => {},
    baseTransport: async (req) => {
      seen.push(req);
      return handler(req);
    },
  });
  return { ctx, io, seen, out: () => JSON.parse(io.stdout.join("")) };
}

/** Runs the CLI with `argv` against `descriptors` and returns the exit code and what it wrote to stdout and stderr. */
export async function capture(argv: string[], descriptors: Descriptor[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = ((chunk: any) => (out.push(String(chunk)), true)) as typeof process.stdout.write;
  process.stderr.write = ((chunk: any) => (err.push(String(chunk)), true)) as typeof process.stderr.write;
  setGeneratedDescriptorsForTests(descriptors);
  try {
    const code = await run(argv);
    return { code, out: out.join(""), err: err.join("") };
  } finally {
    setGeneratedDescriptorsForTests(undefined);
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

// A private lock and log directory and no credentials from the caller's environment, restored after the test.
export function isolated(t: TestContext) {
  const keys = ["DEEL_LOG_DIR", "DEEL_TOKEN", "DEEL_OAUTH_ISSUER", "DEEL_ENV"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.DEEL_LOG_DIR = tempDir(t);
  t.after(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

export function memoryStore(): CredentialStore & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    available: () => true,
    get: (account) => items.get(account) ?? null,
    set: (account, value) => (items.set(account, value), true),
    remove: (account) => items.delete(account),
  };
}

export const def = (method: string, path: string, extra: Record<string, unknown> = {}) => ({
  api: "rest", method, path, version: "2026-01-01", beta_until: null, sunset_at: null, operation: { responses: {}, ...extra },
});
export const gadgetOp = (extra: Record<string, any> = {}) => ({ summary: "S", responses: { "200": { description: "ok" } }, ...extra });
export const gadget = (extra: Record<string, any>) => ({ api: "rest", method: "GET", path: "/gadgets", version: "2026-01-01", beta_until: null, sunset_at: null, operation: gadgetOp(), ...extra });

export const entry = (method: string, path: string, command: string, extra: Partial<MapEntry> = {}): MapEntry => ({ method, path, command, ...extra });
export const serving = (json: unknown, status = 200): Transport => async () => ({ status, headers: {}, text: "", json }) as HttpResponse;
export const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
