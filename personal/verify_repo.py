#!/usr/bin/env python3
"""Offline consistency checks; never connects to a gateway or alters installed apps."""
import ast, hashlib, json, pathlib, re, shutil, subprocess, tempfile

ROOT=pathlib.Path(__file__).resolve().parents[1]

def git(*args,cwd=ROOT):
    return subprocess.check_output(['git',*args],cwd=cwd)

def main():
    manifest=json.loads((ROOT/'personal/source-manifest.json').read_text())
    for name,digest in manifest['files'].items():
        if hashlib.sha256((ROOT/name).read_bytes()).hexdigest()!=digest:
            raise RuntimeError(f'关键源码已变化，请核验并更新 manifest: {name}')
    patches=sorted((ROOT/'personal/patches').glob('*.patch'))
    assert len(patches)>=4,'Expected ordered compatibility patches'
    targets=set()
    for patch in patches:
        targets.update(re.findall(r'^\+\+\+ b/(.+)$',patch.read_text(),re.M))
        targets.update(re.findall(r'^--- a/(.+)$',patch.read_text(),re.M))
    with tempfile.TemporaryDirectory(prefix='cc-switch-yang-patch-check-') as tmp:
        folder=pathlib.Path(tmp)
        for name in targets:
            source=ROOT/name
            if source.exists():
                target=folder/name;target.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(source,target)
        for patch in reversed(patches):subprocess.run(['git','apply','--reverse',str(patch)],cwd=folder,check=True,capture_output=True)
        for patch in patches:subprocess.run(['git','apply',str(patch)],cwd=folder,check=True,capture_output=True)
        for name in targets:
            assert (folder/name).read_bytes()==(ROOT/name).read_bytes(),f'补丁往返不同: {name}'
    tracked=[p.decode() for p in git('ls-files','-z').split(b'\0') if p]
    forbidden=[]
    local_secrets=set()
    def collect(value):
        if isinstance(value,dict):
            for key,item in value.items():
                if isinstance(item,str) and len(item)>20 and any(x in key.lower() for x in ['token','api_key','secret','password']):local_secrets.add(item.encode())
                elif isinstance(item,(dict,list)):collect(item)
        elif isinstance(value,list):
            for item in value:collect(item)
    for file in [pathlib.Path.home()/'.codex/gateway-auth.json',pathlib.Path.home()/'.codex/auth.json']:
        if file.exists():
            config=json.loads(file.read_text());collect(config)
            if file.name=='gateway-auth.json' and isinstance(config.get('base_url'),str):local_secrets.add(config['base_url'].rstrip('/').encode())
    for name in tracked:
        file=ROOT/name
        if not file.exists():continue
        parts=pathlib.PurePosixPath(name).parts
        if 'compat-service' in parts and any(p in parts for p in ['state','backups','settings.json','node']):forbidden.append(name)
        raw=file.read_bytes()
        if any(secret in raw for secret in local_secrets):forbidden.append(name)
        if re.search(rb'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----',raw):forbidden.append(name)
        if re.search(rb'(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{70,})',raw):forbidden.append(name)
    assert not forbidden,'发现不应提交的文件: '+', '.join(sorted(set(forbidden)))
    for file in (ROOT/'personal/compat-service').glob('*.py'):ast.parse(file.read_text())
    print(json.dumps({'source_hashes':'passed','patch_roundtrip':'passed','credential_scan':'passed','tracked_files':len(tracked),'python_syntax':'passed'}))

if __name__=='__main__':main()
