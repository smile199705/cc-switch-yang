import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const root = path.dirname(fileURLToPath(import.meta.url));
export const stateDir = path.join(root, 'state');
export const settings = () => JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
export function atomicWrite(file, value, expected) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (expected !== undefined && fs.readFileSync(file, 'utf8') !== expected) return false;
    fs.renameSync(temporary, file); return true;
  } finally { try { fs.unlinkSync(temporary); } catch {} }
}
export function event(name, fields = {}) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = path.join(stateDir, 'events.ndjson');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 2 * 1024 * 1024) {
      for (let i = 2; i >= 0; i--) {
        const from = i === 0 ? file : `${file}.${i}`;
        if (fs.existsSync(from)) fs.renameSync(from, `${file}.${i + 1}`);
      }
    }
    fs.appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), event: name, ...fields }) + '\n', { mode: 0o600 });
  } catch { console.error('compat_event_log_failed'); }
}
export const userHome = os.homedir();
