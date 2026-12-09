import { test } from "node:test";
import assert from "node:assert/strict";
import { redact } from "./redact.ts";

test("redacts user ids, tokens and bodies", () => {
  const out = redact('send @alice:fabric.localhost token=syt_abc123 Bearer xyz.987 body="meet at 9"');
  assert.ok(!out.includes("alice"));
  assert.ok(!out.includes("syt_abc123"));
  assert.ok(!out.includes("xyz.987"));
  assert.ok(!out.includes("meet at 9"));
  assert.match(out, /\[user\]/);
});

test("redacts FABRIC handles, phone numbers, Basic auth, secrets and quoted bodies with escapes", () => {
  const out = redact('from @ana_b.veil to +1 555-765-4321 and +15557654321 Basic dXNlcjpwYXNz secret=s3cr3t sig=AbC otp=123456 body="say \\"hi\\" ok"');
  for (const leak of ["ana_b", "765-4321", "15557654321", "dXNlcjpwYXNz", "s3cr3t", "AbC", "123456", "say", "hi", " ok"]) {
    assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
  }
  // ordinary log text stays readable
  for (const plain of [
    "took 120 ms, 3 + 4 items",
    "basic auth failed",
    "Basic mode on",
    "exit code=1 status code=500",
    "diff +120 -45 (3)",
    "at 2026-12-10T02:51:00+03:00 v1.37.1 from 10.0.0.1 +120 ms",
  ]) {
    assert.equal(redact(plain), plain);
  }
});
