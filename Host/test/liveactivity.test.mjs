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
const state = (phase, extra = {}) => ({ phase, threadTitle: 'Equipo · ME1', statusLine: 'E1: compilando', running: 1, waiting: 0, updatedAt: 1, ...extra });

test('the Live Activity is updated through APNs: phase changes at once, small ones every 10 s, same content never', async () => {
  const { pusher, sent, regs, tick } = rig();
  pusher.register({ deviceId: 'A', deviceName: 'iPhone', environment: 'development', bundleId: 'app.relevo.companion', activityToken: 'tok', pushToStartToken: 'start' });
  assert.equal(regs.A.activityToken, 'tok');
  assert.deepEqual(pusher.deliver(state('working')), [{ id: 'A', event: 'update' }]);
  assert.equal(sent[0].priority, 5);
  assert.deepEqual(pusher.deliver(state('working', { updatedAt: 9 })), [], 'only the time changed');
  tick(2000);
  assert.deepEqual(pusher.deliver(state('working', { statusLine: 'E2: probando' })), [], 'a small change waits');
  tick(ACTIVITY_GAP);
  assert.deepEqual(pusher.deliver(state('working', { statusLine: 'E2: probando' })), [{ id: 'A', event: 'update' }]);
  tick(1000);
  assert.deepEqual(pusher.deliver(state('needsYou')), [{ id: 'A', event: 'update' }], 'a new phase goes at once');
  assert.equal(sent.at(-1).priority, 10);
  assert.equal(sent.at(-1).alert, undefined, 'the alert push already sounds');
  pusher.deliver(state('idle'));
  assert.equal(sent.at(-1).event, 'end');
  assert.equal(sent.at(-1).state.phase, 'needsYou', 'it ends showing the last thing it showed');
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
  pusher.deliver(state('working'));
  await new Promise((r) => setImmediate(r));
  assert.equal(regs.A.activityToken, null);
  const big = fitState(state('needsYou', { approval: { itemId: '1', title: 't', detail: 'x'.repeat(9000), options: [] }, agents: Array.from({ length: 40 }, (_, i) => ({ name: `A${i}`.repeat(20), role: 'executor', state: 'working' })) }));
  assert.ok(JSON.stringify(big).length <= 3200);
  assert.equal(big.phase, 'needsYou');
});
