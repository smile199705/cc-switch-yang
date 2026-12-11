import fs from 'node:fs';
import path from 'node:path';
import { settings, stateDir, atomicWrite } from './runtime.mjs';
import { labels, domain, launchctl, enableAgent, reconcileProviders, reconcileCatalog, health } from './guard.mjs';
import { selfCheck } from './core.mjs';

const action = process.argv[2] ?? 'status';
const config = settings();
if (action === 'status' || action === 'verify') {
  let guard = null;
  try { guard = JSON.parse(fs.readFileSync(path.join(stateDir, 'guard.json'), 'utf8')); } catch {}
  console.log(JSON.stringify({ paused: fs.existsSync(path.join(stateDir, 'paused')), proxy: await health(config.port), guard, local_self_check: selfCheck() }, null, 2));
} else if (action === 'stop') {
  atomicWrite(path.join(stateDir, 'paused'), 'paused by user\n');
  for (const which of ['guard', 'proxy']) {
    launchctl(['disable', `${domain()}/${labels[which]}`]);
    launchctl(['bootout', `${domain()}/${labels[which]}`]);
  }
  console.log('保活已暂停；兼容入口已停止。resume 可恢复。');
} else if (action === 'resume') {
  try { fs.unlinkSync(path.join(stateDir, 'paused')); } catch {}
  enableAgent('proxy'); enableAgent('guard');
  console.log('保活已启用。');
} else if (action === 'start-proxy') {
  enableAgent('proxy');
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (await health(config.port, 1000)) { console.log('兼容代理健康检查通过。'); process.exit(0); }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('proxy_health_check_failed_routes_not_changed');
} else if (action === 'restart') {
  if (fs.existsSync(path.join(stateDir, 'paused'))) throw new Error('service_paused_run_resume_first');
  launchctl(['kickstart', '-k', `${domain()}/${labels.proxy}`]);
  console.log('兼容代理已重启。');
} else if (action === 'reconcile') {
  console.log(JSON.stringify({ providers: reconcileProviders(config), catalog: reconcileCatalog(config) }));
} else if (action === 'restore-routes') {
  console.log(JSON.stringify(reconcileProviders(config, true)));
} else {
  console.error('Usage: cc-switch-compat status|verify|stop|resume|restart|reconcile|restore-routes'); process.exitCode = 2;
}
