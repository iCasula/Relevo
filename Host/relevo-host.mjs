#!/usr/bin/env node
// Relevo host: runs agents on a headless machine (e.g. a Linux mini PC) and serves them to Relevo Companion
// on the iPhone, next to the Mac app. Usage:
//   relevo-host.mjs [serve]   start serving (systemd runs this on Linux, a scheduled task on Windows)
//   relevo-host.mjs pair      print the pairing link for the iPhone
//   relevo-host.mjs login [claude|codex|<subscription name>]   sign in for this host (interactive; Codex uses a device code)
//   relevo-host.mjs status    login, limits and models of each agent, without calling a model
//   relevo-host.mjs update [--check | <tag> | main]   install the newest signed release (vX.Y.Z) from GitHub, or the
//                             one given (main: the development branch, unsigned); the service restarts with it
//                             once no agent is working (--now: right away); --check only says whether there's one
//   relevo-host.mjs rollback  put back the version installed before the last update
//   relevo-host.mjs app [--url]   open the desktop app (with RELEVO_UI_PORT set), or print its link
//   relevo-host.mjs desktop [--url]   the desktop app alone, to manage hosts on other machines (no agents here)
//   relevo-host.mjs logs [n]  last lines of <data>/logs/host.log (where the supervisor writes; on Linux, journalctl)
//
// Settings come from the environment and from `host.env` next to the program's folder (<base>/host.env for
// <base>/app/relevo-host.mjs, as the installers lay it out), or the file in RELEVO_ENV_FILE. All optional:
//   RELEVO_HOST_DATA   data folder: state, transcripts, Claude Code config, temp and caches (default ~/.relevo-host)
//   RELEVO_PROJECTS    folder whose subfolders are the projects (default $RELEVO_HOST_DATA/projects)
//   RELEVO_HOST_NAME   name shown on the iPhone (default: hostname)
//   RELEVO_PORT        TCP port (default 47820)
//   RELEVO_CLAUDE      path to the `claude` CLI (default: ~/.local/bin/claude or PATH)
//   RELEVO_CLAUDE_CONFIG  Claude Code config folder for this host (default $RELEVO_HOST_DATA/claude-config)
//   RELEVO_CODEX       path to the `codex` CLI (default: ~/.local/bin/codex or PATH)
//   RELEVO_CODEX_HOME  Codex's folder for this host (default $RELEVO_HOST_DATA/codex-home)
//   RELEVO_PROVIDERS   agents to offer, in order (default "claude,codex"; those without a CLI are left out)
//   RELEVO_MAX_AGENTS  agent processes alive at once (default 2)
//   RELEVO_MIN_FREE_GB_DATA / RELEVO_MIN_FREE_GB_PROJECTS   refuse to start a turn below this (default 1 / 2)
//   RELEVO_FAKE_AGENT=1  echo agent for tests (no Claude calls)
//   RELEVO_REPO        GitHub repository updates come from (default iCasula/Relevo)
//   RELEVO_UI_PORT     serve the desktop app on 127.0.0.1:<port> (the Windows installer sets 47821; off by default)
//   RELEVO_SUPERVISE   1: `serve` restarts its worker when it exits or after an update, logging to
//                      <data>/logs/host.log (default on Windows, where no systemd does it)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { Host, PROVIDERS } from './lib/host.mjs';
import { isWindows, findCLI, spawnCLI, killTree, requestControl, watchControl, loadEnvFile, openAppWindow } from './lib/platform.mjs';
import { Gateway } from './lib/remote.mjs';
import { startUIServer, closeUIServer, uiToken, appURL } from './lib/ui-server.mjs';
import { DEFAULT_REPO, checkForUpdate, installVersion, installedVersion, latestTag, restoreProgram, PENDING_MARKER } from './lib/updater.mjs';
import { t } from './lib/i18n.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const APP_DIR = path.dirname(SCRIPT);
const RESTART_EXIT_CODE = 75;
loadEnvFile(process.env.RELEVO_ENV_FILE ?? path.join(APP_DIR, '..', 'host.env'));

