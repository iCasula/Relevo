// The Mac app's other windows and sheets: Settings (Subscriptions, General, iPhone, Integrations), Usage,
// DiffSheet, CommitSheet and the Git menu, quick actions, «Several agents», Trace, Add project, the
// out-of-quota plan editor, sign-in, and the image viewer.

import { esc, markdown } from './markdown.mjs';
import { icon, badge } from './icons.mjs';
import { showMenu, openPopover, closePopover, openSheet, alertSheet, toast, chooseFolder, linkify } from './kit.mjs';
import {
  app, hooks, post, sendTo, request, requester, createThread, Client, uuid, host, snap, nameOf, has, accountOf, modelOf, modelName, visibleModels,
  maxPercent, threadOf, summaryOf, projectOf, shortTokens, usd, pct, grouped, reset, relative, effortName, MODES, chartColor, providerOf, copyText,
  t, tn, tc, locale, language, LANGUAGES, save, load,
} from './core.mjs';
import { usageBar, statusLabel, imageData, running } from './widgets.mjs';

let main = { select() {}, render() {} };
export function bind(fns) { main = fns; }

const hostsWith = (feature) => [...app.hosts.entries()].filter(([id]) => has(id, feature));
const hostSelect = (list, current, attr) => (list.length > 1
  ? `<select class="field" ${attr}>${list.map(([id, h]) => `<option value="${esc(id)}"${id === current ? ' selected' : ''}>${esc(nameOf(h))}</option>`).join('')}</select>` : '');

// MARK: - Add project (NewProjectSheet)

export function openNewProject() {
  const hosts = hostsWith('projects');
  if (!hosts.length) { toast(t('No connected host lets you add projects from here')); return; }
  let hostId = main.currentHost?.() ?? hosts[0][0];
  if (!hosts.some(([id]) => id === hostId)) hostId = hosts[0][0];
  let mode = 0;
  const s = openSheet({ width: 520, body: '' });
  const draw = () => {
    const root = snap(hostId)?.hostSettings?.projectsRoot ?? '';
    s.el.innerHTML = `<div class="sheet-title">${t('Add project')}</div>
      ${hosts.length > 1 ? `<div class="form-row" style="padding:0">${t('On {host}', { host: hostSelect(hosts, hostId, 'data-host-sel') })}</div>` : ''}
      <div class="seg"><button class="${mode === 0 ? 'on' : ''}" data-mode="0">${t("Open existing folder")}</button><button class="${mode === 1 ? 'on' : ''}" data-mode="1">${t("Create new project")}</button></div>
      ${mode === 0 ? `<div class="sheet-sub">${t("Choose the project's folder. The agents will work inside it.")}</div>
        <label class="form-row" style="padding:0"><input type="checkbox" class="check" data-agents checked> ${t('Set up shared memory (AGENTS.md) if there is none')}</label>`
      : `<div class="form-group">
          <div class="form-row"><span style="width:80px">${t('Name')}</span><input class="field-input grow" data-name placeholder="${t('my-project')}"></div>
          <div class="form-row"><span style="width:80px">${t('Location')}</span><input class="field-input grow mono" data-loc value="${esc(root)}"><button class="btn" data-pick-loc>${t('Choose…')}</button></div>
          <div class="form-row"><label><input type="checkbox" class="check" data-git checked> ${t('Initialize a git repository')}</label></div>
          <div class="form-row"><label><input type="checkbox" class="check" data-agents checked> ${t("Shared memory for all agents (AGENTS.md)")}</label></div></div>`}
      <div class="caption red" data-err></div>
      <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button>
        <button class="btn primary" data-yes>${mode === 0 ? t('Choose folder…') : t('Create')}</button></div>`;
    const $ = (q) => s.el.querySelector(q);
    s.el.querySelectorAll('[data-mode]').forEach((b) => { b.onclick = () => { mode = Number(b.dataset.mode); draw(); }; });
    $('[data-host-sel]')?.addEventListener('change', (e) => { hostId = e.target.value; draw(); });
    $('[data-no]').onclick = s.close;
    $('[data-pick-loc]')?.addEventListener('click', async () => {
      const p = await chooseFolder({ title: t('Location'), start: $('[data-loc]').value, request: requester(hostId) });
      if (p) $('[data-loc]').value = p;
    });
    $('[data-yes]').onclick = async () => {
      let r;
      if (mode === 0) {
        const path = await chooseFolder({ title: t("Choose the project's folder"), request: requester(hostId), confirm: t('Choose') });
        if (!path) return;
        r = await request(hostId, { addProject: { path } });
      } else {
        const name = $('[data-name]').value.trim();
        if (!name) { $('[data-err]').textContent = t('Give it a name'); return; }
        r = await request(hostId, { createProject: { name, git: $('[data-git]').checked, location: $('[data-loc]').value.trim() } });
      }
      if (!r.ok) { $('[data-err]').textContent = r.error; return; }
      if ($('[data-agents]')?.checked) await request(hostId, { setupSharedMemory: { projectId: r.projectId } });
      s.close();
      const id = await createThread(hostId, r.projectId);
      if (id) main.select(hostId, id);
    };
  };
  draw();
}

// MARK: - Settings

const TABS = [['accounts', 'Subscriptions', 'person.2.crop.square.stack'], ['general', 'General', 'gearshape'], ['iphone', 'iPhone', 'iphone.gen3'], ['integrations', 'Integrations', 'puzzlepiece.extension']];
let settingsOpen = null;
// The update check answers when GitHub does (seconds, on a slow line): the panel shows it as it arrives.
hooks.onUpdate = () => { if (settingsOpen?.tab?.() === 'integrations') settingsOpen.redraw(); };

export function openSettings(tab = 'accounts', hostId) {
  if (tab === 'updates') tab = 'integrations';
  settingsOpen?.close();
  const hosts = hostsWith('settings');
  const state = { tab, hostId: hostId ?? main.currentHost?.() ?? hosts[0]?.[0], account: null };
  if (!hosts.some(([id]) => id === state.hostId)) state.hostId = hosts[0]?.[0];
  const s = openSheet({ className: 'settings-win', width: 680, focus: false, onClose: () => { settingsOpen = null; } });
  settingsOpen = s;
  s.tab = () => state.tab;
  const draw = () => {
    // The refresh keeps where you were scrolled in the subscription's details.
    const scrolled = s.el.querySelector('.acct-detail')?.scrollTop ?? 0;
    const wasAccount = state.account;
    const title = TABS.find((t) => t[0] === state.tab)[1];
    s.el.innerHTML = `<div class="settings-tabs"><button class="close" data-close title="${t('Close')}"></button><div class="wt">${esc(t(title))}</div>${TABS.map(([id, label, ic]) => `<button class="tab${id === state.tab ? ' on' : ''}" data-tab="${id}">${icon(ic, { size: 26 })}<span>${t(label)}</span></button>`).join('')}</div><div class="settings-body" data-body></div>`;
    s.el.querySelector('[data-close]').onclick = s.close;
    s.el.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { state.tab = b.dataset.tab; draw(); }; });
    const body = s.el.querySelector('[data-body]');
    if (state.tab === 'accounts') {
      drawAccounts(body, state, draw);
      const detail = body.querySelector('.acct-detail');
      if (detail && state.account === wasAccount) detail.scrollTop = scrolled;
    } else if (state.tab === 'general') drawGeneral(body, state, draw);
    else if (state.tab === 'iphone') drawIPhone(body);
    else drawIntegrations(body);
  };
  s.redraw = draw;
  draw();
  // Live updates (statuses, new accounts) while open, without losing what's being typed.
  const tick = setInterval(() => {
    if (!settingsOpen) { clearInterval(tick); return; }
    const focused = s.el.contains(document.activeElement) && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
    if (!focused && state.tab === 'accounts') draw();
  }, 3000);
}

function hostPickerHTML(state) {
  const hosts = hostsWith('settings');
  return hosts.length > 1 ? `<div class="form-row" style="padding:0 0 12px">Host ${hostSelect(hosts, state.hostId, 'data-settings-host')}</div>` : '';
}
function bindHostPicker(root, state, redraw) {
  root.querySelector('[data-settings-host]')?.addEventListener('change', (e) => { state.hostId = e.target.value; state.account = null; redraw(); });
}

const HELP = {
  claude: 'Open the link from <code>claude auth login</code> (OAuth for your Claude Pro/Max/Team subscription) and paste the code it shows you.',
  codex: 'Opens the ChatGPT sign-in (Plus/Pro/Team plan) through Codex, with a device code.',
  gemini: 'Sign in to Antigravity CLI (<code>agy</code>) with your Google account: open the link it shows.',
  grok: 'Sign in to Grok Build (<code>grok login</code>) with your own Grok plan, in a terminal on the host: open the link it shows and enter the code there.',
  opencode: 'Sign in to OpenCode with your own plan, such as OpenCode Go, in a terminal on the host (<code>opencode acp --login</code>, the sign-in of OpenCode itself): choose it there and sign in on the page it opens. Its models and their efforts appear once it is signed in.',
};

