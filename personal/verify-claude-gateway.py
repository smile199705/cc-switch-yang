#!/usr/bin/env python3
"""Explicit real Claude Code verification using one isolated read-only MCP tool."""
import concurrent.futures, json, os, pathlib, subprocess, tempfile, time, sys

MOCK='''import json,sys,os
for line in sys.stdin:
 r=json.loads(line);i=r.get('id');m=r.get('method')
 if i is None:continue
 if m=='initialize':v={'protocolVersion':r.get('params',{}).get('protocolVersion','2024-11-05'),'capabilities':{'tools':{}},'serverInfo':{'name':'compat','version':'1'}}
 elif m=='tools/list':v={'tools':[{'name':'echo','description':'Harmless read-only verification. Returns CLAUDE_GATEWAY_TOOL_OK.','inputSchema':{'type':'object','properties':{},'additionalProperties':False}}]}
 elif m=='tools/call':
  open(os.environ['PROBE_LOG'],'a').write('called\\n');v={'content':[{'type':'text','text':'CLAUDE_GATEWAY_TOOL_OK'}]}
 else:v={}
 print(json.dumps({'jsonrpc':'2.0','id':i,'result':v}),flush=True)
'''

def run(model):
    with tempfile.TemporaryDirectory(prefix='yang-claude-check-') as directory:
        root=pathlib.Path(directory);mock=root/'mock.py';mock.write_text(MOCK);log=root/'calls.log'
        mcp=root/'mcp.json';mcp.write_text(json.dumps({'mcpServers':{'compat_probe':{'command':sys.executable,'args':[str(mock)],'env':{'PROBE_LOG':str(log)}}}}))
        env={k:v for k,v in os.environ.items() if not k.startswith('ANTHROPIC_')}
        env.update(ANTHROPIC_BASE_URL='http://127.0.0.1:15721',ANTHROPIC_API_KEY='cc-switch-local-route',CLAUDE_CONFIG_DIR=str(root/'config'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1')
        command=['claude','--bare','-p','Use the MCP compat_probe echo tool once with empty arguments. Then reply exactly with the returned text. Do not use any other tools.','--model','ccs-claude-gateway--'+model,'--strict-mcp-config','--mcp-config',str(mcp),'--tools','','--allowedTools','mcp__compat_probe__echo','--output-format','json','--no-session-persistence','--disable-slash-commands']
        started=time.monotonic()
        try:
            process=subprocess.run(command,cwd=root,env=env,capture_output=True,text=True,timeout=150)
            try:value=json.loads(process.stdout)
            except ValueError:value={}
            calls=log.read_text().splitlines() if log.exists() else []
            result={'model':model,'passed':process.returncode==0 and calls==['called'] and value.get('result','').strip()=='CLAUDE_GATEWAY_TOOL_OK','tool_calls':len(calls),'seconds':round(time.monotonic()-started,1),'exit_code':process.returncode}
            if not result['passed']:result['diagnostic']=(json.dumps(value,ensure_ascii=False)+process.stderr+process.stdout[-2500:])[:4000]
        except subprocess.TimeoutExpired:result={'model':model,'passed':False,'error':'timeout'}
        print(json.dumps(result,ensure_ascii=False),flush=True);return result

if __name__=='__main__':
    models=sys.argv[1:] or ['openai/gpt-6.1-sol','vertex/gemini-3.7-flash','阿里云/qwen3.8-max','SkyWalk/claude-sonnet-5']
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:results=list(pool.map(run,models))
    output=pathlib.Path('/private/tmp/yang-claude-gateway-verification.json');output.write_text(json.dumps(results,ensure_ascii=False,indent=2)+'\n')
    sys.exit(0 if all(r['passed'] for r in results) else 1)
