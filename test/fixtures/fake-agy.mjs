#!/usr/bin/env node
// 假的 agy：按官方 stream-json 协议说话，用来测试，不联网、不花钱。
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const argv = process.argv.slice(2);
if (argv[0] === '--version') { console.log('1.6.4'); process.exit(0); }
if (argv[0] === 'models') { console.log('gemini-3-pro-high'); process.exit(0); }
if (argv[0] === 'usage') { console.log('Gemini Models  Weekly Limit Remaining  44%  2099-12-08 06:04 UTC'); process.exit(0); }

let prompt = '';
for await (const c of process.stdin) prompt += c;
if (process.env.FAKE_AGY_LOG) appendFileSync(process.env.FAKE_AGY_LOG, `${JSON.stringify({ argv, prompt, cwd: process.cwd() })}\n`);

const resumed = argv.includes('--conversation');
const id = resumed ? argv[argv.indexOf('--conversation') + 1] : `conv-${process.pid}`;
const say = o => console.log(JSON.stringify(o));
const step = (i, type, state, extra = {}) => say({ event: 'step_update', conversation_id: id, step_update: { step_index: i, step_type: type, state, ...extra } });
// 和真的一样：每一步报自己的用量，最后报整个对话的累计
const once = { input_tokens: 200, cache_read_tokens: 800, output_tokens: 50, thinking_tokens: 20, total_tokens: 250 };
const usage = resumed ? Object.fromEntries(Object.entries(once).map(([k, v]) => [k, v * 2])) : once;
const end = (response, extra = {}) => {
  step(9, 'agent_response', 'DONE', { usage: once });
  say({ event: 'result', conversation_id: id, result: { conversation_id: id, status: 'SUCCESS', response, finished_reason: 'completed', usage, ...extra } });
  process.exit(extra.status === 'ERROR' ? 1 : 0);
};
const wait = ms => new Promise(r => setTimeout(r, ms));
const has = w => prompt.includes('#' + w);

say({ event: 'init', conversation_id: id, init: { model: 'gemini-3-pro-high' } });
if (has('慢慢做')) await wait(Number(prompt.match(/#慢慢做(\d+)/)?.[1]) || 1500);
if (has('挂机')) await wait(600_000);
if (has('先断一次')) {
  step(0, 'agent_response', 'ACTIVE', { text_delta: '半截草稿不该出现' });
  step(1, 'agent_response', 'ACTIVE', { text_delta: '正式回答' });
  step(1, 'agent_response', 'DONE');
}
if (has('报错')) end('', { status: 'ERROR', error: 'quota exceeded' });
if (has('要提问')) end('[ASK_MAIN]\n背景色用哪种？\nA. 深绿\nB. 米白\n我建议用深绿，更稳重。');
if (has('卡住')) end('[ESCALATE_TO_MAIN] 缺少素材，做不了。');
if (has('光说不做')) end('全部做完了，测试都通过。');
if (has('偷偷提交')) {
  writeFileSync('commit.txt', 'x\n');
  spawnSync('git', ['add', '-A']);
  const r = spawnSync('git', ['commit', '-m', 'worker'], { encoding: 'utf8' });
  end(`git 退出码 ${r.status}`);
}
const m = prompt.match(/#写入 (\S+) 内容 (\S+)/);
if (m) {
  step(2, 'tool', 'ACTIVE', { tool_name: 'write_file', tool_info: { name: 'write_file', parameters: { path: m[1] } } });
  if (m[1].includes('/') && !existsSync(m[1].split('/')[0])) mkdirSync(m[1].split('/').slice(0, -1).join('/'), { recursive: true });
  writeFileSync(m[1], `${m[2]}\n`);
  step(2, 'tool', 'DONE', { tool_name: 'write_file' });
}
end(has('先断一次') ? '' : `写好了 ${m?.[1] || ''}`);
