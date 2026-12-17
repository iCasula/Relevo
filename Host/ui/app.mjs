// Relevo for desktop: a clone of the Mac app's main window (MainView, SidebarView, ThreadView, ComposerView,
// ItemViews), driving every paired host — this PC, the Mac, a mini PC — through this machine's Relevo service.

import { esc, markdown, inline } from './markdown.mjs';
import { icon, badge, toolSymbol } from './icons.mjs';
import { showMenu, closeMenus, openPopover, alertSheet, promptSheet, editSheet, toast } from './kit.mjs';
import {
  app, hooks, save, host, snap, nameOf, has, accountOf, modelOf, modelName, visibleModels, maxPercent, usageText, threadOf, summaryOf, projectOf,
  connect, post, sendTo, request, createThread, Client, uuid, shortTokens, usd, pct, reset, relative, clock, fullDate, usageColor, effortName, MODES,
  PLAN_SUMMARY, copyText, t, tn, localizePage,
  sendMessage, outgoingFor, dropOutgoing, editOutgoing, tc, messageLabel } from './core.mjs';
import { orderRefLines, sortThreads } from './state.mjs';
import * as sheets from './sheets.mjs';
import { usageBar, statusLabel, imageData, running } from './widgets.mjs';

const $ = (q, root = document) => root.querySelector(q);
const sel = () => app.sel;
const current = () => {
  const s = app.sel;
  if (!s) return {};
  const h = host(s.host);
  return { hostId: s.host, threadId: s.thread, h, thread: threadOf(s.host, s.thread), summary: summaryOf(s.host, s.thread) };
};

// MARK: - Selection and navigation

function select(hostId, threadId) {
  const prev = app.sel;
  if (prev && prev.host !== hostId) sendTo(prev.host, Client.subscribe(null));
  app.sel = threadId ? { host: hostId, thread: threadId } : null;
  save('selection', app.sel);
  if (app.sel) sendTo(hostId, Client.subscribe(threadId));
  threadKey = null;
  render();
  if (app.sel) setTimeout(() => $('#draft')?.focus(), 30);
}
sheets.bind({ select, render: () => render(), currentHost: () => app.sel?.host ?? null });

/** The project new threads go to: the selected thread's, else the first one (Mac: store.newThread). */
function targetProject() {
  const { hostId, summary } = current();
  if (hostId && summary) return { hostId, projectId: summary.projectId };
  for (const [id, h] of app.hosts) { const p = h.data.snapshot?.projects[0]; if (p) return { hostId: id, projectId: p.id }; }
  return null;
}

async function newThread(hostId, projectId, worktree = false) {
  if (!hostId) { const t = targetProject(); if (!t) { sheets.openNewProject(); return; } ({ hostId, projectId } = t); }
  // Reuse an empty thread of that project, as the Mac does.
  const empty = !worktree && snap(hostId)?.threads.find((t) => t.projectId === projectId && (t.title === 'New thread' || t.title === 'Nuevo hilo') && !t.preview);
  if (empty) { select(hostId, empty.id); return; }
  if (worktree && has(hostId, 'worktrees')) {
    const r = await request(hostId, { newWorktreeThread: { projectId } });
    if (r.ok) select(hostId, r.threadId); else toast(r.error);
    return;
  }
  const id = await createThread(hostId, projectId);
  if (id) select(hostId, id); else toast(t("The host didn't create the thread"));
}

// MARK: - Rendering

let frame = 0;
function render() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = 0;
    renderSidebar();
    renderUpdate();
    renderLimits();
    renderDetail();
    updateTitle();
  });
}
hooks.render = render;
hooks.onInit = () => {
  if (app.sel && !host(app.sel.host)) app.sel = null;
  if (app.sel) sendTo(app.sel.host, Client.subscribe(app.sel.thread));
};
hooks.onServer = (hostId, name, a) => {
  if (name === 'snapshot' || name === 'snapshotPatch') { notifyChanges(hostId); render(); }
  else if ((name === 'thread' || name === 'threadPatch') && app.sel?.host === hostId && app.sel.thread === a._0?.id) renderThread();
  else if (name === 'activity') {}
};

function updateTitle() {
  const { thread, summary } = current();
  document.title = thread?.title ?? summary?.title ?? 'Relevo';
}

// MARK: - Sidebar (SidebarView)

function renderSidebar() {
  const sb = $('#sidebar');
  sb.classList.toggle('collapsed', !!app.sidebarHidden);
  sb.style.width = `${app.sidebarWidth}px`;
  $('#side-top').innerHTML = `<button class="tb-btn" data-cmd="toggleSidebar" title="${t('Hide sidebar (Ctrl+Shift+S)')}">${icon('sidebar.left', { size: 17 })}</button>`;
  const out = [
    `<button class="side-action" data-cmd="newThread">${icon('square.and.pencil', { size: 15 })}<span>${t('New thread')}</span><span class="hint">Ctrl+N</span></button>`,
    `<button class="side-action" data-cmd="addProject">${icon('folder.badge.plus', { size: 15 })}<span>${t('Add project')}</span><span class="hint">Ctrl+O</span></button>`,
  ];
  const several = app.hosts.size > 1;
  // With nothing hidden left, «show hidden» goes off: what you hide next leaves the list.
  if (app.showHidden && [...app.hosts.values()].every((h) => { const s = h.data.snapshot; return s && !s.threads.some((t) => t.hidden) && !s.projects.some((p) => p.hidden); })) {
    app.showHidden = false;
    save('showHidden', false);
  }
  for (const [hostId, h] of app.hosts) {
    const s = h.data.snapshot;
    const state = h.info.state === 'connected' ? '' : h.info.state === 'connecting' ? ` · ${t('connecting…')}` : ` · ${h.info.reason ?? t('not connected')}`;
    out.push(`<div class="side-section" title="${esc(h.info.reason ?? '')}">${several || !h.info.local ? esc(nameOf(h)) : t('Projects')}<span class="host-state">${esc(state)}</span></div>`);
    if (!s) continue;
    if (!s.projects.length) { out.push(`<div class="side-empty">${t('No projects yet')}</div>`); continue; }
    // What you hid stays out of the list, unless you ask to see it, it's open, or it needs you.
    const showAll = app.showHidden;
    const hiddenProject = new Set(s.projects.filter((p) => p.hidden).map((p) => p.id));
    const isHidden = (th) => !!th.hidden || hiddenProject.has(th.projectId);
    const listed = (th) => showAll || !isHidden(th) || !!th.attention || !!th.needsApproval
      || (app.sel?.host === hostId && app.sel.thread === th.id);
    const hiddenCount = s.projects.filter((p) => p.hidden && s.threads.some((t) => t.projectId === p.id)).length
      + s.threads.filter((t) => t.hidden && !hiddenProject.has(t.projectId)).length;
    // A project without threads isn't listed: you start one there from New thread or by adding it again.
    for (const p of s.projects.filter((x) => s.threads.some((t) => t.projectId === x.id && listed(t)))) {
      const key = `${hostId}/${p.id}`;
      const open = !app.collapsedProjects.has(key);
      out.push(`<div class="proj-row${open ? ' open' : ''}${p.hidden ? ' hidden-item' : ''}" data-project="${esc(p.id)}" data-host="${esc(hostId)}" title="${esc(p.path)}">`
        + `<button class="disclosure" data-toggle-project="${esc(key)}">${icon('chevron.right', { size: 10 })}</button>`
        + `${icon('folder', { size: 15, cls: 'folder' })}<span class="name">${esc(p.name)}</span>`
        + `<button class="new-in" data-new-in="${esc(p.id)}" data-host="${esc(hostId)}" title="${t('New thread in {project}', { project: esc(p.name) })}">${icon('square.and.pencil', { size: 11 })}</button></div>`);
      if (!open) continue;
      const threads = sortThreads(s.threads.filter((t) => t.projectId === p.id && listed(t)));
      // A team's threads together, in the team's order, where its first one would be (its most recent, or where
      // you dragged the team).
      const shown = new Set();
      for (const t of threads) {
        if (shown.has(t.id)) continue;
        const team = t.team && s.hostTeams?.find((x) => x.id === t.team.id);
        const group = team ? team.members.map((m) => threads.find((x) => x.id === m.threadId)).filter(Boolean) : [t];
        for (const x of group) { shown.add(x.id); out.push(threadRowHTML(hostId, s, x, team && x !== group[0], isHidden(x))); }
      }
    }
    if (hiddenCount) out.push(`<button class="side-hidden" data-cmd="toggleHidden">${icon(showAll ? 'eye.slash' : 'eye', { size: 12 })}<span>${showAll ? t("Don't show hidden") : tn(hiddenCount, 'Show 1 hidden', 'Show {n} hidden')}</span></button>`);
  }
  if (!app.hosts.size) out.push(`<div class="side-section">${t('Projects')}</div><div class="side-empty">${t('No projects yet')}</div>`);
  $('#side-list').innerHTML = out.join('');
}

function threadRowHTML(hostId, s, th, nested = false, hidden = false) {
  const selected = app.sel?.host === hostId && app.sel.thread === th.id;
  const acct = s.accounts.find((a) => a.id === th.accountId);
  const ran = !!th.preview;
  // The agent's provider, with its real logo (a hollow dot for a thread that hasn't run yet).
  const dot = acct && (ran || th.team) ? `<span class="prov" title="${esc(acct.name)}">${badge(acct, 13)}</span>` : '<span class="pdot empty"></span>';
  // Its own worktree, after the title: before it, it pushed the role chip out of line with the others.
  const extra = th.worktree ? `<span class="wt" title="${t('Own worktree · branch {branch}', { branch: esc(th.worktree) })}">${icon('arrow.triangle.branch', { size: 10, cls: 'small' })}</span>` : '';
  const live = threadOf(hostId, th.id)?.runtime;
  // Something for you, and whether it is working: both show (a bubble alone hid that it was running).
  const attn = th.attention ? `<span class="attn" title="${esc(th.attention.text)}">${icon(th.attention.kind === 'guard' ? 'hand.raised.fill' : 'text.bubble.fill', { size: 11 })}</span>` : '';
  const status = attn && th.isRunning ? `${attn}<span class="spinner"></span>` : attn ? attn
    : th.isRunning ? '<span class="spinner"></span>'
    : live?.limit ? `<span class="orange">${icon('hourglass', { size: 10 })}</span>`
      : th.isWaiting ? `<span class="muted" title="${t('Waiting for a background task')}">${icon('clock', { size: 10 })}</span>`
        : `<span class="when">${esc(relative(th.updatedAt))}</span>`;
  const chip = th.team ? `<span class="role-chip r-${esc(th.team.role)}" title="${t('{member} of a team', { member: esc(th.team.name) })}">${esc(th.team.role === 'executor' ? th.team.name.replace(/^(?:Ejecutor|Executor)\b/, t('Ex.')) : t(ROLE[th.team.role]?.short ?? ''))}</span>` : '';
  // Dragged into your own order: a team moves as one block.
  const drag = has(hostId, 'threadOrder') ? ` draggable="true" data-project="${esc(th.projectId)}" data-unit="${esc(th.team?.id ?? th.id)}"` : '';
  return `<button class="thread-row${selected ? ' selected' : ''}${nested ? ' nested' : ''}${hidden ? ' hidden-item' : ''}" data-thread="${esc(th.id)}" data-host="${esc(hostId)}"${drag} title="${esc(th.title)}">${dot}${chip}<span class="title">${esc(th.team ? th.title.replace(/^[^·]+·\s*/, '') : th.title)}</span>${extra}${status}</button>`;
}

// MARK: - «Limits» footer (UsageFooter) — always visible


/** Antigravity's four quotas, under each family's name: «Gemini» then its week and 5 h, the same for Claude/GPT. */
function antigravityBars(windows) {
  const groups = new Map();
  for (const w of windows) {
    const fam = /claude|gpt/i.test(`${w.id} ${w.label}`) ? 'Claude/GPT' : 'Gemini';
    if (!groups.has(fam)) groups.set(fam, []);
    groups.get(fam).push({ ...w, label: w.label.replace(/^(Gemini|Claude\/GPT)\s*/i, '').replace(/^(?:semana|week)$/i, t('Week')) || t('Week') });
  }
  return [...groups].map(([fam, ws]) => `<div class="acct-family">${esc(fam)}</div>${ws.map((w) => usageBar(w)).join('')}`).join('');
}

function accountUsageHTML(hostId, a) {
  const s = a.status;
  const exhausted = s?.exhausted;
  const statusIc = a.refreshing ? '<span class="spinner"></span>'
    : s?.noPlan ? `<span class="orange">${icon('creditcard.trianglebadge.exclamationmark', { size: 10 })}</span>`
      : exhausted ? `<span class="red">${icon('hourglass', { size: 10 })}</span>`
        : s?.loggedIn === false ? `<span class="orange">${icon('person.crop.circle.badge.exclamationmark', { size: 10 })}</span>` : '';
  let body;
  if (s?.windows?.length && a.kind === 'gemini') body = antigravityBars(s.windows);
  else if (s?.windows?.length) body = s.windows.slice(0, 2).map((w) => usageBar(w)).join('');
  else if (s?.loggedIn === false) body = `<div class="acct-note warn">${t('Not signed in · click to sign in')}</div>`;
  else if (s?.noPlan) body = `<div class="acct-note warn">${esc(s.error ?? t("The plan doesn't include this service"))}</div>`;
  else if (s?.error) body = `<div class="acct-note">${esc(s.error)}</div>`;
  else if (s?.note) body = `<div class="acct-note">${esc(s.note)}</div>`;
  else body = '';
  return `<button class="acct-usage" data-account-pop="${esc(a.id)}" data-host="${esc(hostId)}"><div class="acct-head">${badge(a, 14)}<span class="name">${esc(a.name)}</span><span class="email">${esc(s?.email ?? '')}</span>${s?.plan ? `<span class="plan-pill">${esc(s.plan)}</span>` : ''}${statusIc}</div>${body}</button>`;
}

/** A new version: offered here, and once installed, how many agents the restart is waiting for. */
function renderUpdate() {
  const u = app.update;
  const el = $('#update-strip');
  let html = '';
  if (u?.pendingRestart) {
    const { version, busy } = u.pendingRestart;
    html = busy
      ? `<div class="u-text">${icon('arrow.triangle.2.circlepath', { size: 12 })}<span>${tn(busy, '<b>Relevo {version}</b> installed · restarts when the agent that is working finishes', '<b>Relevo {version}</b> installed · restarts when the {n} agents that are working finish', { version: esc(version) })}</span></div><button class="btn small" data-cmd="restartNow">${t('Restart now')}</button>`
      : `<div class="u-text"><span class="spinner"></span><span>${t('Restarting with Relevo {version}…', { version: esc(version) })}</span></div>`;
  } else if (u?.applying) {
    html = `<div class="u-text"><span class="spinner"></span><span>${t('Installing Relevo {version}…', { version: esc(u.latest ?? '') })}</span></div>`;
  } else if (u?.available && u.latest) {
    html = `<div class="u-text">${icon('sparkles', { size: 12 })}<span>${t('New version available: <b>{version}</b>', { version: esc(u.latest) })}</span></div><button class="btn small primary" data-cmd="applyUpdate">${t('Update')}</button>`;
  }
  if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; el.classList.toggle('hidden', !html); }
}

function renderLimits() {
  const out = [`<div class="limits-head"><span class="t">${t('Limits')}</span>`
    + `<button class="tb-btn" data-cmd="usage" title="${t('Token usage (Ctrl+Alt+U)')}">${icon('chart.bar.xaxis', { size: 13 })}</button>`
    + `<button class="tb-btn" data-cmd="refreshAll" title="${t('Refresh limits (Ctrl+Shift+R)')}">${icon('arrow.clockwise', { size: 13 })}</button>`
    + `<button class="tb-btn" data-cmd="settings" title="${t('Subscriptions and settings')}">${icon('gearshape', { size: 13 })}</button></div>`];
  let any = false;
  const several = app.hosts.size > 1;
  for (const [hostId, h] of app.hosts) {
    const accounts = (h.data.snapshot?.accounts ?? []).filter((a) => !a.hidden);
    if (!accounts.length) continue;
    if (several) out.push(`<div class="limits-host">${esc(nameOf(h))}</div>`);
    for (const a of accounts) { out.push(accountUsageHTML(hostId, a)); any = true; }
  }
  if (!any) out.push(`<div class="acct-note">${t('Add a subscription in Settings')}</div>`);
  $('#limits').innerHTML = out.join('');
}