function config() {
  const env = process.env;
  const dataDir = path.resolve(env.RELEVO_HOST_DATA ?? path.join(os.homedir(), '.relevo-host'));
  // A path set in host.env wins when it exists; otherwise the CLI is looked for (again on every check, so
  // one installed after the host started is found without restarting it).
  const cli = (name, override, hints = []) => {
    if (override && fs.existsSync(override)) return override;
    return findCLI(name, hints) ?? override ?? null;
  };
  const findBins = () => ({
    claude: cli('claude', env.RELEVO_CLAUDE, ['Claude']), codex: cli('codex', env.RELEVO_CODEX, ['Codex']),
    gemini: cli('gemini', env.RELEVO_GEMINI), antigravity: cli('agy', env.RELEVO_AGY, ['Antigravity', 'antigravity-cli', 'Google\\Antigravity']),
    grok: cli('grok', env.RELEVO_GROK), opencode: cli('opencode', env.RELEVO_OPENCODE, ['OpenCode']),
  });
  const bins = findBins();
  const c = {
    dataDir,
    threadsDir: path.join(dataDir, 'threads'),
    claudeConfigDir: path.resolve(env.RELEVO_CLAUDE_CONFIG ?? path.join(dataDir, 'claude-config')),
    codexHome: path.resolve(env.RELEVO_CODEX_HOME ?? path.join(dataDir, 'codex-home')),
    tmpDir: path.join(dataDir, 'tmp'),
    cacheDir: path.join(dataDir, 'cache'),
    projectsRoot: path.resolve(env.RELEVO_PROJECTS ?? path.join(dataDir, 'projects')),
    name: env.RELEVO_HOST_NAME ?? os.hostname(),
    port: Number(env.RELEVO_PORT ?? 47820),
    bins,
    findBins,
    providers: (env.RELEVO_PROVIDERS ?? 'claude,codex,antigravity').split(',').map((p) => p.trim())
      .filter((p) => PROVIDERS[p] && (bins[p] || env.RELEVO_FAKE_AGENT === '1'))
      .map((provider) => ({ provider, bin: bins[provider] ?? provider })),
    maxAgents: Number(env.RELEVO_MAX_AGENTS ?? 2),
    minFreeDataBytes: Number(env.RELEVO_MIN_FREE_GB_DATA ?? 1) * 1e9,
    minFreeProjectsBytes: Number(env.RELEVO_MIN_FREE_GB_PROJECTS ?? 2) * 1e9,
    fakeAgent: env.RELEVO_FAKE_AGENT === '1',
    uiPort: Number(env.RELEVO_UI_PORT ?? 0),
    version: installedVersion(APP_DIR),
    // Only the service writes the state; commands such as `pair` just read it.
    readOnly: (process.argv[2] ?? 'serve') !== 'serve',
    uiDir: path.join(APP_DIR, 'ui'),
  };
  // Everything the agents write outside the project goes to the data folder, never to the system disk:
  // Claude Code's config and transcripts, temp files and the caches of the tools they run.
  c.agentEnv = {
    ...env,
    CLAUDE_CONFIG_DIR: c.claudeConfigDir,
    CODEX_HOME: c.codexHome,
    TMPDIR: c.tmpDir,
    ...(isWindows ? { TEMP: c.tmpDir, TMP: c.tmpDir } : {}),
    XDG_CACHE_HOME: c.cacheDir,
    npm_config_cache: path.join(c.cacheDir, 'npm'),
    UV_CACHE_DIR: path.join(c.cacheDir, 'uv'),
    PIP_CACHE_DIR: path.join(c.cacheDir, 'pip'),
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
  };
  return c;
}

const cfg = config();
const command = process.argv[2] ?? 'serve';

