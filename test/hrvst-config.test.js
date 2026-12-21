import test from 'node:test';
import assert from 'node:assert/strict';
import { hrvstPublicConfig } from '../server/hrvst.js';

test('HRVST stays off until an https origin is configured', () => {
  assert.deepEqual(hrvstPublicConfig({}), { enabled: false });
  assert.deepEqual(hrvstPublicConfig({ FABRIC_HRVST_URL: 'http://hrvst.example' }), { enabled: false });
  assert.deepEqual(hrvstPublicConfig({ FABRIC_HRVST_URL: 'not a url' }), { enabled: false });
  const on = hrvstPublicConfig({ FABRIC_HRVST_URL: 'https://hrvst.example/ignored' });
  assert.equal(on.enabled, true);
  assert.equal(on.origin, 'https://hrvst.example');
  assert.equal(on.endpoint, 'https://hrvst.example/v1/usage');
  assert.equal(on.app, 'fabric');
  assert.equal(on.silo, 'https://hrvst.example/');
});

test('defense and VEIL editions are refused', () => {
  for (const edition of ['mil', 'defense', 'veil', 'mil-test']) {
    assert.deepEqual(hrvstPublicConfig({ FABRIC_EDITION: edition, FABRIC_HRVST_URL: 'https://hrvst.example' }), { enabled: false });
  }
  assert.equal(hrvstPublicConfig({ FABRIC_EDITION: 'commercial', FABRIC_HRVST_URL: 'https://hrvst.example' }).enabled, true);
});

test('HRVST refuses origins with embedded credentials and reads the Expo edition fallback', () => {
  assert.deepEqual(hrvstPublicConfig({ FABRIC_HRVST_URL: 'https://user:pw@hrvst.example' }), { enabled: false });
  assert.deepEqual(hrvstPublicConfig({ FABRIC_HRVST_URL: 'https://user@hrvst.example' }), { enabled: false });
  assert.deepEqual(hrvstPublicConfig({ FABRIC_HRVST_URL: '   ' }), { enabled: false });
  assert.deepEqual(hrvstPublicConfig({ EXPO_PUBLIC_EDITION: ' DEFENSE ', FABRIC_HRVST_URL: 'https://hrvst.example' }), { enabled: false });
  // FABRIC_EDITION wins over the Expo fallback, and similar-looking editions are not refused.
  assert.equal(hrvstPublicConfig({ FABRIC_EDITION: 'commercial', EXPO_PUBLIC_EDITION: 'mil', FABRIC_HRVST_URL: 'https://hrvst.example' }).enabled, true);
  assert.equal(hrvstPublicConfig({ FABRIC_EDITION: 'milestone', FABRIC_HRVST_URL: 'https://hrvst.example' }).enabled, true);
  assert.equal(hrvstPublicConfig({ FABRIC_HRVST_URL: 'https://hrvst.example:8443/x?y#z' }).origin, 'https://hrvst.example:8443');
});
