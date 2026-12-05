import './spanish.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { APNs, collapseId } from '../lib/apns.mjs';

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

test("a thread's new notification replaces its earlier one on the iPhone: one per thread, not a pile", async () => {
  assert.equal(collapseId('617005C5-16A7-4157-A62C-274C29D9E603', 'S'), 't:617005C5-16A7-4157-A62C-274C29D9E603');
  assert.equal(collapseId(null, 'SERVER'), 'h:SERVER', 'a test push: one per host');
  assert.equal(collapseId(null, null), null);
  assert.ok(collapseId('x'.repeat(100), null).length <= 64, 'APNs takes at most 64 bytes');
  const sent = [];
  const apns = new APNs(() => ({ teamId: 'CRRZMY6B4Z', keyId: 'AAAAAAAAAA', key: newKey() }));
  apns._session = () => ({
    request(headers) {
      sent.push(headers);
      const on = {};
      const req = { setTimeout() {}, close() {}, on(ev, cb) { on[ev] = cb; return req; }, end() { setImmediate(() => { on.response?.({ ':status': 200 }); on.end?.(); }); } };
      return req;
    },
  });
  const device = { token: 'abc', environment: 'development', bundleId: 'com.relevo.companion' };
  assert.equal((await apns.send(device, { title: 'Ejecutor 1 necesita tu permiso', body: 'rm -rf', threadId: 'T1', serverId: 'S', kind: 'guard' })).ok, true);
  await apns.send(device, { title: 'Ejecutor 1 necesita tu permiso', body: 'otra', threadId: 'T1', serverId: 'S', kind: 'guard' });
  assert.equal(sent[0]['apns-collapse-id'], 't:T1');
  assert.equal(sent[1]['apns-collapse-id'], 't:T1', 'the second replaces the first');
  // A Live Activity update never collapses with anything.
  await apns.sendActivity({ environment: 'development', bundleId: 'com.relevo.companion' }, { event: 'update', token: 'act', state: { phase: 'idle' } });
  assert.equal(sent[2]['apns-collapse-id'], undefined);
  apns.close = () => {};
});
