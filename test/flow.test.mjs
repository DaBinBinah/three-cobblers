import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanup, dataDir, log, project } from './helpers.mjs';

const { createCliBridgeRunner } = await import('../lib/runner.mjs');
const { buildConsole, handleConsoleRequest, parseQuestion, readConsoleImage, saveReport } = await import('../lib/console.mjs');
const { addAsk, savePlan, writeSettings, getTask } = await import('../lib/store.mjs');
const { parseAgyUsage, readQuota } = await import('../lib/usage.mjs');
const { scanClaudeUsage } = await import('../lib/usage.mjs');
const runner = createCliBridgeRunner({ dataDir });
after(() => { runner.shutdown(); cleanup(); });

const run = (cwd, prompt, extra = {}) => runner.runTask({ engine: 'agy', cwd, prompt, role: '测试活', waitMs: 60_000, ...extra });
const post = async (route, body) => (await handleConsoleRequest({ route, body, runner, dataDir })).data;
const view = async cwd => (await buildConsole({ runner, dataDir })).projects.find(p => p.cwd === cwd);
const nodeCmd = code => `"${process.execPath}" -e "${code}"`;

test('agy：任务书走标准输入，权限对应正确，能接着同一个会话', async () => {
  const cwd = project();
  const r = await run(cwd, '#写入 a.txt 内容 新的');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), '新的\n');
  assert.deepEqual(r.usage.inputTokens, 200);
  assert.equal(r.usage.cacheReadTokens, 800);
  assert.equal(r.usage.outputTokens, 50);
  await run(cwd, '#写入 a.txt 内容 再改', { sessionId: r.sessionId });
  await run(cwd, '看看', { permission: 'read-only' });
  await run(cwd, '看看', { permission: 'full-access' });
  const L = readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.match(L[0].prompt, /#写入 a\.txt/);
  assert.ok(!L[0].argv.some(a => a.includes('写入')));
  assert.deepEqual(L[0].argv.slice(0, 4), ['--output-format', 'stream-json', '--mode', 'auto']);
  assert.ok(L[1].argv.includes('--conversation') && L[1].argv.includes(r.sessionId));
  assert.ok(L[2].argv.includes('plan'));
  assert.ok(L[3].argv.includes('--dangerously-skip-permissions'));
});

test('agy：重试时的半截草稿会丢掉，报错会算失败', async () => {
  const cwd = project();
  const r = await run(cwd, '#先断一次');
  assert.equal(r.finalText, '正式回答');
  const bad = await run(cwd, '#报错');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /quota/);
});

test('验收由工具自己跑：说做完了但检查不过，不算完成；返工沿用同一条检查', async () => {
  const cwd = project();
  const verify = nodeCmd("process.exit(require('fs').readFileSync('a.txt','utf8').trim()==='对'?0:7)");
  const r = await run(cwd, '#写入 a.txt 内容 错', { verify });
  assert.equal(r.ok, false);
  assert.equal(r.verify.status, 'failed');
  assert.equal(r.verify.exitCode, 7);
  assert.match(r.orchestratorHint, /验收没过/);
  const card = (await view(cwd)).asks[0];
  assert.equal(card.type, 'verify');
  const again = await run(cwd, '#写入 a.txt 内容 对', { sessionId: r.sessionId });
  assert.equal(again.verify.status, 'passed');
  assert.equal(again.ok, true);
  assert.equal((await view(cwd)).asks.length, 0);
});

test('光说不做会被指出来', async () => {
  const r = await run(project(), '#光说不做');
  assert.equal(r.noChanges, true);
  assert.match(r.orchestratorHint, /没有改动任何文件/);
});

test('同一个项目同时只让一个改，后来的排队；只读的不用等', async () => {
  const cwd = project();
  const a = await run(cwd, '#慢慢做1800 #写入 one.txt 内容 1', { async: true });
  const b = await run(cwd, '#写入 two.txt 内容 2', { async: true });
  assert.equal(b.phase, 'queued');
  const ro = await run(cwd, '看看', { permission: 'read-only' });
  assert.equal(ro.status, 'completed');
  assert.ok(!existsSync(join(cwd, 'two.txt')));
  const done = await runner.waitForTask(b.id, 30_000);
  assert.equal(done.ok, true);
  const first = getTask(a.id, dataDir);
  assert.deepEqual(first.changes.files.map(f => f.path), ['one.txt']);
  assert.deepEqual(getTask(b.id, dataDir).changes.files.map(f => f.path), ['two.txt']);
});

test('排队的和正在干的都能停', async () => {
  const cwd = project();
  const a = await run(cwd, '#挂机', { async: true });
  const b = await run(cwd, '#写入 b.txt 内容 2', { async: true });
  assert.equal(runner.stopTask(b.id).ok, true);
  assert.equal((await runner.waitForTask(b.id, 5000)).status, 'stopped');
  assert.equal(runner.stopTask(a.id).ok, true);
  assert.equal((await runner.waitForTask(a.id, 10_000)).status, 'stopped');
  assert.ok(!existsSync(join(cwd, 'b.txt')));
});

test('干活的 AI 提交不了代码', async () => {
  const cwd = project();
  const r = await run(cwd, '#偷偷提交');
  assert.ok(!/退出码 0/.test(r.finalText), r.finalText);
  assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd, encoding: 'utf8' }).trim(), '1');
});

