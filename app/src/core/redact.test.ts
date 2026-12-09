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
  const out = redact('from @ana_b.veil to +1 555-765-4321 and +15557654321 Basic dXNlcjpwYXNz secret=s3cr3t sig=AbC code=123456 body="say \\"hi\\" ok"');
  for (const leak of ["ana_b", "765-4321", "15557654321", "dXNlcjpwYXNz", "s3cr3t", "AbC", "123456", "say", "hi", " ok"]) {
    assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
  }
  assert.equal(redact("took 120 ms, 3 + 4 items"), "took 120 ms, 3 + 4 items");
});
