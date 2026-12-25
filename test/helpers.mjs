import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

for (const k of Object.keys(process.env)) if (/^GIT_CONFIG/.test(k)) delete process.env[k];
export const root = realpathSync(mkdtempSync(join(tmpdir(), '臭皮匠 test-')));
export const dataDir = join(root, 'data');
export const log = join(root, 'agy.log');
const bin = join(root, 'bin');
mkdirSync(bin);
mkdirSync(join(root, 'home'));
const src = fileURLToPath(new URL('./fixtures/fake-agy.mjs', import.meta.url));
if (process.platform === 'win32') writeFileSync(join(bin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${src}" %*\r\n`);
else { copyFileSync(src, join(bin, 'agy')); chmodSync(join(bin, 'agy'), 0o755); }
Object.assign(process.env, {
  PATH: `${bin}${delimiter}${process.env.PATH}`, HOME: join(root, 'home'), USERPROFILE: join(root, 'home'),
  THREE_COBBLERS_DATA_DIR: dataDir, THREE_COBBLERS_NO_AUTO_DAEMON: '1', FAKE_AGY_LOG: log,
  NO_PROXY: '127.0.0.1,localhost'
});
if (process.platform === 'win32') process.env.Path = process.env.PATH;

let n = 0;
/** 新建一个带 git 的小项目 */
export function project({ git = true } = {}) {
  const dir = join(root, `项目 ${++n}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.txt'), '旧的\n');
  if (git) {
    const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, stdio: 'pipe' });
    g('init', '-q'); g('config', 'user.name', 't'); g('config', 'user.email', 't@t'); g('add', '-A'); g('commit', '-qm', 'init');
  }
  return dir;
}
export const cleanup = () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
