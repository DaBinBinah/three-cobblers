import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanup, dataDir, project } from './helpers.mjs';

const { answerAsk, patchTask } = await import('../lib/store.mjs');
const MCP = fileURLToPath(new URL('../scripts/cli-bridge-mcp.mjs', import.meta.url));
const cwd = project();
const kids = [];
after(() => { for (const k of kids) k.kill(); setTimeout(cleanup, 300); });

test('老板的工具：登记项目、提问等回答、交报告等拍板', async () => {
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

  assert.ok(!tools.some(n => /app_api|settings/.test(n)), tools.join());
  assert.deepEqual((await call('cli_list_engines', {})).workers.map(w => w.id), ['agy']);
  const first = await call('cobblers_plan', { cwd, name: '海报', batches: ['样品'], current: 1 });
  assert.equal(first.plan.name, '海报');
  assert.equal(first.plan.boss, 'claude');
  assert.equal(first.code, 'need-worker');
  assert.equal((await call('cli_worker_run', { cwd, prompt: 'x' })).code, 'need-worker');
  assert.equal((await call('cobblers_plan', { cwd, worker: 'hy4' })).code, 'need-worker');
  assert.equal((await call('cobblers_plan', { cwd, worker: '谷歌 AI' })).plan.worker, 'agy');
  assert.equal((await rpc('tools/call', { name: 'cobblers_app_api', arguments: {} })).result.isError, true);
  const q = await call('cobblers_ask', { cwd, question: '用哪个？', options: ['甲', '乙'] });
  assert.equal(q.answered, false);
  setTimeout(() => answerAsk(q.askId, '乙', dataDir), 400);
  assert.equal((await call('cobblers_ask', { askId: q.askId, waitMs: 10_000 })).answer, '乙');

  const r = await call('cli_worker_run', { cwd, prompt: '#写入 p.txt 内容 1' });
  assert.equal(r.who, '谷歌 AI');
  setTimeout(() => patchTask(r.id, { review: { state: 'accepted', at: Date.now() } }, dataDir), 400);
  const d = await call('cobblers_review', { taskId: r.id, headline: '可以吗？', waitMs: 10_000 });
  assert.equal(d.decision, 'accepted');
});