switch (command) {
  case 'serve': {
    if ((process.env.RELEVO_SUPERVISE ?? (isWindows ? '1' : '0')) === '1') { supervise(); break; }
    const host = new Host(cfg);
    host.listen();
    let gateway = null;
    if (cfg.uiPort) {
      // The desktop app: this host and every other paired one, on a page served to this machine only.
      gateway = new Gateway({ dataDir: cfg.dataDir, localLink: host.pairing, device: t('Desktop ({host})', { host: os.hostname() }), version: installedVersion(APP_DIR), log: (m) => host.log(m) });
      gateway.start();
      startUIServer({ port: cfg.uiPort, dataDir: cfg.dataDir, uiDir: cfg.uiDir, gateway, log: (m) => host.log(m) });
    }
    host.log(`data ${cfg.dataDir} · projects ${cfg.projectsRoot} · ${cfg.providers.map((p) => `${p.provider} ${p.bin}`).join(' · ')}${cfg.fakeAgent ? ' (fake agent)' : ''}`);
    const stop = (code = 0) => {
      gateway?.stop();
      for (const s of host.agents.values()) s.close(true);
      host.flush();
      process.exit(code);
    };
    // One bad message or timer mustn't take every running turn down with it.
    process.on('uncaughtException', (e) => host.log(`uncaught: ${e.stack ?? e}`));
    process.on('unhandledRejection', (e) => host.log(`unhandled rejection: ${e?.stack ?? e}`));
    process.on('SIGTERM', () => stop());
    process.on('SIGINT', () => stop());
    const refresh = (why) => { host.log(`${why}: probing the accounts again`); host.refreshUsage(); };
    if (!isWindows) process.on('SIGHUP', () => refresh('SIGHUP'));
    // `relevo-host login` asks for a probe so the iPhone sees the new session at once; `update` for a restart
    // (the supervisor or systemd starts the new version).
    // An update restarts the service only when no agent is working or waiting (see Host.restartWhenIdle).
    const restartForUpdate = (version) => host.restartWhenIdle(version, () => { host.log('agents idle: restarting for the update'); stop(RESTART_EXIT_CODE); });
    watchControl(cfg.dataDir, {
      refresh: () => refresh('login'),
      restart: () => restartForUpdate(installedVersion(APP_DIR)),
      restartNow: () => { host.log('restarting now, as asked'); stop(RESTART_EXIT_CODE); },
    });
    // New release tags are looked for at start and every 6 h, and one is installed on request: from this
    // machine's window or from any paired device (the Mac's window, the iPhone). The supervisor or systemd then
    // starts the new version.
    const repo = process.env.RELEVO_REPO ?? DEFAULT_REPO;
    const setUpdate = (u) => { host.setUpdate(u); gateway?.setUpdate(host.update); };
    const check = async () => {
      try { setUpdate({ ...(await checkForUpdate({ appDir: APP_DIR, repo })), error: null }); } catch (e) {
        setUpdate({ checkedAt: Date.now() / 1000, error: t("Couldn't check for updates: {error}", { error: e.message }) });
      }
    };
    const restartNow = () => { host.log('restarting now, as asked'); stop(RESTART_EXIT_CODE); };
    const apply = async () => {
      const target = host.update?.latest;
      if (!target || host.update?.applying) return;
      setUpdate({ applying: true, error: null });
      try {
        const r = await installVersion({ appDir: APP_DIR, ref: target, repo });
        host.log(`updated to ${r.version}`);
        setUpdate({ applying: false, available: false, pendingRestart: { version: r.version, busy: host.busyAgents() } });
        restartForUpdate(r.version);
      } catch (e) {
        setUpdate({ applying: false, error: t('The update failed: {error}', { error: e.message }) });
      }
    };
    host.updater = { check, apply, restartNow };
    host.setUpdate({ current: installedVersion(APP_DIR) });
    if (gateway) { gateway.onCheckUpdate = check; gateway.onApplyUpdate = apply; gateway.onRestartNow = restartNow; }
    // Everyone sees how many agents the restart is waiting for.
    setInterval(() => {
      const p = host.pendingRestart;
      if (!p) return;
      const busy = host.busyAgents();
      if (host.update?.pendingRestart?.busy !== busy || host.update?.pendingRestart?.version !== p.version) {
        setUpdate({ applying: false, available: false, pendingRestart: { version: p.version, busy } });
      }
    }, 1500).unref();
    // Not with the stand-in agent (tests): those never reach for the network on their own.
    if (gateway || !cfg.fakeAgent) {
      setTimeout(check, 5000).unref();
      setInterval(check, 6 * 3600_000).unref();
    }
    // Up for a minute after an update: the new version works, the supervisor needn't put the old one back.
    setTimeout(() => fs.rmSync(path.join(APP_DIR, PENDING_MARKER), { force: true }), 60_000).unref();
    // Under the supervisor: if it's gone (a scheduled task stopped by force), don't stay behind holding the port.
    const parent = Number(process.env.RELEVO_SUPERVISOR_PID);
    if (parent > 0) setInterval(() => { try { process.kill(parent, 0); } catch { stop(); } }, 5000).unref();
    break;
  }
  case 'pair': {
    const host = new Host(cfg);
    console.log(host.pairing);
    break;
  }
  case 'login': {
    // A subscription by provider (the first of that kind) or by its name, as listed in Settings › Subscriptions.
    const host = new Host(cfg);
    const want = (process.argv[3] ?? '').toLowerCase();
    const loginable = host.accounts.filter((a) => a.loginArgs);
    const account = loginable.find((a) => a.provider === want || a.name.toLowerCase() === want) ?? (want ? null : loginable[0]);
    if (!account) {
      console.error(`Unknown subscription: ${want || '(none)'}. Available: ${loginable.map((a) => `${a.provider} («${a.name}»)`).join(', ') || 'none'}`);
      process.exit(2);
    }
    const second = host._secondSubscription(account);
    if (second) {
      console.error(`${account.name}: Relevo runs one subscription per provider, and «${second.name}» is already this host's. Plan limits are meant for one person's ordinary use.`);
      process.exit(2);
    }
    fs.mkdirSync(account.home, { recursive: true });
    account.prepare?.();
    if (!account.bin) { console.error(t('{name}: program not found (set its path in Settings › Subscriptions › Program).', { name: account.name })); process.exit(1); }
    console.log(`${account.name} login for this host (${account.home}).`);
    if (account.loginInTerminal) console.log('Open the link it shows, sign in, and paste the code here if it asks for one. The sign-in happens between you and the provider: Relevo only starts its program.');
    const child = spawnCLI(account.bin, account.loginArgs, { env: account.env, stdio: 'inherit' });
    child.on('error', (e) => { console.error(e.message); process.exit(1); });
    // agy never exits after signing in: done when its login file is written.
    const since = Date.now();
    let signedIn = false;
    if (account.loginDone) {
      setInterval(() => {
        if (signedIn || !account.loginDone(since)) return;
        signedIn = true;
        setTimeout(() => killTree(child), 1500);
      }, 1500).unref();
    }
    child.on('exit', (code) => {
      if (signedIn) {
        requestControl(cfg.dataDir, 'refresh');
        console.log(`\nSigned in to ${account.name}. The running service picks up the session now; you can close this window.`);
        process.exit(0);
      }
      if (code === 0) {
        requestControl(cfg.dataDir, 'refresh');
        console.log('The running service will pick up the new session.');
      }
      process.exit(code ?? 0);
    });
    break;
  }
  case 'status': {
    const host = new Host(cfg);
    for (const a of host.accounts) {
      const s = !a.bin && !a.usesAPIKey ? { error: 'program not found' } : await a.probe({ bin: a.bin, env: a.env, cwd: cfg.dataDir });
      console.log(`${a.name} (${a.kind}): ${JSON.stringify({ ...s, models: s.models?.map((m) => m.id) }, null, 2)}`);
    }
    break;
  }
  case 'update': {
    // Release tags (vX.Y.Z) by default; `main` or a given tag on request; `--check` only says what's there.
    const repo = process.env.RELEVO_REPO ?? DEFAULT_REPO;
    const arg = process.argv.slice(3).find((a) => a !== '--now');
    try {
      if (arg === '--check') {
        const u = await checkForUpdate({ appDir: APP_DIR, repo });
        console.log(u.available ? `Update available: ${u.current} → ${u.latest} (relevo-host update)` : `Up to date: ${u.current}${u.latest ? ` (latest tag ${u.latest})` : ' (the repository has no release tags)'}`);
        break;
      }
      const ref = arg ?? await latestTag(repo);
      if (!ref) throw new Error('there are no signed releases yet (use «relevo-host update main» for the development branch)');
      if (ref === 'main' || !/^v?\d+\.\d+\.\d+$/.test(ref)) console.log(`Warning: ${ref} is a branch, not a signed release.`);
      const r = await installVersion({ appDir: APP_DIR, ref, repo, allowUnsigned: true });
      console.log(`Installed ${r.version} from ${repo} (${r.files} files; ${r.from} kept for «relevo-host rollback»).`);
    } catch (e) {
      console.error(`Update failed: ${e.message}`);
      process.exitCode = 1;
    }
    if (!process.exitCode) {
      // The running service restarts itself once no agent is working (systemd and the supervisor start it again).
      requestControl(cfg.dataDir, process.argv.includes('--now') ? 'restartNow' : 'restart');
      console.log(process.argv.includes('--now') ? 'The running service restarts with the new version in a few seconds.'
        : 'The running service restarts with the new version as soon as no agent is working (or now with --now).');
    }
    break;
  }
  case 'rollback': {
    if (!restoreProgram(APP_DIR)) { console.error('There is no previous version to go back to.'); process.exit(1); }
    console.log(`Back to ${installedVersion(APP_DIR)}.`);
    requestControl(cfg.dataDir, 'restartNow');
    break;
  }
  case 'app': {
    if (!cfg.uiPort) { console.error('The desktop app is off: set RELEVO_UI_PORT (e.g. 47821) in host.env and restart the service.'); process.exit(2); }
    const url = appURL(cfg.uiPort, uiToken(cfg.dataDir));
    if (process.argv[3] === '--url') { console.log(url); break; }
    if (!openAppWindow(url)) console.log(`Open ${url}`);
    break;
  }
  case 'desktop': {
    // The desktop app alone, for a machine that only manages hosts elsewhere (a Mac looking after a Windows
    // PC, a laptop and a server…): the same window, connected to the hosts paired in Settings, no agents here.
    // `desktop` opens the window (starting the background part if it isn't running); `--url` prints the link.
    const dataDir = path.resolve(process.env.RELEVO_DESKTOP_DATA ?? path.join(os.homedir(), '.relevo-desktop'));
    const port = Number(process.env.RELEVO_DESKTOP_PORT ?? 47822);
    fs.mkdirSync(dataDir, { recursive: true });
    const url = appURL(port, uiToken(dataDir));
    const up = () => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
    if (process.argv[3] === '--serve') { serveDesktop({ dataDir, port }); break; }
    if (process.argv[3] === '--url') { console.log(url); break; }
    if (!(await up())) {
      fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
      const out = fs.openSync(path.join(dataDir, 'logs', 'desktop.log'), 'a');
      spawn(process.execPath, [SCRIPT, 'desktop', '--serve'], { detached: true, stdio: ['ignore', out, out], windowsHide: true, env: process.env }).unref();
      for (let i = 0; i < 40 && !(await up()); i++) await new Promise((r) => setTimeout(r, 150));
    }
    if (!openAppWindow(url)) console.log(`Open ${url}`);
    break;
  }
  case 'logs': {
    const file = path.join(cfg.dataDir, 'logs', 'host.log');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { console.error(`No log yet at ${file}${isWindows ? '' : ' (under systemd: journalctl --user -u relevo-host)'}`); process.exit(1); }
    console.log(text.trimEnd().split('\n').slice(-Number(process.argv[3] ?? 50)).join('\n'));
    break;
  }
  default:
    console.error('usage: relevo-host.mjs [serve|pair|login|status|update|rollback|app|desktop|logs]');
    process.exit(2);
}

