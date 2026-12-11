#!/usr/bin/env python3
"""Install for the current macOS user. No credentials are embedded in this package."""
import argparse, hashlib, json, os, pathlib, plistlib, shutil, sqlite3, subprocess, sys, time, tomllib
from urllib.parse import urlsplit

SOURCE = pathlib.Path(__file__).resolve().parent
LABELS = ['ai.ddit.cc-switch-compat.proxy', 'ai.ddit.cc-switch-compat.guard']

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--home', type=pathlib.Path, default=pathlib.Path.home())
    parser.add_argument('--prepare-only', action='store_true')
    args = parser.parse_args()
    home = args.home
    root = home / 'Library/Application Support/CC-Switch-Compat'
    launchdir = home / 'Library/LaunchAgents'
    auth = home / '.codex/gateway-auth.json'
    credentials = json.loads(auth.read_text())
    upstream = credentials.get('base_url', '').rstrip('/')
    parsed = urlsplit(upstream)
    if not credentials.get('api_key') or parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise RuntimeError('需要现有的网关专用凭据与授权地址')
    node = shutil.which('node')
    if not node:
        raise RuntimeError('需要 Node.js 22.13 或更新版本')
    subprocess.run([node, '--no-warnings', '-e', 'require("node:sqlite").DatabaseSync'], check=True)
    database = home / '.cc-switch/cc-switch.db'
    connection = sqlite3.connect(f'file:{database}?mode=ro', uri=True)
    managed, backup = [], []
    for row in connection.execute("select id,name,settings_config,meta from providers where app_type='codex' and id not in ('default','codex-official')"):
        data = json.loads(row[2]); cfg = tomllib.loads(data.get('config', ''))
        meta = json.loads(row[3] or '{}')
        if meta.get('apiFormat') != 'openai_responses':
            continue
        urls = [x.get('base_url', '').rstrip('/') for x in cfg.get('model_providers', {}).values()]
        if not any(x in (upstream, 'http://127.0.0.1:15722/v1') for x in urls):
            continue
        # The gateway credential must already belong to this card; never redirect
        # a different account's traffic while silently substituting credentials.
        card_key = data.get('auth', {}).get('OPENAI_API_KEY')
        if card_key != credentials['api_key']:
            raise RuntimeError('网关账户凭据与专用凭据不同，需要先核对账户；未修改配置')
        managed.append(row[0]); backup.append({'id': row[0], 'name': row[1], 'settings_config': row[2]})
    connection.close()
    if not managed:
        raise RuntimeError('未发现匹配的网关原生 Responses 账户，未修改配置')
    catalog = home / '.codex/cc-switch-model-catalog.json'
    rows = json.loads(catalog.read_text())['models']
    # Explicitly restrict aggregation rows to the gateway card discovered above.
    prefixes = []
    for card in backup:
        name = ''.join(c.lower() if c.isascii() and c.isalnum() else '-' for c in card['name']).strip('-')
        prefix = f'ccs-{name}/'
        if any(r.get('slug', '').startswith(prefix) for r in rows):
            prefixes.append(prefix)
    if not prefixes:
        raise RuntimeError('无法确认当前聚合目录的网关账户前缀，未修改配置')
    root.mkdir(parents=True, exist_ok=True, mode=0o700); os.chmod(root, 0o700)
    for label in LABELS[::-1]:
        subprocess.run(['/bin/launchctl','bootout',f'gui/{os.getuid()}/{label}'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=False)
    def copy_atomic(source, target, mode):
        temporary=target.with_name('.'+target.name+'.install-tmp')
        shutil.copy2(source,temporary);temporary.chmod(mode);temporary.replace(target)
    state = root / 'state'; state.mkdir(exist_ok=True, mode=0o700)
    stamp = time.strftime('%Y%m%dT%H%M%S')
    dest_backup = root / 'backups' / stamp; dest_backup.mkdir(parents=True, mode=0o700)
    def private_json(p, obj):
        p.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n'); p.chmod(0o600)
    private_json(dest_backup / 'provider-settings.json', backup)
    before = {'auth_sha256': hashlib.sha256((home/'.codex/auth.json').read_bytes()).hexdigest(),
              'catalog_sha256': hashlib.sha256(catalog.read_bytes()).hexdigest(),
              'model_slugs': [r['slug'] for r in rows]}
    private_json(dest_backup/'baseline.json', before)
    shutil.copy2(catalog, dest_backup/'catalog.json'); (dest_backup/'catalog.json').chmod(0o600)
    launchdir.mkdir(parents=True, exist_ok=True)
    for filename in ['core.mjs', 'runtime.mjs', 'proxy.mjs', 'guard.mjs', 'control.mjs']:
        copy_atomic(SOURCE/filename, root/filename, 0o600)
    runtime = root/'node'
    # Own the runtime, so deleting an old nvm version cannot break login startup.
    if not runtime.exists() or hashlib.sha256(runtime.read_bytes()).digest() != hashlib.sha256(pathlib.Path(node).read_bytes()).digest():
        copy_atomic(pathlib.Path(node).resolve(), runtime, 0o700)
    config = dict(port=15722, ccSwitchPort=15721, upstream=upstream,
                  localBaseUrl='http://127.0.0.1:15722/v1', credentialPath=str(auth), databasePath=str(database),
                  catalogPath=str(catalog), codexConfigPath=str(home/'.codex/config.toml'),
                  ccSwitchApp='/Applications/CC Switch.app', managedProviderIds=managed,
                  managedCatalogPrefixes=prefixes, launchAgentDir=str(launchdir),
                  keepCCSwitchAlive=True, healthIntervalMs=15000)
    private_json(root/'settings.json', config)
    wrapper = root/'cc-switch-compat'
    wrapper.write_text('#!/bin/sh\nCOMPAT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"\nexec "$COMPAT_DIR/node" --no-warnings "$COMPAT_DIR/control.mjs" "$@"\n'); wrapper.chmod(0o700)
    for label, script in zip(LABELS, ['proxy.mjs', 'guard.mjs']):
        agent = dict(Label=label, ProgramArguments=[str(runtime), '--no-warnings', str(root/script)],
                     WorkingDirectory=str(root), RunAtLoad=True, KeepAlive=True, ThrottleInterval=5,
                     ExitTimeOut=5, ProcessType='Background', LimitLoadToSessionType='Aqua',
                     StandardOutPath=str(state/(script+'.stdout.log')), StandardErrorPath=str(state/(script+'.stderr.log')))
        target=launchdir/(label+'.plist')
        if target.exists(): shutil.copy2(target, dest_backup/target.name)
        target.write_bytes(plistlib.dumps(agent)); target.chmod(0o600)
    if args.prepare_only:
        print(json.dumps({'prepared': str(root), 'providers':len(managed), 'source_changed':False})); return
    subprocess.run([str(wrapper), 'start-proxy'], check=True)
    subprocess.run([str(wrapper), 'reconcile'], check=True)
    subprocess.run([str(wrapper), 'resume'], check=True)
    print(json.dumps({'installed':str(root),'backup':str(dest_backup),'providers':len(managed),'catalog_models':len(rows),'cc_switch_reload_required':True}))

if __name__ == '__main__': main()
