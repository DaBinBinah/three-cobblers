import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse } from 'node:path';
import { after, test } from 'node:test';
import { cleanup, dataDir, project } from './helpers.mjs';
import { createCheckpoint, listChanges, restoreChanges, runVerify } from '../lib/checkpoint.mjs';
import { killProcessTree } from '../lib/adapters.mjs';

after(cleanup);

test('存档：改过、删掉、新建都能还原，别的文件和密钥文件不动，还能撤销', async () => {
  const w = project();
  const f = n => join(w, n);
  const read = n => (existsSync(f(n)) ? readFileSync(f(n), 'utf8') : null);
  mkdirSync(f('深'));
  writeFileSync(f('crlf.txt'), 'one\r\ntwo\r\n');
  writeFileSync(f('gone.txt'), 'x');
  writeFileSync(f('深/b.js'), 'b');
  writeFileSync(f('.gitignore'), '.env\n');
  writeFileSync(f('.env'), 'S=1');
  const a = await createCheckpoint(w, dataDir, '前');
  assert.ok(a.ok, a.error);
  writeFileSync(f('crlf.txt'), 'ONE');
  unlinkSync(f('gone.txt'));
  mkdirSync(f('new'));
  writeFileSync(f('new/n.txt'), 'n');
  writeFileSync(f('.env'), 'S=2');
  const b = await createCheckpoint(w, dataDir, '后');
  assert.deepEqual((await listChanges(w, dataDir, a.id, b.id)).files.map(x => x.status + x.path).sort(), ['Anew/n.txt', 'Dgone.txt', 'Mcrlf.txt']);
  writeFileSync(f('深/b.js'), '用户后来改的');
  const r = await restoreChanges(w, dataDir, a.id, b.id);
  assert.ok(r.ok);
  assert.deepEqual([read('crlf.txt'), read('gone.txt'), read('new/n.txt'), read('深/b.js'), read('.env')], ['one\r\ntwo\r\n', 'x', null, '用户后来改的', 'S=2']);
  assert.ok((await restoreChanges(w, dataDir, r.undo.from, r.undo.to)).ok);
  assert.deepEqual([read('crlf.txt'), read('gone.txt'), read('new/n.txt')], ['ONE', null, 'n']);
});

test('存档：不会去存整个用户目录或整个硬盘', async () => {
  assert.equal((await createCheckpoint(homedir(), dataDir)).ok, false);
  assert.equal((await createCheckpoint(parse(process.cwd()).root, dataDir)).ok, false);
});

test('验收命令：退出码和超时都认得出来', async () => {
  const w = project();
  const bad = await runVerify(`"${process.execPath}" -e "console.log('坏了');process.exit(3)"`, w).promise;
  assert.equal(bad.status, 'failed');
  assert.equal(bad.exitCode, 3);
  assert.match(bad.output, /坏了/);
  const slow = await runVerify(`"${process.execPath}" -e "setTimeout(()=>{},60000)"`, w, { timeoutMs: 800, kill: killProcessTree }).promise;
  assert.equal(slow.status, 'timeout');
});
