#!/usr/bin/env python3
"""Repackage service-only updates while proving native build inputs are unchanged."""
import argparse, hashlib, json, pathlib, shutil, struct, subprocess, tempfile, zipfile

ROOT=pathlib.Path(__file__).resolve().parents[1]
NATIVE=['src','src-tauri','assets','scripts','package.json','pnpm-lock.yaml','pnpm-workspace.yaml','rust-toolchain.toml','vite.config.ts','tailwind.config.cjs','postcss.config.cjs','tsconfig.json','tsconfig.node.json','components.json']

def sections(file):
    data=file.read_bytes()
    if struct.unpack_from('<I',data)[0]!=0xfeedfacf:raise RuntimeError('Expected a 64-bit Mach-O')
    count=struct.unpack_from('<I',data,16)[0];offset=32;result={}
    for _ in range(count):
        cmd,size=struct.unpack_from('<II',data,offset)
        if cmd==0x19:
            segment=data[offset+8:offset+24].rstrip(b'\0').decode()
            n=struct.unpack_from('<I',data,offset+64)[0]
            for index in range(n):
                p=offset+72+index*80;name=data[p:p+16].rstrip(b'\0').decode();length=struct.unpack_from('<Q',data,p+40)[0];start=struct.unpack_from('<I',data,p+48)[0]
                if start and length:result[segment+','+name]=hashlib.sha256(data[start:start+length]).hexdigest()
        offset+=size
    if '__TEXT,__text' not in result:raise RuntimeError('No executable code section')
    return result

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--base-zip',type=pathlib.Path,required=True);parser.add_argument('--base-sha256',required=True);parser.add_argument('--native-commit',required=True);parser.add_argument('--output',type=pathlib.Path,required=True);args=parser.parse_args()
    if hashlib.sha256(args.base_zip.read_bytes()).hexdigest()!=args.base_sha256:raise RuntimeError('Base archive checksum mismatch')
    subprocess.run(['git','diff','--exit-code',args.native_commit,'--',*NATIVE],cwd=ROOT,check=True,stdout=subprocess.DEVNULL)
    current=subprocess.check_output(['git','rev-parse','HEAD'],cwd=ROOT,text=True).strip();args.output.mkdir(parents=True,exist_ok=True)
    with zipfile.ZipFile(args.base_zip) as archive:
        for entry in archive.infolist():
            path=pathlib.PurePosixPath(entry.filename)
            if path.is_absolute() or '..' in path.parts:raise RuntimeError('Invalid archive path')
    with tempfile.TemporaryDirectory(prefix='yang-service-repack-') as temporary:
        stage=pathlib.Path(temporary)/'staging';stage.mkdir();subprocess.run(['/usr/bin/ditto','-x','-k',str(args.base_zip.resolve()),str(stage)],check=True)
        # Strip archive metadata folders from the disk image root.
        if (stage/'__MACOSX').exists():shutil.rmtree(stage/'__MACOSX')
        app=stage/'CC Switch.app';binary=app/'Contents/MacOS/cc-switch';original_sections=sections(binary)
        compat=app/'Contents/Resources/compat-service'
        for name in ['core.mjs','runtime.mjs','proxy.mjs','guard.mjs','control.mjs','install.py','README.md']:
            shutil.copy2(ROOT/'personal/compat-service'/name,compat/name)
        shutil.copy2(ROOT/'personal/configure-claude-gateway.py',compat/'configure-claude-gateway.py')
        for key,value in [('CCSwitchYangNativeSourceCommit',args.native_commit),('CCSwitchYangServiceSourceCommit',current)]:
            exists=subprocess.run(['/usr/libexec/PlistBuddy','-c',f'Print :{key}',str(app/'Contents/Info.plist')],capture_output=True).returncode==0
            command=f'Set :{key} {value}' if exists else f'Add :{key} string {value}'
            subprocess.run(['/usr/libexec/PlistBuddy','-c',command,str(app/'Contents/Info.plist')],check=True)
        subprocess.run(['/usr/bin/codesign','--force','--deep','--sign','-',str(app)],check=True)
        subprocess.run(['/usr/bin/codesign','--verify','--deep','--strict',str(app)],check=True)
        if sections(binary)!=original_sections:raise RuntimeError('Native Mach-O sections changed')
        shutil.copy2(ROOT/'personal/Install.command',stage/'Install.command');(stage/'Install.command').chmod(0o755);(stage/'Applications').symlink_to('/Applications')
        zip_out=args.output/'CC-Switch-Yang-4.0.32-arm64.zip';dmg_out=args.output/'CC-Switch-Yang-4.0.32-arm64.dmg'
        subprocess.run(['/usr/bin/ditto','-c','-k','--sequesterRsrc','--keepParent',str(app),str(zip_out)],check=True)
        subprocess.run(['/usr/bin/hdiutil','create','-volname','CC Switch Yang','-srcfolder',str(stage),'-ov','-format','UDZO',str(dmg_out)],check=True,capture_output=True)
    checks={p.name:hashlib.sha256(p.read_bytes()).hexdigest() for p in [zip_out,dmg_out]}
    (args.output/'SHA256SUMS.txt').write_text(''.join(f'{digest}  {name}\n' for name,digest in checks.items()))
    proof={'native_source_commit':args.native_commit,'service_source_commit':current,'native_inputs_unchanged':True,'mach_o_sections_unchanged':True,'checksums':checks,'output':str(args.output)}
    (ROOT/'.git/repack-provenance.json').write_text(json.dumps(proof,indent=2)+'\n');print(json.dumps(proof))

if __name__=='__main__':main()
