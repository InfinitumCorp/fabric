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

test("tokens, secrets and bodies with escaped quotes are redacted", () => {
  const out = redact('access_token=abc123secret body="a \\"b\\" hidden"');
  assert.ok(!out.includes("abc123secret"), out);
  assert.ok(!out.includes("hidden"), out);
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
