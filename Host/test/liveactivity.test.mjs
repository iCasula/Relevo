import './spanish.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ActivityPusher, ACTIVITY_GAP, fitState } from '../lib/liveactivity.mjs';

function rig({ connected = [] } = {}) {
  const sent = [];
  const regs = {};
  let clock = 1_800_000_000_000;
  const timers = { setTimeout: () => ({}), clearTimeout: () => {} };
  const apns = { getConfig: () => ({ teamId: 'T', keyId: 'K', key: 'x' }), sendActivity: (reg, p) => { sent.push({ reg, ...p }); return Promise.resolve({ ok: true }); } };
  const pusher = new ActivityPusher({ apns, regs: () => regs, save: () => {}, connected: () => new Set(connected), getState: () => null, hostName: () => 'TORRE', now: () => clock, timers });
  return { pusher, sent, regs, tick: (ms) => { clock += ms; } };
}
const state = (phase, extra = {}) => ({ phase, threadTitle: 'Equipo · APP', statusLine: 'E1: compilando', running: 1, waiting: 0, updatedAt: 1, ...extra });

test('with the app closed the Live Activity only changes for what you should know, not for agents at work', async () => {
  const { pusher, sent, regs, tick } = rig();
  pusher.register({ deviceId: 'A', deviceName: 'iPhone', environment: 'development', bundleId: 'app.relevo.companion', activityToken: 'tok', pushToStartToken: 'start' });
  assert.equal(regs.A.activityToken, 'tok');
  assert.deepEqual(pusher.deliver(state('working')), [], 'agents working: nothing pushed');
  tick(60_000);
  assert.deepEqual(pusher.deliver(state('working', { statusLine: 'E2: probando', agents: [{ name: 'E2', role: 'executor', state: 'working' }] })), [], 'nor what they run');
  assert.deepEqual(pusher.deliver(state('needsYou', { statusLine: 'E1 necesita tu permiso', approval: { itemId: 'i1', title: 'git push --force', options: [] } })), [{ id: 'A', event: 'update' }], 'a permission goes at once');
  assert.equal(sent.at(-1).priority, 10);
  assert.equal(sent.at(-1).alert, undefined, 'the alert push already sounds');
  tick(2000);
  assert.deepEqual(pusher.deliver(state('needsYou', { statusLine: 'E1 necesita tu permiso', approval: { itemId: 'i1', title: 'git push --force', options: [] }, running: 3 })), [], 'counters alone: no');
  assert.deepEqual(pusher.deliver(state('needsYou', { statusLine: 'E3 necesita tu permiso', approval: { itemId: 'i2', title: 'rm', options: [] } })), [], 'another permission waits 10 s');
  tick(10_000);
  assert.deepEqual(pusher.deliver(state('needsYou', { statusLine: 'E3 necesita tu permiso', approval: { itemId: 'i2', title: 'rm', options: [] } })), [{ id: 'A', event: 'update' }]);
  tick(1000);
  assert.deepEqual(pusher.deliver(state('working')), [{ id: 'A', event: 'update' }], 'answered: the Lock Screen stops saying you are needed');
  assert.equal(sent.at(-1).priority, 5);
  tick(1000);
  assert.deepEqual(pusher.deliver(state('finished', { ready: true, statusLine: 'P1 · Prueba F4 en consola' })), [{ id: 'A', event: 'update' }], 'the orchestrator asks you something');
  tick(1000);
  assert.deepEqual(pusher.deliver(state('limit', { statusLine: 'Sin cuota' })), [{ id: 'A', event: 'update' }], 'an agent stopped');
  pusher.deliver(state('idle'));
  assert.equal(sent.at(-1).event, 'end');
  assert.equal(sent.at(-1).state.phase, 'limit', 'it ends showing the last thing it showed');
  await new Promise((r) => setImmediate(r));
  assert.equal(regs.A.activityToken, null, 'an ended activity takes no more updates');
});

test('with no activity, push-to-start opens one only when you are needed and the app is closed', () => {
  const { pusher, sent, tick } = rig();
  pusher.register({ deviceId: 'A', environment: 'development', bundleId: 'app.relevo.companion', activityToken: null, pushToStartToken: 'start' });
  assert.deepEqual(pusher.deliver(state('working')), [], 'working alone does not open it');
  assert.deepEqual(pusher.deliver(state('needsYou')), [{ id: 'A', event: 'start' }]);
  assert.equal(sent[0].attributes.macName, 'TORRE');
  assert.equal(sent[0].token, 'start');
  tick(60_000);
  pusher.deliver(state('working'));
  assert.deepEqual(pusher.deliver(state('needsYou', { statusLine: 'otra' })), [], 'not twice in 30 minutes');
  // Connected (app open): it opens its own.
  const b = rig({ connected: ['A'] });
  b.pusher.register({ deviceId: 'A', environment: 'development', bundleId: 'app.relevo.companion', pushToStartToken: 'start' });
  assert.deepEqual(b.pusher.deliver(state('needsYou')), []);
});

test('a token APNs no longer accepts is dropped, and a long permission detail is trimmed', async () => {
  const { pusher, regs } = rig();
  pusher.apns.sendActivity = () => Promise.resolve({ ok: false, status: 410, reason: 'Unregistered', gone: true });
  pusher.register({ deviceId: 'A', environment: 'production', bundleId: 'b', activityToken: 'tok' });
  pusher.deliver(state('needsYou'));
  await new Promise((r) => setImmediate(r));
  assert.equal(regs.A.activityToken, null);
  const big = fitState(state('needsYou', { approval: { itemId: '1', title: 't', detail: 'x'.repeat(9000), options: [] }, agents: Array.from({ length: 40 }, (_, i) => ({ name: `A${i}`.repeat(20), role: 'executor', state: 'working' })) }));
  assert.ok(JSON.stringify(big).length <= 3200);
  assert.equal(big.phase, 'needsYou');
});
