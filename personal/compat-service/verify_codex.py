#!/usr/bin/env python3
"""Two synthetic CLI sessions, then GPT/Claude text controls. Uses own credentials."""
import concurrent.futures, json, os, pathlib, shutil, subprocess, sys, tempfile, time, urllib.request, urllib.error

ROOT=pathlib.Path(__file__).resolve().parent
HOME=pathlib.Path.home()
CLI='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
auth=json.loads((HOME/'.codex/gateway-auth.json').read_text())
rows=json.loads((HOME/'.codex/cc-switch-model-catalog.json').read_text())['models']
source_row=next(r for r in rows if r['slug']=='ccs-newapi/vertex/gemini-3.7-flash')

def run_cli(through_cc):
    with tempfile.TemporaryDirectory(prefix='cc-switch-codex-live-') as tmp:
        folder=pathlib.Path(tmp); workspace=folder/'workspace';workspace.mkdir()
        codex_home=folder/'codex';codex_home.mkdir(mode=0o700)
        model='ccs-newapi/vertex/gemini-3.7-flash' if through_cc else 'vertex/gemini-3.7-flash'
        row=dict(source_row,slug=model);catalog=folder/'catalog.json';catalog.write_text(json.dumps({'models':[row]}))
        log=folder/'mock-calls.jsonl';final=folder/'final.txt'
        base='http://127.0.0.1:15721/v1' if through_cc else 'http://127.0.0.1:15722/v1'
        q=lambda value:json.dumps(value,ensure_ascii=False)
        config=f'''model = {q(model)}
model_provider = "compat_test"
model_catalog_json = {q(str(catalog))}
model_reasoning_effort = "low"
[model_providers.compat_test]
name = "isolated compatibility verification"
base_url = {q(base)}
wire_api = "responses"
env_key = "COMPAT_TEST_GATEWAY_KEY"
requires_openai_auth = false
[mcp_servers.compat_probe]
command = {q(sys.executable)}
args = [{q(str(ROOT/'mock_mcp.py'))}]
[mcp_servers.compat_probe.env]
MOCK_CALL_LOG = {q(str(log))}
'''
        (codex_home/'config.toml').write_text(config)
        env=dict(os.environ,CODEX_HOME=str(codex_home),COMPAT_TEST_GATEWAY_KEY=auth['api_key'])
        prompt='This is an isolated read-only compatibility test. Use the MCP tool whose documentation contains TARGET_COMPATIBILITY_TOOL. Call that tool exactly once with empty arguments. After receiving its result, reply exactly with the tool result and no additional words. Do not use shell commands or access any other files.'
        start=time.monotonic()
        try:
            p=subprocess.run([CLI,'exec','--json','--ephemeral','--skip-git-repo-check','-s','read-only','-C',str(workspace),'-o',str(final),prompt],env=env,text=True,capture_output=True,timeout=240)
            calls=[json.loads(x)['name'] for x in log.read_text().splitlines()] if log.exists() else []
            text=final.read_text().strip() if final.exists() else ''
            result={'check':'codex_via_cc_switch' if through_cc else 'codex_independent_adapter', 'model':model,'passed':p.returncode==0 and calls==['probe_529'] and text=='PROBE_OK probe_529','mock_tools':530,'mock_calls':calls,'final_response':text[:200], 'exit_code':p.returncode, 'seconds':round(time.monotonic()-start,2)}
            if not result['passed']:
                result['diagnostic']=(p.stderr[-2600:]+'\n'+p.stdout[-2600:]).replace(auth['api_key'],'[REDACTED]')
        except subprocess.TimeoutExpired:
            result={'check':'codex_cli_timeout','passed':False,'seconds':240}
        print(json.dumps(result,ensure_ascii=False),flush=True);return result

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a,**kw):return None
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect)

def control(model):
    data={'model':model,'input':[{'role':'user','content':'Reply exactly KEEPALIVE_CONTROL_OK'}],'stream':True,'store':False}
    request=urllib.request.Request('http://127.0.0.1:15721/v1/responses',data=json.dumps(data).encode(),headers={'Content-Type':'application/json'})
    start=time.monotonic();completed=False;text='';status=0
    try:
        with opener.open(request,timeout=180) as response:
            status=response.status
            for line in response:
                if not line.startswith(b'data: '):continue
                try:event=json.loads(line[6:])
                except ValueError:continue
                if event.get('type')=='response.output_text.delta':text+=event.get('delta','')
                if event.get('type')=='response.completed':
                    completed=True
                    if not text:text=''.join(c.get('text','') for item in event.get('response',{}).get('output',[]) for c in item.get('content',[]) if c.get('type')=='output_text')
                if event.get('type') in ['response.completed','response.failed','error']:break
        result={'check':'non_gemini_control','model':model,'http':status,'passed':completed and text.strip()=='KEEPALIVE_CONTROL_OK','seconds':round(time.monotonic()-start,2)}
    except Exception as e:
        result={'check':'non_gemini_control','model':model,'passed':False,'http':getattr(e,'code',status),'error_type':type(e).__name__}
    print(json.dumps(result),flush=True);return result

if __name__=='__main__':
    results=[]
    results.append(run_cli(False));results.append(run_cli(True))
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results.extend(pool.map(control,['ccs-newapi/openai/gpt-6.1-sol','ccs-newapi/SkyWalk/claude-sonnet-5']))
    report={'cli_version':subprocess.check_output([CLI,'--version'],text=True).strip(),'checks':results}
    (ROOT/'verification-codex.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    sys.exit(0 if all(r['passed'] for r in results) else 1)