/** The background part of `desktop`: the window's page and its connections to the paired hosts, and updates. */
function serveDesktop({ dataDir, port }) {
  const log = (m) => console.log(`[relevo-desktop] ${m}`);
  const gateway = new Gateway({ dataDir, localLink: null, device: t('Desktop ({host})', { host: os.hostname() }), version: installedVersion(APP_DIR), log });
  gateway.start();
  const server = startUIServer({ port, dataDir, uiDir: path.join(APP_DIR, 'ui'), gateway, log });
  // Right after an update the process this one replaces may still hold the port for a moment: try again.
  let busyTries = 0;
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE' && busyTries++ < 20) { setTimeout(() => server.listen(port, '127.0.0.1'), 250); return; }
    log(`can't serve on :${port}: ${e.message}`); process.exit(1);
  });
  // No agents here, so an update restarts right away: this process makes way for a new one.
  const restart = () => {
    gateway.stop();
    closeUIServer(server, gateway, () => {
      spawn(process.execPath, [SCRIPT, 'desktop', '--serve'], { detached: true, stdio: 'inherit', windowsHide: true, env: process.env }).unref();
      process.exit(0);
    });
  };
  const repo = process.env.RELEVO_REPO ?? DEFAULT_REPO;
  const check = async () => {
    try { gateway.setUpdate(await checkForUpdate({ appDir: APP_DIR, repo })); } catch (e) {
      gateway.setUpdate({ ...gateway.update, checkedAt: Date.now() / 1000, error: t("Couldn't check for updates: {error}", { error: e.message }) });
    }
  };
  gateway.onCheckUpdate = check;
  gateway.onRestartNow = restart;
  gateway.onApplyUpdate = async () => {
    const target = gateway.update.latest;
    if (!target || gateway.update.applying) return;
    gateway.setUpdate({ ...gateway.update, applying: true, error: null });
    try {
      const r = await installVersion({ appDir: APP_DIR, ref: target, repo });
      log(`updated to ${r.version}; restarting`);
      gateway.setUpdate({ ...gateway.update, applying: false, available: false, pendingRestart: { version: r.version, busy: 0 } });
      setTimeout(restart, 500);
    } catch (e) {
      gateway.setUpdate({ ...gateway.update, applying: false, error: t('The update failed: {error}', { error: e.message }) });
    }
  };
  setTimeout(check, 5000).unref();
  setInterval(check, 6 * 3600_000).unref();
  process.on('SIGTERM', () => { gateway.stop(); process.exit(0); });
}

