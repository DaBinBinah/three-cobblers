/**
 * 两样补充数据：
 * 1. 指挥（Claude Code）在这个项目里用了多少 Token —— 读它自己的本地日志，只取用量数字，不看内容。
 * 2. 剩余额度 —— 能查到的才显示，查不到就说查不到，不估。
 */
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { buildSpawnSpec, findBinaryOnPath } from './adapters.mjs';

const fileCache = new Map(); // path -> { stamp, rows }

async function readUsageRows(file) {
  const st = statSync(file);
  const stamp = `${st.size}:${st.mtimeMs}`;
  const hit = fileCache.get(file);
  if (hit?.stamp === stamp) return hit.rows;
  const rows = new Map(); // 同一次请求会写好几行，按请求去重，留最后一行
  for await (const line of createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
    if (!line.includes('"usage"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const u = o?.message?.usage;
    if (o?.type !== 'assistant' || !u) continue;
    rows.set(`${o.message.id || ''}:${o.requestId || ''}`, {
      at: Date.parse(o.timestamp) || 0, sid: o.sessionId || '',
      input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0),
      cache: u.cache_read_input_tokens || 0, output: u.output_tokens || 0
    });
  }
  const list = [...rows.values()];
  if (fileCache.size > 400) fileCache.clear();
  fileCache.set(file, { stamp, rows: list });
  return list;
}

const sumCache = new Map();
/** 日志可能有几百兆，30 秒内重复问就用上次的结果 */
export async function claudeUsage(cwd, opts = {}) {
  const hit = sumCache.get(cwd);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  const value = await scanClaudeUsage(cwd, opts);
  sumCache.set(cwd, { at: Date.now(), value });
  return value;
}

/** Claude Code 把每个项目的日志放在 ~/.claude/projects/<路径里的符号都换成横线>/ */
export async function scanClaudeUsage(cwd, { since = 0, skipSessions = new Set(), home = homedir() } = {}) {
  let real = resolve(cwd);
  try { real = (realpathSync.native || realpathSync)(real); } catch {}
  const dirs = [...new Set([resolve(cwd), real])].map(p => join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects', p.replace(/[^a-zA-Z0-9]/g, '-')));
  const sum = { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  let found = false;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl') || skipSessions.has(name.slice(0, -6))) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < since) continue;
        for (const r of await readUsageRows(file)) {
          if (r.at < since || skipSessions.has(r.sid)) continue;
          found = true;
          sum.requests += 1;
          sum.inputTokens += r.input;
          sum.cacheReadTokens += r.cache;
          sum.outputTokens += r.output;
        }
      } catch {}
    }
  }
  return found ? sum : null;
}

/** 解析 `agy usage` 的文字输出，例如：Gemini Models  Weekly Limit Remaining  44%  2026-12-08 06:04 UTC */
export function parseAgyUsage(text) {
  const out = [];
  for (const raw of String(text || '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[a-zA-Z]/g, '').split(/[\r\n]+/)) {
    const m = raw.match(/^\s*(\S.*?)(?:\t|\s{2,})(.*?Limit)(?:\s+Remaining)?\s+(\d{1,3}(?:\.\d+)?)%(?:\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2}) UTC)?/i);
    if (!m) continue;
    const reset = m[4] && !m[4].startsWith('1970') ? Date.parse(`${m[4].replace(' ', 'T')}:00Z`) : 0;
    const span = /week/i.test(m[2]) ? '周额度' : /five|5.?hour/i.test(m[2]) ? '5 小时额度' : /day|daily/i.test(m[2]) ? '每日额度' : m[2].trim();
    out.push({ name: m[1].trim(), span, left: Math.min(100, Number(m[3])), resetAt: reset || 0 });
  }
  return out;
}

let quotaCache = { at: 0, data: null, busy: null };
export function readQuota({ force = false } = {}) {
  if (!force && quotaCache.data && Date.now() - quotaCache.at < 300_000) return Promise.resolve(quotaCache.data);
  if (quotaCache.busy) return quotaCache.busy;
  const bin = findBinaryOnPath('agy');
  quotaCache.busy = new Promise(done => {
    if (!bin) return done({ agy: { installed: false, items: [] } });
    const spec = buildSpawnSpec(bin, ['usage']);
    const child = execFile(spec.command, spec.args, { timeout: 25_000, windowsHide: true, shell: spec.useShell, windowsVerbatimArguments: Boolean(spec.verbatimArgs), env: { ...process.env, NO_COLOR: '1' } }, (err, stdout) => {
      const items = parseAgyUsage(stdout);
      done({ agy: { installed: true, items, ...(items.length ? {} : { error: err?.killed ? '查询超时' : '没查到，可以在终端里运行 agy usage 看' }) } });
    });
    child.stdin?.end();
  }).then(data => {
    quotaCache = { at: Date.now(), data, busy: null };
    return data;
  });
  return quotaCache.busy;
}
