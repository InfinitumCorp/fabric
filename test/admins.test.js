import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { adminAddresses, isAdmin } from '../server/admins.js';

const FOUNDER = 'founder@infinitum.example';

test('admins come only from env: INFINITUM_ADMIN_EMAILS plus FABRIC_ADMINS', () => {
  assert.equal(adminAddresses({}).size, 0, 'no env, no admins');
  assert.equal(isAdmin({ cid: 'cid:w', email: FOUNDER }, adminAddresses({})), false);
  const admins = adminAddresses({
    INFINITUM_ADMIN_EMAILS: ` ${FOUNDER.toUpperCase()} , not-an-address, a@b@c`,
    FABRIC_ADMINS: 'Ops@Infinitum.example',
  });
  assert.deepEqual([...admins].sort(), [FOUNDER, 'ops@infinitum.example']);
  assert.equal(isAdmin({ cid: 'cid:w', email: 'Founder@Infinitum.Example' }, admins), true);
  assert.equal(isAdmin({ cid: 'cid:w', username: FOUNDER.toUpperCase() }, admins), true);
  assert.equal(isAdmin({ cid: FOUNDER }, admins), true);
  assert.equal(isAdmin({ cid: 'cid:ops', email: 'ops@infinitum.example' }, admins), true);
  assert.equal(isAdmin({ cid: 'cid:x', email: `${FOUNDER}.evil.example` }, admins), false);
  assert.equal(isAdmin({ cid: 'cid:ada', email: 'ada@example.com' }, admins), false);
  assert.equal(isAdmin(null, admins), false);
});

test('no admin identity is hard-coded in the source', () => {
  const src = readFileSync(new URL('../server/admins.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /FOREVER_ADMIN\s*=|['"][^'"\s]+@[^'"\s]+\.[a-z]+['"]/i);
});