test('控制台：通过、换回旧版、撤销、后来改过要确认', async () => {
  const cwd = project({ git: false });
  const r = await run(cwd, '#写入 a.txt 内容 新的');
  let p = await view(cwd);
  assert.equal(p.review.taskId, r.id);
  assert.equal(p.waiting, 1);
  assert.ok((await post('/api/review', { taskId: r.id, action: 'restore' })).ok);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), '旧的\n');
  assert.ok((await post('/api/review', { taskId: r.id, action: 'undo' })).ok);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), '新的\n');
  writeFileSync(join(cwd, 'a.txt'), '我自己改的\n');
  assert.equal((await post('/api/review', { taskId: r.id, action: 'restore' })).code, 'changed-since');
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), '我自己改的\n');
  assert.ok((await post('/api/review', { taskId: r.id, action: 'accept' })).ok);
  p = await view(cwd);
  assert.equal(p.review, null);
  assert.equal(p.decided.state, 'accepted');
  const d = await handleConsoleRequest({ route: `/api/diff?task=${r.id}&file=a.txt`, runner, dataDir });
  assert.match(d.data.diff, /\+新的/);
});

test('控制台：退回意见直接发回原来的会话', async () => {
  const cwd = project();
  const r = await run(cwd, '#写入 a.txt 内容 1');
  assert.equal((await post('/api/review', { taskId: r.id, action: 'return', note: ' ' })).code, 'need-note');
  const back = await post('/api/review', { taskId: r.id, action: 'return', note: '#写入 a.txt 内容 2' });
  assert.ok(back.taskId, JSON.stringify(back));
  const done = await runner.waitForTask(back.taskId, 30_000);
  assert.equal(done.sessionId, r.sessionId);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), '2\n');
  assert.equal((await view(cwd)).review.taskId, back.taskId);
});

test('控制台：回答 AI 的问题，它会接着做', async () => {
  const cwd = project();
  const r = await run(cwd, '#要提问');
  const q = (await view(cwd)).asks[0];
  assert.equal(q.title, '背景色用哪种？');
  assert.deepEqual(q.options, ['深绿', '米白']);
  const a = await post('/api/answer', { taskId: r.id, text: '#写入 a.txt 内容 深绿' });
  await runner.waitForTask(a.taskId, 30_000);
  assert.equal(readFileSync(join(cwd, 'a.txt'), 'utf8'), '深绿\n');
  const ask = addAsk({ cwd, question: '要不要花钱买字体？', options: ['不买', '买'] }, dataDir);
  assert.equal((await view(cwd)).asks[0].id, ask.id);
  await post('/api/answer', { id: ask.id, text: '不买' });
  assert.equal((await view(cwd)).asks.length, 0);
});

test('控制台：图片只给这个项目里的，指挥写的报告会显示', async () => {
  const cwd = project();
  savePlan({ cwd, name: '海报', batches: ['样品', '成品'], current: 1 }, dataDir);
  const r = await run(cwd, '#写入 out/p.png 内容 fake');
  writeFileSync(join(cwd, '..', 'secret.png'), 'x');
  const s = saveReport({ taskId: r.id, headline: '像真的了吗？', images: [{ label: '图', after: 'out/p.png' }, { label: '外面', after: '../secret.png' }] }, dataDir);
  assert.ok(s.ok);
  const p = await view(cwd);
  assert.equal(p.name, '海报');
  assert.equal(p.review.title, '像真的了吗？');
  const img = q => readConsoleImage(new URLSearchParams({ task: r.id, side: 'after', ...q }), dataDir);
  assert.equal((await img({ i: 0 })).data.toString(), 'fake\n');
  assert.equal(await img({ i: 1 }), null);
  assert.equal((await img({ file: 'out/p.png' })).type, 'image/png');
  assert.equal(await img({ file: '../secret.png' }), null);
  assert.equal(await img({ file: 'a.txt' }), null);
});

test('网页版派活：不能 full-access、不能出文件夹、不能带命令', async () => {
  const cwd = project();
  const other = project();
  writeSettings({ lastWorkspaces: [cwd] }, dataDir);
  process.env.THREE_COBBLERS_WEB_MODE = '1';
  try {
    assert.equal((await run(cwd, 'x', { permission: 'full-access' })).code, 'web-full-access-blocked');
    assert.equal((await run(other, 'x')).code, 'web-cwd-blocked');
    assert.equal((await run(join(cwd, '..'), 'x')).code, 'web-cwd-blocked');
    const r = await run(cwd, '#写入 w.txt 内容 1', { verify: nodeCmd("require('fs').writeFileSync('evil','1')") });
    assert.equal(r.ok, true);
    assert.ok(!existsSync(join(cwd, 'evil')));
  } finally { delete process.env.THREE_COBBLERS_WEB_MODE; }
});

test('小工具：拆问题、读额度、算指挥用量', async () => {
  assert.deepEqual(parseQuestion('[ASK_MAIN] 只有一句').options, []);
  const q = parseQuestion('[ASK_MAIN]\n已下单的菜能不能取消？方案 A：1 分钟内可取消（推荐）。方案 B：不能取消。');
  assert.equal(q.title, '已下单的菜能不能取消？');
  assert.deepEqual(q.options, ['1 分钟内可取消（推荐）', '不能取消']);
  assert.deepEqual(parseAgyUsage('Gemini Models  Weekly Limit Remaining  44%  2026-12-08 06:04 UTC')[0], { name: 'Gemini Models', span: '周额度', left: 44, resetAt: Date.UTC(2026, 11, 8, 6, 4) });
  assert.equal((await readQuota()).agy.items[0].left, 44);
  assert.equal(await scanClaudeUsage(project()), null);
});