/** AccountDetailPopover: the account's windows, resets, refresh and sign-in. */
function accountPopover(anchor, hostId, accountId) {
  const a = accountOf(hostId, accountId);
  if (!a) return;
  const s = a.status ?? {};
  const sub = [a.agentName, s.plan, s.email].filter(Boolean).join(' · ');
  const windows = (s.windows ?? []).map((w) => usageBar(w, true) + (w.resetsAt ? `<div class="reset-line">${t('Resets {when}', { when: esc(reset(w.resetsAt)) })}${w.detail ? ` · ${esc(w.detail)}` : ''}</div>` : '')).join('');
  const exhausted = s.exhausted ? `<div class="red caption">${icon('hourglass', { size: 10 })} ${t('Limit reached')}${(s.windows ?? []).find((w) => w.percent >= 99.5)?.resetsAt ? ` · ${t('available {when}', { when: esc(reset((s.windows ?? []).find((w) => w.percent >= 99.5).resetsAt)) })}` : ''}</div>` : '';
  const p = openPopover(anchor, `
    <div class="pop-head">${badge(a, 22)}<div><div class="n">${esc(a.name)}</div><div class="s">${esc(sub)}</div></div></div>
    <div style="display:flex;flex-direction:column;gap:8px">${windows || `<div class="muted">${esc(s.error ?? t('No usage data yet'))}</div>`}</div>
    ${s.note ? `<div class="caption">${icon('info.circle', { size: 10 })} ${esc(s.note)}</div>` : ''}${exhausted}
    <div class="pop-sep"></div>
    <div class="pop-foot"><span class="grow">${s.updatedAt ? t('Updated {when}', { when: esc(relative(s.updatedAt)) }) : ''}</span>
      ${has(hostId, 'login') && !a.usesAPIKey ? `<button class="btn small" data-pop-login>${t('Sign in')}</button>` : ''}
      <button class="btn small" data-pop-refresh${a.refreshing ? ' disabled' : ''}>${icon('arrow.clockwise', { size: 10 })} ${t('Refresh')}</button></div>`, { width: 340, edge: 'right' });
  if (!p) return;
  p.el.querySelector('[data-pop-refresh]').onclick = () => { sendTo(hostId, Client.refreshUsage()); p.close(); };
  const login = p.el.querySelector('[data-pop-login]');
  if (login) login.onclick = () => { p.close(); sheets.openLogin(hostId, accountId); };
}

// MARK: - Detail column

let threadKey = null;
let T = null; // the thread view's elements

function renderDetail() {
  const detail = $('#detail');
  const { hostId, threadId, h, thread, summary } = current();
  if (!hostId || !h || (!summary && !thread)) {
    threadKey = null;
    T = null;
    const anyProjects = [...app.hosts.values()].some((x) => x.data.snapshot?.projects.length);
    const html = `<div class="toolbar"><div class="titles"><div class="wtitle">Relevo</div></div></div>`
      + (!app.live ? `<div class="center"><span class="spinner big"></span><div>${t('Connecting to the Relevo service…')}</div></div>`
        : !anyProjects ? welcomeHTML() : `<div class="center">${icon('bubble.left.and.text.bubble.right', { size: 36, cls: 'big-ic' })}<div>${t('Choose a thread or start a new one')}</div><button class="btn" data-cmd="newThread">${t('New thread')}</button></div>`);
    // Only when it changes: a redraw would wipe what's being typed (the pairing link).
    if (detail.dataset.sig !== html) { detail.innerHTML = html; detail.dataset.sig = html; }
    return;
  }
  detail.dataset.sig = '';
  const key = `${hostId}/${threadId}`;
  if (threadKey !== key) { threadKey = key; buildThread(detail); }
  renderThread();
}

function welcomeHTML() {
  if (!app.hosts.size) {
    // The desktop app alone (relevo-host desktop): nothing to show until it's paired with a host.
    return `<div class="center welcome"><div style="display:flex;flex-direction:column;align-items:center;gap:10px">
        ${icon('dot.radiowaves.left.and.right', { size: 40, cls: 'big-ic' })}<h1>${t('Connect to your hosts')}</h1>
        <p>${t('This window manages the agents on other computers: your Windows PC, a server, the Mac…\nPaste the pairing link of each one.')}</p></div>
      <div style="display:flex;gap:8px;width:min(560px,90%)"><input class="field-input grow mono" id="welcome-link" placeholder="relevocompanion://pair?…"><button class="btn primary" data-cmd="pairWelcome">${t('Connect')}</button></div>
      <div class="caption" style="max-width:560px;text-align:center">${t(sheets.PAIR_HELP)}</div></div>`;
  }
  const accounts = [...app.hosts.entries()].flatMap(([id, h]) => (h.data.snapshot?.accounts ?? []).filter((a) => !a.hidden).map((a) => [id, a]));
  const kinds = [...new Map(accounts.map(([, a]) => [a.kind.split(':')[0], a])).values()];
  return `<div class="center welcome"><div style="display:flex;flex-direction:column;align-items:center;gap:10px">
      <span class="badges-stack">${kinds.map((a) => badge(a, 40)).join('')}</span><h1>Relevo</h1>
      <p>${t('All your AI subscriptions in one place.\nSwitch agents when you reach a limit without losing the context.')}</p></div>
    <div style="display:flex;gap:12px"><button class="btn primary large" data-cmd="addProject">${icon('folder.badge.plus', { size: 14 })} ${t('Add project')}</button>
      <button class="btn large" data-cmd="settings">${icon('person.crop.circle.badge.checkmark', { size: 14 })} ${t('Subscriptions')}</button></div>
    ${accounts.length ? `<div class="accts">${accounts.map(([, a]) => `<div class="r">${badge(a, 18)}<span class="n">${esc(a.name)}</span>${statusLabel(a)}</div>`).join('')}</div>` : ''}</div>`;
}


// MARK: - Thread view (ThreadView)

function buildThread(detail) {
  detail.innerHTML = `
    <div class="toolbar" id="t-toolbar"></div>
    <div class="teambar" id="t-team"></div>
    <div class="asks hidden" id="t-asks"></div>
    <div class="transcript-wrap"><div class="transcript" id="t-scroll"><div class="rows" id="t-rows"></div></div>
      <button class="jump hidden" id="t-jump" title="${t("Go to the latest message")}">${icon('arrow.down', { size: 15 })}</button></div>
    <div class="dock" id="t-dock">
      <div id="t-banner"></div><div id="t-queue"></div>
      <div class="composer" id="t-composer">
        <div class="outbox hidden" id="t-outbox"></div>
        <div class="replying hidden" id="t-reply"></div>
        <div class="attachments" id="t-attachments"></div>
        <textarea id="draft" rows="1"></textarea>
        <div class="controls" id="t-controls"></div>
      </div>
    </div>`;
  T = {
    toolbar: $('#t-toolbar'), team: $('#t-team'), asks: $('#t-asks'), reply: $('#t-reply'), outbox: $('#t-outbox'), scroll: $('#t-scroll'), rows: $('#t-rows'), jump: $('#t-jump'), banner: $('#t-banner'), queue: $('#t-queue'),
    composer: $('#t-composer'), draft: $('#draft'), controls: $('#t-controls'), attachments: $('#t-attachments'), cache: new Map(), stick: true, sig: {},
  };
  const { hostId, threadId } = current();
  const key = `${hostId}/${threadId}`;
  T.draft.value = app.drafts.get(key) ?? '';
  autosize();
  let draftTimer = 0;
  T.draft.addEventListener('input', () => {
    app.drafts.set(key, T.draft.value);
    saveDrafts();
    autosize();
    renderControls();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => sendTo(hostId, Client.setDraft(threadId, T.draft.value)), 700);
  });
  T.draft.addEventListener('focus', () => T.composer.classList.add('focus'));
  T.draft.addEventListener('blur', () => T.composer.classList.remove('focus'));
  T.draft.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing) return;
    e.preventDefault();
    sendDraft(e.ctrlKey || e.metaKey);
  });
  T.draft.addEventListener('paste', (e) => {
    const files = attachable(e.clipboardData?.files);
    if (files.length) { e.preventDefault(); attach(files); }
  });
  T.composer.addEventListener('dragover', (e) => { if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) { e.preventDefault(); T.composer.classList.add('drop'); } });
  T.composer.addEventListener('dragleave', () => T.composer.classList.remove('drop'));
  T.composer.addEventListener('drop', (e) => {
    T.composer.classList.remove('drop');
    // Whatever it is: left alone, the window would go to the file itself. What can't be attached is said.
    if (e.dataTransfer.files.length) { e.preventDefault(); attach([...e.dataTransfer.files]); }
  });
  T.scroll.addEventListener('scroll', () => {
    T.stick = T.scroll.scrollHeight - T.scroll.scrollTop - T.scroll.clientHeight < 24;
    T.jump.classList.toggle('hidden', T.stick);
  });
  T.jump.onclick = () => { T.stick = true; T.scroll.scrollTo({ top: T.scroll.scrollHeight, behavior: 'smooth' }); };
  attachments.length = 0;
  renderAttachments();
}

let draftsTimer = 0;
function saveDrafts() {
  clearTimeout(draftsTimer);
  draftsTimer = setTimeout(() => save('drafts', [...app.drafts].filter(([, v]) => v.trim()).slice(-50)), 500);
}

function autosize() {
  T.draft.style.height = 'auto';
  T.draft.style.height = `${Math.min(220, Math.max(38, T.draft.scrollHeight))}px`;
}

function renderThread() {
  if (!T) { render(); return; }
  const { hostId, thread, summary } = current();
  if (!summary && !thread) { render(); return; }
  renderToolbar();
  renderTeamBar();
  renderAsks();
  renderTranscript();
  renderBanner();
  renderQueue();
  renderControls();
  T.draft.placeholder = thread?.runtime?.isRunning ? t('Write the next message: it will be sent when the turn ends…')
    : (thread?.items.length ?? 0) === 0 ? t('Ask for a change, ask a question or start a project…') : t('Reply or ask for something else…');
  if (T.stick) T.scroll.scrollTop = T.scroll.scrollHeight;
  updateTitle();
  void hostId;
}
hooks.renderThread = renderThread;
hooks.select = (hostId, threadId) => select(hostId, threadId);

// Toolbar items, in the Mac's order: tools · Trace · Usage · Git · Actions · Several agents · Handoff · Project.
function renderToolbar() {
  const { hostId, thread, summary } = current();
  const project = projectOf(hostId, summary?.projectId);
  const wt = thread?.worktree;
  const path = wt?.path ?? project?.path ?? '';
  const noItems = !thread?.items.length;
  const hasUser = thread?.items.some((i) => i.kind === 'user');
  const caret = icon('chevron.down', { size: 9, cls: 'caret' });
  const html = `<div class="titles"><div class="wtitle">${esc(thread?.title ?? summary?.title ?? t('Thread'))}</div><div class="wsub">${esc(abbreviate(path))}${app.hosts.size > 1 ? ` · ${esc(nameOf(host(hostId)))}` : ''}</div></div>`
    + `<button class="tb-btn" data-cmd="toggleTools" title="${app.showTools ? t("Group the agent's commands and tools into one line per batch (Ctrl+Alt+T)") : t("Show each of the agent's commands and tools separately (Ctrl+Alt+T)")}">${icon(app.showTools ? 'rectangle.compress.vertical' : 'rectangle.expand.vertical', { size: 17 })}</button>`
    + `<button class="tb-btn" data-cmd="traza" title="${t('State of the work: plan, where the agent left off, files touched and git (what another agent would receive)')}"${noItems ? ' disabled' : ''}>${icon('list.bullet.clipboard', { size: 17 })}</button>`
    + `<button class="tb-btn" data-cmd="threadUsage" title="${t('Tokens and cost of this thread')}"${noItems ? ' disabled' : ''}>${icon('chart.bar.xaxis', { size: 17 })}</button>`
    + (has(hostId, 'git') ? `<button class="tb-btn" data-cmd="gitMenu" title="${esc(wt ? t('Own worktree: {path}', { path: wt.path }) : t('Git: changes, commit, push and PR'))}">${icon(wt ? 'square.stack.3d.down.right' : 'arrow.triangle.branch', { size: 17 })}${caret}</button>` : '')
    + (has(hostId, 'quickActions') ? `<button class="tb-btn" data-cmd="actionsMenu" title="${t('Project actions: build, tests… (Ctrl+1…Ctrl+9)')}">${icon(running.size ? 'gearshape.arrow.triangle.2.circlepath' : 'play.rectangle', { size: 17 })}${caret}</button>` : '')
    + `<button class="tb-btn" data-cmd="compare" title="${t('The same task to several agents, each in its own worktree, so you can keep the best result')}">${icon('person.3.sequence', { size: 19 })}</button>`
    + `<button class="tb-btn" data-cmd="relayMenu" title="${t('Hand the conversation (with all its context) over to another subscription')}"${hasUser ? '' : ' disabled'}>${icon('arrow.triangle.swap', { size: 17 })}${caret}</button>`
    + (project ? `<button class="tb-btn" data-cmd="projectMenu" title="${t('Project actions')}">${icon('folder', { size: 17 })}${caret}</button>` : '');
  if (T.sig.toolbar !== html) { T.toolbar.innerHTML = html; T.sig.toolbar = html; }
}

