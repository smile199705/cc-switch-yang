#!/usr/bin/env python3
"""Publish gateway chat models to Claude Code through CC Switch's existing converter."""
import json, pathlib, re, sqlite3, time, urllib.request, urllib.parse, shutil, os

HOME=pathlib.Path.home()
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*args,**kwargs):return None

def main():
    credentials=json.loads((HOME/'.codex/gateway-auth.json').read_text())
    base=credentials['base_url'].rstrip('/');url=urllib.parse.urlsplit(base)
    if url.scheme!='https' or not url.hostname or url.username or url.password or url.query or url.fragment:raise RuntimeError('Invalid local gateway configuration')
    request=urllib.request.Request(base+'/models',headers={'Authorization':'Bearer '+credentials['api_key']})
    with urllib.request.build_opener(NoRedirect).open(request,timeout=30) as response:data=json.load(response)
    excluded=re.compile(r'(embedding|rerank|tts|transcrib|audio|realtime|image|imagen|sora|veo|seedance|whisper|dall-e|stable-diffusion)',re.I)
    models=sorted({row['id'] for row in data.get('data',[]) if isinstance(row.get('id'),str) and not excluded.search(row['id'])})
    if not models:raise RuntimeError('No conversation models found')
    backup=HOME/'Library/Application Support/CC-Switch-Compat/backups'/time.strftime('claude-%Y%m%dT%H%M%S');backup.mkdir(parents=True,mode=0o700)
    state_path=HOME/'.cc-switch/live-state.json';shutil.copy2(state_path,backup/'live-state.json')
    db=sqlite3.connect(HOME/'.cc-switch/cc-switch.db')
    provider_id='yang-gateway-responses'
    old=db.execute("SELECT settings_config,meta FROM providers WHERE id=? AND app_type='claude'",(provider_id,)).fetchone()
    if old:(backup/'provider.json').write_text(json.dumps(old));(backup/'provider.json').chmod(0o600)
    settings={'env':{'ANTHROPIC_BASE_URL':base,'ANTHROPIC_AUTH_TOKEN':credentials['api_key'],'ANTHROPIC_MODEL':models[0]}}
    meta={'apiFormat':'openai_responses','stackModels':[{'model':m,'displayName':m} for m in models]}
    db.execute("INSERT INTO providers(id,app_type,name,settings_config,meta,is_current) VALUES(?,?,?,?,?,0) ON CONFLICT(id,app_type) DO UPDATE SET settings_config=excluded.settings_config,meta=excluded.meta",(provider_id,'claude','Gateway Models',json.dumps(settings),json.dumps(meta)))
    db.commit();db.close()
    state=json.loads(state_path.read_text());stack=state['apps']['claude'].setdefault('stack',{})
    stack['enabled']=True
    if provider_id not in stack.setdefault('members',[]):stack['members'].append(provider_id)
    existing=stack.setdefault('keys',{}).get('gateway')
    if existing and existing!=provider_id:raise RuntimeError('Gateway model route key is already in use')
    stack['keys']['gateway']=provider_id
    tmp=state_path.with_name('.yang-claude-state.tmp');tmp.write_text(json.dumps(state,ensure_ascii=False,indent=2)+'\n');tmp.chmod(0o600);tmp.replace(state_path)
    bindir=HOME/'.local/bin';bindir.mkdir(parents=True,exist_ok=True)
    wrapper=bindir/'claude-gateway'
    wrapper.write_text('''#!/bin/bash
set -euo pipefail
if [[ $# -eq 0 ]]; then echo '用法: claude-gateway <网关模型 ID> [Claude 参数...]'; exit 2; fi
MODEL="$1"; shift
export ANTHROPIC_BASE_URL=http://127.0.0.1:15721
export ANTHROPIC_API_KEY=cc-switch-local-route
unset ANTHROPIC_AUTH_TOKEN
exec claude --model "ccs-claude-gateway--$MODEL" "$@"
''');wrapper.chmod(0o700)
    print(json.dumps({'configured':True,'published_conversation_models':len(models),'wrapper':str(wrapper),'route_prefix':'ccs-claude-gateway--','credential_uploaded':False}))

if __name__=='__main__':main()
