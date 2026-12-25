import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanup, dataDir, log, project } from './helpers.mjs';

const { createCliBridgeRunner } = await import('../lib/runner.mjs');
const { buildConsole, handleConsoleRequest, parseQuestion, readConsoleImage, saveReport } = await import('../lib/console.mjs');
const { addAsk, getTask, patchTask, savePlan } = await import('../lib/store.mjs');
const { parseAgyUsage, readQuota, scanClaudeUsage } = await import('../lib/usage.mjs');
const { findBoss, findWorker } = await import('../lib/crew.mjs');
const runner = createCliBridgeRunner({ dataDir });
after(() => { runner.shutdown(); cleanup(); });

const run = (cwd, prompt, extra = {}) => runner.runTask({ worker: 'agy', cwd, prompt, role: '测试活', waitMs: 60_000, ...extra });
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
  const more = await run(cwd, '#写入 a.txt 内容 再改', { sessionId: r.sessionId });
  assert.equal(more.usage.inputTokens, 200, '续接时不能把前一轮的用量再算一遍');
  assert.equal(more.usage.cacheReadTokens, 800);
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

test('控制台：图片只给这个项目里的，老板写的报告会显示', async () => {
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

test('人选：没指定先问用户，指定后按项目派，子文件夹也算，返工还是原来的人', async () => {
  const cwd = project();
  const none = await runner.runTask({ cwd, prompt: 'x' });
  assert.equal(none.code, 'need-worker');
  assert.deepEqual(none.choices.map(c => c.worker), ['agy']);
  assert.equal((await post('/api/project/crew', { cwd, worker: '没这个人' })).ok, false);
  assert.equal((await post('/api/project/crew', { cwd, worker: '谷歌 AI', boss: '反重力' })).project.worker, 'agy');
  let p = await view(cwd);
  assert.equal(p.bossName, '反重力（谷歌 AI）');
  assert.deepEqual(p.team.map(t => [t.who, t.role]), [['谷歌 AI', '干活']]);
  mkdirSync(join(cwd, 'sub'));
  const r = await runner.runTask({ cwd: join(cwd, 'sub'), prompt: '#写入 s.txt 内容 1', waitMs: 60_000 });
  assert.equal(r.worker, 'agy');
  assert.equal(r.who, '谷歌 AI');
  savePlan({ cwd, worker: 'dsh:x::hy4' }, dataDir); // 换人
  const again = await run(cwd, '#写入 a.txt 内容 2', { worker: '', sessionId: r.sessionId });
  assert.equal(again.worker, 'agy');
  assert.equal((await run(cwd, 'x', { worker: 'dsh', sessionId: r.sessionId })).ok, false);
  const pic = await run(cwd, '#写入 p.png 内容 1', { worker: '', image: true });
  assert.equal(pic.worker, 'agy');
  p = await view(cwd);
  assert.deepEqual(p.team.map(t => t.who), ['混元 Hy4', '谷歌 AI']);
});

test('人选：用户怎么说都能对上', () => {
  const engines = { agy: { installed: true, model: 'gemini-pro' }, dsh: { installed: true, dshConfig: { activeModel: 'deepseek-v4' }, availableModels: [{ value: 'tokenhub::hy4-preview', model: 'hy4-preview' }, { value: 'tokenhub::hunyuan-turbo', model: 'hunyuan-turbo' }] } };
  const id = t => findWorker(t, engines)?.id;
  for (const t of ['谷歌', '谷歌 AI', '反重力', 'Gemini', 'agy']) assert.equal(id(t), 'agy', t);
  for (const t of ['DeepSeek', 'deepseek', 'dsh']) assert.equal(id(t), 'dsh', t);
  for (const t of ['hy4', 'Hy4', 'HY 4', '混元 Hy4', '混元4']) assert.equal(id(t), 'dsh:tokenhub::hy4-preview', t);
  assert.equal(id('不存在'), undefined);
  assert.equal(findBoss('Claude Code'), 'claude');
  assert.equal(findBoss('谷歌'), 'antigravity');
  assert.equal(findWorker('hy4', { agy: { installed: true } }), null);
});

test('同一个对话用太久会提醒开新的', async () => {
  const cwd = project();
  const r = await run(cwd, '#写入 a.txt 内容 1');
  assert.equal(r.longSession, undefined);
  patchTask(r.id, { usage: { inputTokens: 16_000_000 } }, dataDir);
  const next = await run(cwd, '#写入 a.txt 内容 2', { sessionId: r.sessionId });
  assert.equal(next.longSession, true);
  assert.match(next.orchestratorHint, /开新会话/);
  assert.ok((await view(cwd)).review.warnings.some(w => /越往后越贵/.test(w)));
});

test('老板用量：在上层文件夹打开的，只算为这个项目派活的那一段', async () => {
  const cwd = project();
  const home = join(cwd, '..', 'claude-home');
  const dir = p => join(home, '.claude', 'projects', realpathSync(p).replace(/[^a-zA-Z0-9]/g, '-'));
  const line = (id, tool, input) => JSON.stringify({ type: 'assistant', timestamp: '2026-12-25T08:00:00Z', sessionId: 's', requestId: id, message: { id, usage: { input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 1 }, content: tool ? [{ type: 'tool_use', name: `mcp__plugin_three-cobblers_three-cobblers__${tool}`, input }] : [] } });
  mkdirSync(dir(join(cwd, '..')), { recursive: true });
  const up = join(dir(join(cwd, '..')), 'a.jsonl');
  const start = [line('1'), line('2', 'cobblers_plan', { cwd }), line('3'), line('3'), line('4', 'cobblers_review', { taskId: 'cli_x' })];
  writeFileSync(up, `${start.join('\n')}\n`);
  const scan = () => scanClaudeUsage(cwd, { home, taskIds: new Set(['cli_x']) });
  assert.deepEqual(await scan(), { requests: 3, inputTokens: 30, cacheReadTokens: 300, outputTokens: 3 });
  // 后来做了别的项目，又回来；日志是接着往后写的
  writeFileSync(up, `${[...start, line('5'), line('6', 'cobblers_plan', { cwd: '/别的' }), line('7'), line('8', 'cli_worker_run', { cwd })].join('\n')}\n`);
  assert.equal((await scan()).requests, 4);
  mkdirSync(dir(cwd), { recursive: true });
  writeFileSync(join(dir(cwd), 'b.jsonl'), `${line('9')}\n${line('10')}\n`);
  assert.equal((await scan()).requests, 6);
});

test('小工具：拆问题、读额度、算老板用量', async () => {
  assert.deepEqual(parseQuestion('[ASK_MAIN] 只有一句').options, []);
  const q = parseQuestion('[ASK_MAIN]\n已下单的菜能不能取消？方案 A：1 分钟内可取消（推荐）。方案 B：不能取消。');
  assert.equal(q.title, '已下单的菜能不能取消？');
  assert.deepEqual(q.options, ['1 分钟内可取消（推荐）', '不能取消']);
  assert.deepEqual(parseAgyUsage('Gemini Models  Weekly Limit Remaining  44%  2026-12-08 06:04 UTC')[0], { name: 'Gemini Models', span: '周额度', left: 44, resetAt: Date.UTC(2026, 11, 8, 6, 4) });
  assert.equal(parseAgyUsage('Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-28T14:14:46Z')[0].resetAt, Date.UTC(2026, 11, 28, 14, 14, 46));
  assert.equal(parseAgyUsage('Gemini Models\tFive Hour Limit Remaining\t100%')[0].left, 100);
  assert.equal((await readQuota()).agy.items[0].left, 44);
  assert.equal(await scanClaudeUsage(project()), null);
});
