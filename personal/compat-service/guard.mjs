import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { patchCatalog, selfCheck } from './core.mjs';
import { settings, root, stateDir, atomicWrite, event } from './runtime.mjs';

export const labels = { proxy: 'ai.ddit.cc-switch-compat.proxy', guard: 'ai.ddit.cc-switch-compat.guard' };
export const domain = () => `gui/${process.getuid()}`;
export function launchctl(args) { return spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 20_000 }); }
export function enableAgent(which) {
  const target = `${domain()}/${labels[which]}`;
  launchctl(['enable', target]);
  if (launchctl(['print', target]).status !== 0) {
    const result = launchctl(['bootstrap', domain(), path.join(settings().launchAgentDir, `${labels[which]}.plist`)]);
    if (result.status !== 0) throw new Error('launch_agent_bootstrap_failed');
  }
  launchctl(['kickstart', target]);
}

// Only complete TOML string values on base_url lines are changed. Never touch
// keys, auth, other provider fields, comments or arbitrary matching strings.
export function replaceEndpoint(text, from, to) {
  let changes = 0;
  const result = text.replace(/^(\s*base_url\s*=\s*)(["'])([^\r\n]*?)\2(\s*(?:#.*)?)$/gm, (line, prefix, quote, url, suffix) => {
    if (url.replace(/\/$/, '') !== from.replace(/\/$/, '')) return line;
    changes++; return `${prefix}${quote}${to}${quote}${suffix}`;
  });
  return { text: result, changes };
}

export function reconcileProviders(config, restore = false) {
  const db = new DatabaseSync(config.databasePath);
  db.exec('PRAGMA busy_timeout=2000');
  let changed = 0, matched = 0;
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const id of config.managedProviderIds) {
      const row = db.prepare("SELECT settings_config FROM providers WHERE id=? AND app_type='codex'").get(id);
      if (!row) continue;
      const value = JSON.parse(row.settings_config);
      if (typeof value.config !== 'string') continue;
      const before = restore ? config.localBaseUrl : config.upstream;
      const after = restore ? config.upstream : config.localBaseUrl;
      const edit = replaceEndpoint(value.config, before, after);
      if (edit.changes) {
        value.config = edit.text;
        db.prepare("UPDATE providers SET settings_config=? WHERE id=? AND app_type='codex' AND settings_config=?").run(JSON.stringify(value), id, row.settings_config);
        changed++;
      }
      if (value.config.includes(config.localBaseUrl)) matched++;
      for (const endpoint of db.prepare("SELECT id,url FROM provider_endpoints WHERE provider_id=? AND app_type='codex'").all(id)) {
        if (endpoint.url.replace(/\/$/, '') === before.replace(/\/$/, '')) db.prepare('UPDATE provider_endpoints SET url=? WHERE id=? AND url=?').run(after, endpoint.id, endpoint.url);
      }
    }
    db.exec('COMMIT');
    return { changed, configured: matched, expected: config.managedProviderIds.length };
  } catch (err) { try { db.exec('ROLLBACK'); } catch {} throw err; }
  finally { db.close(); }
}

function isManagedSingleProvider(config) {
  try {
    const text = fs.readFileSync(config.codexConfigPath, 'utf8');
    const provider = text.split(/^\s*\[/m)[0].match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1];
    if (!provider) return false;
    let active = false, block = '';
    for (const line of text.split('\n')) {
      const section = line.match(/^\s*\[([^\]]+)\]/)?.[1];
      if (section) active = section === `model_providers.${provider}` || section === `model_providers."${provider}"`;
      else if (active) block += line + '\n';
    }
    return replaceEndpoint(block, config.localBaseUrl, config.upstream).changes > 0;
  } catch { return false; }
}

export function reconcileCatalog(config) {
  const before = fs.readFileSync(config.catalogPath, 'utf8');
  const catalog = JSON.parse(before);
  const result = patchCatalog(catalog, config.managedCatalogPrefixes, isManagedSingleProvider(config));
  if (result.changes && !atomicWrite(config.catalogPath, catalog, before)) return { ...result, retry: true };
  if (result.changes) event('catalog_repaired', { ...result });
  return result;
}

