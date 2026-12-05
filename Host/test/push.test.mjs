// Push notifications: the provider token APNs accepts, the key you give the host, and the iPhones it reaches.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { providerToken, validKey, APNs } from '../lib/apns.mjs';
import { Host } from '../lib/host.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });

test('the provider token is an ES256 JWT signed with the APNs key', () => {
  const jwt = providerToken({ teamId: 'TEAM123456', keyId: 'KEY1234567', key: pem }, 1_800_000_000_000);
  const [h, c, sig] = jwt.split('.');
  const dec = (x) => JSON.parse(Buffer.from(x, 'base64url').toString());
  assert.deepEqual(dec(h), { alg: 'ES256', kid: 'KEY1234567' });
  assert.deepEqual(dec(c), { iss: 'TEAM123456', iat: 1_800_000_000 });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  assert.ok(validKey(pem));
  assert.equal(validKey('no es una clave'), false);
});

test('without a key nothing is sent', async () => {
  const r = await new APNs(() => null).send({ token: 'x', bundleId: 'b' }, { title: 't' });
  assert.equal(r.ok, false);
});

test('the host keeps your key and the iPhones that register, and only pushes to the ones not looking', () => {
  const P = Host.prototype;
  const saved = [];
  const h = { state: {}, peers: new Set(), pushSent: new Map(), config: { name: 'TORRE' }, apns: { jwt: null, send: (d, n) => { saved.push([d.name, n.title]); return Promise.resolve({ ok: true }); } },
    _saveState() {}, _broadcastSnapshot() {}, log() {} };
  for (const k of ['_apnsConfig', '_registerDevice', 'setPushKey', '_push']) h[k] = P[k];
  assert.throws(() => h.setPushKey({ teamId: 'corto', keyId: 'KEY1234567', key: pem }), /Team ID/);
  assert.throws(() => h.setPushKey({ teamId: 'TEAM123456', keyId: 'KEY1234567', key: 'basura' }), /\.p8/);
  h.setPushKey({ teamId: 'team123456', keyId: 'key1234567', key: pem });
  assert.equal(h.state.push.apns.teamId, 'TEAM123456');
  const phone = {}, mac = {};
  h._registerDevice(phone, { deviceId: 'D1', deviceName: 'iPhone 15 Pro', alertToken: 'abc', environment: 'development', bundleId: 'app.relevo.RelevoCompanion' });
  assert.equal(h.state.push.devices.D1.token, 'abc');
  const t = { id: 'T', title: 'Orquestador' };
  h.peers.add(phone); phone.deviceId = 'D1'; h.peers.add(mac);
  h._push(t, 'El orquestador te escribe', '¿Seguimos?', 'orquestador');
  assert.equal(saved.length, 0, 'the app is open on that iPhone: no push');
  h.peers.delete(phone);
  h._push(t, 'El orquestador te escribe', '¿Seguimos?', 'orquestador2');
  assert.deepEqual(saved, [['iPhone 15 Pro', 'El orquestador te escribe']]);
  h._push(t, 'otra vez', '', 'orquestador2');
  assert.equal(saved.length, 1, 'once a minute per thread and kind');
});

test('a message with an id is acknowledged and a repeat of it (after a dead connection) arrives once', () => {
  const sent = [], replies = [];
  const t = { id: 'T1' };
  const h = { threads: new Map([['T1', t]]), send: (th, text) => sent.push(text), sendNow: () => {}, teams: {} };
  h._repeatedMessage = Host.prototype._repeatedMessage;
  const peer = { greeted: true, send: (m) => replies.push(m.reply) };
  const handle = (a) => Host.prototype._handle.call(h, peer, 'send', a);
  handle({ threadId: 't1', text: 'hola', id: 'M1' });
  handle({ threadId: 't1', text: 'hola', id: 'M1' });
  handle({ threadId: 't1', text: 'sin id' });
  assert.deepEqual(sent, ['hola', 'sin id']);
  assert.deepEqual(replies, [{ requestId: 'M1', ok: true }, { requestId: 'M1', ok: true }]);
  handle({ threadId: 'otro', text: 'x', id: 'M2' });
  assert.equal(replies.at(-1).ok, false);
});

test('your message in the queue can be rewritten before it goes, keeping its place; an agent\'s cannot', () => {
  const t = { queued: [{ id: 'A', text: 'uno' }, { id: 'B', text: 'dos' }, { id: 'C', text: 'del orquestador', from: { name: 'Orquestador' } }] };
  const h = { _changed() {} };
  const edit = (id, text) => Host.prototype.editQueued.call(h, t, id, text);
  edit('A', '  uno, mejor dicho  ');
  assert.deepEqual(t.queued.map((q) => q.text), ['uno, mejor dicho', 'dos', 'del orquestador']);
  assert.throws(() => edit('Z', 'x'), /ya no está en la cola/);
  assert.throws(() => edit('C', 'x'), /otro agente/);
  assert.throws(() => edit('B', '   '), /vacío/);
});