/**
 * Keeps a `serve` worker running, as systemd does on Linux: it starts it again when it exits (at once after an
 * update, backing off if it keeps failing) and appends its output to <data>/logs/host.log.
 */
function supervise() {
  const logDir = path.join(cfg.dataDir, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'host.log');
  const marker = path.join(APP_DIR, PENDING_MARKER);
  let child = null, stopping = false, failures = 0, failedAfterUpdate = 0;
  const log = (line) => {
    try {
      if (fs.statSync(logFile).size > 5e6) fs.renameSync(logFile, `${logFile}.1`);
    } catch {}
    try { fs.appendFileSync(logFile, line); } catch {}
    // Under systemd the journal gets it too; on Windows nobody reads stdout.
    if (!isWindows) process.stdout.write(line);
  };
  const start = () => {
    const startedAt = Date.now();
    child = spawn(process.execPath, [SCRIPT, 'serve'], {
      env: { ...process.env, RELEVO_SUPERVISE: '0', RELEVO_SUPERVISOR_PID: String(process.pid) },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    child.stdout.on('data', (d) => log(d.toString()));
    child.stderr.on('data', (d) => log(d.toString()));
    child.on('exit', (code) => {
      if (stopping) process.exit(0);
      const quick = Date.now() - startedAt < 30_000;
      failures = code === RESTART_EXIT_CODE ? 0 : quick ? failures + 1 : 0;
      // A version just installed that keeps dying at start: put the previous one back.
      if (code !== RESTART_EXIT_CODE && quick && fs.existsSync(marker)) {
        failedAfterUpdate++;
        if (failedAfterUpdate >= 2 && restoreProgram(APP_DIR)) {
          log(`[supervisor] the new version doesn't start: back to ${installedVersion(APP_DIR)}\n`);
          failedAfterUpdate = 0;
          failures = 0;
        }
      }
      const delay = code === RESTART_EXIT_CODE ? 500 : Math.min(60_000, 2000 * 2 ** failures);
      log(`[supervisor] worker exited (${code}); starting it again in ${delay / 1000} s\n`);
      setTimeout(start, delay);
    });
  };
  const stop = () => { stopping = true; killTree(child); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  console.log(`relevo-host: logging to ${logFile}`);
  start();
}
