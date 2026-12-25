import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanup, dataDir, project } from './helpers.mjs';

const { readWebKey, startGateway } = await import('../scripts/web-gateway.mjs');
const { writeSettings, answerAsk, patchTask } = await import('../lib/store.mjs');
const MCP = fileURLToPath(new URL('../scripts/cli-bridge-mcp.mjs', import.meta.url));
const cwd = project();
writeSettings({ lastWorkspaces: [cwd] }, dataDir);
const kids = [];
after(async () => { for (const k of kids) k.kill(); await gw?.close(); setTimeout(cleanup, 300); });
let gw;

const ask = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((ok, no) => {
  const r = request({ host: '127.0.0.1', port: gw.port, path, method, headers }, res => {
    if (res.headers['content-type']?.startsWith('text/event-stream')) return ok({ status: res.statusCode, headers: res.headers, stream: res });
    let d = ''; res.on('data', c => { d += c; }); res.on('end', () => ok({ status: res.statusCode, headers: res.headers, body: d }));
  });
  r.on('error', no); r.end(body);
});

test('网页接口：没钥匙进不来，有钥匙能用，危险工具不给', async () => {
  const key = readWebKey(dataDir);
  assert.equal(readWebKey(dataDir), key);
  if (process.platform !== 'win32') assert.equal(statSync(join(dataDir, 'web-key.txt')).mode & 0o777, 0o600);
  gw = await startGateway({ port: 0, key, servers: { 'three-cobblers': { command: process.execPath, args: [MCP], env: { THREE_COBBLERS_WEB_MODE: '1', THREE_COBBLERS_DATA_DIR: dataDir } } } });
  const evil = { Origin: 'https://evil.example' };
  for (const p of ['/sse', '/sse?key=', `/sse?key=${'0'.repeat(40)}`, '/message?session=x']) {
    const r = await ask(p, { headers: evil });
    assert.equal(r.status, 401, p);
    assert.equal(r.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await ask(`/sse?key=${key}`, { headers: { Host: 'evil.example' } })).status, 403);

  const s = await ask(`/sse?key=${key}`, { headers: { Origin: 'https://chatgpt.com' } });
  assert.equal(s.headers['access-control-allow-origin'], 'https://chatgpt.com');
  const waiting = new Map(); let endpoint;
  const ready = new Promise(r => createInterface({ input: s.stream }).on('line', l => {
    if (!l.startsWith('data: ')) return;
    if (l.startsWith('data: /')) { endpoint = l.slice(6); r(); return; }
    const m = JSON.parse(l.slice(6)); waiting.get(m.id)?.(m);
  }));
  await ready;
  let id = 0;
  const rpc = (method, params = {}) => new Promise(r => { const i = ++id; waiting.set(i, r); void ask(endpoint, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) }); });
  const call = async (name, args) => JSON.parse((await rpc('tools/call', { name: `three-cobblers.${name}`, arguments: args })).result.content[0].text);

  assert.equal((await rpc('initialize', { protocolVersion: '2024-11-05' })).result.serverInfo.name, 'three-cobblers');
  const names = (await rpc('tools/list')).result.tools.map(t => t.name);
  assert.ok(names.includes('three-cobblers.cli_worker_run'));
  assert.ok(!names.some(n => /settings|dashboard|app_api/.test(n)), names.join());
  assert.ok((await rpc('tools/call', { name: 'three-cobblers.cobblers_app_api', arguments: { route: '/api/settings' } })).error);
  assert.equal((await call('cli_worker_run', { engine: 'agy', cwd, prompt: 'x', permission: 'full-access' })).code, 'web-full-access-blocked');
  const r = await call('cli_worker_run', { engine: 'agy', cwd, prompt: '#写入 a.txt 内容 网页' });
  assert.equal(r.status, 'completed', JSON.stringify(r));
  s.stream.destroy();
});

test('指挥的工具：登记项目、提问等回答、交报告等拍板', async () => {
  const child = spawn(process.execPath, [MCP], { stdio: ['pipe', 'pipe', 'inherit'] });
  kids.push(child);
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); waiting.get(m.id)?.(m); });
  let id = 0;
  const rpc = (method, params) => new Promise(r => { waiting.set(++id, r); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  const call = async (name, args) => JSON.parse((await rpc('tools/call', { name, arguments: args })).result.content[0].text);
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } });
  const tools = (await rpc('tools/list', {})).result.tools.map(t => t.name);
  for (const n of ['cobblers_plan', 'cobblers_review', 'cobblers_ask', 'cli_worker_run']) assert.ok(tools.includes(n), n);

  assert.equal((await call('cobblers_plan', { cwd, name: '海报', batches: ['样品'], current: 1 })).plan.name, '海报');
  const q = await call('cobblers_ask', { cwd, question: '用哪个？', options: ['甲', '乙'] });
  assert.equal(q.answered, false);
  setTimeout(() => answerAsk(q.askId, '乙', dataDir), 400);
  assert.equal((await call('cobblers_ask', { askId: q.askId, waitMs: 10_000 })).answer, '乙');

  const r = await call('cli_worker_run', { tier: 'look', cwd, prompt: '#写入 p.txt 内容 1' });
  assert.equal(r.engine, 'agy');
  setTimeout(() => patchTask(r.id, { review: { state: 'accepted', at: Date.now() } }, dataDir), 400);
  const d = await call('cobblers_review', { taskId: r.id, headline: '可以吗？', waitMs: 10_000 });
  assert.equal(d.decision, 'accepted');
});