function abbreviate(p) {
  return String(p ?? '').replace(/^\/Users\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~');
}

// MARK: - Transcript (TranscriptView + ItemViews)

function rowsOf(items) {
  // A reply with no text, no usage and no changes yet is hidden.
  items = items.filter((it) => !(it.kind === 'assistant' && !it.text?.trim() && !it.usage));
  if (app.showTools) return items.map((item) => ({ key: item.id, item }));
  const rows = [];
  let run = [];
  const flush = () => {
    if (!run.length) return;
    if (!run.some((i) => i.kind === 'tool')) rows.push(...run.map((item) => ({ key: item.id, item })));
    else {
      const key = `group:${run[0].id}`;
      rows.push({ key, group: run });
      if (app.expandedItems.has(key)) rows.push(...run.map((item) => ({ key: item.id, item })));
    }
    run = [];
  };
  for (const item of items) {
    if (item.kind === 'tool' || item.kind === 'reasoning') run.push(item);
    else { flush(); rows.push({ key: item.id, item }); }
  }
  flush();
  return rows;
}

// MARK: - Teams

// The labels are English: translated where they are shown, with t().
const ROLE = {
  orchestrator: { label: 'Orchestrator', short: 'Orch.', icon: 'crown.fill' },
  executor: { label: 'Executor', short: 'Exec.', icon: 'wrench.and.screwdriver' },
  researcher: { label: 'Researcher', short: 'Res.', icon: 'globe' },
  relevo: { label: 'Relevo', short: 'Relevo', icon: 'info.circle' },
  team: { label: 'Team', short: 'Team', icon: 'person.3.sequence' },
  auditor: { label: 'Auditor', short: 'Aud.', icon: 'eye' },
};
const teamOf = (hostId, teamId) => snap(hostId)?.hostTeams?.find((x) => x.id === teamId) ?? null;

/** The team a thread belongs to: its members (each a click away, with what it's doing), pause and dissolve. */
/** The team's memory: milestone progress (or the decisions count on hosts without milestones). */
function memoryButton(team) {
  const ms = team.milestones ?? [];
  const done = ms.filter((m) => m.done).length;
  const current = ms.find((m) => !m.done);
  const tip = `${t('Team memory: {milestones}', { milestones: ms.length ? (current ? t('milestones {done}/{total} · now: {now}', { done, total: ms.length, now: current.text }) : t('milestones {done}/{total} · all reached', { done, total: ms.length })) : t('no milestones') })}${team.decisions?.length ? ` · ${tn(team.decisions.length, '{n} decision', '{n} decisions')}` : ''}${team.findings?.length ? ` · ${tn(team.findings.length, '{n} report', '{n} reports')}` : ''}`;
  const bar = ms.length ? `<span class="m-mini"><i style="width:${Math.round((done / ms.length) * 100)}%"></i></span><span>${done}/${ms.length}</span>` : team.decisions?.length ? `<span>${team.decisions.length}</span>` : '';
  return `<button class="tb-btn team-dec" data-team-memory title="${esc(tip)}">${icon('checklist', { size: 13 })}${bar}</button>`;
}

function renderTeamBar() {
  const { hostId, summary } = current();
  const team = summary?.team && teamOf(hostId, summary.team.id);
  let html = '';
  if (team) {
    const threads = snap(hostId)?.threads ?? [];
    const chips = team.members.map((m) => {
      const th = threads.find((x) => x.id === m.threadId);
      const state = m.paused && !th?.isRunning && !th?.needsApproval ? `<span class="muted">${icon('pause.circle', { size: 11 })}</span>` : th?.needsApproval ? `<span class="orange">${icon('questionmark.bubble.fill', { size: 11 })}</span>`
        : th?.isRunning ? '<span class="spinner"></span>' : th?.isWaiting ? `<span class="muted">${icon('clock', { size: 11 })}</span>` : '';
      const ctx = th?.context?.used ? (th.context.window ? t('context {used} of {window}', { used: shortTokens(th.context.used), window: shortTokens(th.context.window) }) : t('context {used}', { used: shortTokens(th.context.used) })) : '';
      const tip = [
        `${m.name} · ${th?.needsApproval ? t('waiting for an answer') : th?.isRunning ? t('working') : th?.isWaiting ? t('waiting for a background job') : m.paused ? t('paused') : t('idle')}`,
        m.paused ? (th?.isRunning ? t('Paused: it finishes this turn, then the team gives it nothing until you resume it') : t('Paused: the team gives it nothing until you resume it')) : '',
        m.task?.text ? t('Task: {text} ({state})', { text: m.task.text, state: m.task.state }) : '',
        [ctx, th?.sessionTokens ? t('session {tokens} tokens', { tokens: shortTokens(th.sessionTokens) }) : ''].filter(Boolean).join(' · '),
        m.stash ? tn(m.stash, '{n} note from the orchestrator for its next task', '{n} notes from the orchestrator for its next task') : '',
        m.today?.tokens ? t('Today: {spend}', { spend: sheets.spendText(m.today) }) : '',
        m.home ? t('Now on a fallback model: it goes back to {account} · {model} as soon as its quota is back', { account: accountOf(hostId, m.home.accountId)?.name ?? '?', model: modelName(accountOf(hostId, m.home.accountId), m.home.model) }) : '',
      ].filter(Boolean).join('\n');
      const prov = accountOf(hostId, m.accountId);
      return `<button class="team-chip r-${m.role}${m.threadId === summary.id ? ' on' : ''}${m.paused ? ' paused' : ''}" data-team-go="${esc(m.threadId)}" title="${esc(tip)}">${icon(ROLE[m.role]?.icon ?? 'person.2', { size: 11 })}<span>${esc(m.name)}</span>${prov ? badge(prov, 12) : ''}${state}</button>`;
    }).join('');
    const total = team.members.reduce((acc, m) => ({ tokens: acc.tokens + (m.today?.tokens ?? 0), cost: acc.cost + (m.today?.cost ?? 0), estimated: acc.estimated || !!m.today?.estimated }), { tokens: 0, cost: 0, estimated: false });
    const spent = total.cost ? t('{amount} today', { amount: `${total.estimated ? '≈ ' : ''}${usd(total.cost)}` }) : total.tokens ? t('{amount} today', { amount: shortTokens(total.tokens) }) : '';
    const why = { limit: t('Paused after many automatic messages'), budget: t('Paused because of the budget'), user: '' }[team.pausedBy] ?? '';
    const status = (team.status === 'paused' ? `<span class="team-status orange" title="${esc(why || tc('team', 'Paused'))}">${tc('team', 'Paused')}</span>` : '')
      + (team.held && has(hostId, 'teamHeld') ? `<button class="btn small held-btn" data-team-held title="${t('Messages between agents held during the pause: review them one by one')}">${icon('pause.circle', { size: 11 })} ${t('Held · {n}', { n: team.held })}</button>`
        : team.held ? `<span class="team-status orange">${tn(team.held, '{n} message waiting', '{n} messages waiting')}</span>` : '')
      + (team.status === 'done' ? `<span class="team-status green">${icon('checkmark.circle.fill', { size: 11 })} ${t('Goal reached')}</span>` : '')
      + (team.asks?.length && summary.team.role !== 'orchestrator' ? `<button class="btn small ask-btn" data-team-go="${esc(team.members.find((m) => m.role === 'orchestrator')?.threadId ?? '')}" title="${esc(team.asks.map((a) => `P${a.id}: ${previewLine(a.text)}`).join('\n'))}">${icon('pin.fill', { size: 10 })} ${t('Asks you · {n}', { n: team.asks.length })}</button>` : '');
    html = `<span class="team-label" title="${esc(team.goal)}">${icon('person.3.sequence', { size: 13 })}${t('Team')}</span>${chips}<span class="grow"></span>${status}`
      + (team.status === 'paused' ? `<button class="btn small" data-team-act="resume">${icon('play.rectangle', { size: 11 })} ${t('Resume')}</button>`
        : team.status === 'active' ? `<button class="btn small" data-team-act="pause" title="${t('Messages between agents wait; you can keep writing')}">${icon('pause.circle', { size: 11 })} ${t('Pause')}</button>` : '')
      + (spent ? `<span class="team-spend" title="${t("The team's spending today (per agent, on each agent's chip)")}">${esc(spent)}</span>` : '')
      + (has(hostId, 'teamDecisions') ? memoryButton(team) : '')
      + `<button class="tb-btn" data-team-edit title="${t('Edit the team: models, instructions, members')}">${icon('pencil', { size: 12 })}</button>`
      + `<button class="tb-btn" data-team-menu title="${t('More')}">${icon('chevron.down', { size: 10 })}</button>`;
  }
  if (T.sig.team !== html) { T.team.innerHTML = html; T.team.classList.toggle('hidden', !html); T.sig.team = html; }
}

// MARK: - What the orchestrator asks of you (P1, P2…), pinned on top of its chat

/** The answer being written to one request, per thread («host/thread» → its number). */
const replyingTo = new Map();

function renderAsks() {
  const { hostId, threadId, summary } = current();
  const team = summary?.team && teamOf(hostId, summary.team.id);
  const asks = summary?.team?.role === 'orchestrator' && has(hostId, 'teamAsks') ? team?.asks ?? [] : [];
  const key = `${hostId}/${threadId}`;
  if (replyingTo.has(key) && !asks.some((a) => a.id === replyingTo.get(key))) replyingTo.delete(key);
  // Folded to one line, until the orchestrator asks something newer than what you folded.
  const newest = asks.reduce((n, a) => Math.max(n, a.id), 0);
  if (team && app.foldedAsks.has(key) && !(asks.length && app.foldedAsks.get(key) >= newest)) { app.foldedAsks.delete(key); save('foldedAsks', [...app.foldedAsks]); }
  const folded = app.foldedAsks.has(key);
  const title = asks.length > 1 ? t('Asks you · {n}', { n: asks.length }) : t('Asks you');
  const last = asks.find((a) => a.id === newest);
  const head = `<button class="asks-head" data-asks-fold="${esc(key)}" data-newest="${newest}" title="${folded ? t('Show the requests') : t('Fold the requests to one line')}">${icon('pin.fill', { size: 11 })}<span>${title}</span>`
    + (folded ? `<span class="asks-pv">${esc(last ? `P${last.id} · ${previewLine(last.text)}` : '')}</span>` : `<span class="caption grow">${t('They stay here until you answer them, mark them as done or discard them')}</span>`)
    + `${icon(folded ? 'chevron.right' : 'chevron.down', { size: 10, cls: 'asks-chev' })}</button>`;
  const html = !asks.length ? '' : folded ? head : head
    + asks.map((a) => `<div class="ask${replyingTo.get(key) === a.id ? ' on' : ''}"><span class="ask-n" title="${esc(fullDate(a.at))}">P${a.id}<span>${esc(clock(a.at))}</span></span>`
      + `<div class="ask-tx md selectable">${markdown(a.text)}</div>`
      + `<div class="ask-acts"><button class="btn small" data-ask-reply="${a.id}" title="${t('Write the answer below: the orchestrator gets it along with what it asked for, and the request is closed')}">${icon('arrow.uturn.backward', { size: 11 })} ${t('Reply')}</button>`
      + `<button class="btn small" data-ask-done="${a.id}" title="${t('Mark it as done without writing anything (the orchestrator is told)')}">${icon('checkmark', { size: 11 })} ${t('Done')}</button>`
      + `<button class="icon-plain tert" data-ask-drop="${a.id}" title="${t('Discard it: you are not going to do it (the orchestrator is told)')}">${icon('xmark.circle.fill', { size: 13 })}</button></div></div>`).join('');
  if (T.sig.asks !== html) { T.asks.innerHTML = html; T.asks.classList.toggle('hidden', !html); T.asks.classList.toggle('folded', folded); T.sig.asks = html; }
  const id = replyingTo.get(key);
  const ask = id && asks.find((a) => a.id === id);
  const chip = ask ? `${icon('arrow.uturn.backward', { size: 11 })}<span>${t('Replying to <b>P{id}</b> · {text}', { id: ask.id, text: esc(previewLine(ask.text)) })}</span><button class="icon-plain" data-ask-unreply title="${t('Write without replying to a request')}">${icon('xmark', { size: 10 })}</button>` : '';
  if (T.sig.reply !== chip) { T.reply.innerHTML = chip; T.reply.classList.toggle('hidden', !chip); T.sig.reply = chip; }
  renderOutbox();
}

/** Your messages that haven't reached the host: waiting for the connection, or sent and not confirmed yet. */
function renderOutbox() {
  const { hostId, threadId } = current();
  const list = hostId ? outgoingFor(hostId, threadId) : [];
  const html = list.map((m) => `<div class="outbox-row">${icon('clock', { size: 11 })}<span class="outbox-state">${m.sentAt == null ? t('No connection: it will be sent when it is back') : t('Sending…')}</span>`
    + `<span class="outbox-tx">${esc(previewLine(m.text))}</span>${m.sentAt == null ? `<button class="icon-plain tert" data-outbox-edit="${esc(m.id)}" title="${t('Edit it before it is sent')}">${icon('pencil', { size: 12 })}</button>` : ''}<button class="icon-plain tert" data-outbox-drop="${esc(m.id)}" title="${t("Don't send it")}">${icon('xmark.circle.fill', { size: 13 })}</button></div>`).join('');
  if (T.sig.outbox !== html) { T.outbox.innerHTML = html; T.outbox.classList.toggle('hidden', !html); T.sig.outbox = html; }
}

function teamMenu(anchor) {
  const { hostId, summary } = current();
  const team = summary?.team && teamOf(hostId, summary.team.id);
  if (!team) return;
  showMenu(anchor, [
    { info: team.goal.length > 80 ? `${team.goal.slice(0, 78)}…` : team.goal },
    '-',
    { label: t('Edit team…'), action: () => sheets.openTeamEditor(hostId, team.id) },
    { label: t('Go to the orchestrator'), action: () => { const m = team.members.find((x) => x.role === 'orchestrator'); if (m) select(hostId, m.threadId); } },
    ...(has(hostId, 'teamMemberPause') ? [{ label: t('Paused agents'), submenu: pauseItems(hostId, team) }] : []),
    { label: t('Dissolve the team…'), danger: true, action: async () => {
      const ok = await alertSheet({ title: t('Dissolve the team?'), message: t('The threads are kept as normal threads; the agents stop sending each other messages.'), buttons: [{ label: t('Dissolve'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] });
      if (!ok) return;
      const r = await request(hostId, { teamAction: { teamId: team.id, action: 'dissolve' } });
      if (!r.ok) toast(r.error);
    } },
  ]);
}

/**
 * Who works and who rests, to save quota: a paused agent stays in the team but the orchestrator can't give it
 * anything (what it is doing now, it finishes). Ticked: paused.
 */
function pauseItems(hostId, team) {
  const set = (m, paused) => request(hostId, { updateTeam: { teamId: team.id, changes: { members: [{ threadId: m.threadId, paused }] } } }).then((r) => {
    if (!r.ok) toast(r.error);
    else toast(paused ? t('{name} is paused: the orchestrator works with the others', { name: m.name }) : t('{name} is available to the team again', { name: m.name }));
  });
  return [
    { info: t('A paused agent gets nothing from the team and spends no quota; what it is doing now, it finishes. You can still write to it.') },
    ...team.members.filter((m) => m.role !== 'orchestrator').map((m) => ({ label: m.name, checked: !!m.paused, action: () => set(m, !m.paused) })),
  ];
}

function renderTranscript() {
  const { hostId, threadId, thread } = current();
  if (!thread) { T.rows.innerHTML = '<div class="center" style="padding:40px"><span class="spinner big"></span></div>'; T.sig.rows = 'loading'; T.cache = new Map(); return; }
  if (!thread.items.length) {
    const project = projectOf(hostId, summaryOf(hostId, threadId)?.projectId);
    const kinds = [...new Map((snap(hostId)?.accounts ?? []).filter((a) => !a.hidden).map((a) => [a.kind.split(':')[0], a])).values()];
    const html = `<div class="hero" style="min-height:${T.scroll.clientHeight - 40}px"><span class="badges-stack">${kinds.map((a) => badge(a, 30)).join('')}</span>`
      + `<h1>${t('What shall we do in {project}?', { project: esc(project?.name ?? t('this project')) })}</h1>${project ? `<div class="path">${esc(abbreviate(thread.worktree?.path ?? project.path))}</div>` : ''}`
      + `<div class="hint">${t('Choose a subscription and a model below. If you reach a limit, switch agents and Relevo hands over all the context.')}</div></div>`;
    if (T.sig.rows !== html) { T.rows.innerHTML = html; T.sig.rows = html; T.cache = new Map(); }
    return;
  }
  if (T.sig.rows) { T.rows.innerHTML = ''; T.sig.rows = null; }
  const key = `${hostId}/${thread.id}`;
  const older = app.older.get(key) ?? [];
  const items = older.length ? [...older, ...thread.items] : thread.items;
  const hidden = Math.max(0, thread.totalItems - thread.items.length - older.length);
  // Author header: first assistant item after each user message or notice; turn footers on the turn's last item.
  const headers = new Set();
  let need = true;
  for (const it of items) {
    if (it.kind === 'user' || it.kind === 'notice') need = true;
    else if (it.kind === 'assistant' && need) { headers.add(it.id); need = false; }
  }
  const footers = turnFooters(items);
  const rows = rowsOf(items);
  const groupFooters = new Map();
  for (const row of rows) if (row.group && !app.expandedItems.has(row.key)) {
    const f = [...row.group].reverse().find((i) => footers.has(i.id));
    if (f) groupFooters.set(row.key, footers.get(f.id));
  }
  const next = new Map();
  const container = T.rows;
  let prev = null;
  const head = hidden ? { key: '__older', html: `<div class="older">${tn(hidden, '{n} earlier item', '{n} earlier items')}${has(hostId, 'history') ? ` · <button class="btn link small" data-cmd="loadOlder">${t('Load more')}</button>` : ''}</div>` } : null;
  const all = head ? [head, ...rows] : rows;
  for (const row of all) {
    const footer = row.item ? footers.get(row.item.id) : row.group ? groupFooters.get(row.key) : null;
    const version = row.html ?? JSON.stringify([row.item ?? row.group, app.expandedItems.has(row.key), headers.has(row.key), footer, app.showTurnUsage, subOpen(row.key)]);
    let entry = T.cache.get(row.key);
    if (!entry || entry.version !== version) {
      const el = document.createElement('div');
      el.className = 'row';
      el.innerHTML = row.html ?? ((row.group ? groupHTML(row) : itemHTML(hostId, row.item, headers.has(row.key))) + (footer ? footerHTML(footer) : ''));
      if (entry) entry.el.replaceWith(el);
      entry = { el, version };
    }
    next.set(row.key, entry);
    const want = prev ? prev.nextSibling : container.firstChild;
    if (want !== entry.el) container.insertBefore(entry.el, want);
    prev = entry.el;
  }
  for (const [k, e] of T.cache) if (!next.has(k)) e.el.remove();
  T.cache = next;
  // Working / waiting indicator after the rows.
  const rt = thread.runtime;
  let tail = container.querySelector(':scope > .tail');
  const line = rt?.statusLine ?? t('Working…');
  const longLine = line.length > 60 || line.includes('\n');
  const lineOpen = app.expandedItems.has(`${key}#working`);
  const tailHTML = rt?.isRunning ? (longLine
    ? `<button class="working long${lineOpen ? ' open' : ''}" data-toggle-item="${esc(`${key}#working`)}" title="${lineOpen ? t('Collapse') : t('Show the whole command')}"><span class="dots"><i></i><i></i><i></i></span><span class="wl">${esc(line)}</span>${icon(lineOpen ? 'chevron.down' : 'chevron.right', { size: 9, cls: 'chev' })}</button>`
    : `<div class="working"><span class="dots"><i></i><i></i><i></i></span>${esc(line)}</div>`)
    : rt?.backgroundTasks?.length ? `<div class="waiting">${icon('clock', { size: 13 })}<div><div class="w-title">${tn(rt.backgroundTasks.length, 'Waiting for a background task', 'Waiting for {n} background tasks')}</div>${rt.backgroundTasks.map((b) => `<div class="w-line">${esc(b.description)}</div>`).join('')}<div class="w-line tert">${t("The agent isn't working: it will resume on its own when that finishes.")}</div></div></div>` : '';
  if (tailHTML) {
    if (!tail) { tail = document.createElement('div'); tail.className = 'tail'; }
    if (tail.innerHTML !== tailHTML) tail.innerHTML = tailHTML;
    container.appendChild(tail);
  } else tail?.remove();
  hydrateImages(hostId, thread.id);
}

/** Which of a row's orders are unfolded (keys «itemId#orderN»). */
const subOpen = (key) => [...app.expandedItems].filter((k) => k.startsWith(`${key}#`)).join();

/** Usage and changes of each turn, keyed by the turn's last item (the Mac's TurnFooter). */
function turnFooters(items) {
  const out = new Map();
  let user = null, last = null, usage = null, first = null;
  const close = () => {
    if (last && (usage || user?.turnChanges)) out.set(last.id, { usage, changes: user?.turnChanges ?? null, userId: user?.id, at: last.date, from: first?.date });
  };
  for (const it of items) {
    if (it.kind === 'user') { close(); user = it; last = null; usage = null; first = null; continue; }
    if (it.kind === 'notice') continue;
    last = it;
    first ??= it;
    if (it.usage) usage = it.usage;
  }
  close();
  return out;
}

function footerHTML(f) {
  const parts = [];
  if (f.usage && app.showTurnUsage) {
    const u = f.usage;
    const bits = [];
    if (u.switchLabel && (u.overhead ?? 0) >= 1000) bits.push(`<span class="sw">${icon('arrow.triangle.swap', { size: 10 })}${esc(u.switchLabel)}: +${shortTokens(u.overhead)}${u.overheadCost ? ` · ${usd(u.overheadCost)}` : ''}</span>`);
    if (u.tokens) {
      bits.push(`<span>${shortTokens(u.tokens)} tokens</span>`);
      if (u.cacheShare) bits.push(`<span>${t('{percent} cached', { percent: pct(u.cacheShare * 100) })}</span>`);
      if (u.cost) bits.push(`<span>${u.costEstimated ? '≈ ' : ''}${usd(u.cost)}</span>`);
    } else if (u.context) bits.push(`<span>${t('context {used}', { used: shortTokens(u.context) })}</span>`);
    parts.push(`<button data-turn-usage='${esc(JSON.stringify(u))}' title="${t("This turn's usage")}">${bits.join('')}</button>`);
  }
  // When the turn ended, if it isn't the minute shown on its first message.
  if (f.at && clock(f.at) !== clock(f.from)) parts.push(`<span class="ended" title="${esc(fullDate(f.at))}">${t('ended {time}', { time: esc(clock(f.at)) })}</span>`);
  if (f.changes) parts.push(`<button class="changes" data-turn-changes="${esc(f.userId)}" title="${t('See what changed this turn, comment on it or undo it')}">${icon('doc.badge.ellipsis', { size: 11 })}${tn(f.changes.files, '{n} file', '{n} files')} · +${f.changes.added} −${f.changes.removed}</button>`);
  return parts.length ? `<div class="turn-footer">${parts.join('')}</div>` : '';
}

function groupHTML(row) {
  const tools = row.group.filter((i) => i.kind === 'tool');
  const names = [];
  for (const tool of tools) { const n = tool.toolName ?? t('Tool'); if (!names.includes(n)) names.push(n); }
  const failed = tools.filter((t) => t.toolState === 'failed').length;
  const runningNow = tools.some((t) => t.toolState === 'running');
  const open = app.expandedItems.has(row.key);
  const summary = `${tn(tools.length, '{n} action', '{n} actions')} · ${names.slice(0, 4).join(', ')}${names.length > 4 ? '…' : ''}`;
  const last = [...row.group].reverse().find((i) => i.date)?.date;
  return `<button class="tool-group" data-toggle-item="${esc(row.key)}" title="${open ? t('Hide these actions') : t('Show these actions')}">${runningNow ? '<span class="spinner"></span>' : icon('wrench.and.screwdriver', { size: 11 })}${esc(summary)}${failed ? `<span class="fails">${icon('xmark.circle.fill', { size: 10 })}${failed}</span>` : ''}${last ? `<span class="when-at" title="${esc(t('Last: {date}', { date: fullDate(last) }))}">${esc(clock(last))}</span>` : ''}${icon(open ? 'chevron.down' : 'chevron.right', { size: 9 })}</button>`;
}

function itemHTML(hostId, it, header) {
  const open = app.expandedItems.has(it.id);
  switch (it.kind) {
    case 'user':
      if (it.from) return agentRowHTML(hostId, it, it.from, false);
      return `<div class="user-row"><div class="bubble" title="${esc(fullDate(it.date))}">${esc(it.text)}</div></div>${it.date ? `<div class="user-when">${timeHTML(it.date)}</div>` : ''}${imagesHTML(hostId, it.text, it.id).replace('class="thumbs"', 'class="thumbs" style="justify-content:flex-end"')}`;
    case 'assistant': {
      const to = it.to ?? reportGuess(hostId, it);
      if (to) return agentRowHTML(hostId, it, to, true);
      const acct = accountOf(hostId, it.accountId);
      const author = header && acct ? `<div class="author">${badge(acct, 14)}<b>${esc(acct.name)}</b><span class="m">${esc(modelName(acct, it.model))}</span>${timeHTML(it.date)}</div>` : '';
      // Every message carries its time (the first of a turn in its header): you can tell an agent that's stuck.
      const when = !author && it.date ? `<div class="msg-when">${timeHTML(it.date)}</div>` : '';
      return `${author}${replyHTML(it.text, it.id, teamRoles(hostId), it.refs, teamNow(hostId))}${imagesHTML(hostId, it.text, it.id)}${when}`;
    }
    case 'reasoning':
      return `<div><button class="toggle-row" data-toggle-item="${esc(it.id)}">${icon('brain', { size: 11 })}${t('Reasoning')}${icon(open ? 'chevron.down' : 'chevron.right', { size: 9 })}</button>${open ? `<div class="reasoning-body">${esc(it.text)}</div>` : ''}</div>`;
    case 'tool': {
      const detail = it.output && it.output.trim();
      const state = it.toolState === 'running' ? '<span class="spinner"></span>' : it.toolState === 'failed' ? `<span class="st-failed">${icon('xmark.circle.fill', { size: 13 })}</span>` : `<span class="st-done">${icon('checkmark', { size: 11 })}</span>`;
      const title = it.title ?? it.toolName ?? t('Tool');
      return `<div class="tool"><button class="tool-head" data-toggle-item="${esc(it.id)}"${detail ? '' : ' disabled'}>${icon(toolSymbol(it.toolName ?? it.title ?? ''), { size: 14, cls: 'sym' })}<span class="t" title="${esc(title)}">${esc(title)}</span>${state}${detail ? `<span class="chev">${icon(open ? 'chevron.down' : 'chevron.right', { size: 9 })}</span>` : ''}</button>`
        + (open && detail ? `<div class="tool-body">${it.text && it.text !== title ? `<div class="in">${esc(it.text)}</div>` : ''}<div>${esc(it.output)}</div></div>` : '') + '</div>';
    }
    case 'notice': {
      const acct = /^Relevo/.test(it.text) ? accountOf(hostId, it.accountId) : null;
      return `<div class="notice"><span class="c">${acct ? badge(acct, 13) : ''}<span>${inline(it.text)}</span>${it.redoTree ? `<button class="btn small" data-redo-tree="${esc(it.redoTree)}">${t('Undo')}</button>` : ''}</span></div>`;
    }
    case 'error': return `<div class="error-row">${icon('exclamationmark.triangle.fill', { size: 14 })}<span class="selectable">${esc(it.text)}</span></div>`;
    case 'approval': return it.questions?.length ? questionHTML(it) : approvalHTML(it);
    default: return `<div class="notice"><span class="c">${esc(it.text)}</span></div>`;
  }
}

// MARK: - Orders between agents, folded

// Messages to other agents, coloured by who gets them; team memory (milestones, decisions…) in grey.
// The labels are English: translated where they are shown, with t().
const ORDER = {
  tarea: ['Task', 'arrow.triangle.pull'], urgente: ['Urgent', 'exclamationmark.circle.fill'],
  investigar: ['Research', 'globe'], respuesta: ['Answer', 'arrow.uturn.backward'],
  pregunta: ['Question', 'questionmark.bubble.fill'], integrar: ['Integrate', 'arrow.triangle.merge'],
  fin: ['End', 'checkmark.circle', true], decision: ['Decision', 'checkmark.seal', true],
  descartar: ['Discard', 'xmark.circle', true], hito: ['Milestone', 'checklist', true], hecho: ['Done', 'checkmark.circle.fill', true],
  aprobar: ['Allow', 'checkmark.shield'], denegar: ['Deny', 'xmark.octagon'], consultar: ['Ask the user', 'hand.raised'],
  pedir: ['Asks you', 'hand.raised.fill'],
  cerrar: ['Close', 'checkmark.circle', true], registro: ['Log', 'doc.text', true], buscar: ['Search', 'magnifyingglass', true],
  fijar: ['Pin', 'pin.fill', true], soltar: ['Unpin', 'pin', true],
  pausar: ['Pause', 'pause.circle', true], reanudar: ['Resume', 'play.circle', true], auditor: ['To the auditor', 'eye'],
  objetivo: ['Team goal', 'largecircle.fill.circle', true],
  ejecutar: ['Run commands', 'terminal', true], comprobar: ['Check when done', 'checkmark.square.fill', true],
};
/** The task, milestone or decision an order is about, for its folded row: «Close T81», «Sub-milestone of #7». */
function orderLabel(x) {
  const [label] = ORDER[x.type] ?? [x.type];
  if (x.type === 'cerrar') return `${/descart/i.test(x.estado ?? '') ? t('Discard') : t('Close')}${x.tarea ? ` T${x.tarea.replace(/^T/i, '')}` : ''}`;
  if (x.type === 'integrar' && x.tarea) return `${t('Integrate')} T${x.tarea.replace(/^T/i, '')}`;
  if ((x.type === 'pausar' || x.type === 'reanudar') && x.tarea) return `${t(label)} T${x.tarea.replace(/^T/i, '')}`;
  if (x.type === 'hito' && x.tarea) return t('T{task} moves to another milestone', { task: x.tarea.replace(/^T/i, '') });
  if (x.type === 'hito' && x.quitar) return t('Removes {list}', { list: String(x.quitar).match(/\d+/g)?.map((n) => `#${n}`).join(', ') ?? '' });
  if (x.type === 'hito' && x.editar) return t('Changes milestone #{id}', { id: String(x.editar).match(/\d+/)?.[0] ?? '' });
  if (x.type === 'hito' && x.padre) return t('Sub-milestone of #{parent}', { parent: x.padre });
  if (x.type === 'hecho' && x.quitar) return t('Milestone pending again');
  if (x.type === 'pedir' && x.quitar) return t('No longer asks you');
  return `${t(label)}${x.to ? ` → ${x.to}` : ''}${x.type === 'tarea' && x.hito ? ` · #${x.hito}` : ''}`;
}
/** The role of whoever an order goes to: from the team when the name is known, else from the name or the kind. */
function recipientRole(o, roles) {
  const to = o.to?.toLowerCase() ?? '';
  if (o.type === 'auditor' || /^auditor/.test(to)) return 'auditor';
  return roles?.get(to) ?? (/investig|research/.test(to) || o.type === 'investigar' ? 'researcher' : /orquest|orchestr/.test(to) || !to ? 'orchestrator' : 'executor');
}
const teamNow = (hostId) => { const id = current().summary?.team?.id; return id ? teamOf(hostId, id) : null; };
const teamRoles = (hostId) => {
  const id = current().summary?.team?.id;
  const team = id && teamOf(hostId, id);
  return team ? new Map(team.members.map((m) => [m.name.toLowerCase(), m.role])) : null;
};
const ORDER_TAG = /<relevo:(tarea|urgente|investigar|respuesta|pregunta|integrar|fin|decisi[oó]n|descartar|hito|hecho|aprobar|denegar|consultar|pedir|cerrar|registro|buscar|fijar|soltar|pausar|reanudar|auditor|objetivo|ejecutar|comprobar)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/relevo:\1\s*>)/gi;
const ORDER_TO = /\b(?:para|de)\s*=\s*(?:["“']([^"”']+)["”']|([^\s"”'>/]+))/i;

/** Code blocks and one-line code spans, where a tag is only named (`<relevo:pedir>`), not given. */
const ORDER_CODE = /```[\s\S]*?(?:```|$)|``[^\n]*?``|`[^`\n]+`/g;

/**
 * The reply cut into prose and orders, in order; tags inside code blocks and code spans stay text (as the host
 * reads them). Their «<» is hidden while reading, at the same length so positions hold: read as an order, a named
 * tag would swallow the text up to the real tag's end.
 */
function orderSegments(text) {
  if (!text?.includes('<relevo:')) return null;
  const scan = text.replace(ORDER_CODE, (s) => s.replace(/<(?=\/?relevo:)/gi, '\u0000'));
  const out = [];
  let cursor = 0;
  const prose = (to) => { const t = text.slice(cursor, to).trim(); if (t) out.push({ text: t }); };
  for (const m of scan.matchAll(ORDER_TAG)) {
    prose(m.index);
    const to = ORDER_TO.exec(m[2] ?? '');
    const attr = (name) => { const a = new RegExp(`\\b${name}\\s*=\\s*(?:["“']([^"”']+)["”']|([^\\s"”'>/]+))`, 'i').exec(m[2] ?? ''); return (a?.[1] ?? a?.[2])?.trim(); };
    out.push({ type: m[1].toLowerCase().replace('ó', 'o'), to: (to?.[1] ?? to?.[2])?.trim(), body: (m[3] ?? '').replaceAll('\u0000', '<').trim(), tarea: attr('tarea'), estado: attr('estado'), padre: attr('padre'), hito: attr('hito'), quitar: attr('quitar'), editar: attr('editar') });
    cursor = m.index + m[0].length;
  }
  if (!out.some((x) => x.type)) return null;
  prose(text.length);
  return out;
}

/** First meaningful line without markdown marks, for a folded row. */
function previewLine(text) {
  const line = String(text).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('```') && !/^[-|: ]+$/.test(l)) ?? '';
  return line.replaceAll('**', '').replace(/^(#+|[-*+>]|\d+[.)])\s+/, '').replaceAll('`', '');
}

/** A long message from another agent, folded: its orders as «Task → X», the rest as plain text. */
function folded(text) {
  const segs = orderSegments(text);
  const plain = segs ? segs.map((x) => x.type ? `${orderLabel(x)}: ${previewLine(x.body)}` : x.text).join('\n') : text;
  return plain.replace(/<\/?relevo:[^>]*>/g, '').replace(/[*`#>]/g, '').replace(/\n{2,}/g, '\n').trim();
}

/** An agent's reply with each order folded to one line (tap to read the whole order). */
/** As the host's ORDER_FLOOD: more orders of one kind in a message is a loop. */
const ORDER_FLOOD = 20;
function replyHTML(text, id, roles, refs = null, team = null) {
  const segs = orderSegments(text);
  if (!segs) return `<div class="md">${markdown(text)}</div>`;
  // An order repeated over and over (a model stuck in a loop): one line saying so, not hundreds of cards.
  const count = new Map();
  for (const x of segs) if (x.type) count.set(x.type, (count.get(x.type) ?? 0) + 1);
  const flooded = new Set([...count].filter(([, n]) => n > ORDER_FLOOD).map(([type]) => type));
  const shown = new Set();
  return `<div class="reply">${segs.map((x, i) => {
    if (!x.type) return flooded.size && !x.text.trim() ? '' : `<div class="md">${markdown(x.text)}</div>`;
    if (flooded.has(x.type)) {
      if (shown.has(x.type)) return '';
      shown.add(x.type);
      const [label] = ORDER[x.type] ?? [x.type];
      return `<div class="order memo loop"><div class="order-head">${icon('exclamationmark.triangle', { size: 12, cls: 'sym' })}<b>${esc(t(label))}</b><span class="pv">${t("repeated {n} times in a loop · Relevo didn't carry it out", { n: count.get(x.type) })}</span></div></div>`;
    }
    const key = `${id}#order${i}`;
    // What it asks you is for you to read: always open, in its own colour. One it withdraws (quitar="7") asks you
    // nothing: grey and folded, like its other notes.
    const withdrawn = x.type === 'pedir' && !!x.quitar;
    const ask = x.type === 'pedir' && !withdrawn;
    const open = ask || app.expandedItems.has(key);
    const [, sym0, memo0] = ORDER[x.type] ?? [x.type, 'text.bubble'];
    const memo = memo0 || withdrawn;
    const sym = x.type === 'cerrar' && /descart/i.test(x.estado ?? '') ? 'xmark.circle' : withdrawn ? 'hand.raised' : sym0;
    const label = orderLabel(x);
    const cls = memo ? 'memo' : ask ? 'msg ask' : x.type === 'urgente' ? 'msg urgent' : `msg r-${recipientRole(x, roles)}`;
    // An order that only names what it's about by number («fijar 795»): what that is goes right under it, always
    // in sight; its body, just the number, adds nothing to unfold.
    const about = orderRefLines(x, refs, team);
    const bare = about.length > 0 && /^[\s#,yTt\d]*$/.test(x.body);
    const body = bare ? '' : x.body;
    const head = `<button class="order-head" data-toggle-item="${esc(key)}"${body && !ask ? '' : ' disabled'}>${icon(sym, { size: 12, cls: 'sym' })}<b>${esc(label)}</b>`
      + `${!open && body ? `<span class="pv">${esc(previewLine(body))}</span>` : bare ? `<span class="pv">${esc(about.map((a) => a.tag).join(', '))}</span>` : '<span class="grow"></span>'}${body && !ask ? icon(open ? 'chevron.down' : 'chevron.right', { size: 9, cls: 'chev' }) : ''}</button>`;
    const ref = about.length ? `<div class="order-ref">${about.map((a) => `<div><b>${esc(a.tag)}</b><span class="selectable">${esc(a.text)}</span></div>`).join('')}</div>` : '';
    return `<div class="order ${cls}">${head}${ref}${open && body ? `<div class="md order-body">${markdown(body)}</div>` : ''}</div>`;
  }).join('')}</div>`;
}

/**
 * A message between agents: one that arrived from another (who), or one this agent sent to the orchestrator
 * (outgoing: its report or question, «To Orchestrator»). Long ones fold to two lines.
 */
function agentRowHTML(hostId, it, who, outgoing) {
  const open = app.expandedItems.has(it.id);
  const role = ROLE[who.role] ?? ROLE.team;
  const long = it.text.length > 220 || it.text.split('\n').length > 3;
  const chev = long ? `<button class="from-chev" data-toggle-item="${esc(it.id)}" title="${open ? t('Collapse') : t('Expand')}">${icon(open ? 'chevron.down' : 'chevron.right', { size: 9 })}</button>` : '';
  const body = long && !open ? `<button class="from-fold" data-toggle-item="${esc(it.id)}" title="${t('Expand')}"><span>${esc(folded(it.text))}</span></button>` : replyHTML(it.text, it.id, teamRoles(hostId), it.refs, teamNow(hostId));
  // Open, a long one folds again from its whole header or from the end, where reading it leaves you.
  const unfold = long && open ? `<button class="from-unfold" data-toggle-item="${esc(it.id)}" data-back-to-head>${icon('chevron.up', { size: 9 })}${t('Collapse')}</button>` : '';
  const head = long ? `class="from-head toggles" data-toggle-item="${esc(it.id)}" title="${open ? t('Collapse') : t('Expand')}"` : 'class="from-head"';
  const name = outgoing ? `<span class="to-label">${t('To')}</span><b>${esc(who.name)}</b>` : `<b>${esc(who.name)}</b>`;
  return `<div class="from-row${outgoing ? ' to-row' : ''} r-${esc(who.role)}"><div ${head}>${icon(outgoing ? 'arrow.up.right.square' : role.icon, { size: 11 })}${name}${who.label ? `<span>· ${esc(messageLabel(who.label))}</span>` : ''}${timeHTML(it.date)}${who.threadId ? `<button class="btn link small" data-team-go="${esc(who.threadId)}">${t('View thread')}</button>` : ''}${chev}</div>${body}${unfold}</div>`;
}

/** Messages from before Relevo marked reports: an executor's «ESTADO: …» or a researcher's «Conclusión: …». */
function reportGuess(hostId, it) {
  const ref = summaryOf(hostId, current().threadId)?.team;
  if (!ref || ref.role === 'orchestrator') return null;
  const report = ref.role === 'researcher' ? /^\s*[*_#>\- ]*conclusi[oó]n\b/i : /^\s*\**ESTADO:?\**\s*(hecho|esperando|bloqueado)/i;
  if (!report.test(it.text ?? '')) return null;
  const lead = teamOf(hostId, ref.id)?.members.find((m) => m.role === 'orchestrator');
  return lead ? { name: lead.name, role: 'orchestrator', label: t('report'), threadId: lead.threadId } : null;
}

/** When a message was sent: the time (the full date on hover). */
function timeHTML(at) {
  return at ? `<span class="when-at" title="${esc(fullDate(at))}">${esc(clock(at))}</span>` : '';
}

function approvalHTML(it) {
  const pending = !it.resolution;
  const options = it.options ?? [];
  const firstAllow = options.findIndex((o) => o.isAllow);
  return `<div class="approval${pending ? '' : ' resolved'}"><div class="approval-head">${icon('hand.raised.fill', { size: 13 })}${pending ? t('The agent asks for permission') : t('Permission')}${pending ? '' : `<span class="res-pill">${esc(it.resolution)}</span>`}</div>`
    + `<div class="cmd selectable">${esc(it.title ?? it.text)}</div>${it.output ? `<div class="detail">${esc(it.output)}</div>` : ''}`
    + (pending ? `<div class="sheet-buttons">${options.map((o, i) => `<button class="btn${i === firstAllow ? ' primary' : ''}" data-approve="${esc(it.id)}" data-option="${esc(o.id)}"${i === firstAllow ? ` title="${t('Ctrl+Enter')}"` : ''}>${esc(o.label)}</button>`).join('')}</div>` : '') + '</div>';
}

const qState = new Map(); // itemId → { picked: [Set], other: [] }
function questionHTML(it) {
  const pending = !it.resolution;
  const st = qState.get(it.id) ?? { picked: it.questions.map(() => new Set()), other: it.questions.map(() => '') };
  qState.set(it.id, st);
  const n = it.questions.length;
  let html = `<div class="question${pending ? '' : ' resolved'}"><div class="q-title">${icon('questionmark.bubble.fill', { size: 14 })}${tn(n, 'The agent asks you a question', 'The agent asks you {n} questions')}</div>`;
  it.questions.forEach((q, qi) => {
    html += `<div class="q-one"><div class="q-head">${q.header ? `<span class="q-pill">${esc(q.header)}</span>` : ''}${q.multiSelect ? `<span class="caption">${t("multiple choice")}</span>` : ''}</div><div class="q-text">${esc(q.question)}</div>`;
    const answer = it.answers?.[q.question];
    if (answer) html += `<div class="q-answer">${icon('checkmark.circle.fill', { size: 13 })}${esc(answer)}</div>`;
    else if (pending) {
      q.options.forEach((o, oi) => {
        const on = st.picked[qi].has(oi);
        const ic = q.multiSelect ? (on ? 'checkmark.square.fill' : 'square') : (on ? 'largecircle.fill.circle' : 'circle');
        html += `<button class="q-opt${on ? ' on' : ''}" data-q-opt="${esc(it.id)}" data-qi="${qi}" data-oi="${oi}">${icon(ic, { size: 14 })}<span>${esc(o.label)}${o.description ? `<small>${esc(o.description)}</small>` : ''}</span></button>`;
      });
      html += `<input type="text" class="field-input" data-q-other="${esc(it.id)}" data-qi="${qi}" placeholder="${t('Another answer…')}" value="${esc(st.other[qi])}">`;
    }
    html += '</div>';
  });
  if (pending) {
    const complete = it.questions.every((q, qi) => st.other[qi].trim() || st.picked[qi].size);
    html += `<div class="sheet-buttons"><button class="btn primary" data-q-send="${esc(it.id)}"${complete ? '' : ' disabled'}>${t('Reply')}</button><button class="btn" data-q-skip="${esc(it.id)}" title="${t("Don't answer: the agent will carry on by itself")}">${t('Skip')}</button></div>`;
  } else if (!it.answers) html += `<div class="caption">${icon('xmark.circle', { size: 10 })} ${esc(it.resolution)}</div>`;
  return `${html}</div>`;
}

// Image strip (ImageStrip): thumbnails 150 tall of the images a message names.
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif)$/i;
const IMAGE_PATH = /(?:^|[\s(`'"*])((?:[A-Za-z]:[\\/]|~?\/|\.{1,2}[\\/])?[\w.\-\\/]*[\w-]\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic|heif))(?=$|[\s)\]`'".,;:*])/gim;
// Link targets that are files: [a.png](file:///V:/out/a.png), [a.png](file:////wsl.localhost/Ubuntu/…/a.png).
const FILE_LINK = /\]\((file:\/\/[^)\s]+)\)/gi;
/** The path a `file://` link points to, as the host names it: `V:/x.png`, `//server/share/x.png`, `/home/x.png`. */
function fileLinkPath(link) {
  let p = link.replace(/^file:\/\//i, '');
  if (!p.startsWith('/')) p = `//${p}`; // file://server/share/x: a network path
  p = p.replace(/^\/([A-Za-z]:[\\/])/, '$1');
  try { p = decodeURI(p); } catch {}
  return p;
}
function imagesHTML(hostId, text, id) {
  const linked = [...String(text ?? '').matchAll(FILE_LINK)].map((m) => fileLinkPath(m[1])).filter((p) => IMAGE_EXT.test(p));
  const paths = [...new Set([...linked, ...[...String(text ?? '').matchAll(IMAGE_PATH)].map((m) => m[1])])].filter((p) => !app.hiddenImages.has(`${id}|${p}`)).slice(0, 12);
  if (!paths.length) return '';
  return `<div class="thumbs">${paths.map((p) => `<span class="thumb-wrap"><button class="thumb" data-image="${esc(p)}" title="${esc(p.split(/[\\/]/).pop())}"><span class="frame"><span class="spinner"></span></span><span class="fname">${esc(p.split(/[\\/]/).pop())}</span></button>`
    + `<button class="thumb-x" data-hide-image="${esc(`${id}|${p}`)}" title="${t('Remove the preview')}">${icon('xmark', { size: 9 })}</button></span>`).join('')}</div>`;
}

/** A preview out of the way: this one goes, and stays gone for that message. */
function hideImage(el, key) {
  app.hiddenImages.add(key);
  save('hiddenImages', [...app.hiddenImages].slice(-500));
  const strip = el.closest('.thumbs');
  el.closest('.thumb-wrap')?.remove();
  if (strip && !strip.querySelector('.thumb')) strip.remove();
}

function hydrateImages(hostId, threadId) {
  for (const b of T.rows.querySelectorAll('.thumb:not([data-ready])')) {
    b.dataset.ready = '1';
    imageData(hostId, threadId, b.dataset.image, 480).then((url) => {
      const frame = b.querySelector('.frame');
      if (url) { frame.innerHTML = `<img src="${url}" alt="">`; b.classList.add('loaded'); return; }
      // Only named, not on the host's disk (a file on a console, a name in an explanation): no preview.
      const strip = b.closest('.thumbs');
      b.closest('.thumb-wrap')?.remove();
      if (strip && !strip.querySelector('.thumb')) strip.remove();
    });
  }
}

// MARK: - Banners above the composer (LimitBanner, SuggestionBar, QueueBar)

function renderBanner() {
  const { hostId, thread } = current();
  const rt = thread?.runtime;
  let html = '';
  if (rt?.limit || rt?.pendingRelay || rt?.resumeAt) html = limitHTML(hostId, rt);
  else if (rt?.suggestion) html = suggestionHTML(hostId, rt.suggestion);
  if (T.sig.banner !== html) { T.banner.innerHTML = html; T.sig.banner = html; }
}

function limitHTML(hostId, rt) {
  const l = rt.limit ?? {};
  const acc = accountOf(hostId, l.accountId ?? rt.selectedAccountId);
  const name = acc?.name;
  const title = l.isNoPlan ? t("Your plan for {account} doesn't include this service right now", { account: name ?? t('this subscription') })
    : l.isCapacity ? t('{account} is not available right now', { account: name ?? t('The provider') }) : t('Limit reached on {account}', { account: name ?? t('this provider') });
  const when = reset(l.resetsAt);
  const sub = l.isNoPlan ? t('You are still signed in, but the subscription gives no access (has it expired?). Continue with another agent without losing the context:')
    : l.isCapacity ? t('The model is overloaded. Choose another model below or continue with another agent without losing the context:')
      : when ? t('Resets {when}. Continue now with another agent without losing the context:', { when }) : t('Continue now with another agent without losing the context:');
  let html = `<div class="card limit-card"><div class="head">${icon('hourglass', { size: 13, cls: 'hg' })}<div class="grow"><div class="ttl">${esc(title)}</div><div class="sub">${esc(sub)}</div></div><button class="icon-plain" data-limit-dismiss>${icon('xmark', { size: 11 })}</button></div>`;
  if (rt.pendingRelay) {
    const to = accountOf(hostId, rt.pendingRelay.accountId);
    const secs = Math.max(0, Math.ceil(rt.pendingRelay.at - Date.now() / 1000));
    html += `<div class="line">${icon('arrow.triangle.2.circlepath', { size: 13, cls: 'muted' })}<span class="grow">${t('Handing over to <b>{account} · {model}</b> in {secs} s, with all the context', { account: esc(to?.name ?? '?'), model: esc(modelName(to, rt.pendingRelay.model)), secs })}</span><button class="btn primary small" data-limit-action="relayNow">${t('Now')}</button><button class="btn small" data-limit-action="cancelRelay">${t("Don't hand over")}</button></div>`;
  } else if (rt.resumeAt) {
    html += `<div class="line">${icon('clock', { size: 13, cls: 'muted' })}<span class="grow">${rt.resumeUnknown ? t('Waiting for quota or credit to be back: it will carry on with this same model, where it left off (checked every 5 min)') : t('It will carry on {when} with the same agent, where it left off', { when: esc(reset(rt.resumeAt) ?? t('when the quota resets')) })}</span><button class="btn small" data-limit-action="resumeNow">${t('Resume now')}</button><button class="btn small" data-limit-action="cancelResume">${t("Don't wait")}</button></div>`;
  } else if (rt.canWait && !l.isNoPlan) {
    html += `<div class="line">${icon('clock', { size: 13, cls: 'muted' })}<span class="grow">${t('Or stay on this model: Relevo waits for quota or credit to be back and carries on where it left off')}</span><button class="btn small" data-limit-action="wait">${t('Wait here')}</button></div>`;
  }
  const cands = (rt.relayCandidates ?? []).map((c) => ({ c, a: accountOf(hostId, c.accountId) })).filter((x) => x.a).sort((x, y) => maxPercent(x.a) - maxPercent(y.a));
  html += cands.length
    ? `<div class="cands">${cands.map(({ c, a }) => `<button class="btn cand" data-relay="${esc(c.accountId)}" data-model="${esc(c.model)}">${badge(a, 14)}${esc(a.name)} · ${esc(modelName(a, c.model))}<span class="p">${Math.round(maxPercent(a))}%</span></button>`).join('')}</div>`
    : `<div class="caption">${t('No other subscriptions have quota available right now.')}</div>`;
  return `${html}</div>`;
}

function suggestionHTML(hostId, sg) {
  const a = accountOf(hostId, sg.accountId);
  const what = [a?.name, modelName(a, sg.model), sg.effort ? effortName(sg.effort) : null].filter(Boolean).join(' · ');
  return `<div class="card suggest-card" title="${sg.byAI ? t("Task classified by the helper model") : t('Task classified without AI (local heuristic)')}">${icon('wand.and.stars', { size: 15, cls: 'w' })}`
    + `<div class="grow"><div class="l1"><span class="k">${sg.autoApplied ? t('Relevo chose') : t('Suggested')}</span>${badge(a, 14)}<b>${esc(what)}</b></div>${sg.reasons?.length ? `<div class="l2">${esc(sg.reasons.join(' · '))}</div>` : ''}</div>`
    + (sg.autoApplied ? `<button class="btn small" data-suggestion="undo">${t('Undo')}</button>` : `<button class="btn primary small" data-suggestion="accept" title="${t('Use this subscription, model and reasoning (Ctrl+Shift+U)')}">${t('Use')}</button>`)
    + (has(hostId, 'settings') ? `<button class="btn small" data-suggest-off title="${t('Stop suggesting a model as you type, in every thread. Settings › Relevo suggests turns it back on.')}">${t('Turn off')}</button>` : '')
    + `<button class="icon-plain" data-suggestion="dismiss" title="${t('Hide until the next message')}">${icon('xmark', { size: 11 })}</button></div>`;
}

// A model change from the picker waits a few seconds, so a misclick can be undone before anything happens.
const SWITCH_DELAY = 10;
const pendingSwitches = new Map(); // "host/thread" → { hostId, threadId, accountId, model, at, timer, tick }

function pickModel(hostId, threadId, accountId, model) {
  const key = `${hostId}/${threadId}`;
  dropSwitch(key);
  const rt = threadOf(hostId, threadId)?.runtime;
  if (!(rt && accountId === rt.selectedAccountId && model === rt.selectedModel)) {
    const p = { hostId, threadId, accountId, model, at: Date.now() + SWITCH_DELAY * 1000 };
    p.timer = setTimeout(() => applySwitch(key), SWITCH_DELAY * 1000);
    p.tick = setInterval(() => { const el = T?.queue.querySelector(`[data-secs="${CSS.escape(key)}"]`); if (el) el.textContent = String(Math.max(0, Math.ceil((p.at - Date.now()) / 1000))); }, 250);
    pendingSwitches.set(key, p);
  }
  renderQueue();
  renderControls();
}
function dropSwitch(key) {
  const p = pendingSwitches.get(key);
  if (!p) return null;
  clearTimeout(p.timer);
  clearInterval(p.tick);
  pendingSwitches.delete(key);
  return p;
}
/** Sends a waiting model change now (its time is up, you pressed "Switch now", or a message is about to go). */
function applySwitch(key) {
  const p = dropSwitch(key);
  if (p) sendTo(p.hostId, Client.select(p.threadId, p.accountId, p.model));
  const c = current();
  if (`${c.hostId}/${c.threadId}` === key) { renderQueue(); renderControls(); }
}

function switchHTML(hostId, threadId) {
  const p = pendingSwitches.get(`${hostId}/${threadId}`);
  if (!p) return '';
  const a = accountOf(hostId, p.accountId);
  const from = accountOf(hostId, threadOf(hostId, threadId)?.runtime?.selectedAccountId);
  const secs = Math.max(0, Math.ceil((p.at - Date.now()) / 1000));
  const relay = from && a && from.id !== a.id;
  return `<div class="card switch-card">${icon('arrow.triangle.2.circlepath', { size: 13, cls: 'muted' })}<span class="grow">${t('Switching to {badge}<b>{account} · {model}</b> in {secs} s', { badge: badge(a, 14), account: esc(a?.name ?? '?'), model: esc(modelName(a, p.model)), secs: `<span data-secs="${esc(`${hostId}/${threadId}`)}">${secs}</span>` })}${relay ? ` <span class="caption">${t('(with all the context)')}</span>` : ''}</span><button class="btn small" data-switch="undo" title="${t("Don't switch models")}">${t('Undo')}</button><button class="btn small primary" data-switch="now">${t('Switch now')}</button></div>`;
}

/** Messages for this thread held while its team is paused: each one sent or dropped by you. */
function heldHTML(hostId, threadId) {
  const summary = summaryOf(hostId, threadId);
  const team = summary?.team && teamOf(hostId, summary.team.id);
  const list = (team?.heldList ?? []).filter((x) => x.toThread === threadId);
  if (!list.length) return '';
  const when = (at) => (at ? clock(at) : '');
  return `<div class="card queue-card held-card"><div class="qh paused">${icon('pause.circle', { size: 11 })}<span class="grow">${team.status === 'paused' ? t("Held by the team's pause: they haven't reached this agent") : t("Held while the team was paused: they haven't reached this agent")}</span></div>`
    + list.map((m) => `<div class="qr"><span class="n" title="${esc(fullDate(m.at))}">${esc(when(m.at))}</span><span class="tx" title="${esc(m.text)}"><b>${esc(m.from)}${m.label ? ` · ${esc(messageLabel(m.label))}` : ''}:</b> ${esc(m.text)}</span><button class="btn small" data-held-send="${esc(m.id)}" title="${t('Deliver it now')}">${t('Send')}</button><button class="icon-plain tert" data-held-drop="${esc(m.id)}" title="${t('Discard this message (the orchestrator is told)')}">${icon('xmark.circle.fill', { size: 13 })}</button></div>`).join('') + '</div>';
}

function renderQueue() {
  const { hostId, threadId, thread } = current();
  const rt = thread?.runtime;
  const q = rt?.queued ?? [];
  let html = switchHTML(hostId, threadId) + heldHTML(hostId, threadId);
  // An order from the orchestrator that waits for this agent to finish its turn: send it now or drop it.
  if (rt?.parked && has(hostId, 'teamParked')) {
    const p = rt.parked;
    html += `<div class="card queue-card"><div class="qh">${icon('clock', { size: 11 })}<span class="grow">${t('Order pending from {from}: it is delivered when this agent finishes its turn', { from: esc(p.from) })}</span></div>`
      + `<div class="qr"><span class="n" title="${esc(fullDate(p.at))}">${esc(clock(p.at))}</span><span class="tx" title="${esc(p.text)}">${esc(p.text)}</span><button class="btn small" data-parked-send title="${t('Deliver it now: it interrupts what the agent is doing (the orchestrator is told)')}">${icon('bolt.fill', { size: 10 })} ${t('Send now')}</button><button class="icon-plain tert" data-parked-drop title="${t('Discard this order (the orchestrator is told)')}">${icon('xmark.circle.fill', { size: 13 })}</button></div></div>`;
  }
  if (q.length) {
    html += `<div class="card queue-card"><div class="qh${rt.queuePaused ? ' paused' : ''}">${icon(rt.queuePaused ? 'pause.circle' : 'text.append', { size: 11 })}<span class="grow">${rt.queuePaused ? t('Queue paused') : t('Queued · sent as each turn ends')}</span>${rt.queuePaused ? `<button class="btn small" data-cmd="resumeQueue"${rt.isRunning ? ' disabled' : ''} title="${t('Send the next message in the queue')}">${t('Resume')}</button>` : ''}</div>`
      + q.map((m, i) => `<div class="qr"><span class="n">${i + 1}</span><span class="tx">${esc(m.text)}</span>${!m.agent && has(hostId, 'editQueued') ? `<button class="icon-plain tert" data-queued-edit="${esc(m.id)}" title="${t('Edit it before it is sent (it keeps its place in the queue)')}">${icon('pencil', { size: 12 })}</button>` : ''}<button class="icon-plain orange" data-queued-now="${esc(m.id)}" title="${t('Send now: it interrupts the agent and sends it this message now')}">${icon('bolt.fill', { size: 12 })}</button><button class="icon-plain tert" data-dequeue="${esc(m.id)}" title="${t('Remove from the queue')}">${icon('xmark.circle.fill', { size: 13 })}</button></div>`).join('')
      + (rt.queuePaused ? `<div class="caption">${t("The last turn didn't end well (error, limit or stopped). Check it and resume when you like.")}</div>` : '') + '</div>';
  }
  if (T.sig.queue !== html) { T.queue.innerHTML = html; T.sig.queue = html; }
}

// MARK: - Composer controls (ModelPicker, EffortPicker, ModePicker, UsageHint, buttons)

function renderControls() {
  const { hostId, thread, h } = current();
  const rt = thread?.runtime;
  const acc = accountOf(hostId, rt?.selectedAccountId);
  const model = modelOf(acc, rt?.selectedModel);
  const lastAcc = [...(thread?.items ?? [])].reverse().find((i) => i.kind === 'assistant')?.accountId;
  const homeAcc = rt?.home && accountOf(hostId, rt.home.accountId);
  const pickTip = homeAcc ? t('Fallback model: it goes back to {account} · {model} as soon as its quota is back', { account: homeAcc.name, model: modelName(homeAcc, rt.home.model) })
    : acc && lastAcc && lastAcc !== acc.id ? t("When you send, Relevo will hand the thread's context over to {account}", { account: acc.name }) : t('Provider and model');
  const draft = T.draft.value.trim() || attachments.some((a) => a.path);
  const connected = h?.info.state === 'connected';
  const runningNow = rt?.isRunning;
  const efforts = model?.efforts ?? [];
  const effortLabel = rt?.selectedEffort ? effortName(rt.selectedEffort) : model?.defaultEffort ? effortName(model.defaultEffort) : 'Auto';
  const mode = MODES.find((m) => m[0] === rt?.mode) ?? MODES[0];
  const windows = (rt?.usage ?? acc?.status?.windows ?? []).slice(0, 2);
  const hint = windows.length ? `<span class="usage-hint" title="${esc(windows.map((w) => `${w.label}: ${Math.round(w.percent)}%${w.resetsAt ? ` · ${t('resets {when}', { when: reset(w.resetsAt) })}` : ''}`).join('\n'))}">${windows.map((w) => `<span><i style="background:${usageColor(w.percent)}"></i>${esc(w.label)} ${Math.round(w.percent)}%</span>`).join('')}</span>` : '';
  let buttons;
  if (runningNow && draft) {
    buttons = `<button class="circle-btn orange" data-cmd="sendNow" title="${t('Send now: it is delivered right away. With Codex, the agent reads it at its next step without cutting the turn; with the others, it interrupts the agent and sends it this, without losing the context (Ctrl+Enter)')}">${icon('bolt.fill', { size: 12 })}</button>`
      + `<button class="circle-btn" data-cmd="send" title="${t('Add to the queue: it will be sent when the turn ends (Enter)')}">${icon('text.append', { size: 12 })}</button>`
      + `<button class="circle-btn" data-cmd="stop" title="${t('Stop (Ctrl+.)')}">${icon('stop.fill', { size: 11 })}</button>`;
  } else if (runningNow) {
    buttons = `<button class="circle-btn" data-cmd="stop" title="${t('Stop (Ctrl+.)')}">${icon('stop.fill', { size: 11 })}</button>`;
  } else {
    buttons = `<button class="circle-btn" data-cmd="send" title="${connected ? t('Send (Enter) · new line with Shift+Enter') : t('No connection: it will be sent as soon as it is back (Enter)')}"${draft ? '' : ' disabled'}>${icon('arrow.up', { size: 14 })}</button>`;
  }
  const html = `<button class="pick model" data-cmd="modelMenu" title="${esc(pickTip)}"${rt ? '' : ' disabled'}>${acc ? `${badge(acc, 15)}<span class="acc">${esc(acc.name)}</span><span class="mdl">${esc(modelName(acc, rt?.selectedModel))}</span>${homeAcc ? `<span class="back-home">${icon('arrow.triangle.2.circlepath', { size: 10 })}${esc(homeAcc.name)}</span>` : ''}` : `<span>${t('Choose a subscription')}</span>`}${icon('chevron.up.chevron.down', { size: 9, cls: 'ud' })}</button>`
    + (efforts.length ? `<button class="pick${rt?.selectedEffort ? ' set' : ''}" data-cmd="effortMenu" title="${t('Reasoning level: how much the model “thinks” before answering (higher = better on hard tasks, slower and uses more quota)')}">${icon('brain', { size: 13 })}${esc(effortLabel)}</button>` : '')
    + `<button class="pick${mode[0] === 'full' && !rt?.guard ? ' danger' : ''}" data-cmd="modeMenu" title="${esc(mode[0] === 'full' && rt?.guard ? t('Protected full access: Relevo stops deletions and writes outside the project') : t(mode[3]))}">${icon(mode[0] === 'full' && rt?.guard ? 'checkmark.shield' : mode[2], { size: 13 })}${esc(t(mode[1]))}${mode[0] === 'full' && rt?.guard ? ` · ${t('protected')}` : ''}</button>`
    + (has(hostId, 'attachments') ? `<button class="pick" data-cmd="attach" title="${has(hostId, 'fileAttachments') ? t('Attach images or text files (code, logs, patches…)') : t('Attach images')}">${icon('paperclip', { size: 13 })}</button>` : '')
    + `<span class="grow"></span>${hint}${buttons}`;
  if (T.sig.controls !== html) { T.controls.innerHTML = html; T.sig.controls = html; }
}

function sendDraft(now) {
  const { hostId, threadId, thread, h } = current();
  const files = attachments.filter((a) => a.path).map((a) => (a.preview ? `[Imagen adjunta: ${a.path}]` : `[Fichero adjunto: ${a.path}]`));
  if (attachments.some((a) => !a.path && !a.error)) { toast(t('Wait for the attachments to finish uploading')); return; }
  const text = [T.draft.value.trim(), ...files].filter(Boolean).join('\n\n');
  if (!text) return;
  const runningNow = thread?.runtime?.isRunning;
  applySwitch(`${hostId}/${threadId}`); // a model change you just picked goes first
  const ask = replyingTo.get(`${hostId}/${threadId}`) ?? null;
  replyingTo.delete(`${hostId}/${threadId}`);
  sendMessage(hostId, { threadId, text, ask, now: !!(now && runningNow) });
  if (ask) renderAsks();
  T.draft.value = '';
  app.drafts.delete(`${hostId}/${threadId}`);
  saveDrafts();
  attachments.length = 0;
  renderAttachments();
  autosize();
  T.stick = true;
  T.scroll.scrollTo({ top: T.scroll.scrollHeight, behavior: 'smooth' });
  renderControls();
}

// Attachments: images and text files pasted, dropped or chosen (the message names their path on the host for the agent).
const attachments = [];
/** The images the host keeps as such. Any other file goes as text, and the host says no to what isn't. */
const IMAGE_TYPE = /^image\/(?:png|jpeg|gif|webp)$/;
/** What of a paste can be attached: images, and files on a host that takes them. */
const attachable = (files) => { const any = has(current().hostId, 'fileAttachments'); return [...(files ?? [])].filter((f) => any || f.type.startsWith('image/')); };
async function attach(files) {
  const { hostId, threadId } = current();
  if (!has(hostId, 'attachments')) { toast(t("{host} doesn't accept attached images", { host: nameOf(host(hostId)) })); return; }
  const takesFiles = has(hostId, 'fileAttachments');
  for (const file of files.slice(0, 6)) {
    const image = takesFiles ? IMAGE_TYPE.test(file.type) : file.type.startsWith('image/');
    if (!image && !takesFiles) { toast(t("{host} doesn't accept attached files, only images: update it", { host: nameOf(host(hostId)) })); continue; }
    if (file.size > 10 << 20) { toast(t('{name} is over 10 MB', { name: file.name || t('The image') })); continue; }
    const entry = { name: file.name || (image ? t('screenshot-{stamp}.png', { stamp: Date.now() }) : 'file.txt'), preview: image ? URL.createObjectURL(file) : null };
    attachments.push(entry);
    renderAttachments();
    const data = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1] ?? ''); r.onerror = () => resolve(null); r.readAsDataURL(file); });
    if (data === null) { entry.error = t("Couldn't read {name}", { name: entry.name }); toast(entry.error); renderAttachments(); continue; } // a folder, or it is gone
    const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
    const name = !image || /\.\w+$/.test(entry.name) ? entry.name : `${entry.name}.${ext}`;
    const r = await request(hostId, { [image ? 'uploadImage' : 'uploadFile']: { threadId, name, data } });
    if (r.ok) entry.path = r.path; else { entry.error = r.error; toast(r.error); }
    renderAttachments();
  }
}
function renderAttachments() {
  if (!T) return;
  T.attachments.innerHTML = attachments.map((a, i) => `<span class="att${a.error ? ' bad' : ''}">${a.preview ? `<img src="${a.preview}" alt="">` : `<span class="att-file">${icon('doc.text', { size: 15 })}</span>`}${esc(a.name)}${!a.path && !a.error ? ' <span class="spinner"></span>' : ''}<button class="icon-plain" data-remove-attachment="${i}" title="${t('Remove')}">${icon('xmark', { size: 10 })}</button></span>`).join('');
  renderControls();
}

// MARK: - Menus of the composer and toolbar

function modelMenu(anchor) {
  const { hostId, threadId, thread } = current();
  const rt = thread?.runtime;
  const items = [];
  const pending = pendingSwitches.get(`${hostId}/${threadId}`);
  const chosen = pending ? { acc: pending.accountId, model: pending.model } : { acc: rt?.selectedAccountId, model: rt?.selectedModel };
  // A hidden subscription only if this thread is on it.
  for (const a of (snap(hostId)?.accounts ?? []).filter((x) => !x.hidden || x.id === chosen.acc)) {
    const s = a.status;
    const state = s?.noPlan ? ` · ${t('plan without access')}` : s?.exhausted ? ` · ${t('exhausted')}` : s?.windows?.length ? ` · ${usageText(a)}` : '';
    items.push({ section: `${a.name} · ${s?.email ?? a.agentName}${state}${s?.loggedIn === false ? ` · ${t('not signed in')}` : ''}` });
    for (const m of visibleModels(a)) items.push({ label: m.name, checked: a.id === chosen.acc && m.id === chosen.model, help: m.detail ?? '', action: () => pickModel(hostId, threadId, a.id, m.id) });
  }
  if (rt?.defaultLimitPlan) items.push('-', { label: t('If the quota runs out: {plan}', { plan: planSummary(hostId, rt.limitPlan ?? rt.defaultLimitPlan) }), submenu: limitPlanItems(hostId, threadId, rt) });
  if (rt && has(hostId, 'earlySwitch')) {
    const on = rt.earlySwitch !== false;
    items.push({ label: t('Switch before it runs out'), checked: on, help: t("With a plan that moves to another model: if the model is at 97% or has hit its limit, the agent switches before starting the turn, so that it isn't cut off halfway. Turn it off to have it use its model to the end."), action: () => request(hostId, { setEarlySwitch: { threadId, on: !on } }).then((r) => { if (!r.ok) toast(r.error); else toast(on ? t('This agent will stay on its model until it runs out') : t('This agent will switch before its model runs out')); }) });
  }
  if (rt && has(hostId, 'renewPerAgent')) {
    const name = (v) => (v > 0 ? t('{count}k tokens', { count: v / 1000 }) : t('only when it is almost full'));
    const set = (at) => request(hostId, { setRenewAt: { threadId, at } }).then((r) => { if (!r.ok) toast(r.error); });
    const own = rt.renewAt;
    items.push({ label: t('Renew the session: {when}', { when: own == null ? t('as in Settings ({value})', { value: name(rt.hostRenewAt) }) : name(own) }), submenu: [
      { label: t('As in Settings ({value})', { value: name(rt.hostRenewAt) }), checked: own == null, action: () => set(null) },
      ...[100_000, 150_000, 250_000, 400_000, 0].map((v) => ({ label: v > 0 ? t('On reaching {tokens}', { tokens: name(v) }) : t('Only when it is almost full'), checked: own === v, action: () => set(v) })),
    ] });
  }
  if (rt && has(hostId, 'renewNow')) {
    const waiting = !!rt.renewWanted;
    items.push({
      label: waiting ? t('Renewal pending: cancel') : t('Renew the session now'),
      help: waiting ? t('It will be renewed when the agent finishes its turn.') : t('The agent writes its handoff note and carries on in a new session with the note, a summary and the trace. If it is working, this is done when it finishes its turn.'),
      action: () => request(hostId, { renewNow: { threadId, on: !waiting } }).then((r) => {
        if (!r.ok) toast(r.error);
        else toast(waiting ? t('Renewal cancelled') : r.started ? t('The agent writes its handoff note and carries on in a new session') : t('It will be renewed when it finishes its turn'));
      }),
    });
  }
  if (rt && has(hostId, 'cleanSession')) {
    const waiting = !!rt.cleanWanted;
    items.push({
      label: waiting ? t('Clean session pending: cancel') : t('Start a new session'),
      help: waiting ? t('It starts a clean session when the agent finishes its turn.') : t("A clean session, with nothing handed over: no handoff note, summary or trace, so it costs no tokens. What was said stays here for you. In a team, the agent gets the team's memory and its task. If it is working, this is done when it finishes its turn."),
      action: () => request(hostId, { renewNow: { threadId, on: !waiting, clean: !waiting } }).then((r) => {
        if (!r.ok) toast(r.error);
        else toast(waiting ? t('Clean session cancelled') : r.started ? t('The next message starts a clean session') : t('It starts a clean session when it finishes its turn'));
      }),
    });
    items.push({ label: t('Switch to this model in a new session'), help: t('The model you choose starts a clean session, with nothing handed over.'), submenu: (snap(hostId)?.accounts ?? []).filter((a) => !a.hidden && a.status?.loggedIn !== false).flatMap((a) => [{ section: a.name }, ...visibleModels(a).map((m) => ({ label: m.name, action: () => { dropSwitch(`${hostId}/${threadId}`); sendTo(hostId, Client.select(threadId, a.id, m.id, true)); toast(t('{model} starts a clean session', { model: `${a.name} · ${m.name}` })); } }))]) });
  }
  items.push('-', { label: t('Manage subscriptions…'), action: () => sheets.openSettings('accounts', hostId) });
  showMenu(anchor, items);
}

function planSummary(hostId, plan) {
  if (!plan) return t('tell me');
  if (plan.mode !== 'chain') return PLAN_SUMMARY[plan.mode] ? t(PLAN_SUMMARY[plan.mode]) : plan.mode;
  if (!plan.targets?.length) return t('empty list');
  return plan.targets.map((t) => { const a = accountOf(hostId, t.accountId); return `${a?.name ?? '?'} · ${modelName(a, t.model)}`; }).join(t(', then '));
}

function limitPlanItems(hostId, threadId, rt) {
  const own = rt.limitPlan;
  const set = (plan) => sendTo(hostId, Client.setLimitPlan(threadId, plan));
  const single = own?.mode === 'chain' && own.targets.length === 1 ? own.targets[0] : null;
  return [
    { label: t('As in Settings ({value})', { value: planSummary(hostId, rt.defaultLimitPlan) }), checked: !own, action: () => set(null) },
    '-',
    { label: t("Move to the subscription with the most quota"), checked: own?.mode === 'mostQuota', action: () => set({ mode: 'mostQuota', targets: [] }) },
    { label: t('Switch to…'), submenu: (snap(hostId)?.accounts ?? []).filter((a) => !a.hidden).flatMap((a) => [{ section: a.name }, ...visibleModels(a).map((m) => ({ label: m.name, checked: single?.accountId === a.id && single?.model === m.id, action: () => set({ mode: 'chain', targets: [{ accountId: a.id, model: m.id }] }) }))]) },
    { label: t('Several, in order…'), checked: own?.mode === 'chain' && own.targets.length > 1, action: () => sheets.openLimitPlanEditor(hostId, threadId) },
    { label: t('Wait for the reset and carry on'), checked: own?.mode === 'wait', action: () => set({ mode: 'wait', targets: [] }) },
    { label: t('Tell me and let me decide'), checked: own?.mode === 'ask', action: () => set({ mode: 'ask', targets: [] }) },
  ];
}

function effortMenu(anchor) {
  const { hostId, threadId, thread } = current();
  const rt = thread?.runtime;
  const model = modelOf(accountOf(hostId, rt?.selectedAccountId), rt?.selectedModel);
  showMenu(anchor, [
    { section: t('Reasoning level') },
    { label: `${t('Default')}${model?.defaultEffort ? ` (${effortName(model.defaultEffort)})` : ''}`, checked: !rt?.selectedEffort, action: () => sendTo(hostId, Client.setEffort(threadId, null)) },
    ...(model?.efforts ?? []).map((e) => ({ label: effortName(e), checked: rt?.selectedEffort === e, action: () => sendTo(hostId, Client.setEffort(threadId, e)) })),
  ]);
}

function modeMenu(anchor) {
  const { hostId, threadId, thread } = current();
  const cur = thread?.runtime?.mode;
  const guard = thread?.runtime?.guard;
  const items = MODES.map(([id, label, ic, help]) => ({
    label: id === 'full' && guard ? t('Full access (protected)') : t(label), icon: cur === id ? null : ic, checked: cur === id,
    help: id === 'full' && guard ? t('No confirmations for normal work. Relevo stops and asks you before recursive deletions, git discards or writes outside the project folder.') : t(help),
    action: () => sendTo(hostId, Client.setMode(threadId, id)),
  }));
  if (has(hostId, 'guard')) items.push('-', { label: t('Guardrail for deletions and folders'), checked: !!guard, help: t('Relevo stops recursive or mass deletions, git clean/reset --hard and any write outside the project folder, in any mode, and asks for your permission.'), action: () => request(hostId, { setGuard: { threadId, on: !guard } }).then((r) => { if (!r.ok) toast(r.error); else toast(guard ? t('Guardrail turned off in this thread') : t('Guardrail turned on')); }) });
  showMenu(anchor, items);
}

function relayMenu(anchor) {
  const { hostId, threadId } = current();
  const items = [{ section: t('Continue the last request with…') }];
  for (const a of (snap(hostId)?.accounts ?? []).filter((x) => !x.hidden)) {
    let label = a.name;
    if (a.status?.windows?.length) label += ` — ${usageText(a)}`;
    if (a.status?.exhausted) label += ` (${t('exhausted')})`;
    if (a.status?.noPlan) label += ` (${t('no plan')})`;
    items.push({ label, submenu: visibleModels(a).map((m) => ({ label: m.name, action: () => sendTo(hostId, Client.relay(threadId, a.id, m.id)) })) });
  }
  showMenu(anchor, items, { alignRight: true });
}

function projectMenuItems(hostId, projectId, workPath) {
  const p = projectOf(hostId, projectId);
  if (!p) return [];
  const folder = workPath ?? p.path;
  const items = [];
  if (host(hostId)?.info.local) items.push({ label: t('Open in VS Code'), action: () => { location.href = `vscode://file/${encodeURI(folder.replaceAll('\\', '/')).replace(/^\/?/, '/').replace(/^\/([A-Za-z]:)/, '$1')}`; } });
  items.push({ label: t('Copy path'), action: () => copyText(folder, t('Path copied')) });
  if (has(hostId, 'projects')) items.push('-', { label: t('Set up shared memory (AGENTS.md)'), action: async () => {
    const r = await request(hostId, { setupSharedMemory: { projectId } });
    toast(r.ok ? t('Shared memory ready: AGENTS.md (+ CLAUDE.md and GEMINI.md import it)') : r.error);
  } });
  return items;
}

function projectContextMenu(x, y, hostId, projectId) {
  const p = projectOf(hostId, projectId);
  if (!p) return;
  const items = [{ label: t('New thread'), action: () => newThread(hostId, projectId) }];
  if (has(hostId, 'worktrees')) items.push({ label: t('New thread in a worktree'), action: () => newThread(hostId, projectId, true) });
  if (has(hostId, 'teams')) items.push({ label: t('New team of agents…'), action: () => sheets.openNewTeam(hostId, projectId) });
  items.push(...projectMenuItems(hostId, projectId));
  if (has(hostId, 'threadOrder') && snap(hostId)?.threads.some((th) => th.projectId === projectId && th.order != null)) {
    items.push('-', { label: t('Sort threads by recent activity'), action: () => reorderThreads(hostId, projectId, []) });
  }
  if (has(hostId, 'hideItems')) items.push('-', p.hidden
    ? { label: t('Show project'), action: () => setHidden(hostId, { setProjectHidden: { projectId, hidden: false } }) }
    : { label: t('Hide project'), action: () => setHidden(hostId, { setProjectHidden: { projectId, hidden: true } }, t('“{name}” hidden, with its threads. «Show hidden», at the end of the list, brings it back.', { name: p.name })) });
  if (has(hostId, 'projects')) items.push('-', { label: t('Remove from Relevo…'), danger: true, action: async () => {
    const ok = await alertSheet({ title: t('Remove “{project}” from Relevo?', { project: p.name }), message: t("The project's folder isn't touched; only the threads saved in Relevo are deleted."), buttons: [{ label: t('Remove and delete its threads'), role: 'destructive' }, { label: t('Cancel'), role: 'cancel' }] });
    if (!ok) return;
    const r = await request(hostId, { removeProject: { projectId, deleteThreads: true } });
    if (!r.ok) toast(r.error);
    if (app.sel?.host === hostId && summaryOf(hostId, app.sel.thread)?.projectId === projectId) select(null, null);
  } });
  showMenu({ x, y }, items);
}

/** Hides or shows a thread or project; what you hide, if open, is closed so it leaves the list. */
async function setHidden(hostId, req, done) {
  const r = await request(hostId, req);
  if (!r.ok) { toast(r.error); return; }
  const hid = req.setThreadHidden?.hidden ?? req.setProjectHidden?.hidden;
  if (hid && !app.showHidden && app.sel?.host === hostId) {
    const open = summaryOf(hostId, app.sel.thread);
    if (open && (open.id === req.setThreadHidden?.threadId || open.projectId === req.setProjectHidden?.projectId)) select(null, null);
  }
  if (done) toast(done);
}

function threadContextMenu(x, y, hostId, threadId) {
  const th = summaryOf(hostId, threadId);
  if (!th) return;
  const hasUser = !!th.preview;
  showMenu({ x, y }, [
    ...(has(hostId, 'teams') && !th.team ? [{ label: t('Add a coordinator to this thread…'), action: () => sheets.openNewTeam(hostId, th.projectId, '', { threadId }) }, '-'] : []),
    { label: t('Rename…'), disabled: !has(hostId, 'threads'), action: async () => {
      const title = await promptSheet({ title: t('Rename thread'), placeholder: t('Title'), value: th.title });
      if (title) { const r = await request(hostId, { renameThread: { threadId, title } }); if (!r.ok) toast(r.error); }
    } },
    { label: t('Regenerate title with AI'), disabled: !has(hostId, 'titles') || !hasUser, action: async () => {
      const r = await request(hostId, { regenerateTitle: { threadId } });
      if (!r.ok) toast(r.error);
    } },
    '-',
    ...(has(hostId, 'hideItems') ? [th.hidden
      ? { label: t('Show thread'), action: () => setHidden(hostId, { setThreadHidden: { threadId, hidden: false } }) }
      : { label: t('Hide thread'), action: () => setHidden(hostId, { setThreadHidden: { threadId, hidden: true } }, t('“{name}” hidden. It keeps working, and comes back to the list when it needs you. «Show hidden», at the end of the list, shows it.', { name: th.title })) }] : []),
    { label: t('Delete thread'), danger: true, disabled: !has(hostId, 'threads'), action: async () => {
      const r = await request(hostId, { deleteThread: { threadId } });
      if (!r.ok) { toast(r.error); return; }
      if (app.sel?.thread === threadId) select(null, null);
    } },
  ]);
}

// MARK: - Menu bar (Commands)

function menubarMenu(name, anchor) {
  const { hostId, threadId, summary } = current();
  const project = summary && projectOf(hostId, summary.projectId);
  const menus = {
    app: [
      { label: t('About Relevo'), action: () => toast(`Relevo ${app.update?.current ?? ''}`) },
      '-',
      { label: t('Settings…'), shortcut: 'Ctrl+,', action: () => sheets.openSettings() },
      { label: t('Check for updates…'), action: () => sheets.openSettings('updates') },
    ],
    file: [
      { label: t('New thread'), shortcut: 'Ctrl+N', action: () => newThread() },
      { label: t('New thread in a worktree'), shortcut: 'Ctrl+Alt+N', action: () => { const t = targetProject(); if (t) newThread(t.hostId, t.projectId, true); } },
      { label: t('New team of agents…'), shortcut: 'Ctrl+Alt+E', action: () => { const t = targetProject(); if (t) sheets.openNewTeam(t.hostId, t.projectId); else sheets.openNewProject(); } },
      { label: t('Add a coordinator to this thread…'), disabled: !summary || !!summary.team || !has(hostId, 'teams'), action: () => sheets.openNewTeam(hostId, summary.projectId, '', { threadId }) },
      { label: t('Add project…'), shortcut: 'Ctrl+O', action: () => sheets.openNewProject() },
    ],
    agents: [
      { label: t('Refresh limits'), shortcut: t('Ctrl+Shift+R'), action: refreshAll },
      { label: t('Token usage…'), shortcut: 'Ctrl+Alt+U', action: () => sheets.openUsage() },
      { label: t("Show each message's usage"), checked: app.showTurnUsage, action: () => { app.showTurnUsage = !app.showTurnUsage; save('showTurnUsage', app.showTurnUsage); renderThreadSafe(); } },
      '-',
      { label: t('Stop agent'), shortcut: 'Ctrl+.', disabled: !current().thread?.runtime?.isRunning, action: () => sendTo(hostId, Client.stop(threadId)) },
    ],
    actions: project?.quickActions?.length
      ? project.quickActions.slice(0, 9).map((qa, i) => ({ label: qa.name, shortcut: `Ctrl+${i + 1}`, action: () => sheets.runQuickAction(hostId, threadId, qa) }))
      : [{ info: t('This project has no actions') }],
    view: [
      { label: app.sidebarHidden ? t('Show sidebar') : t('Hide sidebar'), shortcut: t('Ctrl+Shift+S'), action: toggleSidebar },
      { label: app.showTools ? t('Group actions') : t('Show each action'), shortcut: 'Ctrl+Alt+T', action: toggleTools },
    ],
  };
  showMenu(anchor, menus[name]);
}

function refreshAll() { for (const id of app.hosts.keys()) sendTo(id, Client.refreshUsage()); }
function renderThreadSafe() { if (T) { T.cache = new Map(); T.rows.innerHTML = ''; renderThread(); } }
function toggleTools() {
  app.showTools = !app.showTools;
  save('showTools', app.showTools);
  toast(app.showTools ? t("Showing each of the agent's actions") : t("The agent's actions are grouped"));
  renderThreadSafe();
}
function toggleSidebar() { app.sidebarHidden = !app.sidebarHidden; save('sidebarHidden', app.sidebarHidden); renderSidebar(); }

// MARK: - Events

const commands = {
  applyUpdate: () => sheets.confirmUpdate(),
  restartNow: async () => {
    const busy = app.update?.pendingRestart?.busy ?? 0;
    const ok = await alertSheet({ title: t('Restart now?'), message: busy ? tn(busy, 'The agent that is working is interrupted (the thread and its session are kept: afterwards, just tell it to carry on).', 'The {n} agents that are working are interrupted (their threads and sessions are kept: afterwards, just tell them to carry on).') : t('The service restarts with the new version.'), buttons: [{ label: t('Restart now'), role: 'destructive' }, { label: t('Wait'), role: 'cancel' }] });
    if (ok) post({ type: 'restartNow' });
  },
  newThread: () => newThread(),
  addProject: () => sheets.openNewProject(),
  toggleHidden: () => { app.showHidden = !app.showHidden; save('showHidden', app.showHidden); render(); },
  pairWelcome: () => {
    const link = $('#welcome-link')?.value.trim();
    if (!/^relevocompanion:\/\/pair\?/.test(link ?? '')) { toast(t('Paste a relevocompanion://pair?… link')); return; }
    post({ type: 'pair', link });
    toast(t('Connecting…'));
  },
  usage: () => sheets.openUsage(),
  refreshAll,
  settings: () => sheets.openSettings(),
  toggleSidebar,
  toggleTools,
  traza: () => { const { hostId, threadId } = current(); sheets.openTraza(hostId, threadId); },
  threadUsage: (el) => { const { hostId, threadId } = current(); sheets.threadUsagePopover(el, hostId, threadId); },
  gitMenu: (el) => { const { hostId, threadId } = current(); sheets.gitMenu(el, hostId, threadId); },
  actionsMenu: (el) => { const { hostId, threadId } = current(); sheets.actionsMenu(el, hostId, threadId); },
  compare: () => { const { hostId, threadId } = current(); sheets.openCompare(hostId, threadId, T?.draft.value ?? ''); },
  relayMenu: (el) => relayMenu(el),
  projectMenu: (el) => { const { hostId, summary, thread } = current(); showMenu(el, projectMenuItems(hostId, summary?.projectId, thread?.worktree?.path), { alignRight: true }); },
  modelMenu: (el) => modelMenu(el),
  effortMenu: (el) => effortMenu(el),
  modeMenu: (el) => modeMenu(el),
  send: () => sendDraft(false),
  sendNow: () => sendDraft(true),
  stop: () => { const { hostId, threadId } = current(); sendTo(hostId, Client.stop(threadId)); },
  attach: () => {
    const pick = document.createElement('input');
    pick.type = 'file';
    pick.multiple = true;
    if (!has(current().hostId, 'fileAttachments')) pick.accept = 'image/*';
    pick.onchange = () => { if (pick.files.length) attach([...pick.files]); };
    pick.click();
  },
  resumeQueue: () => { const { hostId, threadId } = current(); sendTo(hostId, Client.resumeQueue(threadId)); },
  loadOlder: async () => {
    const { hostId, threadId, thread } = current();
    const key = `${hostId}/${threadId}`;
    const older = app.older.get(key) ?? [];
    const r = await request(hostId, { loadOlder: { threadId, have: older.length + (thread?.items.length ?? 0) } });
    if (!r.ok) { toast(r.error); return; }
    app.older.set(key, [...r.items, ...older]);
    T.stick = false;
    renderThread();
  },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('button, [data-menu], .from-head[data-toggle-item]');
  if (!el || el.disabled) return;
  // A click that ends a text selection in a message's header doesn't fold it.
  if (!el.matches('button') && el.matches('.from-head') && String(getSelection()).trim()) return;
  const d = el.dataset;
  const { hostId, threadId, thread } = current();
  if (d.menu) { menubarMenu(d.menu, el); return; }
  if (d.cmd && commands[d.cmd]) { commands[d.cmd](el); return; }
  if (d.thread) { select(d.host, d.thread); return; }
  if (d.toggleProject) {
    if (!app.collapsedProjects.delete(d.toggleProject)) app.collapsedProjects.add(d.toggleProject);
    save('collapsedProjects2', [...app.collapsedProjects]);
    renderSidebar();
    return;
  }
  if (d.newIn) { newThread(d.host, d.newIn); return; }
  if (d.accountPop) { accountPopover(el, d.host, d.accountPop); return; }
  if (d.hideImage) { hideImage(el, d.hideImage); return; }
  if (d.toggleItem) {
    if (!app.expandedItems.delete(d.toggleItem)) app.expandedItems.add(d.toggleItem);
    T.stick = false;
    renderTranscript();
    // Folded from its end, the message's header comes back into view instead of whatever was below it.
    if ('backToHead' in d) document.querySelector(`.from-head[data-toggle-item="${CSS.escape(d.toggleItem)}"]`)?.scrollIntoView({ block: 'nearest' });
    return;
  }
  if (d.teamGo) { select(hostId, d.teamGo); return; }
  if (d.switch) {
    const key = `${hostId}/${threadId}`;
    if (d.switch === 'now') applySwitch(key); else { dropSwitch(key); renderQueue(); renderControls(); toast(t('Model switch cancelled')); }
    return;
  }
  if (d.teamAct) {
    const teamId = summaryOf(hostId, threadId)?.team?.id;
    if (teamId) request(hostId, { teamAction: { teamId, action: d.teamAct } }).then((r) => { if (!r.ok) toast(r.error); });
    return;
  }
  if (d.teamMenu !== undefined) { teamMenu(el); return; }
  if (d.teamHeld !== undefined) { const id = summaryOf(hostId, threadId)?.team?.id; if (id) sheets.openHeldMessages(hostId, id); return; }
  if (d.askReply) {
    const key = `${hostId}/${threadId}`;
    const id = Number(d.askReply);
    if (replyingTo.get(key) === id) replyingTo.delete(key); else replyingTo.set(key, id);
    renderAsks();
    T.draft.focus();
    return;
  }
  if (d.askUnreply !== undefined) { replyingTo.delete(`${hostId}/${threadId}`); renderAsks(); return; }
  if (d.outboxDrop) { dropOutgoing(d.outboxDrop); renderOutbox(); return; }
  if (d.outboxEdit) {
    const m = app.outbox.find((o) => o.id === d.outboxEdit);
    if (m) editSheet({ title: t('Edit the message'), note: t("It hasn't been sent yet: it will be sent like this as soon as the connection is back."), value: m.text }).then((text) => {
      if (text && !editOutgoing(m.id, text)) toast(t('It has already been sent: if it is still in the queue, edit it there'));
      renderOutbox();
    });
    return;
  }
  if (d.queuedEdit) {
    const m = threadOf(hostId, threadId)?.runtime?.queued?.find((q) => q.id === d.queuedEdit);
    if (m) editSheet({ title: t('Edit the queued message'), note: t('It keeps its place: it is sent like this when its turn comes.'), value: m.text }).then((text) => {
      if (text && text !== m.text) request(hostId, { editQueued: { threadId, messageId: m.id, text } }).then((r) => { if (!r.ok) toast(r.error); });
    });
    return;
  }
  if (d.asksFold) {
    if (!app.foldedAsks.delete(d.asksFold)) app.foldedAsks.set(d.asksFold, Number(d.newest) || 0);
    save('foldedAsks', [...app.foldedAsks]);
    renderAsks();
    return;
  }
  if (d.askDone || d.askDrop) {
    const id = summaryOf(hostId, threadId)?.team?.id;
    if (id) request(hostId, { teamAsk: { teamId: id, id: Number(d.askDone ?? d.askDrop), action: d.askDone ? 'hecha' : 'descartar' } }).then((r) => { if (!r.ok) toast(r.error); });
    return;
  }
  if (d.heldSend || d.heldDrop) {
    const id = summaryOf(hostId, threadId)?.team?.id;
    if (id) request(hostId, { teamHeld: { teamId: id, id: d.heldSend ?? d.heldDrop, action: d.heldSend ? 'send' : 'discard' } }).then((r) => { if (!r.ok) toast(r.error); });
    return;
  }
  if (d.teamMemory !== undefined) { const id = summaryOf(hostId, threadId)?.team?.id; if (id) sheets.openTeamMemory(hostId, id, d.teamMemory || undefined); return; }
  if (d.teamEdit !== undefined) { const id = summaryOf(hostId, threadId)?.team?.id; if (id) sheets.openTeamEditor(hostId, id); return; }
  if (d.approve) { sendTo(hostId, Client.approve(threadId, d.approve, d.option)); return; }
  if (d.qOpt) {
    const it = thread?.items.find((i) => i.id === d.qOpt);
    const st = qState.get(d.qOpt);
    const qi = Number(d.qi), oi = Number(d.oi);
    if (!it || !st) return;
    if (it.questions[qi].multiSelect) { if (!st.picked[qi].delete(oi)) st.picked[qi].add(oi); } else st.picked[qi] = new Set([oi]);
    T.cache.get(d.qOpt)?.el.remove(); T.cache.delete(d.qOpt);
    renderTranscript();
    return;
  }
  if (d.qSend) {
    const it = thread?.items.find((i) => i.id === d.qSend);
    const st = qState.get(d.qSend);
    const answers = {};
    it.questions.forEach((q, qi) => {
      const a = st.other[qi].trim() || [...st.picked[qi]].sort().map((oi) => q.options[oi].label).join(', ');
      if (a) answers[q.question] = a;
    });
    sendTo(hostId, Client.answer(threadId, it.id, answers));
    return;
  }
  if (d.qSkip) { sendTo(hostId, Client.answer(threadId, d.qSkip, {})); return; }
  if (d.relay) { sendTo(hostId, Client.relay(threadId, d.relay, d.model)); return; }
  if (d.limitAction) { sendTo(hostId, Client.limitAction(threadId, d.limitAction)); return; }
  if (d.limitDismiss !== undefined) { sendTo(hostId, Client.limitAction(threadId, thread?.runtime?.resumeAt ? 'cancelResume' : 'cancelRelay')); return; }
  if (d.suggestion) { sendTo(hostId, Client.suggestion(threadId, d.suggestion)); return; }
  if (d.suggestOff !== undefined) {
    request(hostId, { setSettings: { settings: { suggestMode: 'off' } } }).then((r) => toast(r.ok ? t('Model suggestions turned off. Settings › Relevo suggests turns them back on.') : r.error));
    return;
  }
  if (d.queuedNow) { sendTo(hostId, Client.sendQueuedNow(threadId, d.queuedNow)); return; }
  if (d.parkedSend !== undefined || d.parkedDrop !== undefined) {
    request(hostId, { teamParked: { threadId, action: d.parkedSend !== undefined ? 'send' : 'drop' } }).then((r) => { if (!r.ok) toast(r.error); });
    return;
  }
  if (d.dequeue) { sendTo(hostId, Client.dequeue(threadId, d.dequeue)); return; }
  if (d.removeAttachment) { attachments.splice(Number(d.removeAttachment), 1); renderAttachments(); return; }
  if (d.turnUsage) { sheets.turnUsagePopover(el, JSON.parse(d.turnUsage)); return; }
  if (d.turnChanges) { sheets.openTurnDiff(hostId, threadId, d.turnChanges); return; }
  if (d.redoTree) { request(hostId, { restoreTree: { threadId, tree: d.redoTree } }).then((r) => { if (!r.ok) toast(r.error); }); return; }
  if (d.image) { sheets.imageViewer(hostId, threadId, d.image); return; }
  if (d.copyCode !== undefined) { copyText(el.closest('pre').querySelector('code').textContent, t('Copied')); return; }
});

document.addEventListener('input', (e) => {
  const d = e.target.dataset;
  if (d.qOther) {
    const st = qState.get(d.qOther);
    if (st) st.other[Number(d.qi)] = e.target.value;
    const btn = e.target.closest('.question')?.querySelector('[data-q-send]');
    const { thread } = current();
    const it = thread?.items.find((i) => i.id === d.qOther);
    if (btn && it) btn.disabled = !it.questions.every((q, qi) => st.other[qi].trim() || st.picked[qi].size);
  }
});

// MARK: - Threads in your own order: drag one (or a team, as one block) above or below another of its project

let dragging = null; // { hostId, projectId, unit }

const projectRows = (hostId, projectId) => [...document.querySelectorAll('#side-list .thread-row[data-project]')]
  .filter((r) => r.dataset.host === hostId && r.dataset.project === projectId);

function endDrag() {
  for (const el of document.querySelectorAll('.thread-row.dragging, .thread-row.drop-before, .thread-row.drop-after')) el.classList.remove('dragging', 'drop-before', 'drop-after');
  dragging = null;
}

document.addEventListener('dragstart', (e) => {
  const row = e.target.closest?.('.thread-row[draggable="true"]');
  if (!row) return;
  dragging = { hostId: row.dataset.host, projectId: row.dataset.project, unit: row.dataset.unit };
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', row.title);
  for (const el of projectRows(dragging.hostId, dragging.projectId)) if (el.dataset.unit === dragging.unit) el.classList.add('dragging');
});

document.addEventListener('dragover', (e) => {
  if (!dragging) return;
  const row = e.target.closest?.('.thread-row[data-project]');
  for (const el of document.querySelectorAll('.thread-row.drop-before, .thread-row.drop-after')) el.classList.remove('drop-before', 'drop-after');
  if (!row || row.dataset.host !== dragging.hostId || row.dataset.project !== dragging.projectId || row.dataset.unit === dragging.unit) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  // Over a team, the mark goes above its first row or below its last one.
  const rows = projectRows(dragging.hostId, dragging.projectId).filter((x) => x.dataset.unit === row.dataset.unit);
  const top = rows[0].getBoundingClientRect().top, bottom = rows.at(-1).getBoundingClientRect().bottom;
  const before = e.clientY < (top + bottom) / 2;
  (before ? rows[0] : rows.at(-1)).classList.add(before ? 'drop-before' : 'drop-after');
});

document.addEventListener('drop', (e) => {
  const mark = dragging && document.querySelector('.thread-row.drop-before, .thread-row.drop-after');
  if (!mark) { endDrag(); return; }
  e.preventDefault();
  const { hostId, projectId, unit } = dragging;
  const rows = projectRows(hostId, projectId);
  const units = [...new Set(rows.map((r) => r.dataset.unit))].filter((u) => u !== unit);
  units.splice(units.indexOf(mark.dataset.unit) + (mark.classList.contains('drop-before') ? 0 : 1), 0, unit);
  const ids = units.flatMap((u) => rows.filter((r) => r.dataset.unit === u).map((r) => r.dataset.thread));
  endDrag();
  reorderThreads(hostId, projectId, ids);
});

document.addEventListener('dragend', endDrag);

/** Saves a project's order on the host (an empty list: back to newest first), showing it here at once. */
function reorderThreads(hostId, projectId, threadIds) {
  for (const th of snap(hostId)?.threads ?? []) {
    if (th.projectId !== projectId) continue;
    const i = threadIds.indexOf(th.id);
    if (i >= 0) th.order = i; else if (!threadIds.length) delete th.order;
  }
  renderSidebar();
  request(hostId, { reorderThreads: { projectId, threadIds } }).then((r) => { if (!r.ok) toast(r.error); });
}

document.addEventListener('contextmenu', (e) => {
  const tr = e.target.closest('.thread-row');
  if (tr) { e.preventDefault(); threadContextMenu(e.clientX, e.clientY, tr.dataset.host, tr.dataset.thread); return; }
  const pr = e.target.closest('.proj-row');
  if (pr) { e.preventDefault(); projectContextMenu(e.clientX, e.clientY, pr.dataset.host, pr.dataset.project); return; }
  const th = e.target.closest('.thumb');
  if (th) {
    e.preventDefault();
    const { hostId, threadId } = current();
    showMenu({ x: e.clientX, y: e.clientY }, [
      { label: t('Open'), action: () => sheets.imageViewer(hostId, threadId, th.dataset.image) },
      { label: t('Copy image'), action: async () => sheets.copyImage(await imageData(hostId, threadId, th.dataset.image, 2400)) },
      { label: t('Copy path'), action: () => copyText(th.dataset.image, t('Path copied')) },
    ]);
  }
});

// An image or a file pasted anywhere in the window goes to the open thread's message.
document.addEventListener('paste', (e) => {
  if (!T || e.target === T.draft || e.target.closest?.('input, textarea')) return;
  const files = attachable(e.clipboardData?.files);
  if (!files.length) return;
  e.preventDefault();
  attach(files);
  T.draft.focus();
});

// Keyboard shortcuts (⌘ on the Mac → Ctrl here, ⌥ → Alt).
document.addEventListener('keydown', (e) => {
  const ctrl = e.ctrlKey || e.metaKey;
  if (!ctrl) return;
  const k = e.key.toLowerCase();
  const { hostId, threadId, thread, summary } = current();
  const run = (fn) => { e.preventDefault(); closeMenus(); fn(); };
  if (k === 'e' && e.altKey) return run(() => { const t = targetProject(); if (t) sheets.openNewTeam(t.hostId, t.projectId); });
  if (k === 'n' && e.altKey) return run(() => { const t = targetProject(); if (t) newThread(t.hostId, t.projectId, true); });
  if (k === 'n') return run(() => newThread());
  if (k === 'o') return run(() => sheets.openNewProject());
  if (k === 'r' && e.shiftKey) return run(refreshAll);
  if (k === 'u' && e.altKey) return run(() => sheets.openUsage());
  if (k === 'u' && e.shiftKey && thread?.runtime?.suggestion) return run(() => sendTo(hostId, Client.suggestion(threadId, 'accept')));
  if (k === 't' && e.altKey) return run(toggleTools);
  if (k === 's' && e.shiftKey) return run(toggleSidebar);
  if (k === ',') return run(() => sheets.openSettings());
  if (k === '.' && thread?.runtime?.isRunning) return run(() => sendTo(hostId, Client.stop(threadId)));
  if (k === 'enter' && document.activeElement !== T?.draft) {
    const pending = thread?.items.find((i) => i.kind === 'approval' && !i.resolution && !i.questions?.length);
    const allow = pending?.options?.find((o) => o.isAllow);
    if (allow) return run(() => sendTo(hostId, Client.approve(threadId, pending.id, allow.id)));
  }
  if (/^[1-9]$/.test(e.key) && !e.shiftKey && !e.altKey) {
    const qa = projectOf(hostId, summary?.projectId)?.quickActions?.[Number(e.key) - 1];
    if (qa) return run(() => sheets.runQuickAction(hostId, threadId, qa));
  }
});

// Sidebar resizing (min 240, max 380).
(() => {
  const handle = $('#resizer');
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const move = (ev) => { app.sidebarWidth = Math.max(240, Math.min(380, ev.clientX)); $('#sidebar').style.width = `${app.sidebarWidth}px`; };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); save('sidebarWidth', app.sidebarWidth); };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  });
})();