export function health(port, timeout = 3000) {
  return new Promise(resolve => {
    const req = http.get({ hostname: '127.0.0.1', port, path: '/healthz', timeout }, response => {
      let data = '';
      response.on('data', chunk => { data += chunk; if (data.length > 8192) req.destroy(); });
      response.on('end', () => {
        try { const value = JSON.parse(data); resolve(response.statusCode === 200 && value.service === 'cc-switch-compat' && value.self_check === true ? value : null); } catch { resolve(null); }
      });
      response.on('error', () => resolve(null));
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}
function listening(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = value => { socket.destroy(); resolve(value); };
    socket.setTimeout(2000);
    socket.once('connect', () => done(true)); socket.once('error', () => done(false)); socket.once('timeout', () => done(false));
  });
}

async function main() {
  const config = settings();
  let proxyFailures = 0, ccFailures = 0, lastCCLaunch = 0, lastVersion = '', busy = false;
  const status = { service: 'cc-switch-compat-guard', pid: process.pid, started_at: new Date().toISOString(), local_only_checks: true };
  const paused = () => fs.existsSync(path.join(stateDir, 'paused'));
  function catalogCheck() {
    if (paused()) return;
    try { status.catalog = reconcileCatalog(config); status.catalog_error = null; }
    catch (err) { status.catalog_error = err.code ?? 'catalog_not_ready'; }
  }
  async function check() {
    if (busy) return;
    busy = true;
    try {
      status.paused = paused();
      if (status.paused) return;
      selfCheck();
      catalogCheck();
      try {
        status.providers = reconcileProviders(config);
        status.provider_error = null;
        if (status.providers.changed) { status.cc_switch_reload_needed = true; event('provider_route_repaired', { count: status.providers.changed }); }
      } catch (err) { status.provider_error = err.code ?? 'provider_config_unavailable'; }
      const proxy = await health(config.port);
      status.proxy = proxy; proxyFailures = proxy ? 0 : proxyFailures + 1;
      status.proxy_failures = proxyFailures;
      if (proxyFailures >= 2) {
        enableAgent('proxy');
        const result = launchctl(['kickstart', '-k', `${domain()}/${labels.proxy}`]);
        event('proxy_health_restart', { success: result.status === 0 });
        proxyFailures = 0;
      }
      status.cc_switch_listening = await listening(config.ccSwitchPort);
      ccFailures = status.cc_switch_listening ? 0 : ccFailures + 1;
      if (ccFailures >= 2 && config.keepCCSwitchAlive && Date.now() - lastCCLaunch > 60_000 && fs.existsSync(config.ccSwitchApp)) {
        const result = spawnSync('/usr/bin/open', ['-g', '-a', config.ccSwitchApp], { timeout: 15_000 });
        lastCCLaunch = Date.now();
        event('cc_switch_reopened', { success: result.status === 0 });
      }
      const plist = path.join(config.ccSwitchApp, 'Contents/Info.plist');
      const versionStamp = fs.existsSync(plist) ? `${fs.statSync(plist).mtimeMs}:${fs.statSync(plist).size}` : 'missing';
      if (versionStamp !== lastVersion) {
        const result = spawnSync('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], { encoding: 'utf8', timeout: 3000 });
        status.cc_switch_version = result.status === 0 ? result.stdout.trim().slice(0, 64) : 'unavailable';
        status.upgrade_check = { time: new Date().toISOString(), self_check: true, catalog_error: status.catalog_error };
        event(lastVersion ? 'cc_switch_version_changed' : 'guard_started', { version: status.cc_switch_version, self_check: true });
        lastVersion = versionStamp;
      }
    } catch (err) { event('guard_check_failed', { code: err.code ?? 'local_check_error' }); }
    finally {
      status.checked_at = new Date().toISOString();
      atomicWrite(path.join(stateDir, 'guard.json'), status); busy = false;
    }
  }
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  let timer;
  const watcher = fs.watch(path.dirname(config.catalogPath), (kind, name) => {
    if (!name || [path.basename(config.catalogPath), path.basename(config.codexConfigPath)].includes(String(name))) {
      clearTimeout(timer); timer = setTimeout(catalogCheck, 40);
    }
  });
  watcher.on('error', err => event('catalog_watch_failed', { code: err.code ?? 'watch_error' }));
  await check();
  setInterval(catalogCheck, 1000);
  setInterval(check, config.healthIntervalMs ?? 15_000);
  process.on('SIGTERM', () => { watcher.close(); process.exit(0); });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => { event('guard_start_failed'); process.exit(1); });
}
