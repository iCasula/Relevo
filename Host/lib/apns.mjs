// Push notifications to the iPhone through Apple's APNs, with your own APNs key (.p8): the host signs a short
// token with it (ES256) and posts each notification over HTTP/2. No third party in between.

import http2 from 'node:http2';
import crypto from 'node:crypto';
import { t } from './i18n.mjs';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The provider token APNs asks for: valid up to an hour, renewed after 40 minutes. */
export function providerToken({ teamId, keyId, key }, now = Date.now()) {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(now / 1000) }));
  const input = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(input), { key: crypto.createPrivateKey(key), dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(signature)}`;
}

/** Whether a .p8 key can be read (without sending anything). */
export function validKey(key) {
  try { return crypto.createPrivateKey(String(key ?? '')).asymmetricKeyType === 'ec'; } catch { return false; }
}

/**
 * What a notification replaces on the iPhone (APNs «apns-collapse-id», at most 64 bytes): the earlier one of the
 * same thread, or of the same host when it isn't about a thread.
 */
export function collapseId(threadId, serverId) {
  const key = threadId ? `t:${threadId}` : serverId ? `h:${serverId}` : null;
  return key ? key.slice(0, 64) : null;
}

const TOKEN_MIN_AGE = 20 * 60_000;
const TOKEN_TTL = 40 * 60_000;

export class APNs {
  constructor(getConfig, log = () => {}) {
    this.getConfig = getConfig; // () => { teamId, keyId, key } or null
    this.log = log;
    this.jwt = null;
    this.sessions = new Map();
  }

  /**
   * APNs refuses a provider token renewed more than once every 20 minutes (429 TooManyProviderTokenUpdates), and
   * then stops sending for a while. So the token is kept 40 minutes, and only a new key (or Team / Key ID) makes
   * another sooner; one APNs rejects as invalid is kept too, since signing again with the same key won't fix it.
   * A new key also starts new connections, so the old token isn't swapped on them.
   */
  _token(config, now = Date.now()) {
    const id = `${config.teamId}/${config.keyId}/${crypto.createHash('sha256').update(String(config.key)).digest('hex')}`;
    const j = this.jwt;
    if (j && j.id === id) {
      const age = now - j.at;
      if (age < (j.expired ? TOKEN_MIN_AGE : TOKEN_TTL)) return j.token;
    } else if (j) {
      this.close();
    }
    this.jwt = { token: providerToken(config, now), at: now, id };
    return this.jwt.token;
  }

  _session(host) {
    let s = this.sessions.get(host);
    if (s && !s.closed && !s.destroyed) return s;
    s = http2.connect(`https://${host}`);
    s.on('error', () => {});
    s.on('close', () => this.sessions.delete(host));
    s.setTimeout(5 * 60_000, () => s.close());
    this.sessions.set(host, s);
    return s;
  }

  /**
   * One notification to one device. Resolves { ok, status, reason }; a token APNs no longer accepts comes back
   * with gone: true so the host forgets it. A thread's new notification replaces the one it had on the iPhone
   * (same collapse id): one per thread, the latest, instead of a pile.
   */
  send(device, { title, body, threadId, serverId, kind }) {
    const payload = {
      aps: { alert: { title: String(title).slice(0, 120), body: String(body ?? '').slice(0, 400) }, sound: 'default', 'thread-id': threadId ?? 'relevo', 'interruption-level': 'time-sensitive' },
      threadId, serverId, kind,
    };
    return this._post(device.token, device.environment, { topic: device.bundleId, type: 'alert', priority: 10, collapseId: collapseId(threadId, serverId) }, payload);
  }

  /**
   * An ActivityKit push to the iPhone's Live Activity: event "update" or "end" to the activity's own token,
   * "start" to the app's push-to-start token (with `attributes`). `state` is its content-state.
   */
  sendActivity(reg, { event, token, state, priority = 5, alert = null, attributes = null, now = Date.now() }) {
    const t = Math.floor(now / 1000);
    const aps = { timestamp: t, event, 'content-state': state };
    if (state.phase === 'working') aps['stale-date'] = t + 30 * 60;
    if (event === 'end') aps['dismissal-date'] = t + 10 * 60;
    if (event === 'start') { aps['attributes-type'] = 'RelevoActivityAttributes'; aps.attributes = attributes ?? {}; }
    if (alert) aps.alert = { title: String(alert.title).slice(0, 120), body: String(alert.body ?? '').slice(0, 300), ...(alert.sound ? { sound: 'default' } : {}) };
    return this._post(token, reg.environment, { topic: `${reg.bundleId}.push-type.liveactivity`, type: 'liveactivity', priority }, { aps });
  }

  _post(deviceToken, environment, { topic, type, priority, collapseId = null }, body) {
    const config = this.getConfig();
    if (!config) return Promise.resolve({ ok: false, reason: t('The APNs key is missing') });
    let token;
    try { token = this._token(config); } catch (e) { return Promise.resolve({ ok: false, reason: t('Invalid APNs key: {error}', { error: e.message }) }); }
    const host = environment === 'production' ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
    const payload = JSON.stringify(body);
    return new Promise((resolve) => {
      let req;
      try {
        req = this._session(host).request({
          ':method': 'POST', ':path': `/3/device/${deviceToken}`, authorization: `bearer ${token}`,
          'apns-topic': topic, 'apns-push-type': type, 'apns-priority': String(priority), 'content-type': 'application/json',
          ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
        });
      } catch (e) { resolve({ ok: false, reason: e.message }); return; }
      let status = 0, data = '';
      req.setTimeout(20_000, () => { req.close(); resolve({ ok: false, reason: t('APNs is not responding') }); });
      req.on('response', (h) => { status = h[':status']; });
      req.on('data', (d) => { data += d; });
      req.on('error', (e) => resolve({ ok: false, reason: e.message }));
      req.on('end', () => {
        let reason = null;
        try { reason = JSON.parse(data || '{}').reason ?? null; } catch {}
        if (reason === 'ExpiredProviderToken' && this.jwt?.token === token) this.jwt.expired = true;
        resolve({ ok: status === 200, status, reason, gone: status === 410 || ['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic', 'ExpiredToken'].includes(reason) });
      });
      req.end(payload);
    });
  }

  close() { for (const s of this.sessions.values()) s.close(); this.sessions.clear(); }
}