// MARK: - Notifications
// What needs you: an agent asking for permission or a question (any agent, a team's included), and the
// orchestrator talking to you (a question, the goal reached, the team paused). Team members finishing turns
// don't notify: the orchestrator handles that. Plain threads notify when they finish, as before.
// Inside the native Mac app (window.webkit.messageHandlers.relevo) the notifications are the system's.

const native = () => window.webkit?.messageHandlers?.relevo;
/** The «Notifications» switch (the host's `notify` setting) each kind of attention belongs to. */
const NOTIFY_GROUP = { pedir: 'pedir', guard: 'permiso', parado: 'parado', pausa: 'parado', auditoria: 'auditoria' };
// The titles are English: translated where they are shown, with t().
const ATTENTION = { parado: 'The team has stopped', pedir: 'The orchestrator asks you for something', guard: 'A permission is waiting for your decision', orquestador: 'The orchestrator writes to you', fin: 'Goal reached', pausa: 'Team paused', presupuesto: 'Team budget exceeded', resumen: 'Daily team summary', auditoria: 'Team audit' };

function notifyChanges(hostId) {
  // A host that knows <relevo:pedir> says when you're needed: only that and the permissions that reach you
  // (a member's own permission goes to the orchestrator first). Older hosts: everything, as before.
  const asks = (snap(hostId)?.hostFeatures ?? []).includes('askUser');
  // A host with «Notifications» switches (Settings › General): what it notifies is what you turned on there.
  const kinds = (snap(hostId)?.hostFeatures ?? []).includes('notifyKinds') ? snap(hostId)?.hostSettings?.notify ?? {} : null;
  const wanted = (kind) => (kinds ? !!kinds[NOTIFY_GROUP[kind]] : !asks || ['pedir', 'guard', 'auditoria'].includes(kind));
  for (const th of snap(hostId)?.threads ?? []) {
    const key = `${hostId}/${th.id}`;
    const prev = app.notified.get(key);
    app.notified.set(key, { running: th.isRunning, approval: th.needsApproval, attention: th.attention?.at ?? null });
    if (!prev) continue;
    const here = !document.hidden && document.hasFocus() && app.sel?.host === hostId && app.sel?.thread === th.id;
    if (here) continue;
    const role = th.team?.role;
    const who = th.team ? `${th.team.name} · ` : '';
    if (!prev.approval && th.needsApproval && (!asks || !role || role === 'orchestrator') && (!kinds || kinds.permiso)) notify(hostId, th, `${who}${t('Needs your answer')}`, th.title);
    else if (th.attention && th.attention.at !== prev.attention && wanted(th.attention.kind)) notify(hostId, th, ATTENTION[th.attention.kind] ? t(ATTENTION[th.attention.kind]) : t('The team needs you'), th.attention.text);
    else if (!asks && !role && prev.running && !th.isRunning && !th.needsApproval) notify(hostId, th, th.title, (th.preview ?? '').slice(0, 140));
  }
  if (kinds ? !kinds.hito : asks) { reportStatus(); return; }
  // A milestone reached: good news worth a notification (on a host with «Notifications», if you turned that on).
  for (const team of snap(hostId)?.hostTeams ?? []) {
    const key = `${hostId}/team/${team.id}`;
    const done = (team.milestones ?? []).filter((m) => m.done).map((m) => m.id);
    const prev = app.notified.get(key);
    app.notified.set(key, done);
    if (!prev) continue;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    const th = lead && (snap(hostId)?.threads ?? []).find((x) => x.id === lead.threadId);
    for (const m of (team.milestones ?? []).filter((x) => x.done && !prev.includes(x.id))) {
      if (th) notify(hostId, th, t('Milestone reached ({done}/{total})', { done: done.length, total: team.milestones.length }), m.text);
    }
  }
  reportStatus();
}