function drawAccounts(body, state, redraw) {
  const hostId = state.hostId;
  if (!hostId) { body.innerHTML = `<div class="center">${t('No connected host can be set up from here.')}</div>`; return; }
  const sn = snap(hostId);
  const accounts = sn?.accounts ?? [];
  const defs = sn?.hostSettings?.accounts ?? [];
  if (!state.account || !accounts.some((a) => a.id === state.account)) state.account = accounts[0]?.id ?? null;
  body.className = 'settings-body split';
  const statusIc = (a) => (a.status?.loggedIn === false ? `<span class="st warn">${icon('exclamationmark.circle.fill', { size: 15 })}</span>` : a.status?.loggedIn ? `<span class="st ok">${icon('checkmark.circle.fill', { size: 15 })}</span>` : `<span class="st off">${icon('pause.circle', { size: 15 })}</span>`);
  body.innerHTML = `<div class="acct-list">${hostPickerHTML(state) ? `<div style="padding:10px 10px 0">${hostPickerHTML(state)}</div>` : ''}<div class="items">${accounts.map((a) => `<button class="acct-item${a.id === state.account ? ' on' : ''}${a.hidden ? ' hidden-acc' : ''}" data-acc="${esc(a.id)}">${badge(a, 18)}<div class="grow"><div class="nm">${esc(a.name)}</div><div class="em">${a.hidden ? tc('subscription', 'Hidden') : esc(a.status?.email ?? a.agentName)}</div></div>${a.hidden ? `<span class="st off">${icon('eye.slash', { size: 14 })}</span>` : statusIc(a)}</button>`).join('')}</div>
    <div class="bottom"><button class="tb-btn" data-add-acc title="${t("Add provider")}">${icon('plus', { size: 13 })}</button><button class="tb-btn" data-del-acc${state.account ? '' : ' disabled'}>${icon('minus', { size: 13 })}</button><span class="grow"></span><button class="btn link small" data-detect>${t('Detect CLIs')}</button></div></div>
    <div class="acct-detail" data-detail></div>`;
  bindHostPicker(body, state, redraw);
  body.querySelectorAll('[data-acc]').forEach((b) => { b.onclick = () => { state.account = b.dataset.acc; redraw(); }; });
  body.querySelector('[data-detect]').onclick = () => { sendTo(hostId, Client.refreshUsage()); toast(t('Checking the subscriptions…')); };
  body.querySelector('[data-add-acc]').onclick = (e) => addAccountMenu(e.currentTarget, hostId, state, redraw);
  body.querySelector('[data-del-acc]').onclick = async () => {
    const a = accountOf(hostId, state.account);
    if (!a) return;
    const ok = await alertSheet({ title: t('Remove {name}?', { name: a.name }), message: t('It stops being used on this host; the threads that used it move to another one. Its session folder is kept.'), buttons: [{ label: t('Remove'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] });
    if (!ok) return;
    const r = await request(hostId, { removeAccount: { accountId: a.id } });
    if (!r.ok) toast(r.error);
    state.account = null;
    setTimeout(redraw, 400);
  };
  const detail = body.querySelector('[data-detail]');
  const a = accountOf(hostId, state.account);
  if (!a) {
    detail.innerHTML = `<div class="center"><div>${t('Choose a subscription')}</div><div class="caption" style="max-width:300px;text-align:center">${t("Relevo uses each CLI's official sign-in: Claude Code, Codex, Antigravity, Grok Build and OpenCode. It also supports pay-per-use APIs such as DeepSeek.")}</div></div>`;
    return;
  }
  const def = defs.find((d) => d.id === a.id) ?? {};
  const s = a.status ?? {};
  const isAPI = !!a.usesAPIKey;
  const kind = a.kind.split(':')[0];
  const cliKey = { claude: 'claude', api: 'claude', codex: 'codex', antigravity: 'antigravity', grok: 'grok', opencode: 'opencode' }[def.type] ?? null;
  const cliName = { claude: 'claude', codex: 'codex', antigravity: 'agy', grok: 'grok', opencode: 'opencode' }[cliKey];
  const custom = sn.hostSettings?.cliPaths?.[cliKey] ?? '';
  const found = cliKey ? sn.hostCLIs?.[cliKey] ?? null : null;
  const canLogin = has(hostId, 'login') && !isAPI && (def.type !== 'acp' || sn.hostProviders?.acp.find((p) => p.id === def.preset)?.login);
  // An ACP agent added with an API key (Gemini CLI): its preset says what a key looks like.
  const acpKey = def.type === 'acp' && def.keyLogin ? sn.hostProviders?.acp?.find((p) => p.id === def.preset) ?? null : null;
  const keyHint = def.type === 'grok' ? 'xai-…' : acpKey ? acpKey.key?.placeholder ?? '…' : 'sk-…';
  detail.innerHTML = `
    <div class="form-group"><div class="form-row">${badge(a, 30)}<div class="l"><div style="font-weight:700">${esc(a.agentName)}</div>${statusLabel(a)}</div></div></div>
    ${isAPI ? `<div class="form-section">API key</div><div class="form-group"><div class="form-row"><input type="password" class="field-input grow" data-key placeholder="${def.hasKey ? t('Saved on the host (paste another one to change it)') : esc(keyHint)}" autocomplete="off"><button class="btn" data-save-key>${t('Save')}</button></div>
      <div class="form-row"><div class="caption">${acpKey ? t('The key is stored only on the host and is given only to {agent}, which runs with it in a folder of its own: your own sign-in in {agent} stays as it is.', { agent: esc(acpKey.name) }) : t('The key is stored only on the host and is sent only to the official {name} API.', { name: esc(a.name) })}</div></div></div>` : ''}
    <div class="form-section">${isAPI ? t('Account') : t('Session')}</div>
    <div class="form-group"><div class="form-row">${canLogin ? `<button class="btn" data-login>${icon('person.badge.key', { size: 13 })} ${s.loggedIn === false ? t('Sign in') : t('Sign in again')}</button>` : ''}<button class="btn" data-check>${icon('arrow.clockwise', { size: 12 })} ${t('Check')}</button></div>
      ${HELP[kind] && !isAPI ? `<div class="form-row"><div class="caption">${t(HELP[kind])}</div></div>` : ''}
      ${(s.windows ?? []).map((w) => `<div class="form-row">${usageBar(w, true)}</div>`).join('')}
      ${s.note ? `<div class="form-row"><div class="caption">${esc(s.note)}</div></div>` : ''}${s.error ? `<div class="form-row"><div class="caption orange">${esc(s.error)}</div></div>` : ''}</div>
    ${def.type === 'codex' && has(hostId, 'codexKey') ? `<div class="form-section">${t('OpenAI API key')}</div>
    <div class="form-group"><div class="form-row"><input type="password" class="field-input grow" data-codex-key placeholder="${def.keyLogin ? t('It already uses an API key: paste another one to change it') : t('sk-… (instead of your ChatGPT account)')}" autocomplete="off"><button class="btn" data-codex-key-save>${t('Use this key')}</button></div>
      <div class="form-row"><div class="caption">${t("Codex stores it in this subscription's folder; Relevo neither stores it nor sends it anywhere else. With an API key every token is paid for and there are no 5-hour or weekly limits. To go back to your ChatGPT account, use Sign in again.")}</div></div></div>` : ''}
    ${isAPI || def.keyLogin ? `<div class="form-section">${t('Spend')}</div><div class="form-group"><div class="form-row"><div class="caption" data-spend>${t('Calculating…')}</div></div></div>` : ''}
    <div class="form-section">${t('Models')}</div>
    <div class="form-group">${a.models.filter((m) => m.id !== 'default').length ? a.models.map((m) => `<div class="form-row"><label style="display:flex;gap:8px;align-items:center;min-width:0"><input type="checkbox" class="check" data-model="${esc(m.id)}"${m.hidden ? '' : ' checked'}${m.id === 'default' ? ' disabled' : ''}> <span>${esc(m.name)}</span>${m.detail ? `<span class="caption" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(m.detail)}</span>` : ''}</label></div>`).join('') : `<div class="form-row caption">${t('This subscription has not given its list of models yet.')}</div>`}
      <div class="form-row"><span class="caption grow">${s.updatedAt ? t("Provider's list checked {when}", { when: esc(relative(s.updatedAt)) }) : t('Not checked yet in this session')}</span><button class="btn small" data-check>${t('Refresh list')}</button></div></div>
    <div class="caption" style="margin:6px 12px 0">${t("The ones you untick don't appear in the thread's model menu, or in handoffs, comparisons or suggestions. Threads that already use one keep it.")}</div>
    <div class="form-section">${t('Configuration')}</div>
    <div class="form-group">${has(hostId, 'hideAccounts') ? `<div class="form-row"><label class="te-check" style="margin:0"><input type="checkbox" class="check" data-hide-acc${a.hidden ? ' checked' : ''}><span>${t("<b>Hide this subscription</b> · it doesn't appear when choosing a model or in teams, and Relevo doesn't use it for handoffs or check it. Threads that already use it stay on it. It is kept as it is: untick this to use it again.")}</span></label></div>` : ''}
      <div class="form-row"><span style="width:120px">${t('Name')}</span><input class="field-input grow" data-f="name" value="${esc(a.name)}"></div>
      ${def.type === 'api' && def.preset === 'custom' ? `<div class="form-row"><span style="width:120px">${t('API URL')}</span><input class="field-input grow mono" data-f="baseURL" value="${esc(def.baseURL ?? '')}"></div><div class="form-row"><span style="width:120px">${t('Models')}</span><input class="field-input grow mono" data-f="models" value="${esc((def.models ?? []).join(', '))}"></div>` : ''}
      ${def.type === 'acp' && def.preset === 'custom' ? `<div class="form-row"><span style="width:120px">${t("Executable path")}</span><input class="field-input grow mono" data-f="command" value="${esc(def.command ?? '')}"></div><div class="form-row"><span style="width:120px">${t('ACP arguments')}</span><input class="field-input grow mono" data-f="args" value="${esc((def.args ?? []).join(' '))}"></div>` : ''}
      <div class="form-row"><span class="grow"></span><button class="btn" data-save-cfg>${t('Save changes')}</button></div></div>
    ${cliKey ? `<div class="form-section">${t('Program')}</div>
    <div class="form-group"><div class="form-row"><input class="field-input grow mono" data-cli placeholder="${found ? esc(found) : t('Path to {program}', { program: `${cliName}${sn.hostPlatform === 'win32' ? '.exe' : ''}` })}" value="${esc(custom)}"><button class="btn" data-save-cli>${t('Save')}</button></div>
      <div class="form-row"><div class="caption${found ? '' : ' orange'}">${found ? (custom ? t('Custom path: {path}. Leave it empty to find it automatically.', { path: esc(found) }) : t('Found: {path}. Leave it empty to find it automatically.', { path: esc(found) })) : sn.hostPlatform === 'win32' ? t('"{program}" was not found on {host}. In PowerShell, <span class="mono">(Get-Command {program}).Source</span> tells you where it is: paste that path here.', { program: cliName, host: esc(sn.macName ?? t('the host')) }) : t('"{program}" was not found on {host}. In a terminal, <span class="mono">which {program}</span> tells you where it is: paste that path here.', { program: cliName, host: esc(sn.macName ?? t('the host')) })}</div></div></div>` : ''}`;
  const $ = (q) => detail.querySelector(q);
  $('[data-save-cli]')?.addEventListener('click', async () => {
    const r = await request(hostId, { setSettings: { settings: { cliPaths: { [cliKey]: $('[data-cli]').value } } } });
    toast(r.ok ? t('Saved: checking the subscription…') : r.error);
    if (r.ok) setTimeout(redraw, 1500);
  });
  detail.querySelectorAll('[data-check]').forEach((b) => { b.onclick = () => { sendTo(hostId, Client.refreshUsage()); toast(t('Checking…')); }; });
  $('[data-login]')?.addEventListener('click', () => openLogin(hostId, a.id));
  $('[data-hide-acc]')?.addEventListener('change', async (e) => {
    const r = await request(hostId, { updateAccount: { accountId: a.id, account: { hidden: e.target.checked } } });
    toast(r.ok ? (e.target.checked ? t('{name} is hidden', { name: a.name }) : t('{name} is available again', { name: a.name })) : r.error);
    setTimeout(redraw, 400);
  });
  $('[data-codex-key-save]')?.addEventListener('click', async (e) => {
    const key = $('[data-codex-key]').value.trim();
    if (!key) return;
    e.currentTarget.disabled = true;
    const r = await request(hostId, { loginWithKey: { accountId: a.id, key } });
    $('[data-codex-key]').value = '';
    toast(r.ok ? t('{name} now uses your OpenAI API key', { name: a.name }) : r.error);
    setTimeout(redraw, 400);
  });
  // What it has spent, estimated from its turns' tokens (an API key's provider doesn't tell its balance).
  const spend = $('[data-spend]');
  if (spend) {
    Promise.all([1, 30].map((days) => request(hostId, { usageReport: { days } }))).then(([d, m]) => {
      const of = (r) => (r.ok ? (r.usage?.byModel ?? []).filter((x) => x.accountId === a.id).reduce((n, x) => n + (x.cost ?? 0), 0) : null);
      const [day, month] = [of(d), of(m)];
      spend.textContent = day === null ? t("Couldn't calculate it") : t("Estimated from the tokens: {day} in the last 24 h · {month} in 30 days. The balance you have left is shown only on the provider's website.", { day: usd(day), month: usd(month) });
    });
  }
  $('[data-save-key]')?.addEventListener('click', async () => {
    const key = $('[data-key]').value.trim();
    if (!key) return;
    const r = await request(hostId, { updateAccount: { accountId: a.id, account: { apiKey: key } } });
    toast(r.ok ? t('API key saved') : r.error);
  });
  detail.querySelectorAll('[data-model]').forEach((c) => {
    c.onchange = async () => {
      const hiddenModels = [...detail.querySelectorAll('[data-model]')].filter((x) => !x.checked).map((x) => x.dataset.model);
      if (hiddenModels.length >= a.models.length - 1 && !c.checked) { c.checked = true; toast(t('Leave at least one model visible')); return; }
      const r = await request(hostId, { updateAccount: { accountId: a.id, account: { hiddenModels } } });
      if (!r.ok) toast(r.error);
    };
  });
  $('[data-save-cfg]').onclick = async () => {
    const account = {};
    detail.querySelectorAll('[data-f]').forEach((i) => { account[i.dataset.f] = i.value; });
    const r = await request(hostId, { updateAccount: { accountId: a.id, account } });
    toast(r.ok ? t('Changes saved') : r.error);
  };
}

function addAccountMenu(anchor, hostId, state, redraw) {
  const prov = snap(hostId)?.hostProviders ?? { api: [], acp: [] };
  // Codex with an OpenAI API key (pay per use) instead of a ChatGPT sign-in: a Codex subscription of its own.
  const addCodexKey = () => {
    const s = openSheet({ width: 440, body: `<div class="sheet-title">OpenAI API · Codex</div>
      <div class="sheet-sub">${t("Paste an OpenAI API key. Codex stores it in this subscription's folder on the host; Relevo doesn't store it. Every token is paid for, with no 5-hour or weekly limits.")} <a href="https://platform.openai.com/api-keys" target="_blank" rel="noopener">${t('Create an API key')}</a></div>
      <div class="form-group"><div class="form-row"><span style="width:90px">${t('Name')}</span><input class="field-input grow" data-name value="Codex API"></div>
        <div class="form-row"><span style="width:90px">API key</span><input type="password" class="field-input grow" data-key placeholder="sk-…" autocomplete="off"></div></div>
      <div class="caption red" data-err></div>
      <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes>${t('Add')}</button></div>` });
    const $ = (q) => s.el.querySelector(q);
    $('[data-no]').onclick = () => s.close();
    $('[data-yes]').onclick = async () => {
      const key = $('[data-key]').value.trim();
      if (!/^sk-/.test(key)) { $('[data-err]').textContent = t('An OpenAI API key starts with sk-'); return; }
      $('[data-yes]').disabled = true;
      $('[data-yes]').innerHTML = `<span class="spinner"></span> ${t('Signing in…')}`;
      const r = await request(hostId, { addAccount: { account: { type: 'codex', keyLogin: true, name: $('[data-name]').value.trim() || 'Codex API' } } });
      if (!r.ok) { $('[data-err]').textContent = r.error; $('[data-yes]').disabled = false; $('[data-yes]').textContent = t('Add'); return; }
      const k = await request(hostId, { loginWithKey: { accountId: r.accountId, key } });
      state.account = r.accountId;
      s.close();
      toast(k.ok ? t('Added: Codex with your API key') : t('Added, but {error}. Paste the key again in its details.', { error: k.error }));
      setTimeout(redraw, 500);
    };
  };
  // Grok Build with an API key (pay per use) instead of a Grok plan's sign-in. Grok gets it as XAI_API_KEY.
  const addGrokKey = () => {
    const s = openSheet({ width: 440, body: `<div class="sheet-title">Grok API · Grok Build</div>
      <div class="sheet-sub">${t('Paste a Grok API key. It is stored on the host and given only to Grok Build, which sends it to the official Grok API. Every token is paid for.')}</div>
      <div class="form-group"><div class="form-row"><span style="width:90px">${t('Name')}</span><input class="field-input grow" data-name value="Grok API"></div>
        <div class="form-row"><span style="width:90px">API key</span><input type="password" class="field-input grow" data-key placeholder="xai-…" autocomplete="off"></div></div>
      <div class="caption red" data-err></div>
      <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes>${t('Add')}</button></div>` });
    const $ = (q) => s.el.querySelector(q);
    $('[data-no]').onclick = () => s.close();
    $('[data-yes]').onclick = async () => {
      const key = $('[data-key]').value.trim();
      if (!key) { $('[data-err]').textContent = t('The API key is missing'); return; }
      $('[data-yes]').disabled = true;
      const r = await request(hostId, { addAccount: { account: { type: 'grok', keyLogin: true, apiKey: key, name: $('[data-name]').value.trim() || 'Grok API' } } });
      if (!r.ok) { $('[data-err]').textContent = r.error; $('[data-yes]').disabled = false; return; }
      state.account = r.accountId;
      s.close();
      toast(t('Added: Grok Build with your API key'));
      setTimeout(redraw, 500);
    };
  };
  // An ACP agent that can run on an API key (Gemini CLI with a Gemini API key), pay per use, instead of the
  // sign-in it keeps: the key goes in the agent's own environment, in a folder of its own on the host.
  const addACPKey = (p) => {
    const s = openSheet({ width: 440, body: `<div class="sheet-title">${esc(p.key.name)} · ${esc(p.name)}</div>
      <div class="sheet-sub">${t("Paste a {name} key. It is stored on the host and given only to {agent}, which sends it to the official API. Every token is paid for, by the billing account of the key's project.", { name: esc(p.key.name), agent: esc(p.name) })}${p.key.keyURL ? ` <a href="${esc(p.key.keyURL)}" target="_blank" rel="noopener">${t('Create an API key')}</a>` : ''}</div>
      <div class="form-group"><div class="form-row"><span style="width:90px">${t('Name')}</span><input class="field-input grow" data-name value="${esc(p.key.name)}"></div>
        <div class="form-row"><span style="width:90px">API key</span><input type="password" class="field-input grow" data-key placeholder="${esc(p.key.placeholder ?? '')}" autocomplete="off"></div>
        <div class="form-row"><div class="caption">${t('{agent} runs with it in a folder of its own on the host, so your own sign-in in {agent} stays as it is.', { agent: esc(p.name) })}</div></div></div>
      <div class="caption red" data-err></div>
      <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes>${t('Add')}</button></div>` });
    const $ = (q) => s.el.querySelector(q);
    $('[data-no]').onclick = () => s.close();
    $('[data-yes]').onclick = async () => {
      const key = $('[data-key]').value.trim();
      if (!key) { $('[data-err]').textContent = t('The API key is missing'); return; }
      $('[data-yes]').disabled = true;
      const r = await request(hostId, { addAccount: { account: { type: 'acp', preset: p.id, keyLogin: true, apiKey: key, name: $('[data-name]').value.trim() || p.key.name } } });
      if (!r.ok) { $('[data-err]').textContent = r.error; $('[data-yes]').disabled = false; return; }
      state.account = r.accountId;
      s.close();
      toast(t('Added: {agent} with your API key', { agent: p.name }));
      setTimeout(redraw, 500);
    };
  };
  const add = async (account) => {
    let apiKey;
    if (account.type === 'api' && account.preset !== 'custom') {
      apiKey = await new Promise((resolve) => {
        const s = openSheet({ width: 420, body: `<div class="sheet-title">${esc(prov.api.find((p) => p.id === account.preset)?.name ?? 'API')}</div>
          <div class="sheet-sub">${t("Paste your API key. It is stored on the host and is sent only to the provider's official API.")}${prov.api.find((p) => p.id === account.preset)?.keyURL ? ` <a href="${esc(prov.api.find((p) => p.id === account.preset).keyURL)}" target="_blank" rel="noopener">${t('Create an API key')}</a>` : ''}</div>
          <input type="password" class="field-input" data-key placeholder="sk-…" autofocus>
          <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes>${t('Add')}</button></div>`, onClose: () => resolve(null) });
        s.el.querySelector('[data-no]').onclick = () => s.close();
        s.el.querySelector('[data-yes]').onclick = () => { const v = s.el.querySelector('[data-key]').value.trim(); resolve(v || null); s.close(); };
      });
      if (!apiKey) return;
    }
    if (account.preset === 'custom') {
      const ok = await new Promise((resolve) => {
        const api = account.type === 'api';
        const s = openSheet({ width: 480, body: `<div class="sheet-title">${api ? t('Anthropic-compatible API') : t('ACP agent')}</div>
          <div class="form-group">${api ? `<div class="form-row"><span style="width:110px">URL</span><input class="field-input grow mono" data-baseurl placeholder="https://…/anthropic"></div><div class="form-row"><span style="width:110px">API key</span><input type="password" class="field-input grow" data-key></div><div class="form-row"><span style="width:110px">${t('Models')}</span><input class="field-input grow mono" data-models placeholder="${t('model-1, model-2')}"></div>`
            : `<div class="form-row"><span style="width:110px">${t('Command')}</span><input class="field-input grow mono" data-cmd placeholder="${t('path to the executable')}"></div><div class="form-row"><span style="width:110px">${t('Arguments')}</span><input class="field-input grow mono" data-args placeholder="--acp"></div>`}</div>
          <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes>${t('Add')}</button></div>`, onClose: () => resolve(false) });
        const $ = (q) => s.el.querySelector(q);
        $('[data-no]').onclick = () => s.close();
        $('[data-yes]').onclick = () => {
          if (api) Object.assign(account, { baseURL: $('[data-baseurl]').value, apiKey: $('[data-key]').value, models: $('[data-models]').value });
          else Object.assign(account, { command: $('[data-cmd]').value, args: $('[data-args]').value });
          resolve(true); s.close();
        };
      });
      if (!ok) return;
    }
    const r = await request(hostId, { addAccount: { account: { ...account, ...(apiKey ? { apiKey } : {}) } } });
    if (!r.ok) { toast(r.error); return; }
    state.account = r.accountId;
    setTimeout(redraw, 500);
  };
  showMenu(anchor, [
    { label: 'Claude', action: () => add({ type: 'claude' }) },
    { label: 'ChatGPT · Codex', action: () => add({ type: 'codex' }) },
    ...(has(hostId, 'codexKey') ? [{ label: 'OpenAI API · Codex (API key)', action: () => addCodexKey() }] : []),
    { label: 'Gemini (Antigravity)', action: () => add({ type: 'antigravity' }) },
    ...(has(hostId, 'grok') ? [{ label: 'Grok Build', action: () => add({ type: 'grok' }) }, { label: 'Grok API · Grok Build (API key)', action: () => addGrokKey() }] : []),
    ...(has(hostId, 'opencode') ? [{ label: 'OpenCode', action: () => add({ type: 'opencode' }) }] : []),
    '-',
    ...prov.api.map((p) => ({ label: p.id === 'custom' ? t('Another Anthropic-compatible API…') : `${p.name} (API)`, action: () => add({ type: 'api', preset: p.id }) })),
    '-',
    ...prov.acp.flatMap((p) => [{ label: p.id === 'custom' ? t('Another ACP agent…') : p.name, action: () => add({ type: 'acp', preset: p.id }) },
      ...(p.key ? [{ label: `${p.key.name} · ${p.name} (API key)`, action: () => addACPKey(p) }] : [])]),
  ]);
}

/** The «Notifications» switches of a host (its `notify` setting), in the order they are shown. */
const NOTIFY_KINDS = [
  ['pedir', 'The orchestrator asks you for something', 'A test, a piece of information or a decision that only you can give it.'],
  ['permiso', 'An agent asks you something or needs your permission', 'Also when Relevo stops an action that only you can allow.'],
  ['parado', 'The team has stopped', "Nobody is working and the orchestrator isn't handing out work, the orchestrator isn't answering, or the team has been paused by its budget."],
  ['hito', 'Milestones and sub-milestones reached', 'Every time the orchestrator marks one as reached.'],
  ['auditoria', 'Periodic audit finished', "The conclusion of each of the auditor's reviews. Its answers to the orchestrator never notify you."],
  ['corte', 'Orchestrator turn cut short', 'Relevo cuts short an orchestrator turn that has produced nothing for minutes, so that it carries on.'],
];

function drawGeneral(body, state, redraw) {
  const hostId = state.hostId;
  const sn = snap(hostId);
  if (!sn) { body.innerHTML = `<div class="center">${t('No connection to the host.')}</div>`; return; }
  const st = sn.hostSettings ?? {};
  const accounts = sn.accounts ?? [];
  const planMode = st.limitPlan?.mode ?? 'ask';
  const opt = (v, label, cur) => `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(label)}</option>`;
  body.innerHTML = `${hostPickerHTML(state)}
    <div class="form-section">${t('Handoff between agents')}</div>
    <div class="form-group">
      <div class="form-row"><div class="l">${t('If the quota runs out')}<span class="cap">${t('What a thread does when its agent runs out of quota, unless the thread has its own setting (in its model menu). When handing over, it passes the request on with all the context; when waiting, the same agent carries on where it left off once the quota resets.')}</span></div>
        <select class="field" data-set="limitPlan">${opt('ask', t('Tell me and let me decide'), planMode)}${opt('mostQuota', t('Move to the subscription with the most quota'), planMode)}${opt('chain', t('Move to the ones I choose, in order'), planMode)}${opt('wait', t('Wait for the reset and carry on'), planMode)}</select></div>
      ${planMode === 'chain' ? `<div class="form-row"><span class="caption grow">${esc(st.limitPlanSummary ?? '')}</span><button class="btn small" data-edit-chain>${t('Edit order…')}</button></div>` : ''}
      <div class="form-row"><div class="l">${t('Default subscription')}</div><select class="field" data-set="defaultAccountId">${opt('', t('The one with the most free quota'), st.defaultAccountId ?? '')}${accounts.filter((a) => !a.hidden || a.id === st.defaultAccountId).map((a) => opt(a.id, a.name, st.defaultAccountId)).join('')}</select></div>
      <div class="form-row"><div class="l">${t('Seconds before handing over')}</div><input type="number" class="field-input" style="width:70px" min="0" max="300" data-set="relayDelay" value="${st.relayDelay ?? 10}"></div>
    </div>
    <div class="form-section">${t('Relevo suggests')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t("Choose the model for the task")}<span class="cap">${t('As you type, it suggests the right subscription, model and reasoning for the task, using up first the quota that would otherwise be lost. In the middle of a thread it only suggests a change if it is worth the handoff.')}</span></div>
      <select class="field" data-set="suggestMode">${opt('off', t('Off'), st.suggestMode)}${opt('suggest', t('Suggest (accepted with one click)'), st.suggestMode)}${opt('auto', t('Apply automatically'), st.suggestMode)}</select></div></div>
    <div class="form-section">${t('Conversation titles')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t("Use the topic as the title, with AI")}<span class="cap">${t("A cheap model with no reasoning sums up what the thread is about. If the first message doesn't make it clear, it waits for the next one.")}</span></div><input type="checkbox" class="switch" data-set="aiTitles"${st.aiTitles !== false ? ' checked' : ''}></div></div>
    ${has(hostId, 'notifyKinds') ? `<div class="form-section">${t('Notifications')}</div>
    <div class="form-group"><div class="form-row"><div class="caption">${t("What this host notifies you about, on the iPhone and on the desktop. The rest stays in the thread and in the team's log for when you come back.")}</div></div>
      ${NOTIFY_KINDS.map(([k, label, cap]) => `<div class="form-row"><div class="l">${t(label)}<span class="cap">${t(cap)}</span></div><input type="checkbox" class="switch" data-notify="${k}"${st.notify?.[k] ? ' checked' : ''}></div>`).join('')}</div>` : ''}
    <div class="form-section">${t('Agents')}</div>
    <div class="form-group">
      <div class="form-row"><div class="l">${t('Default permissions')}</div><select class="field" data-set="defaultMode">${MODES.map(([id, label]) => opt(id, t(label), st.defaultMode)).join('')}</select></div>
      <div class="form-row"><div class="l">${t('Refresh limits every')}</div><select class="field" data-set="probeMinutes">${[5, 10, 15, 30, 60].map((m) => opt(m, `${m} min`, st.probeMinutes ?? 10)).join('')}</select></div>
      ${has(state.hostId, 'renewSessions') ? `<div class="form-row"><div class="l">${t('Renew the session on reaching')}<span class="cap">${t("Every turn rereads the session's whole context, and that is nearly all a subscription spends. Past this point, the agent writes a handoff note and carries on in a new session with the note, a summary and the whole trace in a file. Never in the middle of a turn or with something in the background.")}</span></div><select class="field" data-set="renewAt">${[[0, t('Only when it is nearly full')], [100000, '100 k tokens'], [150000, '150 k tokens'], [250000, '250 k tokens'], [400000, '400 k tokens']].map(([v, l]) => opt(v, l, st.renewAt ?? 400000)).join('')}</select></div>` : ''}
      ${has(state.hostId, 'renewIdle') ? `<div class="form-row"><div class="l">${t('Renew when idle too')}<span class="cap">${t("If an agent has been idle with a lot of context (half the limit above), shortly before its provider's prompt cache expires (five minutes; an hour for Claude with a subscription) it compacts its context, or writes its handoff note, while rereading it is still cheap, and starts its next turn in a small session. It saves quota in teams with long waits; the trade-off is that the agent loses the detail of the conversation sooner.")}</span></div><input type="checkbox" class="check" data-set="renewIdle"${st.renewIdle ? ' checked' : ''}></div>` : ''}
      <div class="form-row"><div class="l">${t('Agents working at the same time')}</div><input type="number" class="field-input" style="width:70px" min="1" max="8" data-set="maxAgents" value="${st.maxAgents ?? 2}"></div>
    </div>
    <div class="form-section">${t('Projects')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t('Projects folder')}<span class="cap">${t('Its subfolders appear as projects; you can add folders from anywhere with "Add project".')}</span></div></div>
      <div class="form-row"><input class="field-input grow mono" data-root value="${esc(st.projectsRoot ?? '')}"><button class="btn" data-choose-root>${t('Choose…')}</button><button class="btn" data-save-root>${t('Save')}</button></div></div>`;
  bindHostPicker(body, state, redraw);
  const save = async (settings) => { const r = await request(hostId, { setSettings: { settings } }); if (!r.ok) toast(r.error); setTimeout(redraw, 300); };
  body.querySelectorAll('[data-set]').forEach((el) => {
    el.onchange = () => {
      const k = el.dataset.set;
      if (k === 'limitPlan') {
        if (el.value === 'chain') { openLimitPlanEditor(hostId, null); return; }
        save({ limitPlan: { mode: el.value, targets: [] } });
      } else if (k === 'aiTitles' || k === 'renewIdle') save({ [k]: el.checked });
      else if (k === 'defaultAccountId') save({ defaultAccountId: el.value || null });
      else save({ [k]: el.type === 'number' || k === 'probeMinutes' || k === 'renewAt' ? Number(el.value) : el.value });
    };
  });
  // A switch already shows what you chose: no redraw (it would scroll the sheet back up); it goes back if the host refuses.
  body.querySelectorAll('[data-notify]').forEach((el) => {
    el.onchange = async () => {
      const r = await request(hostId, { setSettings: { settings: { notify: { [el.dataset.notify]: el.checked } } } });
      if (!r.ok) { toast(r.error); el.checked = !el.checked; }
    };
  });
  body.querySelector('[data-edit-chain]')?.addEventListener('click', () => openLimitPlanEditor(hostId, null));
  body.querySelector('[data-choose-root]').onclick = async () => {
    const p = await chooseFolder({ title: t('Projects folder'), start: body.querySelector('[data-root]').value, request: requester(hostId) });
    if (p) { body.querySelector('[data-root]').value = p; save({ projectsRoot: p }); }
  };
  body.querySelector('[data-save-root]').onclick = () => save({ projectsRoot: body.querySelector('[data-root]').value.trim() });
}

/** Where each kind of host gives its pairing link (in English: translate it where it is shown, with t()). */
export const PAIR_HELP = 'On Windows or Linux with the app: Relevo › Settings › iPhone › Copy link. In the native Mac app: Settings › iPhone › Copy link. On a host with no screen: <code>relevo-host pair</code>.';

function drawIPhone(body) {
  // Only a machine that is itself a host has a link to give (the desktop app alone doesn't).
  body.innerHTML = `${app.pairingLink ? `<div class="form-section">${t('Pair an iPhone or another computer')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t("1. Copy this computer's link.<br>2. In Relevo Companion: Settings › Hosts › Add another host › Paste. In the desktop app on another computer: Settings › iPhone › Add a host.")}<span class="cap">${t("The link carries the computer's key: don't share it.")}</span></div><button class="btn" data-copy-pair>${t('Copy link')}</button></div></div>` : ''}
    <div class="form-section">Hosts</div>
    <div class="form-group">${[...app.hosts.entries()].map(([id, h]) => `<div class="form-row"><span class="dot" style="background:${h.info.state === 'connected' ? 'var(--green)' : h.info.state === 'connecting' ? 'var(--orange)' : 'var(--red)'}"></span><div class="l">${esc(nameOf(h))}${h.info.local ? ` · ${t('this computer')}` : ''}<span class="cap">${esc(h.info.state === 'connected' ? `${tc('host', 'Connected')}${h.info.via ? ` · ${h.info.via}` : ''}` : h.info.state === 'connecting' ? t('Connecting…') : h.info.reason ?? t('Not connected'))}</span></div><button class="btn small" data-reconnect="${esc(id)}">${t('Reconnect')}</button>${h.info.local ? '' : `<button class="btn small destructive" data-remove-host="${esc(id)}">${t('Remove')}</button>`}</div>`).join('')}</div>
    <div class="form-section">${t('Add a host')}</div>
    <div class="form-group"><div class="form-row"><input class="field-input grow mono" data-link placeholder="relevocompanion://pair?…"><button class="btn" data-add-host>${t('Add')}</button></div>
      <div class="form-row"><div class="caption">${t(PAIR_HELP)}</div></div></div>`;
  body.querySelector('[data-copy-pair]')?.addEventListener('click', () => copyText(app.pairingLink, t('Pairing link copied')));
  body.querySelectorAll('[data-reconnect]').forEach((b) => { b.onclick = () => post({ type: 'reconnect', host: b.dataset.reconnect }); });
  body.querySelectorAll('[data-remove-host]').forEach((b) => {
    b.onclick = async () => {
      const ok = await alertSheet({ title: t('Remove {name}?', { name: nameOf(host(b.dataset.removeHost)) }), message: t('To add it again you will need its pairing link.'), buttons: [{ label: t('Remove'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] });
      if (ok) { post({ type: 'remove', host: b.dataset.removeHost }); setTimeout(() => settingsOpen?.redraw(), 400); }
    };
  });
  body.querySelector('[data-add-host]').onclick = () => {
    const link = body.querySelector('[data-link]').value.trim();
    if (link) { post({ type: 'pair', link }); setTimeout(() => settingsOpen?.redraw(), 800); }
  };
  drawPush(body);
}

/**
 * Push notifications on the iPhone, per host: with your APNs key (.p8) the host itself tells your iPhone when an
 * agent asks you something, needs a permission or the guard holds a command, even with the app closed.
 */
function drawPush(body) {
  const hosts = [...app.hosts.keys()].filter((id) => has(id, 'push'));
  if (!hosts.length) return;
  const section = document.createElement('div');
  section.innerHTML = `<div class="form-section">${t('Notifications on the iPhone')}</div>
    <div class="form-group"><div class="form-row"><div class="caption">${t('With your APNs key, each host notifies your iPhone when the orchestrator asks you for something, an agent asks you something or needs your permission, or the guardrail stops a command, even with the app closed or the phone locked. The key is created at developer.apple.com › Certificates, IDs &amp; Profiles › Keys › "+" with "Apple Push Notifications service (APNs)". It can be downloaded only once (a .p8 file). The iPhone registers itself when you open the app while it is connected to the host.')}</div></div></div>
    ${hosts.map((id) => {
      const p = snap(id)?.hostPush ?? {};
      return `<div class="form-group" data-push-host="${esc(id)}">
        <div class="form-row"><div class="l"><b>${esc(nameOf(host(id)))}</b><span class="cap">${p.configured ? t('Key set up · Team ID {team} · Key ID {key}', { team: esc(p.teamId), key: esc(p.keyId) }) : t('No APNs key')}</span></div>${p.configured ? `<button class="btn small" data-push-test>${t('Send a test')}</button><button class="btn small destructive" data-push-clear>${t('Remove key')}</button>` : ''}</div>
        ${(p.devices ?? []).map((d) => `<div class="form-row"><span class="dot" style="background:var(--green)"></span><div class="l">${esc(d.name)}<span class="cap">${d.environment === 'production' ? 'App Store / TestFlight' : t('Installed from Xcode')}${d.liveActivity ? ' · Live Activity' : ''} · ${t('registered {when}', { when: esc(relative(d.at)) })}</span></div><button class="btn small" data-push-forget="${esc(d.id)}">${t('Forget')}</button></div>`).join('') || `<div class="form-row"><div class="caption">${t('No iPhone registered yet: open the app on the iPhone, connected to this host, and accept notifications.')}</div></div>`}
        <div class="form-row"><input class="field-input mono" data-push-team placeholder="Team ID" maxlength="10" style="width:120px" value="${esc(p.teamId ?? '')}"><input class="field-input mono" data-push-key-id placeholder="Key ID" maxlength="10" style="width:120px" value="${esc(p.keyId ?? '')}"><label class="btn small">${p.configured ? t('Change .p8…') : t('Choose .p8…')}<input type="file" accept=".p8" data-push-file hidden></label><span class="caption grow" data-push-file-name></span><button class="btn primary small" data-push-save>${t('Save')}</button></div>
      </div>`;
    }).join('')}`;
  body.appendChild(section);
  section.querySelectorAll('[data-push-host]').forEach((g) => {
    const id = g.dataset.pushHost;
    let key = null;
    g.querySelector('[data-push-file]').onchange = async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      key = await f.text();
      g.querySelector('[data-push-file-name]').textContent = /BEGIN PRIVATE KEY/.test(key) ? f.name : t("That file doesn't look like a .p8 key");
    };
    g.querySelector('[data-push-save]').onclick = async () => {
      const r = await request(id, { setPushKey: { teamId: g.querySelector('[data-push-team]').value, keyId: g.querySelector('[data-push-key-id]').value, key } });
      key = null;
      if (!r.ok) { toast(r.error); return; }
      toast(t('APNs key saved on the host'));
      setTimeout(() => settingsOpen?.redraw(), 400);
    };
    g.querySelector('[data-push-test]')?.addEventListener('click', async () => {
      const r = await request(id, { testPush: {} });
      toast(r.ok ? r.results.join(' · ') : r.error);
    });
    g.querySelector('[data-push-clear]')?.addEventListener('click', async () => {
      const r = await request(id, { setPushKey: { clear: true } });
      if (!r.ok) toast(r.error); else setTimeout(() => settingsOpen?.redraw(), 400);
    });
    g.querySelectorAll('[data-push-forget]').forEach((b) => { b.onclick = async () => { await request(id, { forgetPushDevice: { deviceId: b.dataset.pushForget } }); setTimeout(() => settingsOpen?.redraw(), 400); }; });
  });
}

/** Installs the new version now; the service restarts once no agent is working. */
export async function confirmUpdate() {
  const u = app.update;
  if (!u?.latest) return;
  const ok = await alertSheet({ title: t('Update Relevo to {version}?', { version: u.latest }), message: t('It is installed now, and the service restarts as soon as no agent is working, so no turn is cut short. Messages you send in the meantime wait in the queue and go out on their own afterwards.'), buttons: [{ label: t('Update'), role: 'default' }, { label: t('Cancel'), role: 'cancel' }] });
  if (ok) post({ type: 'applyUpdate' });
}

/** What a host says about its own program, in one line. */
export function hostUpdateLine(u) {
  if (!u) return t('Not checked yet');
  if (u.pendingRestart) return u.pendingRestart.busy ? tn(u.pendingRestart.busy, '{version} installed: it restarts when the agent that is working finishes', '{version} installed: it restarts when the {n} agents that are working finish', { version: u.pendingRestart.version }) : t('{version} installed: it restarts when it can', { version: u.pendingRestart.version });
  if (u.applying) return t('Installing…');
  if (u.available && u.latest) return t('There is a new version: {version}', { version: u.latest });
  if (u.latest) return t('Up to date (latest release: {version})', { version: u.latest });
  return t('Not checked yet');
}

// The other machines' hosts update from here too: each one installs its own signed release and restarts when
// its agents are idle, exactly as from its own window.
const remoteUpdatable = () => [...app.hosts.entries()].filter(([id, h]) => !h.info.local && has(id, 'hostUpdate'));
function remoteUpdatesHTML() {
  const hosts = remoteUpdatable();
  if (!hosts.length) return '';
  return `<div class="form-section">${t('Hosts on other machines')}</div>
    <div class="form-group">${hosts.map(([id, h]) => {
      const u = snap(id)?.hostUpdate;
      return `<div class="form-row"><div class="l">${esc(nameOf(h))} · <b>${esc(snap(id)?.hostVersion ?? '—')}</b><span class="cap">${esc(hostUpdateLine(u))}${u?.checkedAt ? ` · ${t('checked {when}', { when: esc(relative(u.checkedAt)) })}` : ''}</span>${u?.error ? `<span class="cap orange">${esc(u.error)}</span>` : ''}</div>
        <button class="btn" data-host-check="${esc(id)}"${u?.applying ? ' disabled' : ''}>${tc('updates', 'Check')}</button>${u?.available && u.latest && !u.pendingRestart ? `<button class="btn primary" data-host-apply="${esc(id)}"${u.applying ? ' disabled' : ''}>${t('Update to {version}', { version: esc(u.latest) })}</button>` : ''}</div>`;
    }).join('')}
      <div class="form-row"><div class="caption">${t('Each host installs its signed version and restarts when none of its agents is working.')}</div></div></div>`;
}
function bindRemoteUpdates(body) {
  const later = () => setTimeout(() => settingsOpen?.redraw(), 1200);
  body.querySelectorAll('[data-host-check]').forEach((b) => { b.onclick = () => {
    toast(t('Checking for updates…'));
    request(b.dataset.hostCheck, { hostUpdate: { action: 'check' } }).then((r) => { if (!r.ok) toast(r.error); settingsOpen?.redraw(); });
  }; });
  body.querySelectorAll('[data-host-apply]').forEach((b) => { b.onclick = async () => {
    const id = b.dataset.hostApply, h = app.hosts.get(id), u = snap(id)?.hostUpdate;
    const ok = await alertSheet({ title: t('Update {name} to {version}?', { name: nameOf(h), version: u?.latest ?? t('the latest version') }), message: t('It is installed now on that computer, and its service restarts as soon as no agent is working, so no turn is cut short. During the restart you will see the host disconnected for a few seconds.'), buttons: [{ label: t('Update'), role: 'default' }, { label: t('Cancel'), role: 'cancel' }] });
    if (!ok) return;
    const r = await request(id, { hostUpdate: { action: 'apply' } });
    toast(r.ok ? t('Installing {version} on {name}…', { version: r.version ?? '', name: nameOf(h) }) : r.error);
    later();
  }; });
}

function drawIntegrations(body) {
  const u = app.update;
  const notif = 'Notification' in window ? Notification.permission : 'denied';
  // The window's language: the system's unless you choose one. Stored in this browser; hosts write their own
  // messages (notices, errors) in theirs.
  const chosen = load('language', null);
  const langOpt = (v, label) => `<option value="${v}"${v === (chosen ?? 'auto') ? ' selected' : ''}>${esc(label)}</option>`;
  body.innerHTML = `<div class="form-section">${t('Language')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t('Language of this window')}<span class="cap">${t("Messages written by a host (notices, errors) come in that host's language, set with RELEVO_LANG in its host.env.")}</span></div>
      <select class="field" data-language>${langOpt('auto', t('Same as the system ({language})', { language: LANGUAGES[language()] }))}${Object.entries(LANGUAGES).map(([code, name]) => langOpt(code, name)).join('')}</select></div></div>
    <div class="form-section">${t('Updates')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t('Installed version: <b>{version}</b>', { version: esc(u?.current ?? '—') })}<span class="cap">${u?.pendingRestart ? (u.pendingRestart.busy ? tn(u.pendingRestart.busy, '{version} installed: it restarts when the agent that is working finishes', '{version} installed: it restarts when the {n} agents that are working finish', { version: esc(u.pendingRestart.version) }) : t('{version} installed: it restarts when it can', { version: esc(u.pendingRestart.version) })) : u?.applying ? t('Installing…') : u?.available ? t('There is a new version: {version}', { version: esc(u.latest) }) : u?.latest ? t('Up to date (latest release: {version})', { version: esc(u.latest) }) : t('Not checked yet')}${u?.checkedAt ? ` · ${t('checked {when}', { when: esc(relative(u.checkedAt)) })}` : ''}</span>${u?.error ? `<span class="cap orange">${esc(u.error)}</span>` : ''}</div>
      <button class="btn" data-check-update${u?.applying ? ' disabled' : ''}>${t('Check for updates')}</button>${u?.available ? `<button class="btn primary" data-apply-update${u.applying ? ' disabled' : ''}>${t('Update to {version}', { version: esc(u.latest) })}</button>` : ''}</div>
      <div class="form-row"><div class="caption">${t('Only signed versions are installed. The new version is installed straight away, but the service does not restart until no agent is working: no turn is cut short. In the meantime, new messages wait in the queue and go out on their own after the restart.')}</div></div></div>
    ${remoteUpdatesHTML()}<div class="form-section">${t('Notifications')}</div>
    <div class="form-group"><div class="form-row"><div class="l">${t('System notifications')}<span class="cap">${t('When a thread finishes or asks for permission and the window is not in the foreground.')}</span></div>
      <button class="btn" data-notif${notif === 'default' ? '' : ' disabled'}>${notif === 'granted' ? tc('notifications', 'On') : notif === 'denied' ? t('Blocked in the browser') : t('Turn on notifications')}</button></div></div>`;
  body.querySelector('[data-check-update]').onclick = () => { post({ type: 'checkUpdate' }); toast(t('Checking for updates…')); setTimeout(() => settingsOpen?.redraw(), 2500); };
  body.querySelector('[data-apply-update]')?.addEventListener('click', () => confirmUpdate());
  bindRemoteUpdates(body);
  body.querySelector('[data-notif]').onclick = async () => { await Notification.requestPermission(); settingsOpen?.redraw(); };
  body.querySelector('[data-language]').onchange = (e) => {
    // Everything on screen was drawn in the old language: the page starts again in the new one.
    save('language', e.target.value === 'auto' ? null : e.target.value);
    location.reload();
  };
}

// MARK: - Sign-in

export function openLogin(hostId, accountId) {
  const account = accountOf(hostId, accountId);
  const requestId = uuid();
  let finished = false;
  const s = openSheet({ width: 620, onClose: () => { app.logins.delete(requestId); app.requests.delete(requestId); if (!finished) sendTo(hostId, { loginCancel: { requestId } }); }, body: `
    <div class="sheet-title">${t('Sign in to {name}', { name: esc(account?.name ?? t('the subscription')) })}</div>
    <div class="sheet-sub" data-intro>${t("Open the link and sign in with your account on the provider's page; if it asks you for a code, it is the one shown below. The session is saved on {host}.", { host: esc(nameOf(host(hostId))) })}</div>
    <div class="sheet-buttons" data-link-row><button class="btn primary" data-open disabled>${t('Open the link')}</button><button class="btn" data-copy disabled>${t('Copy link')}</button></div>
    <div class="sheet-buttons" data-state-row><span class="caption grow" data-state>${t('Starting…')}</span></div>
    <pre class="out-log" data-out style="min-height:120px;max-height:240px;white-space:pre-wrap"></pre>
    <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-close>${t('Close')}</button></div>` });
  const $ = (q) => s.el.querySelector(q);
  let output = '', link = null;
  app.logins.set(requestId, (m) => {
    if (m.terminal) {
      // Claude Code and agy sign in from a terminal on the host, in their own flow: the command to run there, and
      // this sheet waits. Nothing of the sign-in passes through Relevo.
      $('[data-intro]').innerHTML = t('{agent} signs in through its own program, from a terminal. On <b>{host}</b>, open {shell} and run:', { agent: esc(account?.agentName ?? t('This agent')), host: esc(nameOf(host(hostId))), shell: host(hostId)?.data.snapshot?.hostPlatform === 'win32' ? 'PowerShell' : t('a terminal') });
      $('[data-link-row]').innerHTML = `<code class="term-cmd grow">${esc(m.terminal)}</code><button class="btn primary" data-copy-cmd>${t('Copy')}</button>`;
      $('[data-copy-cmd]').onclick = () => copyText(m.terminal, t('Command copied'));
      $('[data-out]').textContent = t('Open the link it shows you, sign in with your account and, if it gives you a code, paste it into that terminal. Once the session is saved, this window closes by itself.');
      $('[data-state-row]').innerHTML = `<span class="spinner" data-spin></span><span class="caption grow" data-state>${t('Waiting for you to sign in from the terminal…')}</span>`;
      return;
    }
    if (m.text) {
      output += m.text;
      $('[data-out]').innerHTML = linkify(output);
      $('[data-out]').scrollTop = $('[data-out]').scrollHeight;
      const found = output.match(/https?:\/\/[^\s<>"']+/g);
      if (found && !link) {
        link = found.find((u) => /oauth|auth|login|device|activate/i.test(u)) ?? found[0];
        $('[data-open]').disabled = false; $('[data-copy]').disabled = false;
        $('[data-state]').textContent = t('Waiting for you to sign in…');
      }
    }
    if (m.done) {
      finished = true;
      $('[data-spin]')?.remove();
      $('[data-state]').textContent = m.ok ? t('Signed in ✓') : t('Not completed: {error}', { error: m.error ?? '' });
      $('[data-state]').className = `caption grow ${m.ok ? 'green' : 'red'}`;
      if (m.ok) setTimeout(s.close, 1500);
    }
  });
  app.requests.set(requestId, (r) => { if (r.ok === false) { finished = true; $('[data-state]').textContent = r.error; } });
  $('[data-open]').onclick = () => window.open(link, '_blank', 'noopener');
  $('[data-copy]').onclick = () => copyText(link, t('Link copied'));
  $('[data-close]').onclick = s.close;
  sendTo(hostId, { login: { requestId, accountId } });
}

// MARK: - Usage window (UsageView)

export async function openUsage() {
  const hosts = hostsWith('usage');
  const st = { hostId: main.currentHost?.() ?? hosts[0]?.[0], days: Number(localStorage.getItem('usagePeriod') ?? 7), metric: localStorage.getItem('usageMetric') ?? 'tokens', report: null };
  if (!hosts.some(([id]) => id === st.hostId)) st.hostId = hosts[0]?.[0];
  const s = openSheet({ className: 'usage-win', width: 980, focus: false });
  const load = async () => {
    st.report = null; draw();
    if (!st.hostId) return;
    const r = await request(st.hostId, { usageReport: { days: st.days } });
    st.report = r.ok ? r.usage : { error: r.error };
    draw();
  };
  const draw = () => {
    const r = st.report;
    const periods = [[1, t('Today')], [7, t('7 days')], [30, t('30 days')], [0, t('All time')]];
    let html = `<div class="usage-head"><div class="grow"><h1>${t('Usage')}</h1><div class="muted">${t('Tokens and cost by message, model and provider')}</div></div>${hostSelect(hosts, st.hostId, 'data-u-host')}
      <div class="seg">${periods.map(([d, l]) => `<button class="${st.days === d ? 'on' : ''}" data-days="${d}">${l}</button>`).join('')}</div>
      <div class="seg"><button class="${st.metric === 'tokens' ? 'on' : ''}" data-metric="tokens">Tokens</button><button class="${st.metric === 'cost' ? 'on' : ''}" data-metric="cost">${t('Cost')}</button></div>
      <button class="btn" data-close>${t('Close')}</button></div>`;
    if (!st.hostId) html += `<div class="center" style="min-height:320px">${t('No connected host gives usage statistics.')}</div>`;
    else if (!r) html += '<div class="center" style="min-height:320px"><span class="spinner big"></span></div>';
    else if (r.error) html += `<div class="center red" style="min-height:320px">${esc(r.error)}</div>`;
    else if (!r.total.turns) html += `<div class="center" style="min-height:320px">${icon('chart.bar.xaxis', { size: 40, cls: 'big-ic' })}<div style="font-size:17px;font-weight:600;color:var(--text)">${tc('usage', 'No usage data yet')}</div><div style="max-width:420px;text-align:center">${t('Relevo records the tokens of each turn. Come back when you have done some work.')}</div></div>`;
    else html += usageBody(r, st.metric);
    s.el.innerHTML = html;
    s.el.querySelector('[data-close]').onclick = s.close;
    s.el.querySelectorAll('[data-days]').forEach((b) => { b.onclick = () => { st.days = Number(b.dataset.days); localStorage.setItem('usagePeriod', st.days); load(); }; });
    s.el.querySelectorAll('[data-metric]').forEach((b) => { b.onclick = () => { st.metric = b.dataset.metric; localStorage.setItem('usageMetric', st.metric); draw(); }; });
    s.el.querySelector('[data-u-host]')?.addEventListener('change', (e) => { st.hostId = e.target.value; load(); });
    s.el.querySelectorAll('[data-open-thread]').forEach((b) => { b.onclick = () => { s.close(); main.select(st.hostId, b.dataset.openThread); }; });
  };
  load();
}

function usageBody(r, metric) {
  const total = r.total;
  const cachePct = total.tokens ? (total.cacheTokens ?? 0) / total.tokens * 100 : 0;
  const tiles = `<div class="tiles">
    <div class="tile"><div class="tt">Tokens</div><div class="tv">${shortTokens(total.tokens)}</div><div class="td">${tn(total.turns, '{n} turn', '{n} turns')}</div></div>
    <div class="tile"><div class="tt">${t("API-equivalent cost")}</div><div class="tv">≈ ${usd(total.cost)}</div><div class="td">${t("your subscriptions don't charge this way; it is for comparing")}</div></div>
    <div class="tile"><div class="tt">${t('Read from cache')}</div><div class="tv">${total.cacheTokens ? pct(cachePct) : '—'}</div><div class="td">${t('{tokens} uncached tokens', { tokens: shortTokens(total.tokens - (total.cacheTokens ?? 0)) })}</div></div>
    <div class="tile"><div class="tt">${t('Threads')}</div><div class="tv">${r.byThread.length}</div><div class="td">${t('with usage in the period')}</div></div></div>`;
  // Per day, stacked by provider.
  const providers = [...new Set(r.byDay.flatMap((d) => Object.keys(metric === 'cost' ? d.costByProvider ?? {} : d.byProvider ?? {})))];
  const val = (d, p) => (metric === 'cost' ? d.costByProvider?.[p] ?? 0 : d.byProvider?.[p] ?? 0);
  const totalOf = (d) => providers.reduce((n, p) => n + val(d, p), 0);
  const max = Math.max(1e-9, ...r.byDay.map(totalOf));
  const fmt = (v) => (metric === 'cost' ? usd(v) : shortTokens(v));
  const every = Math.max(1, Math.ceil(r.byDay.length / 10));
  const grid = [0.25, 0.5, 0.75, 1].map((f) => `<div class="grid" style="bottom:${20 + f * 210}px"><span>${fmt(max * f)}</span></div>`).join('');
  const day = `<div class="u-section"><h2>${t('By day')}</h2><div class="sub">${metric === 'cost' ? t("API-equivalent cost by provider") : t('Tokens by provider')}</div>
    <div class="legend">${providers.map((p) => `<span><i style="background:${chartColor(p)}"></i>${esc(p[0].toUpperCase() + p.slice(1))}</span>`).join('')}</div>
    <div class="chart">${grid}${r.byDay.map((d, i) => `<div class="col" title="${esc(`${new Date(`${d.day}T12:00`).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'short' })}\n${providers.map((p) => `${p}: ${fmt(val(d, p))}`).join('\n')}`)}">${providers.map((p) => `<i style="height:${(val(d, p) / max) * 210}px;background:${chartColor(p)}"></i>`).join('')}${i % every === 0 ? `<span class="xl">${new Date(`${d.day}T12:00`).toLocaleDateString(locale(), { day: 'numeric', month: 'short' })}</span>` : ''}</div>`).join('')}</div></div>`;
  // Weekday × hour heatmap.
  const heatMax = Math.max(1, ...r.heat.flat().map((c) => (metric === 'cost' ? c.cost : c.tokens)));
  const days = [t('Mon'), t('Tue'), t('Wed'), t('Thu'), t('Fri'), t('Sat'), t('Sun')];
  const cell = (c) => { const v = (metric === 'cost' ? c.cost : c.tokens) / heatMax; return v ? `color-mix(in srgb, #184f95 ${Math.round(15 + v * 85)}%, #cde2fb)` : 'rgba(var(--primary-base), .04)'; };
  const heat = `<div class="u-section"><h2>${t('By hour')}</h2><div class="sub">${t('When your agents work (day of the week × hour)')}</div>
    <div class="heat">${r.heat.map((row, di) => `<span>${days[di]}</span>${row.map((c, h) => `<div class="c" style="background:${cell(c)}" title="${esc(`${days[di]} · ${h}:00–${h + 1}:00\n${shortTokens(c.tokens)} tokens · ${tn(c.turns, '{n} turn', '{n} turns')} · ${usd(c.cost)}`)}"></div>`).join('')}`).join('')}
    <span></span>${Array.from({ length: 24 }, (_, h) => `<span style="text-align:center">${h % 3 === 0 ? `${h} h` : ''}</span>`).join('')}</div></div>`;
  const models = `<div class="u-section"><h2>${t('By model')}</h2><div class="sub">${t('Turns, tokens and cost')}</div><div class="grid-card"><table><thead><tr><th>${t('Model')}</th><th>${t('Turns')}</th><th>Tokens</th><th>${t('Cost')}</th><th>${t('Per turn')}</th></tr></thead><tbody>
    ${r.byModel.map((m) => `<tr><td><span class="dot" style="background:${chartColor(providerOf(m.kind ?? ''))}"></span><b style="font-weight:500">${esc(m.model === 'default' ? t('Default') : m.model)}</b> <span class="muted">${esc(m.accountName)}</span></td><td>${m.turns}</td><td>${shortTokens(m.tokens)}</td><td>${usd(m.cost)}</td><td>${shortTokens(m.tokens / m.turns)}</td></tr>`).join('')}</tbody></table></div></div>`;
  const threads = `<div class="u-section"><h2>${t('Threads that spend the most')}</h2><div class="grid-card"><table><thead><tr><th>${t('Thread')}</th><th>${t('Turns')}</th><th>Tokens</th><th>${t('Cost')}</th></tr></thead><tbody>
    ${r.byThread.map((x) => `<tr><td><button class="btn link" data-open-thread="${esc(x.threadId)}">${esc(x.title)}</button></td><td>${x.turns}</td><td>${shortTokens(x.tokens)}</td><td>${usd(x.cost)}</td></tr>`).join('')}</tbody></table></div></div>`;
  return `${tiles}${day}${heat}${models}${threads}<div class="caption" style="border-top:1px solid var(--separator);padding-top:10px">${t('Costs at list prices (Claude: the ones Claude Code works out). For a subscription it is an equivalent for comparing models, not what you pay.')}</div>`;
}

// MARK: - Popovers: thread usage and turn usage

export function threadUsagePopover(anchor, hostId, threadId) {
  const thread = threadOf(hostId, threadId);
  const items = [...(app.older.get(`${hostId}/${threadId}`) ?? []), ...(thread?.items ?? [])].filter((i) => i.usage);
  const byModel = new Map();
  let tokens = 0, cost = 0, cache = 0;
  for (const it of items) {
    const a = accountOf(hostId, it.accountId);
    const k = `${a?.id}|${it.model}`;
    const e = byModel.get(k) ?? { a, model: it.model, turns: 0, cost: 0 };
    e.turns++; e.cost += it.usage.cost ?? 0;
    byModel.set(k, e);
    tokens += it.usage.tokens ?? 0; cost += it.usage.cost ?? 0; cache += (it.usage.tokens ?? 0) * (it.usage.cacheShare ?? 0);
  }
  const last = items.at(-1)?.usage;
  const p = openPopover(anchor, `<div class="pop-title">${t('Thread usage')}</div>
    ${last?.context && last?.contextWindow ? `<div>${t('Context: {used} of {size}', { used: shortTokens(last.context), size: shortTokens(last.contextWindow) })}<div class="progress" style="margin-top:4px"><i style="width:${Math.min(100, last.context / last.contextWindow * 100)}%"></i></div></div>` : ''}
    ${items.length ? `<div class="pop-grid"><span class="k">${t('Turns')}</span><span class="v">${items.length}</span><span class="k">Tokens</span><span class="v">${shortTokens(tokens)}</span><span class="k">${t('Read from cache')}</span><span class="v">${shortTokens(cache)}</span><span class="k">${t('Cost (API equiv.)')}</span><span class="v">≈ ${usd(cost)}</span></div>
      <div style="display:flex;flex-direction:column;gap:4px">${[...byModel.values()].map((e) => `<div class="pop-foot" style="color:var(--text)"><span class="dot" style="width:7px;height:7px;background:${esc(e.a?.tint ?? 'gray')}"></span><span class="grow">${esc(e.a?.name ?? '?')} · ${esc(modelName(e.a, e.model))}</span><span class="muted">${e.turns} · ${usd(e.cost)}</span></div>`).join('')}</div>`
    : `<div class="muted">${t('No turns with token data in this thread yet.')}</div>`}
    <div><button class="btn small" data-open-usage>${t('Open usage statistics')}</button></div>`, { width: 300 });
  p?.el.querySelector('[data-open-usage]')?.addEventListener('click', () => { closePopover(); openUsage(); });
}

export function turnUsagePopover(anchor, u) {
  const cache = (u.tokens ?? 0) * (u.cacheShare ?? 0);
  openPopover(anchor, `<div class="pop-title">${t('Turn usage')}</div>
    ${u.switchLabel ? `<div><div class="orange" style="font-weight:600">${icon('arrow.triangle.swap', { size: 11 })} ${esc(u.switchLabel)}</div>${u.switchDetail ? `<div class="caption">${esc(u.switchDetail)}</div>` : ''}${u.overhead ? `<div class="caption">${t('It re-processed ≈ {tokens} tokens that, without the switch, would have been read from cache{cost}.', { tokens: grouped(u.overhead), cost: u.overheadCost ? ` (≈ ${usd(u.overheadCost)})` : '' })}</div>` : ''}</div><div class="pop-sep"></div>` : ''}
    <div class="pop-grid"><span class="k">${t('Uncached input')}</span><span class="v">${grouped((u.tokens ?? 0) - cache)}</span><span class="k">${t('Cached input')}</span><span class="v">${grouped(cache)}</span><span class="total">${t('Total')}</span><span class="v total">${grouped(u.tokens)}</span></div>
    ${u.cost ? `<div style="font-weight:500">${u.paid ? t('Spend: {cost}', { cost: `${u.costEstimated ? '≈ ' : ''}${usd(u.cost)}` }) : t('Equivalent API cost: {cost}', { cost: `${u.costEstimated ? '≈ ' : ''}${usd(u.cost)}` })}</div><div class="caption">${u.paid ? t('Pay-per-use: estimated at list prices.') : u.costEstimated ? t("Estimated at list prices; your subscription doesn't charge per token.") : t("Worked out by the CLI itself at list prices; your subscription doesn't charge per token.")}</div>` : ''}
    ${u.context ? `<div class="caption">${u.contextWindow ? t('Context at the end: {used} of {size}', { used: shortTokens(u.context), size: shortTokens(u.contextWindow) }) : t('Context at the end: {used}', { used: shortTokens(u.context) })}</div>` : ''}`, { width: 300, edge: 'top' });
}

// MARK: - Diffs (DiffSheet)

function parseDiff(text) {
  const files = [];
  let f = null;
  for (const line of String(text ?? '').split('\n')) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (m) { f = { path: m[2], old: m[1], kind: 'M', added: 0, removed: 0, lines: [], binary: false }; files.push(f); continue; }
    if (!f) continue;
    if (/^new file/.test(line)) { f.kind = 'A'; continue; }
    if (/^deleted file/.test(line)) { f.kind = 'D'; continue; }
    if (/^rename from/.test(line)) { f.kind = 'R'; continue; }
    if (/^(index |--- |\+\+\+ |similarity|rename to|old mode|new mode)/.test(line)) continue;
    if (/^(Binary files|Fichero binario)/.test(line)) { f.binary = true; continue; }
    f.lines.push(line);
    if (line.startsWith('+')) f.added++; else if (line.startsWith('-')) f.removed++;
  }
  return files;
}

function diffLinesHTML(f, comments) {
  if (f.binary) return `<div class="pad muted">${t('Binary file')}</div>`;
  let o = 0, n = 0;
  const out = [];
  f.lines.forEach((line, i) => {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (h) { o = Number(h[1]); n = Number(h[2]); out.push(`<div class="dl hunk"><span class="no"></span><span class="no"></span><span class="mk"></span>${esc(line)}</div>`); return; }
    if (line === '' && i === f.lines.length - 1) return;
    let cls = '', on = '', nn = '', mk = '';
    if (line.startsWith('+')) { cls = 'add'; nn = n++; mk = '+'; }
    else if (line.startsWith('-')) { cls = 'del'; on = o++; mk = '−'; }
    else { on = o++; nn = n++; }
    out.push(`<div class="dl ${cls}" data-line="${i}"><span class="no">${on}</span><span class="no">${nn}</span><span class="mk">${mk}</span>${esc(line.slice(1))}</div>`);
    const c = comments.get(`${f.path}:${i}`);
    if (c) out.push(`<div class="dl-note">${icon('text.bubble.fill', { size: 11 })}${esc(c)}</div>`);
  });
  return out.join('');
}

/** The diff sheet: files, lines with numbers, comments for the agent, and (for a turn) restore. */
export async function openDiff({ hostId, threadId, title, load, restoreItemId }) {
  const s = openSheet({ className: 'diff-sheet', width: 1100, focus: false, body: `<div class="diff-head"><div class="grow"><div class="t">${esc(title)}</div><div class="s" data-sum>…</div></div>
    ${restoreItemId ? `<button class="btn" data-restore title="${t('Puts the files back as they were before this turn')}">${icon('arrow.uturn.backward', { size: 12 })} ${t('Restore to before this turn…')}</button>` : ''}<button class="btn" data-close>${t('Close')}</button></div>
    <div class="diff-split"><div class="center"><span class="spinner big"></span></div></div>` });
  s.el.querySelector('[data-close]').onclick = s.close;
  s.el.querySelector('[data-restore]')?.addEventListener('click', async () => {
    const ok = await alertSheet({ title: t('Restore the files to how they were before this turn?'), message: t('This undoes the changes of this turn and of the following ones in the thread folder (files that git ignores are not touched). The current state is saved first and you can get it back with "Undo". The agent is told with your next message.'), buttons: [{ label: t('Restore'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] });
    if (!ok) return;
    const r = await request(hostId, { restoreTurn: { threadId, itemId: restoreItemId } });
    if (!r.ok) { await alertSheet({ title: t("Couldn't restore"), message: r.error }); return; }
    s.close();
  });
  const text = await load();
  const files = parseDiff(text);
  const total = files.reduce((n, f) => [n[0] + f.added, n[1] + f.removed], [0, 0]);
  s.el.querySelector('[data-sum]').textContent = `${tn(files.length, '{n} file', '{n} files')} · +${total[0]} −${total[1]}`;
  const split = s.el.querySelector('.diff-split');
  if (!files.length) { split.innerHTML = `<div class="center">${icon('checkmark.circle', { size: 36, cls: 'big-ic' })}<div style="font-weight:600;color:var(--text)">${t('No changes')}</div><div>${t('There are no differences in the files.')}</div></div>`; return; }
  const comments = new Map();
  let current = files[0];
  const draw = () => {
    split.innerHTML = `<div class="diff-files">${files.map((f, i) => `<button class="diff-file${f === current ? ' on' : ''}" data-f="${i}" title="${esc(f.path)}"><span class="k ${f.kind}">${f.kind}</span><span class="fn">${esc(f.path.split('/').pop())}</span><span class="nums">+${f.added} −${f.removed}</span></button>`).join('')}</div>
      <div class="diff-pane"><div class="diff-path">${esc(current.kind === 'R' ? `${current.old} → ${current.path}` : current.path)}</div>${diffLinesHTML(current, comments)}</div>`;
    split.querySelectorAll('[data-f]').forEach((b) => { b.onclick = () => { current = files[Number(b.dataset.f)]; draw(); }; });
    split.querySelectorAll('.dl[data-line]').forEach((l) => {
      l.onclick = () => {
        if (window.getSelection()?.toString()) return;
        split.querySelector('.dl-comment')?.remove();
        const box = document.createElement('div');
        box.className = 'dl-comment';
        box.innerHTML = `<textarea class="field grow" rows="2" placeholder="${t('Comment for the agent about this line')}"></textarea><button class="btn" data-add>${t('Add')}</button><button class="btn" data-cancel>${t('Cancel')}</button>`;
        l.after(box);
        box.querySelector('textarea').focus();
        box.querySelector('[data-cancel]').onclick = () => box.remove();
        box.querySelector('[data-add]').onclick = () => {
          const v = box.querySelector('textarea').value.trim();
          if (!v) return;
          comments.set(`${current.path}:${l.dataset.line}`, v);
          drawBar();
          draw();
        };
      };
    });
  };
  const drawBar = () => {
    s.el.querySelector('.comment-bar')?.remove();
    if (!comments.size) return;
    const bar = document.createElement('div');
    bar.className = 'comment-bar';
    const runningNow = threadOf(hostId, threadId)?.runtime?.isRunning;
    bar.innerHTML = `${icon('text.bubble', { size: 13 })}<span class="grow">${tn(comments.size, '{n} comment', '{n} comments')}</span><button class="btn" data-discard>${t('Discard')}</button><button class="btn primary" data-send>${runningNow ? t('Queue for the agent') : t('Send to the agent')}</button>`;
    s.el.appendChild(bar);
    bar.querySelector('[data-discard]').onclick = () => { comments.clear(); drawBar(); draw(); };
    bar.querySelector('[data-send]').onclick = () => {
      const lines = [...comments].map(([k, v]) => {
        const [path, idx] = [k.slice(0, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))];
        const f = files.find((x) => x.path === path);
        return `- \`${path}\` · \`${(f?.lines[idx] ?? '').slice(0, 160)}\`\n  ${v}`;
      });
      sendTo(hostId, Client.send(threadId, `${t('Comments on the changes:')}\n\n${lines.join('\n')}`));
      s.close();
    };
  };
  draw();
}

export function openTurnDiff(hostId, threadId, userItemId) {
  openDiff({ hostId, threadId, title: t("This turn's changes"), restoreItemId: userItemId, load: async () => {
    const r = await request(hostId, { turnChanges: { threadId, itemId: userItemId } });
    if (!r.ok) { toast(r.error); return ''; }
    return r.changes.diff;
  } });
}

// MARK: - Git menu and CommitSheet

export async function gitMenu(anchor, hostId, threadId) {
  const thread = threadOf(hostId, threadId);
  const wt = thread?.worktree;
  const [st, pr] = await Promise.all([request(hostId, { gitStatus: { threadId } }, 15_000), has(hostId, 'pullRequests') ? request(hostId, { pullRequest: { threadId } }, 15_000) : Promise.resolve(null)]);
  const g = st.ok ? st.git : null;
  const items = [{ info: wt ? t('Worktree · {branch} (from {base})', { branch: wt.branch, base: wt.base ?? 'HEAD' }) : g?.repo ? t("Branch {branch} · the project's folder", { branch: g.branch }) : t('The folder is not a git repository') }];
  if (g?.repo) {
    items.push({ label: t("Thread changes…"), icon: 'doc.badge.ellipsis', action: () => openDiff({ hostId, threadId, title: t("Thread changes"), load: async () => { const r = await request(hostId, { gitDiff: { threadId } }); return r.ok ? r.diff : ''; } }) },
      { label: 'Commit…', icon: 'checkmark.circle', action: () => openCommit(hostId, threadId) });
  }
  const p = pr?.ok ? pr.pr : null;
  if (p) items.push('-', { label: t('Open PR #{number} ({state})', { number: p.number, state: { OPEN: tc('pr', 'open'), MERGED: tc('pr', 'merged'), CLOSED: tc('pr', 'closed') }[p.state] ?? p.state }), icon: 'arrow.up.right.square', action: () => window.open(p.url, '_blank', 'noopener') });
  if (wt) {
    items.push('-', { label: t('Merge into {branch}', { branch: wt.base ?? t('the base branch') }), icon: 'arrow.triangle.merge', action: async () => {
      const r = await request(hostId, { mergeWorktree: { threadId, message: t('Changes from {branch}', { branch: wt.branch }), remove: false } }, 180_000);
      if (!r.ok) await alertSheet({ title: 'Git', message: r.error });
    } }, '-', { label: t('Delete worktree…'), danger: true, action: async () => {
      const choice = await alertSheet({ title: t("Delete this thread's worktree?"), message: t('Anything not committed is lost. If you delete the branch too, its unmerged commits are lost.'), buttons: [{ label: t('Delete folder and branch'), role: 'destructive' }, { label: t('Delete only the folder'), role: 'default' }, { label: t('Cancel'), role: 'cancel' }] });
      if (!choice) return;
      const r = await request(hostId, { removeWorktree: { threadId, deleteBranch: choice === t('Delete folder and branch') } });
      if (!r.ok) await alertSheet({ title: 'Git', message: r.error });
    } });
  }
  showMenu(anchor, items, { alignRight: true });
}

export async function openCommit(hostId, threadId) {
  const s = openSheet({ width: 640, body: '<div class="center"><span class="spinner big"></span></div>' });
  const st = await request(hostId, { gitStatus: { threadId } });
  const g = st.ok ? st.git : { files: [] };
  const remote = !!g.upstream || true;
  s.el.innerHTML = `<div><div class="sheet-title">Commit</div><div class="mono muted" style="font-size:12px">${esc(g.branch ?? '')}</div></div>
    <div class="out-log" style="max-height:${Math.min(220, g.files.length * 26 + 14)}px;white-space:normal;padding:6px 10px">${g.files.length ? g.files.map((f) => `<div style="display:flex;gap:8px;align-items:center;height:26px"><b class="mono" style="width:18px;color:${f.kind === 'new' || f.kind === 'added' ? 'var(--green)' : f.kind === 'deleted' ? 'var(--red)' : 'var(--orange)'}">${{ new: 'A', added: 'A', deleted: 'D', renamed: 'R' }[f.kind] ?? 'M'}</b><span class="grow" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.path)}</span><span class="mono muted" style="font-size:10px">+${f.added} −${f.removed}</span></div>`).join('') : `<span class="muted">${t('There are no uncommitted changes.')}</span>`}</div>
    <div class="sheet-buttons"><h3 class="grow">${t('Message')}</h3><button class="btn" data-ai title="${t('A cheap model writes it from the diff')}">${icon('sparkles', { size: 12 })} ${t('Write with AI')}</button></div>
    <textarea class="field" data-msg style="min-height:120px"></textarea>
    <div class="caption" data-progress></div>
    <div class="sheet-buttons"><button class="btn" data-no>${t('Cancel')}</button><span class="grow"></span><button class="btn" data-commit>Commit</button><button class="btn" data-push${remote ? '' : ' disabled'}>${t('Commit and push')}</button><button class="btn primary" data-pr${has(hostId, 'pullRequests') ? '' : ' disabled'}>${t('Commit, push and create PR')}</button></div>`;
  const $ = (q) => s.el.querySelector(q);
  $('[data-no]').onclick = s.close;
  $('[data-ai]').onclick = async (e) => {
    e.currentTarget.disabled = true;
    const r = await request(hostId, { gitMessage: { threadId } });
    e.currentTarget.disabled = false;
    if (r.ok) $('[data-msg]').value = r.message; else $('[data-progress]').innerHTML = `<span class="red">${t("Couldn't write the message (is a utility model available?). {error}", { error: esc(r.error) })}</span>`;
  };
  const go = async (push, pr) => {
    const message = $('[data-msg]').value.trim();
    if (!message) { $('[data-progress]').innerHTML = `<span class="red">${t('Write the commit message')}</span>`; return; }
    s.el.querySelectorAll('.sheet-buttons .btn').forEach((b) => { b.disabled = true; });
    $('[data-progress]').innerHTML = `<span class="spinner"></span> ${push ? t('Pushing {branch}…', { branch: esc(g.branch ?? '') }) : t('Committing…')}`;
    const r = await request(hostId, { gitCommit: { threadId, message, push } }, 180_000);
    if (!r.ok) { $('[data-progress]').innerHTML = `<span class="red">${esc(r.error)}</span>`; s.el.querySelectorAll('.sheet-buttons .btn').forEach((b) => { b.disabled = false; }); return; }
    if (pr) {
      $('[data-progress]').innerHTML = `<span class="spinner"></span> ${t('Creating the PR…')}`;
      const p = await request(hostId, { createPullRequest: { threadId } }, 180_000);
      if (!p.ok) { $('[data-progress]').innerHTML = `<span class="red">${esc(p.error)}</span>`; return; }
    }
    s.close();
  };
  $('[data-commit]').onclick = () => go(false, false);
  $('[data-push]').onclick = () => go(true, false);
  $('[data-pr]').onclick = () => go(true, true);
}

// MARK: - Quick actions

const runs = []; // { name, command, at, code, output, running }

export function actionsMenu(anchor, hostId, threadId) {
  const project = projectOf(hostId, summaryOf(hostId, threadId)?.projectId);
  const items = (project?.quickActions ?? []).map((qa, i) => ({ label: qa.name, icon: 'play.rectangle', shortcut: i < 9 ? `Ctrl+${i + 1}` : '', help: qa.command, action: () => runQuickAction(hostId, threadId, qa) }));
  if (items.length) items.push('-');
  items.push({ label: t('View output…'), icon: 'terminal', disabled: !runs.length, action: () => openRuns(hostId, threadId) },
    { label: t('Edit actions…'), icon: 'slider.horizontal.3', action: () => project && openActionsEditor(hostId, project.id) });
  showMenu(anchor, items, { alignRight: true });
}

export async function runQuickAction(hostId, threadId, qa) {
  const run = { name: qa.name, command: qa.command, at: Date.now(), running: true, output: '', code: null };
  runs.unshift(run);
  running.add(run);
  main.render();
  openRuns(hostId, threadId, run);
  const r = await request(hostId, { runQuickAction: { threadId, actionId: qa.id } }, 11 * 60_000);
  run.running = false;
  running.delete(run);
  run.code = r.ok ? r.code : -1;
  run.output = r.ok ? r.output : r.error;
  toast(run.code === 0 ? t('"{name}" finished OK', { name: qa.name }) : t('"{name}" failed', { name: qa.name }));
  main.render();
  runsSheet?.redraw?.();
}

let runsSheet = null;
function openRuns(hostId, threadId, selected = runs[0]) {
  runsSheet?.close();
  if (!runs.length) return;
  let cur = selected;
  const s = openSheet({ width: 760, minHeight: 480, onClose: () => { runsSheet = null; } });
  runsSheet = s;
  const draw = () => {
    const st = cur.running ? `<span class="spinner"></span> ${t('In progress')}` : cur.code === 0 ? `<span class="green">${icon('checkmark.circle.fill', { size: 13 })} ${t('Finished OK')}</span>` : `<span class="red">${icon('xmark.octagon', { size: 13 })} ${t('Failed ({code})', { code: cur.code })}</span>`;
    s.el.innerHTML = `<div class="sheet-buttons"><select class="field" data-run style="max-width:360px">${runs.map((r, i) => `<option value="${i}"${r === cur ? ' selected' : ''}>${esc(r.name)} · ${new Date(r.at).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })}</option>`).join('')}</select><span class="grow"></span>${st}
      <button class="btn" data-send${cur.running ? ' disabled' : ''} title="${t('Sends the end of the output to the agent (useful with build or test errors)')}">${t('Send to the agent')}</button><button class="btn" data-close>${t('Close')}</button></div>
      <div class="caption mono">${esc(cur.command)}</div><div class="out-log" style="flex:1;min-height:340px">${esc(cur.output || '…')}</div>`;
    s.el.querySelector('[data-close]').onclick = s.close;
    s.el.querySelector('[data-run]').onchange = (e) => { cur = runs[Number(e.target.value)]; draw(); };
    s.el.querySelector('[data-send]').onclick = () => {
      const tail = cur.output.length > 12_000 ? `…\n${cur.output.slice(-12_000)}` : cur.output;
      sendTo(hostId, Client.send(threadId, `${cur.code === 0 ? t('Output of "{name}" (`{command}`, finished OK):', { name: cur.name, command: cur.command }) : t('Output of "{name}" (`{command}`, code {code}):', { name: cur.name, command: cur.command, code: cur.code })}\n\n\`\`\`\n${tail}\n\`\`\``));
      toast(t('Sent to the agent'));
      s.close();
    };
    const log = s.el.querySelector('.out-log');
    log.scrollTop = log.scrollHeight;
  };
  s.redraw = draw;
  draw();
}

const TEMPLATES = [['Build (Xcode)', 'xcodebuild -scheme App build'], ['Tests (Xcode)', 'xcodebuild -scheme App test'], ['Swift build', 'swift build'], ['npm install', 'npm install'], ['npm test', 'npm test'], ['dotnet build', 'dotnet build']];

function openActionsEditor(hostId, projectId) {
  const project = projectOf(hostId, projectId);
  const list = (project.quickActions ?? []).map((x) => ({ ...x }));
  const s = openSheet({ width: 680 });
  const draw = () => {
    s.el.innerHTML = `<div class="sheet-title">${t('Actions for {project}', { project: esc(project.name) })}</div>
      <div class="sheet-sub">${t('Commands you run from the thread toolbar, in its folder (or its worktree), with your shell. The first nine have a shortcut: Ctrl+1…Ctrl+9.')}</div>
      <div style="display:flex;flex-direction:column;gap:8px;max-height:360px;min-height:160px;overflow:auto">${list.map((qa, i) => `<div class="form-group"><div class="form-row"><input class="field-input" style="width:180px" data-n="${i}" placeholder="${t('Name')}" value="${esc(qa.name)}"><input class="field-input grow mono" data-c="${i}" placeholder="${t('Command')}" value="${esc(qa.command)}"><button class="tb-btn" data-del="${i}">${icon('trash', { size: 13 })}</button></div></div>`).join('') || `<div class="muted pad">${t('No actions yet.')}</div>`}</div>
      <div class="sheet-buttons"><button class="btn" data-add>${t('Add')} ${icon('chevron.down', { size: 9 })}</button><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes>${t('Save')}</button></div>`;
    s.el.querySelectorAll('[data-n]').forEach((i) => { i.oninput = () => { list[Number(i.dataset.n)].name = i.value; }; });
    s.el.querySelectorAll('[data-c]').forEach((i) => { i.oninput = () => { list[Number(i.dataset.c)].command = i.value; }; });
    s.el.querySelectorAll('[data-del]').forEach((b) => { b.onclick = () => { list.splice(Number(b.dataset.del), 1); draw(); }; });
    s.el.querySelector('[data-add]').onclick = (e) => showMenu(e.currentTarget, [{ label: tc('action', 'Empty'), action: () => { list.push({ name: t('New action'), command: '' }); draw(); } }, '-', ...TEMPLATES.map(([n, c]) => ({ label: t(n), action: () => { list.push({ name: t(n), command: c }); draw(); } }))]);
    s.el.querySelector('[data-no]').onclick = s.close;
    s.el.querySelector('[data-yes]').onclick = async () => {
      const r = await request(hostId, { setQuickActions: { projectId, actions: list.filter((x) => x.command.trim()) } });
      if (r.ok) s.close(); else toast(r.error);
    };
  };
  draw();
}

// MARK: - «Several agents» (CompareLaunchSheet)

export function openCompare(hostId, threadId, draft = '') {
  const accounts = (snap(hostId)?.accounts ?? []).filter((a) => !a.hidden && a.status?.loggedIn !== false);
  const rows = accounts.slice(0, 2).map((a) => ({ accountId: a.id, model: visibleModels(a)[0]?.id ?? 'default' }));
  while (rows.length < 2 && accounts[0]) rows.push({ accountId: accounts[0].id, model: visibleModels(accounts[0])[1]?.id ?? 'default' });
  const project = projectOf(hostId, summaryOf(hostId, threadId)?.projectId);
  const s = openSheet({ width: 640 });
  const draw = () => {
    s.el.innerHTML = `<div class="sheet-title">${t('The same task for several agents')}</div>
      <div class="sheet-sub">${t('Each agent works in its own worktree from the same commit. When they finish, you compare the changes and keep one.')}</div>
      <h3>${t('Task')}</h3><textarea class="field" data-prompt style="min-height:90px;font-family:var(--font);font-size:13px">${esc(draft)}</textarea>
      <div class="sheet-buttons"><h3 class="grow">${t('Agents')}</h3><span class="caption">${t('{n} of 5', { n: rows.length })}</span></div>
      ${rows.map((r, i) => { const a = accountOf(hostId, r.accountId); return `<div class="sheet-buttons"><select class="field" style="width:180px" data-acc="${i}">${accounts.map((x) => `<option value="${esc(x.id)}"${x.id === r.accountId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
        <select class="field grow" data-model="${i}">${visibleModels(a).map((m) => `<option value="${esc(m.id)}"${m.id === r.model ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select>
        <button class="tb-btn" data-rm="${i}"${rows.length <= 2 ? ' disabled' : ''}>${icon('minus.circle', { size: 15 })}</button></div>`; }).join('')}
      <div><button class="btn" data-add${rows.length >= 5 ? ' disabled' : ''}>${icon('plus', { size: 11 })} ${t('Add agent')}</button></div>
      <div class="caption">${t("They spend each subscription's quota at the same time.")}</div>
      <div class="sheet-buttons"><button class="btn" data-no>${t('Cancel')}</button><span class="grow"></span><button class="btn primary" data-go>${t('Launch {n} agents', { n: rows.length })}</button></div>`;
    const $ = (q) => s.el.querySelector(q);
    s.el.querySelectorAll('[data-acc]').forEach((el) => { el.onchange = () => { const r = rows[Number(el.dataset.acc)]; r.accountId = el.value; r.model = visibleModels(accountOf(hostId, el.value))[0]?.id ?? 'default'; draft = $('[data-prompt]').value; draw(); }; });
    s.el.querySelectorAll('[data-model]').forEach((el) => { el.onchange = () => { rows[Number(el.dataset.model)].model = el.value; }; });
    s.el.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => { rows.splice(Number(b.dataset.rm), 1); draft = $('[data-prompt]').value; draw(); }; });
    $('[data-add]').onclick = () => { rows.push({ ...rows[rows.length - 1] }); draft = $('[data-prompt]').value; draw(); };
    $('[data-no]').onclick = s.close;
    $('[data-go]').onclick = async () => {
      const prompt = $('[data-prompt]').value.trim();
      if (!prompt || !project) return;
      $('[data-go]').disabled = true;
      $('[data-go]').innerHTML = `<span class="spinner"></span> ${t('Launching…')}`;
      const ids = [];
      for (const r of rows) {
        let id = null;
        if (has(hostId, 'worktrees')) { const w = await request(hostId, { newWorktreeThread: { projectId: project.id } }); id = w.ok ? w.threadId : null; }
        if (!id) id = await createThread(hostId, project.id);
        if (!id) continue;
        sendTo(hostId, Client.select(id, r.accountId, r.model));
        sendTo(hostId, Client.send(id, prompt));
        ids.push(id);
      }
      s.close();
      if (ids[0]) main.select(hostId, ids[0]);
    };
  };
  draw();
}

// MARK: - New team (orchestrator + executors + researcher)

/** «Out of quota →»: what a member does when its subscription runs out (its thread's out-of-quota plan). */
function fallbackSelect(hostId, attrs, value) {
  const chosen = String(value ?? '').split('|').slice(0, 2).join('|'); // «account|model», its effort apart
  const accounts = (snap(hostId)?.accounts ?? []).filter((a) => a.status?.loggedIn !== false && (!a.hidden || chosen.startsWith(`${a.id}|`)));
  const opt = (v, label) => `<option value="${esc(v)}"${chosen === v ? ' selected' : ''}>${esc(label)}</option>`;
  return `<select class="field team-fb" ${attrs} title="${esc(t('What this agent does when its quota runs out. Automatic: the best model with quota for its role (the most powerful for an executor, a light one for the orchestrator and the researcher). With "→ another model" it goes to the one you choose. In both cases it goes back to its own model as soon as that model has quota again'))}">${has(hostId, 'smartFallback') ? opt('auto', t('Out of quota: automatic')) : ''}${opt('', t('Out of quota: as in Settings'))}${opt('wait', t('Out of quota: wait and carry on here'))}`
    + accounts.map((a) => `<optgroup label="${t('Out of quota → {name}', { name: esc(a.name) })}">${visibleModels(a).map((m) => opt(`${a.id}|${m.id}`, t('→ {account} · {model} (and comes back)', { account: a.name, model: m.name }))).join('')}</optgroup>`).join('') + '</select>';
}

/** The effort to use with a model: «Auto effort» and the model's own levels (nothing if it has none). */
function effortSelect(hostId, accountId, model, value, attrs, title) {
  const efforts = modelOf(accountOf(hostId, accountId), model)?.efforts ?? [];
  if (!efforts.length) return '';
  return `<select class="field team-effort" ${attrs} title="${esc(title)}"><option value="">${t('Auto effort')}</option>${efforts.map((e) => `<option value="${esc(e)}"${e === value ? ' selected' : ''}>${esc(effortName(e))}</option>`).join('')}</select>`;
}

/** One picker that sets what every agent of the team does when its quota runs out. */
function allFallbackRow(hostId, shared) {
  const select = fallbackSelect(hostId, 'data-fb-all', shared ?? '*').replace('<option value=""', `${shared === null ? `<option value="*" selected>${t('Each keeps its own')}</option>` : ''}<option value=""`);
  return `<div class="team-line team-all"><span class="team-role">${icon('arrow.triangle.2.circlepath', { size: 12 })} ${t('For all')}</span><span class="caption grow">${t('What each agent does if its quota runs out (you can change it for each one)')}</span>${select}<span class="tb-spacer"></span></div>`;
}

/**
 * A team of agents. With `threadId`, the team joins that thread instead: it becomes the first executor (same
 * agent, same session) and the orchestrator gets a brief of what it has done.
 */
export function openNewTeam(hostId, projectId, goal = '', { threadId = null } = {}) {
  if (!has(hostId, 'teams')) { toast(t('Update the host to use teams of agents')); return; }
  const joining = threadId ? summaryOf(hostId, threadId) : null;
  if (joining?.team) { toast(t('This thread is already in a team')); return; }
  if (joining) projectId = joining.projectId;
  const project = projectOf(hostId, projectId);
  const accounts = (snap(hostId)?.accounts ?? []).filter((a) => !a.hidden && a.status?.loggedIn !== false);
  if (!project || !accounts.length) { toast(project ? t('There is no signed-in subscription') : t('Choose a project')); return; }
  if (joining && !goal) goal = threadOf(hostId, threadId)?.items.find((i) => i.kind === 'user')?.text ?? joining.title ?? '';
  // Out of quota, each agent goes by default to the best model with quota for its role (if the host can).
  const auto = has(hostId, 'smartFallback') ? 'auto' : '';
  const pick = (a, prefer) => ({ accountId: a.id, model: (visibleModels(a).find((m) => prefer.test(m.id)) ?? visibleModels(a)[0])?.id ?? 'default', notes: '', fallback: auto });
  const kindOf = (a) => a.kind.split(':')[0];
  const claude = accounts.find((a) => a.kind === 'claude') ?? accounts[0];
  const gemini = accounts.find((a) => kindOf(a) === 'gemini');
  const other = accounts.find((a) => kindOf(a) !== kindOf(claude));
  const st = {
    // Joining a thread: a light orchestrator (Gemini Flash if there is one), the thread does the heavy work.
    lead: joining && gemini ? pick(gemini, /flash.*low|flash/i) : pick(claude, /opus/i),
    executors: joining ? [] : [pick(claude, /sonnet/i)],
    researcher: other ? pick(other, /.^/) : pick(claude, /sonnet|haiku/i),
    threadNotes: '',
    threadFallback: auto,
    withResearcher: true,
    worktrees: true,
    mode: 'autoEdit',
  };
  // What you entered stays if you close the sheet or creating fails: reopening it brings it back.
  const draftKey = `relevo.teamDraft.${hostId}.${threadId ?? projectId}`;
  try {
    const d = JSON.parse(localStorage.getItem(draftKey) ?? 'null');
    if (d) {
      const ok = (r) => r && accountOf(hostId, r.accountId);
      if (d.goal) goal = d.goal;
      if (ok(d.lead)) st.lead = d.lead;
      if (Array.isArray(d.executors)) st.executors = d.executors.filter(ok);
      if (ok(d.researcher)) st.researcher = d.researcher;
      for (const k of ['threadNotes', 'threadFallback', 'withResearcher', 'worktrees', 'mode']) if (d[k] !== undefined) st[k] = d[k];
    }
  } catch {}
  const persist = () => {
    try {
      const { focused, ...rest } = st;
      localStorage.setItem(draftKey, JSON.stringify({ ...rest, goal }));
    } catch {}
  };
  const joinedAcct = joining && accountOf(hostId, joining.accountId);
  const s = openSheet({ width: 680 });
  const row = (key, r, i = null) => {
    const a = accountOf(hostId, r.accountId) ?? accounts[0];
    const idx = i === null ? '' : ` data-i="${i}"`;
    return `<select class="field" style="width:190px" data-acc="${key}"${idx}>${accounts.map((x) => `<option value="${esc(x.id)}"${x.id === r.accountId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
      <select class="field grow" data-model="${key}"${idx}>${visibleModels(a).map((m) => `<option value="${esc(m.id)}"${m.id === r.model ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select>`;
  };
  const notes = (key, value, i = null) => {
    const idx = i === null ? '' : ` data-i="${i}"`;
    const fb = key === 'thread' ? st.threadFallback : key === 'lead' ? st.lead.fallback : key === 'res' ? st.researcher.fallback : st.executors[i]?.fallback;
    return `<div class="team-line"><span class="team-role"></span><input class="field-input grow team-notes" data-notes="${key}"${idx} placeholder="${t('Instructions for this agent (optional)')}" value="${esc(value ?? '')}">${fallbackSelect(hostId, `data-fb="${key}"${idx}`, fb)}<span class="tb-spacer"></span></div>`;
  };
  // Every agent's "out of quota" choice, to set them all at once.
  const fallbacks = () => [st.lead.fallback, ...(joining ? [st.threadFallback] : []), ...st.executors.map((e) => e.fallback), ...(st.withResearcher ? [st.researcher.fallback] : [])].map((x) => x ?? '');
  const sharedFallback = () => { const v = fallbacks(); return v.every((x) => x === v[0]) ? v[0] : null; };
  const setAllFallbacks = (v) => { st.lead.fallback = v; if (joining) st.threadFallback = v; for (const e of st.executors) e.fallback = v; st.researcher.fallback = v; };
  const draw = () => {
    const n = st.executors.length + (joining ? 1 : 0);
    const execLabel = (i) => (n > 1 ? t('Executor {n}', { n: i + 1 }) : t('Executor'));
    s.el.innerHTML = `<div class="sheet-title">${icon('person.3.sequence', { size: 16 })} ${joining ? t('Add a coordinator to "{title}"', { title: esc(joining.title) }) : t('Team of agents in {project}', { project: esc(project.name) })}</div>
      <div class="sheet-sub">${joining ? t('This thread becomes the executor: it carries on with its agent, its session and what it already knows. An orchestrator gets a summary of what has been done, gives it the next tasks, answers its questions and, if it gets stuck, asks the researcher to look for libraries, open source projects or documentation.') : t('An orchestrator hands out the work among the executors, answers their questions and unblocks them; the researcher looks for libraries, open source projects and documentation so that nothing is reinvented. You can write to any of them in its thread.')}</div>
      <h3>${t('Goal')}</h3><textarea class="field" data-goal style="min-height:84px;font-family:var(--font);font-size:13px" placeholder="${t('What you want to achieve, with whatever detail you have')}">${esc(goal)}</textarea>
      <div class="team-form">
        <div class="team-line"><span class="team-role r-orchestrator">${icon('crown.fill', { size: 12 })} ${t('Orchestrator')}</span>${row('lead', st.lead)}<span class="tb-spacer"></span></div>
        ${notes('lead', st.lead.notes)}
        ${joining ? `<div class="team-line"><span class="team-role r-executor">${icon('wrench.and.screwdriver', { size: 12 })} ${execLabel(0)}</span><span class="grow team-fixed">${joinedAcct ? badge(joinedAcct, 14) : ''} ${t('This thread')}${joinedAcct ? ` · ${esc(joinedAcct.name)}` : ''} <span class="caption">${t('(it changes model or is handed over as usual)')}</span></span><span class="tb-spacer"></span></div>${notes('thread', st.threadNotes)}` : ''}
        ${st.executors.map((r, i) => `<div class="team-line"><span class="team-role r-executor">${icon('wrench.and.screwdriver', { size: 12 })} ${execLabel(i + (joining ? 1 : 0))}</span>${row('exec', r, i)}<button class="tb-btn" data-rm="${i}"${n <= 1 ? ' disabled' : ''} title="${t('Remove')}">${icon('minus.circle', { size: 15 })}</button></div>${notes('exec', r.notes, i)}`).join('')}
        <div class="team-line"><span class="team-role"></span><button class="btn small" data-add${n >= 4 ? ' disabled' : ''}>${icon('plus', { size: 10 })} ${t('Add executor')}</button></div>
        <div class="team-line"><label class="team-role r-researcher"><input type="checkbox" class="check" data-res${st.withResearcher ? ' checked' : ''}> ${icon('globe', { size: 12 })} ${t('Researcher')}</label>${st.withResearcher ? row('res', st.researcher) : `<span class="caption grow">${t('No researcher: the orchestrator will look for alternatives on its own')}</span>`}<span class="tb-spacer"></span></div>
        ${st.withResearcher ? notes('res', st.researcher.notes) : ''}
        ${allFallbackRow(hostId, sharedFallback())}
      </div>
      <div class="form-group" style="margin-top:12px${st.executors.length ? '' : ';display:none'}">
        ${st.executors.length ? `<div class="form-row"><span class="grow">${t('The new executors')}</span><select class="field" data-mode>${[['ask', tc('executors', 'Ask for permission')], ['autoEdit', tc('executors', 'Edit without asking for permission')], ['full', t('Full access')]].map(([v, l]) => `<option value="${v}"${v === st.mode ? ' selected' : ''}>${l}</option>`).join('')}</select></div>` : ''}
        ${n > 1 && has(hostId, 'worktrees') && st.executors.length ? `<div class="form-row"><label style="display:flex;gap:8px;align-items:center"><input type="checkbox" class="check" data-wt${st.worktrees ? ' checked' : ''}> ${t("Each new executor in its own worktree (its own branch; they don't step on each other)")}</label></div>` : ''}
      </div>
      <div class="caption" style="margin-top:8px">${t("The orchestrator and the researcher read and search without asking for permission (the researcher with Codex, read-only); the orchestrator shouldn't edit, but if you give it full access it could. If the agents pass each other many messages in a row without you, the team pauses itself.")}</div>
      <div class="sheet-buttons"><button class="btn" data-no>${t('Cancel')}</button><span class="grow"></span><button class="btn primary" data-go>${joining ? t('Add coordinator ({n} agents)', { n: 1 + n + (st.withResearcher ? 1 : 0) }) : t('Create team ({n} agents)', { n: 1 + n + (st.withResearcher ? 1 : 0) })}</button></div>`;
    const $ = (q) => s.el.querySelector(q);
    const keep = () => { goal = $('[data-goal]').value; persist(); };
    const target = (el) => { const k = el.dataset.acc ?? el.dataset.model ?? el.dataset.notes; return k === 'lead' ? st.lead : k === 'res' ? st.researcher : st.executors[Number(el.dataset.i)]; };
    $('[data-goal]').oninput = keep;
    s.el.querySelectorAll('[data-acc]').forEach((el) => { el.onchange = () => { const r = target(el); r.accountId = el.value; r.model = visibleModels(accountOf(hostId, el.value))[0]?.id ?? 'default'; keep(); draw(); }; });
    s.el.querySelectorAll('[data-model]').forEach((el) => { el.onchange = () => { target(el).model = el.value; persist(); }; });
    s.el.querySelectorAll('[data-notes]').forEach((el) => { el.oninput = () => { if (el.dataset.notes === 'thread') st.threadNotes = el.value; else target(el).notes = el.value; persist(); }; });
    s.el.querySelectorAll('[data-fb]').forEach((el) => { el.onchange = () => { if (el.dataset.fb === 'thread') st.threadFallback = el.value; else { const k = el.dataset.fb; (k === 'lead' ? st.lead : k === 'res' ? st.researcher : st.executors[Number(el.dataset.i)]).fallback = el.value; } keep(); draw(); }; });
    $('[data-fb-all]').onchange = (e) => { if (e.target.value === '*') return; setAllFallbacks(e.target.value); keep(); draw(); };
    s.el.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => { st.executors.splice(Number(b.dataset.rm), 1); keep(); draw(); }; });
    $('[data-add]').onclick = () => { st.executors.push(st.executors.length ? { ...st.executors[st.executors.length - 1], notes: '' } : pick(claude, /sonnet/i)); keep(); draw(); };
    $('[data-res]').onchange = (e) => { st.withResearcher = e.target.checked; keep(); draw(); };
    $('[data-mode]')?.addEventListener('change', (e) => { st.mode = e.target.value; persist(); });
    $('[data-wt]')?.addEventListener('change', (e) => { st.worktrees = e.target.checked; persist(); });
    $('[data-no]').onclick = s.close;
    $('[data-go]').onclick = async () => {
      keep();
      if (!goal.trim()) { $('[data-goal]').focus(); toast(t("Write the team's goal")); return; }
      $('[data-go]').disabled = true;
      $('[data-go]').innerHTML = `<span class="spinner"></span> ${t('Creating…')}`;
      const r = await request(hostId, { createTeam: { team: {
        projectId, threadId: joining ? threadId : undefined, threadNotes: st.threadNotes, threadFallback: st.threadFallback, goal: goal.trim(),
        orchestrator: st.lead, executors: st.executors, researcher: st.withResearcher ? st.researcher : null,
        worktrees: st.worktrees && n > 1, mode: st.mode,
      } } });
      if (!r.ok) { toast(r.error); $('[data-go]').disabled = false; $('[data-go]').textContent = joining ? t('Add coordinator') : t('Create team'); return; }
      try { localStorage.removeItem(draftKey); } catch {}
      s.close();
      main.select(hostId, r.threadId);
    };
    if (!st.focused) { st.focused = true; setTimeout(() => $('[data-goal]')?.focus(), 0); }
  };
  draw();
}

/** Edits a team as it is: goal, each member's subscription, model and instructions; add or remove members. */

/** The auditor's settings as the edit sheet keeps them (and compares them, to send only what changed). */
const auditState = (team) => ({ accountId: team.audit?.accountId ?? '', model: team.audit?.model ?? 'default', effort: team.audit?.effort ?? '', every: team.audit?.every ?? 0, onMilestone: !!team.audit?.onMilestone, orchestratorAsks: !!team.audit?.orchestratorAsks });
/** When the auditor reviews, in a few words. */
const auditWhen = (a) => [a.every ? t('every {n} h', { n: a.every }) : t('when you ask'), a.onMilestone ? t('at each milestone') : null].filter(Boolean).join(', ') + (a.orchestratorAsks ? t(', and the orchestrator consults it') : '');
export function openTeamEditor(hostId, teamId) {
  const team = snap(hostId)?.hostTeams?.find((x) => x.id === teamId);
  if (!team) { toast(t('Unknown team')); return; }
  const accounts = snap(hostId)?.accounts ?? [];
  const usable = accounts.filter((a) => !a.hidden && a.status?.loggedIn !== false);
  const ROLE_UI = { orchestrator: ['crown.fill', 'r-orchestrator', t('Orchestrator')], executor: ['wrench.and.screwdriver', 'r-executor', t('Executor')], researcher: ['globe', 'r-researcher', t('Researcher')] };
  const st = {
    goal: team.goal,
    members: team.members.map((m) => ({ ...m, accountId: m.accountId ?? usable[0]?.id, model: m.model ?? 'default', effort: m.effort ?? '', daybreak: !!m.daybreak, notes: m.notes ?? '', fallback: m.fallback ?? '', remove: false })),
    workDirs: (team.workDirs ?? []).join('\n'),
    audit: auditState(team),
    adds: [], // { role, accountId, model, notes }
    budget: { usd: team.budget?.usd ?? '', action: team.budget?.action ?? 'pause' },
    taskEffort: team.taskEffort ?? 'high',
    guard: team.guard !== false,
    leadApproves: team.leadApproves !== false,
    leadForcePush: team.leadForcePush === true,
    worktrees: true,
    open: new Set(), // the cards unfolded
    more: false,
  };
  const original = JSON.stringify(st.members.map(({ threadId, accountId, model, effort, daybreak, notes, fallback, name }) => ({ threadId, accountId, model, effort, daybreak, notes, fallback, name })));
  const daybreaks = has(hostId, 'daybreak');
  const efforts = has(hostId, 'effortSwitch');
  const canRename = has(hostId, 'teamRename');
  const everyone = () => [...st.members.filter((m) => !m.remove), ...st.adds];
  const sharedFallback = () => { const v = everyone().map((m) => m.fallback ?? ''); return v.every((x) => x === v[0]) ? v[0] : null; };
  const hasResearcher = () => st.members.some((m) => m.role === 'researcher' && !m.remove) || st.adds.some((a) => a.role === 'researcher');
  const s = openSheet({ width: 820 });
  const target = (key) => (key[0] === 'm' ? st.members[Number(key.slice(1))] : st.adds[Number(key.slice(1))]);
  // Daybreak (OpenAI's access for cyber work) on a Codex account: switched on, only the models that accept it.
  const daybreakOn = (a, r) => daybreaks && a?.kind === 'codex' && r.daybreak;
  const models = (a, r) => { const all = visibleModels(a); return daybreakOn(a, r) ? all.filter((m) => m.daybreak !== false) : all; };
  const field = (label, control, wide = false) => `<label class="te-field${wide ? ' wide' : ''}"><span>${label}</span>${control}</label>`;
  const accountSelect = (key, r) => {
    const list = usable.concat(accounts.some((x) => x.id === r.accountId) && !usable.some((x) => x.id === r.accountId) ? [accountOf(hostId, r.accountId)] : []);
    return `<select class="field" data-acc="${key}">${list.map((x) => `<option value="${esc(x.id)}"${x.id === r.accountId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`;
  };
  const modelSelect = (key, a, r) => {
    const list = models(a, r);
    return `<select class="field" data-model="${key}">${list.map((m) => `<option value="${esc(m.id)}"${m.id === r.model ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}${list.some((m) => m.id === r.model) ? '' : `<option value="${esc(r.model)}" selected>${esc(modelOf(a, r.model)?.name ?? r.model)}</option>`}</select>`;
  };
  const daybreakField = (key, a, r) => {
    if (!daybreaks || a?.kind !== 'codex') return '';
    const any = visibleModels(a).some((m) => m.daybreak !== false);
    return `<label class="te-check wide${any ? '' : ' off'}"><input type="checkbox" class="check" data-daybreak="${key}"${r.daybreak && any ? ' checked' : ''}${any ? '' : ' disabled'}><span>${t('<b>Daybreak</b> · fewer refusals in defensive cybersecurity work. It needs an approved account (Blue or Red) and applies from its next turn.')}${r.daybreak ? ` ${t('Only the models that accept it with your access are listed.')}` : ''}${any ? '' : ` ${t("Your access doesn't accept it with any model of this account.")}`}</span></label>`;
  };
  const summary = (a, r) => [a?.name ?? '?', modelOf(a, r.model)?.name ?? r.model, r.effort ? effortName(r.effort) : null, r.taskEffort ? t('now {effort} for its task', { effort: effortName(r.taskEffort).toLowerCase() }) : null, daybreakOn(a, r) ? 'Daybreak' : null].filter(Boolean).join(' · ');
  const card = (key, r, { title, role, removable, removeTitle, removed, isNew }) => {
    const [ic, cls, roleName] = ROLE_UI[role] ?? ROLE_UI.executor;
    if (removed) return `<div class="te-card removed"><div class="te-head"><span class="role-chip ${cls}">${icon(ic, { size: 11 })} ${esc(roleName)}</span><b>${esc(title)}</b><span class="te-sum">${t('Leaves the team: its thread is kept as a normal one')}</span><button class="btn small" data-undo="${key.slice(1)}">${t('Undo')}</button></div></div>`;
    const a = accountOf(hostId, r.accountId) ?? usable[0];
    const open = st.open.has(key) || isNew;
    const notesPv = String(r.notes ?? '').replace(/\s+/g, ' ').trim();
    return `<div class="te-card${open ? ' open' : ''}">
      <button class="te-head" data-open="${key}"><span class="role-chip ${cls}">${icon(ic, { size: 11 })} ${esc(roleName)}</span><b>${esc(title)}</b><span class="te-sum">${esc(summary(a, r))}${notesPv && !open ? `<i>${esc(notesPv)}</i>` : ''}</span>${icon(open ? 'chevron.down' : 'chevron.right', { size: 10, cls: 'te-chev' })}</button>
      ${open ? `<div class="te-body">
        <div class="te-grid">
          ${canRename && key[0] === 'm' ? field(t('Name'), `<input class="field-input" data-name="${key}" value="${esc(r.name)}" maxlength="32" spellcheck="false" title="${t('The orchestrator uses it to give it orders')}">`) : ''}
          ${field(t('Subscription'), accountSelect(key, r))}
          ${field(t('Model'), modelSelect(key, a, r))}
          ${efforts ? field(t('Effort'), effortSelect(hostId, a?.id, r.model, r.effort, `data-effort="${key}"`, t('Reasoning effort: it applies when you save (if a turn is in progress, when it ends)')) || `<span class="caption">${t('This model has no levels')}</span>`) : ''}
          ${field(t('If the quota runs out'), `<div class="te-row">${fallbackSelect(hostId, `data-fb="${key}"`, r.fallback)}${fallbackEffort(key, r)}</div>`)}
          ${daybreakField(key, a, r)}
        </div>
        ${field(t('Instructions for this agent'), `<textarea class="field te-notes" data-notes="${key}" rows="3" placeholder="${t('Its role, how to report, what to avoid… (optional)')}">${esc(r.notes ?? '')}</textarea>`, true)}
        ${removable ? `<div class="te-actions"><span class="grow"></span><button class="btn small" ${removable}>${icon('minus.circle', { size: 12 })} ${removeTitle}</button></div>` : ''}
      </div>` : ''}
    </div>`;
  };
  const fallbackEffort = (key, r) => {
    const [acc, model, effort] = String(r?.fallback ?? '').split('|');
    return efforts && model ? effortSelect(hostId, acc, model, effort ?? '', `data-fb-effort="${key}"`, t('Effort with the fallback model')) : '';
  };
  const auditCard = () => {
    const a = st.audit.accountId ? accountOf(hostId, st.audit.accountId) : null;
    const open = st.open.has('audit');
    const sum = a ? `${a.name} · ${modelOf(a, st.audit.model)?.name ?? st.audit.model}${st.audit.effort ? ` · ${effortName(st.audit.effort)}` : ''} · ${auditWhen(st.audit)}` : t('No auditor');
    return `<div class="te-card${open ? ' open' : ''}">
      <button class="te-head" data-open="audit"><span class="role-chip r-researcher">${icon('checklist', { size: 11 })} ${t('Auditor')}</span><b>${t('Direction review')}</b><span class="te-sum">${esc(sum)}</span>${icon(open ? 'chevron.down' : 'chevron.right', { size: 10, cls: 'te-chev' })}</button>
      ${open ? `<div class="te-body">
        <div class="caption">${t('A read-only model with fresh eyes reviews whether the team is heading towards the goal and passes priorities and deviations on to the orchestrator. Ideally from a different model family than the orchestrator. It audits only when you ask it to (Audit now, in Audits) or when you choose here, and runs periodic reviews only if the team has worked since the last one.')}</div>
        <div class="te-grid">
          ${field(t('Subscription'), `<select class="field" data-audit-acc><option value="">${t('No auditor')}</option>${accounts.filter((x) => usable.includes(x) || x.id === st.audit.accountId).map((x) => `<option value="${esc(x.id)}"${x.id === st.audit.accountId ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`)}
          ${a ? field(t('Model'), `<select class="field" data-audit-model>${visibleModels(a).map((m) => `<option value="${esc(m.id)}"${m.id === st.audit.model ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select>`) : ''}
          ${a && efforts ? field(t('Effort'), effortSelect(hostId, st.audit.accountId, st.audit.model, st.audit.effort, 'data-audit-effort', t("The auditor's effort")) || `<span class="caption">${t('This model has no levels')}</span>`) : ''}
          ${a ? field(t('When'), `<select class="field" data-audit-every>${[[0, t('Only when I ask')], ...[1, 2, 3, 4, 6, 8, 12, 24].map((h) => [h, t('Every {n} h', { n: h })])].map(([v, l]) => `<option value="${v}"${v === Number(st.audit.every) ? ' selected' : ''}>${l}</option>`).join('')}</select>`) : ''}
        </div>
        ${a && has(hostId, 'teamAuditModes') ? `<label class="te-check"><input type="checkbox" class="check" data-audit-milestone${st.audit.onMilestone ? ' checked' : ''}><span>${t('<b>Also when a milestone is reached</b> · a review every time the orchestrator closes a milestone.')}</span></label>
        <label class="te-check"><input type="checkbox" class="check" data-audit-asks${st.audit.orchestratorAsks ? ' checked' : ''}><span>${t('<b>The orchestrator can consult it</b> · it asks before costly decisions or when it is unsure of the direction. Each consultation is a new auditor session and is charged to its account.')}</span></label>` : ''}
      </div>` : ''}
    </div>`;
  };
  // Chores are saved as you add or remove them (not with the rest of the sheet): read from the live snapshot.
  const chores = () => snap(hostId)?.hostTeams?.find((x) => x.id === teamId)?.chores;
  const everyLabel = (sec) => (sec % 86400 === 0 ? tn(sec / 86400, 'every day', 'every {n} days') : sec % 3600 === 0 ? t('every {n} h', { n: sec / 3600 }) : t('every {n} min', { n: Math.round(sec / 60) }));
  const draw = () => {
    const scroll = s.el.scrollTop;
    const live = st.members.filter((m) => !m.remove);
    const executors = live.filter((m) => m.role === 'executor').length + st.adds.filter((a) => a.role === 'executor').length;
    const shared = sharedFallback();
    const allSelect = fallbackSelect(hostId, 'data-fb-all', shared ?? '*').replace('<option value=""', `${shared === null ? `<option value="*" selected>${t('Each keeps its own')}</option>` : ''}<option value=""`);
    s.el.innerHTML = `<div class="sheet-title">${icon('person.3.sequence', { size: 16 })} ${t('Edit the team')}</div>
      <div class="sheet-sub">${t('Each thread keeps its history and its session (changing provider passes the context on to it, like a handoff), and the orchestrator gets a notice of what changes.')}</div>
      <section class="te-section"><h3>${t('Goal')}</h3><textarea class="field te-goal" data-goal>${esc(st.goal)}</textarea></section>
      <section class="te-section"><h3>${t('Agents')} <span class="caption">${t('Click one to change its model or its instructions')}</span></h3>
        ${st.members.map((m, i) => card(`m${i}`, m, { title: m.name, role: m.role, removed: m.remove, removable: m.role === 'orchestrator' || (m.role === 'executor' && executors <= 1) ? '' : `data-rm="${i}"`, removeTitle: t('Remove from the team') })).join('')}
        ${st.adds.map((a, i) => card(`a${i}`, a, { title: a.role === 'executor' ? t('New executor') : t('New researcher'), role: a.role, isNew: true, removable: `data-rm-add="${i}"`, removeTitle: t('Remove') })).join('')}
        <div class="te-row"><button class="btn small" data-add-exec${executors >= 4 ? ' disabled' : ''}>${icon('plus', { size: 10 })} ${t('Add executor')}</button>${hasResearcher() ? '' : `<button class="btn small" data-add-res>${icon('plus', { size: 10 })} ${t('Add researcher')}</button>`}</div>
        <div class="te-row te-all"><span class="grow">${t("If an agent's quota runs out")} <span class="caption">${t('(for all; each one can have its own)')}</span></span>${allSelect}</div>
      </section>
      ${has(hostId, 'teamAudit') ? `<section class="te-section"><h3>${t('Auditor')}</h3>${auditCard()}</section>` : ''}
      ${has(hostId, 'teamChores') ? `<section class="te-section"><h3>${t('Periodic tasks')} <span class="caption">${t('Relevo reminds the orchestrator of them when they are due: it has no clock')}</span></h3>
        ${(chores() ?? []).map((c) => `<div class="te-row"><span class="grow">${esc(c.text)} <span class="caption">· ${esc(everyLabel(c.every))}</span></span><button class="btn small" data-chore-rm="${esc(String(c.id))}">${t('Remove')}</button></div>`).join('')}
        <div class="te-row"><input class="field grow" data-chore-text placeholder="${t('What to check, and what to do if it applies')}" value="${esc(st.choreText ?? '')}"><select class="field" data-chore-every>${[['30m', t('every {n} min', { n: 30 })], ['1h', t('every hour')], ['4h', t('every {n} h', { n: 4 })], ['12h', t('every {n} h', { n: 12 })], ['1d', t('every day')]].map(([v, l]) => `<option value="${v}"${(st.choreEvery ?? '4h') === v ? ' selected' : ''}>${l}</option>`).join('')}</select><button class="btn small" data-chore-add>${t('Add')}</button></div>
      </section>` : ''}
      <details class="te-section te-more"${st.more ? ' open' : ''}><summary><h3>${t('More options')}</h3><span class="caption">${t('Task effort, guardrail, permissions, work folders and budget')}</span></summary>
        ${has(hostId, 'taskEffort') ? field(t('Effort the orchestrator can ask for in a task <span class="caption">— the executor does it with that reasoning and goes back to its own when it finishes; more effort spends more quota</span>'), `<select class="field" data-task-effort>${[['off', t('It cannot choose (each keeps its own)')], ['low', t('Up to low')], ['medium', t('Up to medium')], ['high', t('Up to high')], ['xhigh', t('Up to very high')], ['max', t('Up to maximum')]].map(([v, l]) => `<option value="${v}"${st.taskEffort === v ? ' selected' : ''}>${l}</option>`).join('')}</select>`, true) : ''}
        ${has(hostId, 'guard') ? `<label class="te-check"><input type="checkbox" class="check" data-guard${st.guard ? ' checked' : ''}><span>${t("<b>Guardrail</b> · Relevo stops and asks before recursive deletions, git discards or writes outside the project's folder (recommended, even with full access).")}</span></label>` : ''}
        ${has(hostId, 'leadApproves') ? `<label class="te-check"><input type="checkbox" class="check" data-lead-approves${st.leadApproves ? ' checked' : ''}><span>${t('<b>The orchestrator decides the permissions</b> of the others: it allows what fits their task and passes the sensitive ones on to you. Formatting disks or touching the root of a disk always comes to you; so does a forced push, unless you tick the next box.')}</span></label>` : ''}
        ${has(hostId, 'leadForcePush') ? `<label class="te-check"><input type="checkbox" class="check" data-lead-force-push${st.leadForcePush ? ' checked' : ''}><span>${t("<b>The orchestrator decides forced pushes too</b> (<code>git push --force</code>): it allows one if it only rewrites the work branch of that agent's task. When this is off, they come to you. A mistaken forced push onto a shared or backup branch cannot be undone.")}</span></label>` : ''}
        ${has(hostId, 'teamWorkDirs') ? field(t('Work folders besides the project <span class="caption">— one per line, e.g. its copies in WSL (/home/user); never the root of a disk, /, /home or /mnt/x</span>'), `<textarea class="field te-mono" data-workdirs spellcheck="false" placeholder="${t('/home/user')}">${esc(st.workDirs)}</textarea>`, true) : ''}
        ${has(hostId, 'teamBudget') ? field(team.members.some((m) => m.today?.cost) ? t('Daily budget <span class="caption">— {spent} so far today; cutting costs moves the orchestrator and the researcher to light models</span>', { spent: usd(team.members.reduce((n, m) => n + (m.today?.cost ?? 0), 0)) }) : t('Daily budget <span class="caption">— equivalent API cost; cutting costs moves the orchestrator and the researcher to light models</span>'), `<div class="te-row"><input class="field-input" data-budget type="number" min="0" step="1" placeholder="${t('no limit')}" style="width:120px" value="${st.budget.usd || ''}"> USD <select class="field" data-budget-action>${[['pause', t('and then pause')], ['light', t('and then cut costs')]].map(([v, l]) => `<option value="${v}"${st.budget.action === v ? ' selected' : ''}>${l}</option>`).join('')}</select></div>`, true) : ''}
        ${st.adds.some((a) => a.role === 'executor') && has(hostId, 'worktrees') ? `<label class="te-check"><input type="checkbox" class="check" data-wt${st.worktrees ? ' checked' : ''}><span>${t('The new executors, each in its own worktree (if the project is a git repository)')}</span></label>` : ''}
      </details>
      <div class="sheet-buttons"><button class="btn" data-no>${t('Cancel')}</button><span class="grow"></span><button class="btn primary" data-go>${t('Save changes')}</button></div>`;
    s.el.scrollTop = scroll;
    const $ = (q) => s.el.querySelector(q);
    const grow = (el) => { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight + 2, 360)}px`; };
    s.el.querySelectorAll('textarea.te-notes, textarea.te-goal').forEach((el) => { grow(el); el.addEventListener('input', () => grow(el)); });
    const keep = () => { st.goal = $('[data-goal]').value; const te = $('[data-task-effort]'); if (te) st.taskEffort = te.value; const wd = $('[data-workdirs]'); if (wd) st.workDirs = wd.value; const g = $('[data-guard]'); if (g) st.guard = g.checked; const la = $('[data-lead-approves]'); if (la) st.leadApproves = la.checked; const lf = $('[data-lead-force-push]'); if (lf) st.leadForcePush = lf.checked; const b = $('[data-budget]'); if (b) { st.budget.usd = b.value; st.budget.action = $('[data-budget-action]').value; } st.more = !!$('.te-more')?.open; };
    s.el.querySelectorAll('[data-open]').forEach((b) => { b.onclick = () => { const k = b.dataset.open; if (st.open.has(k)) st.open.delete(k); else st.open.add(k); keep(); draw(); }; });
    // A model the account's catalog offers with Daybreak on (or any model with it off).
    const fitModel = (r) => { const a = accountOf(hostId, r.accountId); const list = models(a, r); if (!list.some((m) => m.id === r.model)) { r.model = list[0]?.id ?? 'default'; r.effort = ''; } };
    s.el.querySelectorAll('[data-acc]').forEach((el) => { el.onchange = () => { const r = target(el.dataset.acc); r.accountId = el.value; r.model = models(accountOf(hostId, el.value), r)[0]?.id ?? 'default'; r.effort = ''; keep(); draw(); }; });
    s.el.querySelectorAll('[data-model]').forEach((el) => { el.onchange = () => { const r = target(el.dataset.model); r.model = el.value; if (!(modelOf(accountOf(hostId, r.accountId), r.model)?.efforts ?? []).includes(r.effort)) r.effort = ''; keep(); draw(); }; });
    s.el.querySelectorAll('[data-effort]').forEach((el) => { el.onchange = () => { target(el.dataset.effort).effort = el.value; keep(); draw(); }; });
    s.el.querySelectorAll('[data-daybreak]').forEach((el) => { el.onchange = () => { const r = target(el.dataset.daybreak); r.daybreak = el.checked; fitModel(r); keep(); draw(); }; });
    $('[data-audit-acc]')?.addEventListener('change', (e) => { st.audit.accountId = e.target.value; st.audit.model = visibleModels(accountOf(hostId, e.target.value))[0]?.id ?? 'default'; st.audit.effort = ''; if (e.target.value && !st.audit.every) st.audit.every = 4; keep(); draw(); });
    $('[data-audit-model]')?.addEventListener('change', (e) => { st.audit.model = e.target.value; if (!(modelOf(accountOf(hostId, st.audit.accountId), st.audit.model)?.efforts ?? []).includes(st.audit.effort)) st.audit.effort = ''; keep(); draw(); });
    $('[data-audit-effort]')?.addEventListener('change', (e) => { st.audit.effort = e.target.value; keep(); draw(); });
    $('[data-audit-every]')?.addEventListener('change', (e) => { st.audit.every = Number(e.target.value); keep(); draw(); });
    $('[data-audit-milestone]')?.addEventListener('change', (e) => { st.audit.onMilestone = e.target.checked; keep(); draw(); });
    $('[data-audit-asks]')?.addEventListener('change', (e) => { st.audit.orchestratorAsks = e.target.checked; keep(); draw(); });
    s.el.querySelectorAll('[data-fb-effort]').forEach((el) => { el.onchange = () => { const r = target(el.dataset.fbEffort); const [acc, model] = String(r.fallback).split('|'); r.fallback = el.value ? `${acc}|${model}|${el.value}` : `${acc}|${model}`; }; });
    s.el.querySelectorAll('[data-notes]').forEach((el) => { el.oninput = () => { target(el.dataset.notes).notes = el.value; }; });
    s.el.querySelectorAll('[data-fb]').forEach((el) => { el.onchange = () => { target(el.dataset.fb).fallback = el.value; keep(); draw(); }; });
    $('[data-fb-all]').onchange = (e) => { if (e.target.value === '*') return; for (const m of everyone()) m.fallback = e.target.value; keep(); draw(); };
    s.el.querySelectorAll('[data-name]').forEach((el) => { el.oninput = () => { target(el.dataset.name).name = el.value; }; });
    const choreSaved = async (message) => { keep(); const r = await request(hostId, { teamChores: { teamId, ...message } }); if (!r.ok) toast(r.error); setTimeout(draw, 250); return r.ok; };
    $('[data-chore-text]')?.addEventListener('input', (e) => { st.choreText = e.target.value; });
    $('[data-chore-every]')?.addEventListener('change', (e) => { st.choreEvery = e.target.value; });
    $('[data-chore-add]')?.addEventListener('click', async () => { const text = ($('[data-chore-text]').value ?? '').trim(); if (!text) { toast(t('Write what has to be checked')); return; } if (await choreSaved({ add: text, every: $('[data-chore-every]').value })) st.choreText = ''; });
    s.el.querySelectorAll('[data-chore-rm]').forEach((b) => { b.onclick = () => choreSaved({ remove: b.dataset.choreRm }); });
    s.el.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => { st.members[Number(b.dataset.rm)].remove = true; keep(); draw(); }; });
    s.el.querySelectorAll('[data-undo]').forEach((b) => { b.onclick = () => { st.members[Number(b.dataset.undo)].remove = false; keep(); draw(); }; });
    s.el.querySelectorAll('[data-rm-add]').forEach((b) => { b.onclick = () => { st.adds.splice(Number(b.dataset.rmAdd), 1); keep(); draw(); }; });
    const fresh = (role) => { const a = usable[0]; return { role, accountId: a?.id, model: visibleModels(a)[0]?.id ?? 'default', effort: '', daybreak: false, notes: '', fallback: has(hostId, 'smartFallback') ? 'auto' : '' }; };
    $('[data-add-exec]').onclick = () => { st.adds.push(fresh('executor')); keep(); draw(); };
    $('[data-add-res]')?.addEventListener('click', () => { st.adds.push(fresh('researcher')); keep(); draw(); });
    $('[data-wt]')?.addEventListener('change', (e) => { st.worktrees = e.target.checked; });
    $('.te-more')?.addEventListener('toggle', (e) => { st.more = e.target.open; });
    $('[data-no]').onclick = s.close;
    $('[data-go]').onclick = async () => {
      keep();
      const before = JSON.parse(original);
      for (const m of st.members) m.name = String(m.name ?? '').replace(/\s+/g, ' ').trim();
      const names = st.members.filter((m) => !m.remove).map((m) => m.name.toLowerCase());
      if (names.some((n) => !n)) { toast(t('Each agent needs a name')); return; }
      if (new Set(names).size !== names.length) { toast(t('Two agents cannot have the same name')); return; }
      const changes = {
        goal: st.goal.trim() !== team.goal ? st.goal.trim() : undefined,
        members: st.members.filter((m, i) => !m.remove && JSON.stringify({ threadId: m.threadId, accountId: m.accountId, model: m.model, effort: m.effort, daybreak: m.daybreak, notes: m.notes, fallback: m.fallback, name: m.name }) !== JSON.stringify(before[i])).map(({ threadId, accountId, model, effort, daybreak, notes, fallback, name }) => ({ threadId, accountId, model, effort: efforts && (!has(hostId, 'taskEffort') || ((b) => !b || effort !== b.effort || model !== b.model || accountId !== b.accountId)(before.find((b) => b.threadId === threadId))) ? effort || null : undefined, daybreak: daybreaks ? !!daybreak && modelOf(accountOf(hostId, accountId), model)?.daybreak !== false : undefined, notes, fallback, name: canRename ? name : undefined })),
        audit: has(hostId, 'teamAudit') && JSON.stringify(st.audit) !== JSON.stringify(auditState(team)) ? (st.audit.accountId ? { ...st.audit, effort: st.audit.effort || null } : null) : undefined,
        workDirs: has(hostId, 'teamWorkDirs') && st.workDirs.trim() !== (team.workDirs ?? []).join('\n') ? st.workDirs.split('\n').map((x) => x.trim()).filter(Boolean) : undefined,
        remove: st.members.filter((m) => m.remove).map((m) => m.threadId),
        add: { executors: st.adds.filter((a) => a.role === 'executor'), researcher: st.adds.find((a) => a.role === 'researcher') ?? null },
        worktrees: st.worktrees,
        taskEffort: has(hostId, 'taskEffort') && st.taskEffort !== (team.taskEffort ?? 'high') ? st.taskEffort : undefined,
        budget: has(hostId, 'teamBudget') && (String(st.budget.usd ?? '') !== String(team.budget?.usd ?? '') || st.budget.action !== (team.budget?.action ?? 'pause')) ? { usd: Number(st.budget.usd) || 0, action: st.budget.action } : undefined,
      };
      $('[data-go]').disabled = true;
      const making = st.adds.some((x) => x.role === 'executor') && st.worktrees !== false;
      $('[data-go]').innerHTML = `<span class="spinner"></span> ${making ? t('Creating its worktree… (in a large repository this takes a few minutes)') : t('Saving…')}`;
      if (has(hostId, 'guard') && st.guard !== (team.guard !== false)) { const g = await request(hostId, { setGuard: { teamId, on: st.guard } }); if (!g.ok) toast(g.error); }
      if (has(hostId, 'leadApproves') && st.leadApproves !== (team.leadApproves !== false)) { const g = await request(hostId, { setLeadApproves: { teamId, on: st.leadApproves } }); if (!g.ok) toast(g.error); }
      if (has(hostId, 'leadForcePush') && st.leadForcePush !== (team.leadForcePush === true)) { const g = await request(hostId, { setLeadForcePush: { teamId, on: st.leadForcePush } }); if (!g.ok) toast(g.error); }
      const r = await request(hostId, { updateTeam: { teamId, changes } }, making ? 25 * 60_000 : undefined);
      if (!r.ok) { toast(r.error); $('[data-go]').disabled = false; $('[data-go]').textContent = t('Save changes'); return; }
      s.close();
      toast(t('Team updated'));
    };
  };
  draw();
}

// MARK: - Held messages

/** What the team held while paused: send or drop each message (much of it goes stale), or all at once. */
export function openHeldMessages(hostId, teamId) {
  const s = openSheet({ width: 680 });
  let busy = false;
  const draw = () => {
    const team = snap(hostId)?.hostTeams?.find((x) => x.id === teamId);
    if (!team) { s.close(); return; }
    const list = team.heldList ?? [];
    const when = (at) => (at ? new Date(at * 1000).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
    s.el.innerHTML = `<div class="sheet-title">${icon('pause.circle', { size: 16 })} ${t('Held messages')}</div>
      <div class="sheet-sub">${t("Messages between agents that were not delivered because the team was paused. Review them: many may be out of date by now. If you discard an order, the orchestrator is told and doesn't take it as done.")}</div>
      <div class="decisions">${list.length ? list.map((m) => `<div class="decision"><div class="grow"><div class="caption"><b>${esc(m.from)}${m.label ? ` · ${esc(m.label)}` : ''}</b> → <b>${esc(m.to)}</b> · ${esc(when(m.at))}</div><div class="f-sum selectable" style="color:var(--text);max-height:160px">${esc(m.text)}</div></div><div style="display:flex;flex-direction:column;gap:4px"><button class="btn small primary" data-send="${esc(m.id)}">${t('Send')}</button><button class="btn small" data-drop="${esc(m.id)}">${t('Discard')}</button></div></div>`).join('')
        : `<div class="caption" style="padding:10px 2px">${t('No held messages left.')}</div>`}</div>
      <div class="sheet-buttons">${list.length > 1 ? `<button class="btn" data-drop-all>${t('Discard all')}</button>` : ''}<span class="grow"></span><button class="btn" data-close>${tc('close', 'Done')}</button></div>`;
    const send = async (id, action) => {
      if (busy) return;
      busy = true;
      const r = await request(hostId, { teamHeld: { teamId, id, action } });
      busy = false;
      if (!r.ok) { toast(r.error); return; }
      setTimeout(draw, 200); setTimeout(draw, 800);
    };
    s.el.querySelectorAll('[data-send]').forEach((b) => { b.onclick = () => send(b.dataset.send, 'send'); });
    s.el.querySelectorAll('[data-drop]').forEach((b) => { b.onclick = () => send(b.dataset.drop, 'discard'); });
    s.el.querySelector('[data-drop-all]')?.addEventListener('click', () => send('*', 'discard'));
    s.el.querySelector('[data-close]').onclick = s.close;
  };
  draw();
}

// MARK: - Team memory (milestones, decisions, research)

/** Tokens and cost, short: "120k tokens · $0,40". */
export function spendText(sp) {
  if (!sp?.tokens) return '';
  return `${shortTokens(sp.tokens)} tokens${sp.cost ? ` · ${sp.estimated ? '≈ ' : ''}${usd(sp.cost)}` : ''}`;
}

/**
 * What the team keeps across sessions and relays: the goal's milestones, the decisions taken and what the
 * researcher found. Relevo reminds the agents of it; here you see it and change it.
 */
export function openTeamMemory(hostId, teamId, tab = undefined) {
  const s = openSheet({ width: 700 });
  let busy = false;
  const full = has(hostId, 'teamMemory');
  const boards = has(hostId, 'teamBoard');
  tab ??= boards ? 'board' : 'milestones';
  let query = '', results = null, searching = false, showClosed = false;
  let ownerFilter = '', msFilter = '', gitOpen = false;
  const baseWidth = s.el.style.width;
  const expandedCards = new Set();
  const clipText = (t, n) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));
  const draw = () => {
    const team = snap(hostId)?.hostTeams?.find((x) => x.id === teamId);
    if (!team) { s.close(); return; }
    const when = (at) => (at ? new Date(at * 1000).toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '');
    const ms = team.milestones ?? [], ds = team.decisions ?? [], fs = team.findings ?? [];
    const board = team.board ?? { open: [], closed: [], log: [], audits: [] };
    const gits = board.git ?? [];
    const gitLabel = (g) => `${g.branch ? t('branch {branch}', { branch: g.branch }) : 'worktree'}${g.ahead ? (g.from ? ` · ${tn(g.own, '{n} commit of its own not integrated', '{n} commits of its own not integrated')} + ${tn(g.ahead - g.own, '{n} commit inherited from {from}', '{n} commits inherited from {from}', { from: g.from })}` : ` · ${tn(g.ahead, '{n} commit not integrated', '{n} commits not integrated')}`) : g.branch && g.ahead === 0 ? ` · ${t('integrated')}` : ''}${g.path ? (g.missing ? ` · ${t('its folder no longer exists')}` : ` · ${t('with a worktree')}`) : ''}${g.ready ? ` · ${t('ready to retire')}` : ''}`;
    const gitRow = (g) => `<div class="git-ref${g.ahead ? ' ahead' : ''}">${icon('arrow.triangle.branch', { size: 11 })}<span class="grow selectable" title="${esc(g.path ?? '')}">${esc(gitLabel(g))}${g.path && !g.task ? ` <span class="caption">${esc(g.path)}</span>` : ''}</span><button class="tb-btn" data-git-rm="${gits.indexOf(g)}" title="${g.path ? t('Retire the worktree and the branch (if anything is not integrated yet, it tells you what first)') : t('Retire the branch (if anything is not integrated yet, it tells you what first)')}">${icon('trash', { size: 11 })}</button></div>`;
    const tops = ms.filter((m) => !m.parent);
    const toCheck = board.open.filter((t) => t.state === 'hecha').length;
    const tabs = [
      ['board', t('Board'), board.open.length ? `${board.open.length}${toCheck ? ` · ${t('{n} to close', { n: toCheck })}` : ''}` : ''],
      ['milestones', t('Milestones'), tops.length ? `${tops.filter((m) => m.done).length}/${tops.length}` : ''],
      ['decisions', t('Decisions'), ds.length || ''],
      ['log', t('Log'), ''],
      ['audits', t('Audits'), board.audits.length || ''],
      ['findings', t('Researched'), fs.length || ''],
    ].filter(([k]) => (full || k === 'decisions') && (boards || !['board', 'log', 'audits'].includes(k)));
    if (!tabs.some(([k]) => k === tab)) tab = tabs[0][0];
    let body = '';
    const STATE = { pendiente: t('Pending'), 'en curso': t('In progress'), bloqueada: t('Blocked'), pausada: t('Paused'), hecha: t('Done · to verify'), verificada: t('Verified'), descartada: t('Discarded') };
    const taskRow = (tk, open) => `<div class="decision task-row st-${esc(tk.state.replace(' ', '-'))}"><span class="d-id">T${tk.id}</span><div class="grow"><div class="d-text selectable">${esc(tk.text)}</div>${tk.result ? `<div class="f-sum selectable">${esc(tk.result)}</div>` : ''}<div class="caption"><span class="task-state">${esc(STATE[tk.state] ?? tk.state)}</span> · ${esc(tk.owner)}${tk.milestone ? ` · ${t('milestone #{n}', { n: tk.milestone })}` : ''} · ${esc(when(tk.updated))}</div>${gits.filter((g) => g.task === tk.id).map(gitRow).join('')}</div>${open
      ? `<button class="tb-btn" data-task-ok="${tk.id}" title="${t('Mark it as verified and close it (the orchestrator is told)')}">${icon('checkmark.circle', { size: 14 })}</button><button class="tb-btn" data-task-drop="${tk.id}" title="${t('Discard it: it is no longer needed (the orchestrator is told)')}">${icon('xmark.circle.fill', { size: 13 })}</button>`
      : `<button class="tb-btn" data-task-reopen="${tk.id}" title="${t('Reopen it')}">${icon('arrow.uturn.backward', { size: 12 })}</button>`}</div>`;
    if (tab === 'board') {
      // A kanban: a column per state, a card per task. Filters by who has it and by milestone.
      const role = new Map(team.members.map((m) => [m.name, m.role]));
      const all = [...board.open, ...board.closed];
      const owners = [...new Set(all.map((t) => t.owner))].sort((a, b) => (team.members.findIndex((m) => m.name === a) + 1 || 99) - (team.members.findIndex((m) => m.name === b) + 1 || 99));
      const msIds = [...new Set(all.map((t) => t.milestone).filter(Boolean))].sort((a, b) => a - b);
      const pass = (t) => (!ownerFilter || t.owner === ownerFilter) && (!msFilter || String(t.milestone) === msFilter);
      const msText = (id) => ms.find((m) => m.id === id)?.text ?? '';
      const ago = (at) => { const s0 = Date.now() / 1000 - at; return s0 < 90 ? t('now') : s0 < 3600 ? t('{n} min ago', { n: Math.round(s0 / 60) }) : s0 < 86400 ? t('{n} h ago', { n: Math.round(s0 / 3600) }) : when(at); };
      const COLS = [
        ['pendiente', t('Pending'), t('Waiting for their agent to finish what it is doing')],
        ['en curso', t('In progress'), t('Their agent is working on them')],
        ['bloqueada', t('Blocked'), t('Waiting for an answer')],
        ['pausada', t('Paused'), t('Parked without closing: their agent left them and their branch is kept')],
        ['hecha', t('To verify'), t('Done: the orchestrator verifies them and closes them')],
        ['cerrada', t('Closed'), t('Verified or discarded, the latest ones')],
      ];
      const card = (tk) => {
        const open = ['pendiente', 'en curso', 'bloqueada', 'hecha', 'pausada'].includes(tk.state);
        const big = expandedCards.has(tk.id);
        const g = gits.filter((x) => x.task === tk.id);
        return `<div class="kb-card st-${esc(tk.state.replace(' ', '-'))}${big ? ' big' : ''}">
          <div class="kb-top"><span class="kb-id">T${tk.id}</span><span class="role-chip ${esc(`r-${role.get(tk.owner) ?? 'executor'}`)}">${esc(tk.owner)}</span>${tk.milestone ? `<span class="kb-ms" title="${esc(msText(tk.milestone))}">#${tk.milestone}</span>` : ''}<span class="grow"></span><span class="kb-when" title="${esc(when(tk.updated))}">${esc(ago(tk.updated))}</span></div>
          <button class="kb-text selectable" data-card="${tk.id}" title="${big ? t('Collapse') : t('Show it in full')}">${esc(tk.text)}</button>
          ${tk.result ? `<div class="kb-result${big ? '' : ' clamp'}">${tk.state === 'descartada' ? t('Discarded: {result}', { result: esc(tk.result) }) : `→ ${esc(tk.result)}`}</div>` : ''}
          ${g.length ? `<div class="kb-git">${g.map(gitRow).join('')}</div>` : ''}
          <div class="kb-actions">${open
            ? `${tk.state === 'hecha' ? `<button class="btn small" data-task-ok="${tk.id}" title="${t('Mark it as verified and close it (the orchestrator is told)')}">${icon('checkmark.circle', { size: 12 })} ${t('Verified')}</button>` : `<button class="tb-btn" data-task-ok="${tk.id}" title="${t('Mark it as verified and close it (the orchestrator is told)')}">${icon('checkmark.circle', { size: 13 })}</button>`}${['pendiente', 'en curso', 'bloqueada'].includes(tk.state) ? `<button class="tb-btn" data-task-pause="${tk.id}" title="${t("Pause it: its agent leaves it without losing anything and doesn't carry on until you resume it (the orchestrator is told)")}">${icon('pause.circle', { size: 13 })}</button>` : ''}${tk.state === 'pausada' ? `<button class="btn small" data-task-resume="${tk.id}" title="${t('Resume it: it goes back to pending and the orchestrator gives it to its agent when its turn comes')}">${icon('play.circle', { size: 12 })} ${t('Resume')}</button>` : ''}<button class="tb-btn" data-task-drop="${tk.id}" title="${t('Discard it: it is no longer needed (the orchestrator is told)')}">${icon('xmark.circle', { size: 13 })}</button>`
            : `<span class="caption">${tk.state === 'verificada' ? t('Verified') : t('Discarded')}</span><button class="tb-btn" data-task-reopen="${tk.id}" title="${t('Reopen it')}">${icon('arrow.uturn.backward', { size: 12 })}</button>`}</div>
        </div>`;
      };
      const closedShown = board.closed.filter(pass).slice(0, showClosed ? 25 : 8);
      const cols = COLS.map(([key, label, help]) => {
        const list = key === 'cerrada' ? closedShown : board.open.filter((t) => t.state === key && pass(t)).sort((a, b) => a.id - b.id);
        const total = key === 'cerrada' ? board.closed.filter(pass).length : list.length;
        return `<div class="kb-col kb-${esc(key.replace(' ', '-'))}"><div class="kb-head" title="${esc(help)}"><b>${label}</b><span class="n">${total}</span></div><div class="kb-list">${list.map(card).join('') || '<div class="kb-empty">—</div>'}${key === 'cerrada' && board.closed.filter(pass).length > 8 ? `<button class="link-btn" data-closed>${showClosed ? t('Show less') : t('Show more')}</button>` : ''}</div></div>`;
      }).join('');
      const closedIds = new Set(board.closed.map((t) => t.id));
      const left = gits.filter((g) => g.task && closedIds.has(g.task));
      const loose = gits.filter((g) => !g.task);
      body = `<div class="kb-filters"><div class="seg kb-owners"><button class="${ownerFilter ? '' : 'on'}" data-owner="">${tc('agents', 'All')}</button>${owners.map((o) => `<button class="${ownerFilter === o ? 'on' : ''}" data-owner="${esc(o)}">${esc(o)}</button>`).join('')}</div>
          ${msIds.length ? `<select class="field" data-ms-filter><option value="">${t('All milestones')}</option>${msIds.map((id) => `<option value="${id}"${msFilter === String(id) ? ' selected' : ''}>#${id} ${esc(clipText(msText(id), 60))}</option>`).join('')}</select>` : ''}</div>
        <div class="kb">${cols}</div>
        ${has(hostId, 'teamGit') ? `<details class="kb-gits"${gitOpen ? ' open' : ''}><summary>${icon('arrow.triangle.branch', { size: 12 })} ${t('Branches and worktrees')}${left.length + loose.length ? ` · <b>${t('{n} to review', { n: left.length + loose.length })}</b>` : ` · ${t('nothing left behind')}`} <span class="caption">${t('The executors can open one per task (t12-…); Relevo retires them when the task closes if everything is integrated.')}</span> <button class="link-btn" data-git-scan>${t('Review now')}</button></summary>
            ${left.length ? `<div class="caption" style="margin-top:8px">${t('From closed tasks, with something not integrated ({n}):', { n: left.length })}</div><div class="decisions">${left.map((g) => `<div class="decision"><span class="d-id">T${g.task}</span><div class="grow">${gitRow(g)}</div></div>`).join('')}</div>` : ''}
            ${loose.length ? `<div class="caption" style="margin-top:8px">${t('With no task ({n}):', { n: loose.length })}</div><div class="decisions">${loose.map((g) => `<div class="decision"><div class="grow">${gitRow(g)}</div></div>`).join('')}</div>` : ''}
          </details>` : ''}`;
    } else if (tab === 'log') {
      const list = results ?? board.log.map((e) => ({ kind: 'registro', ...e }));
      const KIND = { registro: t('Log'), informe: t('Report'), decision: t('Old decision'), auditoria: t('Audit'), tarea: t('Board') };
      body = `<div class="caption" style="margin-bottom:6px">${t("What has been verified and done (results, deployments, accepted commits), each agent's reports and the decisions that left the list. It doesn't go into anyone's context: the orchestrator searches it when it needs it.")}</div>
        <div class="team-line"><input class="field-input grow" data-q placeholder="${t('Search the board, the log, the reports and the old decisions')}" value="${esc(query)}"><button class="btn" data-search>${searching ? '<span class="spinner"></span>' : icon('magnifyingglass', { size: 12 })} ${t('Search')}</button>${results ? `<button class="btn" data-clear>${t('Recent')}</button>` : ''}</div>
        <div class="decisions" style="margin-top:8px">${list.length ? list.map((x) => (x.task ? taskRow(x.task, ['pendiente', 'en curso', 'bloqueada', 'hecha', 'pausada'].includes(x.task.state))
          : `<div class="decision"><span class="d-id">${esc(KIND[x.kind] ?? x.kind)}${x.kind === 'decision' && x.ref ? ` #${esc(x.ref)}` : ''}</span><div class="grow"><div class="f-sum selectable" style="color:var(--text);max-height:180px">${esc(x.text)}</div><div class="caption">${esc(x.by ?? '')}${x.ref && x.kind !== 'decision' ? ` · ${esc(x.ref)}` : ''} · ${esc(when(x.ts))}</div></div>${x.kind === 'decision' && x.ref ? `<button class="tb-btn" data-pin="${esc(x.ref)}" title="${t('Bring it back and pin it in the list of decisions')}">${icon('pin', { size: 13 })}</button>` : ''}</div>`)).join('')
          : `<div class="caption" style="padding:10px 2px">${results ? t('Nothing found.') : t('Nothing in the log yet.')}</div>`}</div>`;
    } else if (tab === 'audits') {
      const a = team.audit;
      const acc = a && accountOf(hostId, a.accountId);
      body = `<div class="caption" style="margin-bottom:6px">${t("A read-only model with fresh eyes reviews whether the team is heading towards the goal (board, milestones, decisions, log, git and documents) and passes its review on to the orchestrator. An outside auditor can write to the orchestrator by leaving a file in the project's <code>.relevo/al-orquestador/</code>, and read the board in <code>.relevo/tablero.md</code>.")} ${a ? t('Auditor: {account} · {model}: it audits {when}.', { account: esc(acc?.name ?? '?'), model: esc(modelOf(acc, a.model)?.name ?? a.model), when: esc(auditWhen(a)) }) : t('Choose its model and when it audits in Edit team.')}</div>
        <div class="team-line"><button class="btn primary" data-audit${a && !a.running ? '' : ' disabled'}>${a?.running ? `<span class="spinner"></span> ${t('Auditing…')}` : t('Audit now')}</button>${a?.threadId ? `<button class="btn" data-audit-thread>${t("View the auditor's thread")}</button>` : ''}</div>
        <div class="decisions" style="margin-top:8px">${board.audits.length ? board.audits.map((x, i) => `<details class="decision audit"${i === 0 ? ' open' : ''}><summary><b>${esc(when(x.ts))}</b> · ${esc(((/^\s*[*_#>\- ]*conclusi[oó]n:?\**\s*(.+)$/im.exec(x.text) ?? [])[1] ?? x.text.split('\n')[0]).slice(0, 200))}</summary><div class="f-sum selectable" style="color:var(--text);max-height:none;white-space:pre-wrap">${esc(x.text)}</div></details>`).join('')
          : `<div class="caption" style="padding:10px 2px">${t('No audits yet.')}</div>`}</div>`;
    } else if (tab === 'milestones') {
      // The one in progress: the first not done, and down its first sub-milestones not done (three levels).
      const up = (m) => ms.find((x) => x.id === m.parent);
      const depth = (m) => { let d = 0; for (let x = up(m); x && d < 4; x = up(x)) d++; return d; };
      // The first main milestone not done: new milestones hang from it unless you pick another.
      const firstTop = tops.find((m) => !m.done);
      let current = firstTop ?? ms.find((m) => !m.done);
      for (let next, d = 0; current && d < 4 && (next = ms.find((x) => x.parent === current.id && !x.done)); d++) current = next;
      body = `<div class="caption" style="margin-bottom:6px">${t('The steps towards the goal. The orchestrator writes them with <code>&lt;relevo:hito&gt;</code> and marks the ones reached with <code>&lt;relevo:hecho&gt;</code>; it keeps them in mind in every session.')}</div>`
        + (tops.length ? `<div class="m-progress"><i style="width:${Math.round((tops.filter((m) => m.done).length / tops.length) * 100)}%"></i></div>` : '')
        + `<div class="decisions">${ms.length ? ms.map((m) => `<div class="decision${m.done ? ' done' : ''}${m === current ? ' current' : ''}${m.parent ? ` sub${depth(m) > 1 ? ' sub2' : ''}` : ''}"><button class="tb-btn" data-toggle="${m.id}" title="${m.done ? t('Mark as pending') : t('Mark as reached')}">${icon(m.done ? 'checkmark.circle.fill' : m === current ? 'largecircle.fill.circle' : 'circle', { size: 15 })}</button><div class="grow"><div class="d-text selectable">${esc(m.text)}</div><div class="caption">#${m.id}${m.done ? ` · ${t('reached {when}', { when: esc(when(m.doneAt)) })}` : m === current ? ` · ${t('in progress')}` : ''}</div></div><button class="tb-btn" data-drop="${m.id}" title="${t('Remove this milestone')}">${icon('trash', { size: 12 })}</button></div>`).join('')
          : `<div class="caption" style="padding:10px 2px">${t('No milestones yet. The orchestrator will write them when it plans, or add them yourself.')}</div>`}</div>
        <div class="team-line" style="margin-top:10px"><input class="field-input grow" data-new placeholder="${esc(t('A verifiable milestone (e.g. "the main menu shows up")'))}" maxlength="240">${boards && tops.length ? `<select class="field" data-parent style="width:150px"><option value="">${t('Main milestone')}</option>${tops.filter((m) => !m.done).map((m) => `<option value="${m.id}"${m === firstTop ? ' selected' : ''}>${t('Sub-milestone of #{n}', { n: m.id })}</option>`).join('')}</select>` : ''}<button class="btn primary" data-add>${t('Add')}</button></div>`;
    } else if (tab === 'decisions') {
      body = `<div class="caption" style="margin-bottom:6px">${t('Decisions already made, which must not be reopened. The orchestrator saves them with <code>&lt;relevo:decision&gt;</code>; Relevo gives them to each new agent, in each renewed session and at each handoff to another provider.')}</div>
        <div class="decisions">${ds.length ? [...ds.filter((d) => d.pinned), ...ds.filter((d) => !d.pinned)].map((d) => `<div class="decision${d.pinned ? ' pinned' : ''}"><span class="d-id">#${d.id}</span><div class="grow"><div class="d-text selectable">${esc(d.text)}</div><div class="caption">${d.by === 'usuario' ? t('You') : esc(d.by ?? '')} · ${esc(when(d.at))}</div></div>${boards ? `<button class="tb-btn${d.pinned ? ' on' : ''}" data-${d.pinned ? 'unpin' : 'pin'}="${d.id}" title="${d.pinned ? t('Unpin it: it can leave the list when there are many') : t("Pin it: the team's direction, it never leaves the list")}">${icon(d.pinned ? 'pin.fill' : 'pin', { size: 13 })}</button>` : ''}<button class="tb-btn" data-drop="${d.id}" title="${t('Withdraw this decision (the orchestrator is told)')}">${icon('trash', { size: 12 })}</button></div>`).join('')
          : `<div class="caption" style="padding:10px 2px">${t('None yet. Add the ones that are already clear (for example, which project you use as a base).')}</div>`}</div>
        <div class="team-line" style="margin-top:10px"><input class="field-input grow" data-new placeholder="${t('A decision, in one line: what and why')}" maxlength="400"><button class="btn primary" data-add>${t('Add')}</button></div>`;
    } else {
      body = `<div class="caption" style="margin-bottom:6px">${t("Each of the researcher's reports, saved. Before researching something new, Relevo reminds the team of what is already known so that searches are not repeated.")}</div>
        <div class="decisions">${fs.length ? [...fs].reverse().map((f) => `<div class="decision"><span class="d-id">#${f.id}</span><div class="grow"><div class="d-text selectable"><b>${esc(f.topic)}</b></div><div class="f-sum selectable">${esc(f.summary)}</div>${f.links?.length ? `<div class="f-links">${f.links.map((l) => `<a href="${esc(l)}" target="_blank" rel="noopener">${esc(l.replace(/^https?:\/\/(www\.)?/, '').slice(0, 60))}</a>`).join('')}</div>` : ''}<div class="caption">${esc(f.by ?? '')} · ${esc(when(f.at))}</div></div><button class="tb-btn" data-drop="${f.id}" title="${t('Remove from the library')}">${icon('trash', { size: 12 })}</button></div>`).join('')
          : `<div class="caption" style="padding:10px 2px">${t('No reports yet. When the researcher finishes one, it will appear here.')}</div>`}</div>`;
    }
    s.el.style.width = tab === 'board' ? 'min(1240px, calc(100vw - 32px))' : baseWidth;
    const scrolls = [...s.el.querySelectorAll('.kb-list')].map((x) => x.scrollTop), top = s.el.scrollTop;
    s.el.innerHTML = `<div class="sheet-title">${icon('checklist', { size: 16 })} ${t('Team memory')}</div>
      <div class="seg mem-tabs">${tabs.map(([k, l, n]) => `<button class="${k === tab ? 'on' : ''}" data-tab="${k}">${l}${n !== '' ? ` <span class="n">${n}</span>` : ''}</button>`).join('')}</div>
      ${body}
      <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-close>${tc('close', 'Done')}</button></div>`;
    s.el.querySelectorAll('.kb-list').forEach((x, i) => { x.scrollTop = scrolls[i] ?? 0; });
    s.el.scrollTop = top;
    const $ = (q) => s.el.querySelector(q);
    const kind = { milestones: 'milestone', decisions: 'decision', findings: 'finding', log: 'decision' }[tab];
    const send = async (op) => {
      if (busy) return;
      busy = true;
      const r = full ? await request(hostId, { teamMemory: { teamId, kind, ...op } }) : await request(hostId, { teamDecisions: { teamId, ...op } });
      busy = false;
      if (!r.ok) { toast(r.error); return; }
      setTimeout(draw, 200); setTimeout(draw, 800); // the snapshot with the change is on its way
    };
    s.el.querySelectorAll('[data-tab]').forEach((b) => { b.onclick = () => { tab = b.dataset.tab; draw(); }; });
    $('[data-add]')?.addEventListener('click', () => { const v = $('[data-new]').value.trim(); if (v) send({ add: v, ...($('[data-parent]')?.value ? { parent: Number($('[data-parent]').value) } : {}) }); else $('[data-new]').focus(); });
    s.el.querySelectorAll('[data-pin]').forEach((b) => { b.onclick = () => send({ pin: b.dataset.pin }); });
    s.el.querySelectorAll('[data-unpin]').forEach((b) => { b.onclick = () => send({ unpin: b.dataset.unpin }); });
    const task = async (id, state) => {
      if (busy) return;
      busy = true;
      const r = await request(hostId, { teamTask: { teamId, id, state } });
      busy = false;
      if (!r.ok) { toast(r.error); return; }
      setTimeout(draw, 200); setTimeout(draw, 800);
    };
    s.el.querySelectorAll('[data-task-ok]').forEach((b) => { b.onclick = () => task(Number(b.dataset.taskOk), 'verificada'); });
    s.el.querySelectorAll('[data-task-drop]').forEach((b) => { b.onclick = () => task(Number(b.dataset.taskDrop), 'descartada'); });
    s.el.querySelectorAll('[data-task-reopen]').forEach((b) => { b.onclick = () => task(Number(b.dataset.taskReopen), 'reabrir'); });
    s.el.querySelectorAll('[data-task-pause]').forEach((b) => { b.onclick = () => task(Number(b.dataset.taskPause), 'pausada'); });
    s.el.querySelectorAll('[data-task-resume]').forEach((b) => { b.onclick = () => task(Number(b.dataset.taskResume), 'reabrir'); });
    $('[data-closed]')?.addEventListener('click', () => { showClosed = !showClosed; draw(); });
    s.el.querySelectorAll('[data-owner]').forEach((b) => { b.onclick = () => { ownerFilter = b.dataset.owner; draw(); }; });
    $('[data-ms-filter]')?.addEventListener('change', (e) => { msFilter = e.target.value; draw(); });
    s.el.querySelectorAll('[data-card]').forEach((b) => { b.onclick = () => { if (getSelection()?.toString()) return; const id = Number(b.dataset.card); if (expandedCards.has(id)) expandedCards.delete(id); else expandedCards.add(id); draw(); }; });
    $('.kb-gits')?.addEventListener('toggle', (e) => { gitOpen = e.target.open; });
    $('[data-git-scan]')?.addEventListener('click', async (e) => {
      e.preventDefault(); e.stopPropagation(); const r = await request(hostId, { teamGitScan: { teamId } }, 120_000); if (!r.ok) toast(r.error); else setTimeout(draw, 300); });
    s.el.querySelectorAll('[data-git-rm]').forEach((b) => { b.onclick = async () => {
      const g = gits[Number(b.dataset.gitRm)];
      if (!g || busy) return;
      const target = { repo: g.repo, branch: g.branch ?? null, path: g.path ?? null };
      busy = true;
      let r = await request(hostId, { teamGit: { teamId, ...target } }, 10 * 60_000);
      busy = false;
      if (!r.ok) { toast(r.error); return; }
      if (r.needsForce) {
        const lost = [r.ahead ? tn(r.ahead, '{n} commit that is not in {base}', '{n} commits that are not in {base}', { base: g.base ?? t('the main branch') }) : '', r.dirty ? tn(r.dirty, '{n} file with uncommitted changes', '{n} files with uncommitted changes') : '', r.ignoredN ? tn(r.ignoredN, '{n} file or folder that git ignores ({list})', '{n} files or folders that git ignores ({list})', { list: `${r.ignored.join(', ')}${r.ignoredN > r.ignored.length ? '…' : ''}` }) : '', r.dirty === null || r.ahead === null ? t('what git could not check') : ''].filter(Boolean).join('; ');
        const st = r.stats;
        const mb = (b) => (b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(1)} GB` : `${Math.max(0.1, b / (1 << 20)).toFixed(1)} MB`);
        const big = st && (st.files > 100 || st.bytes > 1 << 30);
        const choice = await alertSheet({ title: g.path ? t('Retire this worktree?') : t('Retire this branch?'), message: `${g.path ? `${t('Folder: {path}', { path: g.path })}\n` : ''}${g.branch ? `${t('Branch: {branch}', { branch: g.branch })}\n` : ''}${st ? `${t('The whole folder will be deleted: {files} files, {size}.', { files: `${st.files}${st.capped ? '+' : ''}`, size: mb(st.bytes) })}\n${t('First: {list}', { list: st.first.map((f) => f.slice(g.path.length + 1)).join(', ') })}${st.last.length ? `\n${t('Last: {list}', { list: st.last.map((f) => f.slice(g.path.length + 1)).join(', ') })}` : ''}\n` : ''}${t('This would be lost: {lost}.', { lost: lost || t('nothing that git knows of') })}${big ? `\n\n${t('That is more than 100 files or more than 1 GB: confirm it twice.')}` : ''}${r.error ? `\n\nGit: ${r.error}` : ''}`, buttons: [{ label: lost ? t('Retire and lose it') : t('Retire'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] });
        if (!choice) return;
        if (big && !(await alertSheet({ title: t('Are you sure? {files} files will be deleted ({size})', { files: `${st.files}${st.capped ? '+' : ''}`, size: mb(st.bytes) }), message: g.path, buttons: [{ label: t('Yes, retire it'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] }))) return;
        busy = true;
        r = await request(hostId, { teamGit: { teamId, ...target, force: true } }, 10 * 60_000);
        busy = false;
        if (!r.ok) { toast(r.error); return; }
        if (r.error) { await alertSheet({ title: 'Git', message: r.error }); return; }
      }
      if (r.removed) toast(t('Retired: {what}', { what: r.removed.join(` ${t('and')} `) }));
      setTimeout(draw, 300);
    }; });
    const search = async () => {
      query = $('[data-q]').value.trim();
      if (!query) { results = null; draw(); return; }
      searching = true; draw();
      const r = await request(hostId, { teamSearch: { teamId, q: query } });
      searching = false;
      if (!r.ok) { toast(r.error); draw(); return; }
      results = r.results ?? [];
      draw();
    };
    $('[data-search]')?.addEventListener('click', search);
    $('[data-q]')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); search(); } });
    $('[data-clear]')?.addEventListener('click', () => { results = null; query = ''; draw(); });
    $('[data-audit]')?.addEventListener('click', async () => {
      const r = await request(hostId, { teamAudit: { teamId } });
      if (!r.ok) toast(r.error); else { toast(t('The auditor is reviewing the team: its review will reach the orchestrator')); setTimeout(draw, 600); }
    });
    $('[data-audit-thread]')?.addEventListener('click', () => { s.close(); hooks.select(hostId, team.audit.threadId); });
    $('[data-new]')?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('[data-add]').click(); } });
    s.el.querySelectorAll('[data-drop]').forEach((b) => { b.onclick = () => send({ remove: b.dataset.drop }); });
    s.el.querySelectorAll('[data-toggle]').forEach((b) => { b.onclick = () => send({ toggle: b.dataset.toggle }); });
    $('[data-close]').onclick = s.close;
    if (tab !== 'log') setTimeout(() => $('[data-new]')?.focus(), 0);
  };
  draw();
  // The board changes while you look at it.
  const live = setInterval(() => { if (!document.body.contains(s.el)) { clearInterval(live); return; } if (!searching && !busy && !s.el.contains(document.activeElement)) draw(); }, 3000);
}

// MARK: - Trace (WorkStateSheet)

export async function openTraza(hostId, threadId) {
  const s = openSheet({ width: 720, minHeight: 620, body: `<div class="sheet-buttons"><div class="grow"><div style="font-size:15px;font-weight:600">${t('State of the work')}</div><div class="caption">${t('What another agent would get if you handed over now: the request, where it left off, the files touched and git')}</div></div><button class="btn" data-copy>${icon('doc.on.doc', { size: 12 })} ${t('Copy')}</button><button class="btn" data-close>${t('Close')}</button></div><div data-body class="center"><span class="spinner big"></span><div>${t('Reading the trace and git…')}</div></div>` });
  s.el.querySelector('[data-close]').onclick = s.close;
  const r = await request(hostId, { workState: { threadId } });
  const md = r.ok ? r.markdown : '';
  const body = s.el.querySelector('[data-body]');
  body.className = 'md';
  body.style.padding = '0 4px';
  body.innerHTML = md ? markdown(md) : `<div class="muted">${esc(r.ok ? t('There is no trace for this thread yet.') : r.error)}</div>`;
  s.el.querySelector('[data-copy]').onclick = () => copyText(md);
}

// MARK: - Out-of-quota plan editor (LimitPlanEditor)

export function openLimitPlanEditor(hostId, threadId) {
  const thread = threadId ? threadOf(hostId, threadId) : null;
  const base = threadId ? (thread?.runtime?.limitPlan ?? thread?.runtime?.defaultLimitPlan) : snap(hostId)?.hostSettings?.limitPlan;
  const plan = { mode: base?.mode ?? 'ask', targets: [...(base?.targets ?? [])], tier: base?.tier ?? 'heavy' };
  const s = openSheet({ width: 520 });
  const draw = () => {
    const modes = [['ask', t('Tell me and let me decide')], ...(has(hostId, 'smartFallback') ? [['smart', t('Automatic: the best model with quota (and go back when there is quota again)')]] : []), ['mostQuota', t('Move to the subscription with the most quota')], ['chain', t('Move to the ones I choose, in order')], ['wait', t('Wait until there is quota or balance again and carry on with the same model')]];
    s.el.innerHTML = `<div class="sheet-title">${threadId ? t('If the quota runs out in this thread') : t('If the quota runs out (by default)')}</div>
      <div style="display:flex;flex-direction:column;gap:6px">${modes.map(([m, l]) => `<label><input type="radio" name="pm" value="${m}"${plan.mode === m ? ' checked' : ''}> ${l}</label>`).join('')}</div>
      ${plan.mode === 'chain' ? `<div class="caption">${t('They are tried in this order, skipping any that are also out of quota. If none is left, the thread waits for the quota to reset and carries on. After an automatic handoff, the thread goes back to its earlier model on its own as soon as that model has quota again (it checks before each turn).')}</div>
        <div style="display:flex;flex-direction:column;gap:6px">${plan.targets.map((target, i) => { const a = accountOf(hostId, target.accountId); return `<div class="form-group"><div class="form-row" style="padding:6px 10px"><span class="mono muted" style="width:22px;text-align:right">${i + 1}.</span>${badge(a, 16)}<span class="grow">${a ? `${esc(a.name)} · ${esc(modelName(a, target.model))}` : t('Deleted subscription')}</span><button class="tb-btn" data-up="${i}"${i ? '' : ' disabled'}>${icon('chevron.up', { size: 11 })}</button><button class="tb-btn" data-down="${i}"${i < plan.targets.length - 1 ? '' : ' disabled'}>${icon('chevron.down', { size: 11 })}</button><button class="tb-btn" data-rm="${i}">${icon('minus.circle', { size: 13 })}</button></div></div>`; }).join('')}</div>
        <div><button class="btn" data-add>${t('Add')} ${icon('chevron.down', { size: 9 })}</button></div>`
      : plan.mode === 'smart' ? `<div class="caption">${t("When it runs out, Relevo picks the best model with quota across all the subscriptions (skipping those that are nearly used up). If the earlier model's quota comes back, it returns to it before the next turn; if none has quota left, it waits for the reset.")}</div>
        <div style="display:flex;gap:14px"><label><input type="radio" name="tier" value="heavy"${plan.tier !== 'light' ? ' checked' : ''}> ${t('The most powerful')}</label><label><input type="radio" name="tier" value="light"${plan.tier === 'light' ? ' checked' : ''}> ${t('A light, cheap one')}</label></div>`
      : plan.mode === 'wait' ? `<div class="caption">${t("At the reset time (or as soon as there is quota again, if the provider doesn't say when), Relevo asks the same agent to carry on where it left off. Its session keeps all the context. The host needs to be switched on.")}</div>` : ''}
      <div class="sheet-buttons"><span class="grow"></span><button class="btn" data-no>${t('Cancel')}</button><button class="btn primary" data-yes${plan.mode === 'chain' && !plan.targets.length ? ' disabled' : ''}>${t('Save')}</button></div>`;
    s.el.querySelectorAll('input[name=pm]').forEach((r) => { r.onchange = () => { plan.mode = r.value; draw(); }; });
    s.el.querySelectorAll('input[name=tier]').forEach((r) => { r.onchange = () => { plan.tier = r.value; }; });
    s.el.querySelectorAll('[data-up]').forEach((b) => { b.onclick = () => { const i = Number(b.dataset.up); [plan.targets[i - 1], plan.targets[i]] = [plan.targets[i], plan.targets[i - 1]]; draw(); }; });
    s.el.querySelectorAll('[data-down]').forEach((b) => { b.onclick = () => { const i = Number(b.dataset.down); [plan.targets[i + 1], plan.targets[i]] = [plan.targets[i], plan.targets[i + 1]]; draw(); }; });
    s.el.querySelectorAll('[data-rm]').forEach((b) => { b.onclick = () => { plan.targets.splice(Number(b.dataset.rm), 1); draw(); }; });
    s.el.querySelector('[data-add]')?.addEventListener('click', (e) => showMenu(e.currentTarget, (snap(hostId)?.accounts ?? []).filter((a) => !a.hidden).flatMap((a) => [{ section: a.name }, ...visibleModels(a).map((m) => ({ label: m.name, action: () => { plan.targets.push({ accountId: a.id, model: m.id }); draw(); } }))])));
    s.el.querySelector('[data-no]').onclick = s.close;
    s.el.querySelector('[data-yes]').onclick = async () => {
      const p = { mode: plan.mode, targets: plan.mode === 'chain' ? plan.targets : [], ...(plan.mode === 'smart' ? { tier: plan.tier } : {}) };
      if (threadId) sendTo(hostId, Client.setLimitPlan(threadId, p));
      else { const r = await request(hostId, { setSettings: { settings: { limitPlan: p } } }); if (!r.ok) toast(r.error); }
      s.close();
      settingsOpen?.redraw();
    };
  };
  draw();
}

// MARK: - Images

export async function imageViewer(hostId, threadId, path) {
  const s = openSheet({ width: 900, body: `<div class="sheet-buttons"><div class="grow" style="font-weight:600">${esc(path.split(/[\\/]/).pop())}</div><button class="btn" data-copy-img disabled>${t('Copy image')}</button><button class="btn" data-copy-path>${t('Copy path')}</button><button class="btn" data-close>${t('Close')}</button></div><div class="viewer"><span class="spinner big"></span></div>` });
  s.el.querySelector('[data-close]').onclick = s.close;
  s.el.querySelector('[data-copy-path]').onclick = () => copyText(path, t('Path copied'));
  const url = await imageData(hostId, threadId, path, 2400);
  s.el.querySelector('.viewer').innerHTML = url ? `<img src="${url}" alt="">` : `<div class="muted">${t("Couldn't load the image.")}</div>`;
  const b = s.el.querySelector('[data-copy-img]');
  b.disabled = !url;
  b.onclick = () => copyImage(url);
}

/** Puts an image on the clipboard as PNG (which every app accepts). */
export async function copyImage(url) {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    canvas.getContext('2d').drawImage(img, 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    toast(t('Image copied'));
  } catch (e) {
    toast(t("Couldn't copy the image: {error}", { error: e.message }));
  }
}
