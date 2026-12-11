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

test("JSON-shaped secrets and upper-case token/bearer are redacted", () => {
  const out = redact('{"access_token":"at_LEAK1","refresh_token": "rt_LEAK2","password":"pw_LEAK3","otp":918273,"user":"ok"} TOKEN=tk_LEAK4 bearer br_LEAK5');
  for (const leak of ["at_LEAK1", "rt_LEAK2", "pw_LEAK3", "tk_LEAK4", "br_LEAK5", "918273"]) {
    assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
  }
  assert.ok(out.includes('"user":"ok"'), out);
});

test("hyphenated JSON keys and header-style secrets are redacted", () => {
  const out = redact('{"x-api-key":"AK_LEAK1","client-secret": "CS_LEAK2","refresh-token":"RT_LEAK3","room":"ok"}');
  for (const leak of ["AK_LEAK1", "CS_LEAK2", "RT_LEAK3"]) assert.ok(!out.includes(leak), `${leak} leaked: ${out}`);
  assert.ok(out.includes('"room":"ok"'), out);
  for (const line of ["X-Api-Key: AK_LEAK4", "Cookie: sid=SID_LEAK5; theme=dark", "Set-Cookie: sid=SID_LEAK6; Path=/; HttpOnly", "Authorization: Digest username=u, response=DG_LEAK7"]) {
    const r = redact(line);
    assert.ok(!/LEAK/.test(r), `leaked: ${r}`);
    assert.match(r, /: \[redacted\]$/);
  }
  assert.equal(redact("cookie consent banner shown"), "cookie consent banner shown");
});
