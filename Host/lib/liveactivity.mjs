// The iPhone Live Activity while the app is closed: with your APNs key the host sends ActivityKit pushes
// itself, as the Mac app does. The app hands over two tokens when it connects: its current activity's
// (to update or end it) and its push-to-start one (to open a new activity when you're needed).

import { t } from './i18n.mjs';

/** Changes within something you should know (another permission, a new line from the orchestrator) at most this often. */
export const ACTIVITY_GAP = 10_000;
/** Push-to-start only to an iPhone that used this host lately (it may have moved to another one since). */
const START_SEEN = 3 * 86_400_000;
/** And at most once in this long, until the app registers the activity it started. */
const START_GAP = 30 * 60_000;
/** APNs takes up to 4 KB; the content-state is trimmed to fit with room to spare. */
const MAX_STATE = 3200;

/**
 * With the app closed the activity only changes for what you should know: a permission or a question waits for you,
 * the orchestrator talks to you or asks you something (a test, a decision), an agent stopped at its limit. What the
 * agents are doing meanwhile (who works, which command) isn't pushed: open the app to see it. Leaving one of those
 * states is pushed too, so the Lock Screen doesn't keep saying you're needed.
 */
export const matters = (s) => !!s && (s.phase === 'needsYou' || s.phase === 'limit' || s.ready === true);
/** What of a state you need to see: not the line of agents, the counters or what command runs. */
const keyOf = (s) => JSON.stringify({ phase: s.phase, ready: !!s.ready, threadId: s.threadId ?? null,
  statusLine: matters(s) ? s.statusLine ?? null : null, approval: s.approval?.itemId ?? null });

/** The state as small as APNs needs: the permission's detail goes first, then the line of agents. */
export function fitState(state) {
  let s = JSON.parse(JSON.stringify(state));
  if (s.approval?.detail) s.approval.detail = String(s.approval.detail).slice(0, 400);
  if (JSON.stringify(s).length > MAX_STATE && s.approval) delete s.approval.detail;
  if (JSON.stringify(s).length > MAX_STATE && s.agents) s.agents = s.agents.slice(0, 6);
  if (JSON.stringify(s).length > MAX_STATE) { delete s.agents; delete s.detail; }
  return s;
}

export class ActivityPusher {
  /**
   * regs(): deviceId → { name, environment, bundleId, activityToken, pushToStartToken, seenAt } (saved with the
   * host's state); connected(): ids of the iPhones connected now; getState(): the current activity state.
   */
  constructor({ apns, regs, save, connected, getState, hostName, log = () => {}, now = Date.now, timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { apns, regs, save, connected, getState, hostName, log, now, timers });
    this.lastSent = new Map(); // deviceId → { state, at, started }
    this.timer = null;
  }

  get ready() {
    return !!this.apns.getConfig() && Object.values(this.regs()).some((r) => r.activityToken || r.pushToStartToken);
  }

  /** Tokens from an iPhone (sent on connect and whenever they change); a null activity token: it ended. */
  register(reg) {
    if (!reg?.deviceId) return;
    const all = this.regs();
    const old = all[reg.deviceId];
    const next = {
      name: reg.deviceName ?? old?.name ?? 'iPhone', environment: reg.environment === 'production' ? 'production' : 'development',
      bundleId: reg.bundleId ?? old?.bundleId ?? null, activityToken: reg.activityToken ?? null, pushToStartToken: reg.pushToStartToken ?? null,
      seenAt: this.now(),
    };
    if (old?.activityToken !== next.activityToken) {
      const last = this.lastSent.get(reg.deviceId);
      // A new activity hasn't seen anything from us; one that ended neither needs an "end".
      if (last) this.lastSent.set(reg.deviceId, { ...last, state: null, started: next.activityToken ? 0 : last.started });
    }
    all[reg.deviceId] = next;
    this.save();
  }

  forget(deviceId) {
    delete this.regs()[deviceId];
    this.lastSent.delete(deviceId);
  }

  /**
   * Sends the state to each iPhone when it brings something you should know (see `matters`), or ends what it
   * showed: at once when it starts or stops mattering, changes within it every 10 s at most.
   */
  deliver(state = this.getState(), { force = false } = {}) {
    if (!this.apns.getConfig()) return [];
    const now = this.now();
    const connected = this.connected();
    const sent = [];
    for (const [id, reg] of Object.entries(this.regs())) {
      if (!reg.bundleId) continue;
      const last = this.lastSent.get(id);
      const seen = last?.state;
      const ending = state.phase === 'idle' && reg.activityToken && seen && seen.phase !== 'idle';
      if (!force && !ending) {
        if (seen && keyOf(seen) === keyOf(state)) continue;
        if (!matters(state) && !matters(seen)) continue; // agents at work: nothing for you
      }
      const turned = matters(state) !== matters(seen) || !seen || seen.phase !== state.phase || !!seen.ready !== !!state.ready;
      if (!force && !turned && !ending && now - last.at < ACTIVITY_GAP) { this._later(ACTIVITY_GAP - (now - last.at)); continue; }
      let push;
      if (reg.activityToken) {
        if (state.phase === 'idle') push = { event: 'end', token: reg.activityToken, state: fitState(seen ?? state), priority: 5 };
        else push = { event: 'update', token: reg.activityToken, state: fitState(state), priority: turned && matters(state) ? 10 : 5 };
      } else if (reg.pushToStartToken && matters(state) && turned && !connected.has(id)
                 && now - (reg.seenAt ?? 0) < START_SEEN && now - (last?.started ?? 0) > START_GAP) {
        // The alert push already sounds: this one only puts the activity on the Lock Screen.
        push = { event: 'start', token: reg.pushToStartToken, state: fitState(state), priority: 10,
                 attributes: { macName: this.hostName() }, alert: { title: state.threadTitle || 'Relevo', body: state.statusLine ?? '' } };
      } else {
        // Nothing to show it on: remember the state, so an activity started later doesn't get it twice.
        if (!reg.activityToken) this.lastSent.set(id, { state, at: last?.at ?? 0, started: last?.started ?? 0 });
        continue;
      }
      this.lastSent.set(id, { state, at: now, started: push.event === 'start' ? now : last?.started ?? 0 });
      sent.push({ id, event: push.event });
      this.apns.sendActivity(reg, { ...push, now }).then((r) => this._result(id, push, r));
    }
    return sent;
  }

  _result(id, push, r) {
    const reg = this.regs()[id];
    if (!reg) return;
    if (r.ok) {
      if (push.event === 'end' && reg.activityToken === push.token) { reg.activityToken = null; this.save(); }
      return;
    }
    this.log(t('Live Activity to {device} ({event}): {status} {reason}', { device: reg.name, event: push.event, status: r.status ?? '', reason: r.reason ?? '' }).trim());
    if (r.gone) {
      if (push.event === 'start') reg.pushToStartToken = null;
      else if (reg.activityToken === push.token) reg.activityToken = null;
      this.save();
    }
  }

  _later(ms) {
    if (this.timer) return;
    this.timer = this.timers.setTimeout(() => { this.timer = null; this.deliver(); }, Math.max(ms, 500));
    this.timer.unref?.();
  }

  stop() { if (this.timer) this.timers.clearTimeout(this.timer); this.timer = null; }
}
