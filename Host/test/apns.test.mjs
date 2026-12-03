import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { APNs } from '../lib/apns.mjs';

const newKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });

test('the APNs provider token is renewed at most every 20 minutes, sooner only for a new key', () => {
  const apns = new APNs(() => null);
  let closed = 0;
  apns.close = () => { closed++; };
  const config = { teamId: 'CRRZMY6B4Z', keyId: 'AAAAAAAAAA', key: newKey() };
  const t0 = 1_800_000_000_000, min = 60_000;
  const first = apns._token(config, t0);
  assert.equal(apns._token(config, t0 + 39 * min), first, 'kept 40 minutes');
  assert.equal(apns._token({ ...config }, t0 + 5 * min), first, 'saving the same key again keeps it');
  assert.equal(closed, 0);
  // APNs says it expired (a skewed clock): not renewed before 20 minutes, then it is.
  apns.jwt.expired = true;
  assert.equal(apns._token(config, t0 + 10 * min), first);
  const second = apns._token(config, t0 + 21 * min);
  assert.notEqual(second, first);
  assert.equal(apns._token(config, t0 + 22 * min), second);
  // A new key: a new token at once, on new connections.
  const third = apns._token({ ...config, keyId: 'BBBBBBBBBB', key: newKey() }, t0 + 23 * min);
  assert.notEqual(third, second);
  assert.equal(closed, 1);
  assert.equal(apns._token(config, t0 + 60 * min) !== third, true, 'and back to the old one is a change too');
});