function notify(hostId, t, title, body) {
  // With the window in front (another thread open): a toast in the window is enough.
  if (!document.hidden && document.hasFocus() && !native()) { toast(`${title}: ${body}`.slice(0, 160)); return; }
  if (native()) { native().postMessage({ type: 'notify', title, body, hostId, threadId: t.id }); return; }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(title, { body, icon: 'icon.png', tag: `${hostId}/${t.id}` });
  n.onclick = () => { window.focus(); select(hostId, t.id); n.close(); };
}

/** For the native Mac app's menu bar: agents working, waiting for you, and messages for you. */
function reportStatus() {
  if (!native()) return;
  let working = 0, waiting = 0, attention = 0;
  const hosts = [];
  for (const [hostId, h] of app.hosts) {
    const threads = snap(hostId)?.threads ?? [];
    working += threads.filter((t) => t.isRunning || t.isWaiting).length;
    waiting += threads.filter((t) => t.needsApproval).length;
    attention += threads.filter((t) => t.attention).length;
    hosts.push({ id: hostId, name: nameOf(h), state: h.info.state });
  }
  native().postMessage({ type: 'status', working, waiting, attention, hosts });
}
/** The native app opens a thread from a notification. */
window.relevoOpen = (hostId, threadId) => { if (host(hostId)) select(hostId, threadId); };

document.addEventListener('click', () => { if (!native() && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission(); }, { once: true });

// The relay countdown and relative times move on their own.
setInterval(() => { if (current().thread?.runtime?.pendingRelay) { T.sig.banner = null; renderBanner(); } }, 1000);
setInterval(() => renderSidebar(), 60_000);

localizePage();
connect();
render();
