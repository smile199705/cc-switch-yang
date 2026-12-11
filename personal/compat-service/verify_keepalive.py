#!/usr/bin/env python3
"""Explicit, local fault injection. Run only while no model task is in flight."""
import ctypes, hashlib, json, os, pathlib, signal, subprocess, time, urllib.request

ROOT = pathlib.Path.home()/'Library/Application Support/CC-Switch-Compat'
REPORT = pathlib.Path(__file__).resolve().parent/'verification-keepalive.json'
opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

def health():
    try:
        with opener.open('http://127.0.0.1:15722/healthz', timeout=1) as response:
            value = json.load(response)
            return value if value.get('service') == 'cc-switch-compat' else None
    except Exception:
        return None

def wait_for(predicate, seconds):
    start=time.monotonic()
    while time.monotonic()-start < seconds:
        if predicate(): return round(time.monotonic()-start,2)
        time.sleep(.3)
    raise RuntimeError('local recovery timed out')

def main():
    result = {'local_only': True, 'checks': []}
    initial = health()
    if not initial or initial['active_requests']:
        raise RuntimeError('proxy must be healthy and idle before fault injection')
    pid = initial['pid']
    os.kill(pid,signal.SIGKILL)
    elapsed=wait_for(lambda: (v:=health()) and v['pid'] != pid,20)
    result['checks'].append({'check':'proxy_crash_restart','passed':True,'seconds':elapsed})
    print(json.dumps(result['checks'][-1]),flush=True)
    pid=health()['pid']
    os.kill(pid,signal.SIGSTOP)
    try:
        elapsed=wait_for(lambda: (v:=health()) and v['pid'] != pid,65)
    finally:
        try:os.kill(pid,signal.SIGCONT)
        except ProcessLookupError:pass
    result['checks'].append({'check':'proxy_unresponsive_restart','passed':True,'seconds':elapsed})
    print(json.dumps(result['checks'][-1]),flush=True)

    # Simulate stock CC Switch regenerating only the three Gemini fields.
    config=json.loads((ROOT/'settings.json').read_text())
    catalog=pathlib.Path(config['catalogPath']); before=catalog.read_text(); rows=json.loads(before)['models']
    unchanged=[r for r in rows if not any(r['slug'].startswith(p) and '/gemini-' in r['slug'].lower() for p in config['managedCatalogPrefixes'])]
    expected=hashlib.sha256(json.dumps(unchanged,sort_keys=True).encode()).hexdigest()
    raw=json.loads(before)
    for row in raw['models']:
        if any(row['slug'].startswith(p) and '/gemini-' in row['slug'].lower() for p in config['managedCatalogPrefixes']):
            row['tool_mode']='function';row['supports_search_tool']=True;row['comp_hash']='simulated-stock-generation'
    tmp=catalog.with_name('.compat-verification-catalog.tmp');tmp.write_text(json.dumps(raw));tmp.chmod(0o600);tmp.replace(catalog)
    def repaired():
        current=json.loads(catalog.read_text())['models']
        selected=[r for r in current if any(r['slug'].startswith(p) and '/gemini-' in r['slug'].lower() for p in config['managedCatalogPrefixes'])]
        return len(selected)==5 and all(r['tool_mode']=='code_mode_only' and r['supports_search_tool'] is False and r['comp_hash']=='cc-switch-code_mode_only' for r in selected)
    elapsed=wait_for(repaired,5)
    current=json.loads(catalog.read_text())['models']
    other=[r for r in current if not any(r['slug'].startswith(p) and '/gemini-' in r['slug'].lower() for p in config['managedCatalogPrefixes'])]
    if hashlib.sha256(json.dumps(other,sort_keys=True).encode()).hexdigest()!=expected:raise RuntimeError('non-Gemini catalog changed')
    result['checks'].append({'check':'regenerated_catalog_repair','passed':True,'seconds':elapsed,'other_models_unchanged':len(other)})
    print(json.dumps(result['checks'][-1]),flush=True)

    found=subprocess.run(['/usr/sbin/lsof','-nP','-t','-iTCP:15721','-sTCP:LISTEN'],text=True,capture_output=True,check=True)
    pids={int(p) for p in found.stdout.split()}
    if len(pids)!=1:raise RuntimeError('ambiguous CC Switch listener')
    app_pid=pids.pop()
    libproc=ctypes.CDLL('/usr/lib/libproc.dylib');buffer=ctypes.create_string_buffer(4096)
    if libproc.proc_pidpath(app_pid,buffer,4096)<=0 or buffer.value.decode()!='/Applications/CC Switch.app/Contents/MacOS/cc-switch':
        raise RuntimeError('listener is not the expected CC Switch app')
    os.kill(app_pid,signal.SIGTERM)
    def reopened():
        p=subprocess.run(['/usr/sbin/lsof','-nP','-t','-iTCP:15721','-sTCP:LISTEN'],text=True,capture_output=True)
        return p.returncode==0 and p.stdout.strip() and str(app_pid) not in p.stdout.split()
    elapsed=wait_for(reopened,65)
    result['checks'].append({'check':'cc_switch_exit_reopen','passed':True,'seconds':elapsed})
    print(json.dumps(result['checks'][-1]),flush=True)
    result['completed_at']=time.strftime('%Y-%m-%dT%H:%M:%S%z')
    REPORT.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')

if __name__=='__main__':main()
