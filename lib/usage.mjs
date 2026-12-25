/**
 * 两样补充数据：
 * 1. 老板（Claude Code）在这个项目里用了多少 Token —— 读它自己的本地日志，只取用量数字，不看内容。
 * 2. 剩余额度 —— 能查到的才显示，查不到就说查不到，不估。
 */
import { execFile } from 'node:child_process';
import { createReadStream, existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buildSpawnSpec, findBinaryOnPath } from './adapters.mjs';
import { isInside } from './checkpoint.mjs';

const OUR_TOOL = /(?:^|__)(?:cobblers_\w+|cli_(?:worker_run|worker_stop|workspace_diff))$/;
const fileCache = new Map(); // path -> { size, offset, rows: Map }

/** 日志只会往后加，所以记住读到哪了，下次接着读 */
async function readUsageRows(file) {
  const { size } = statSync(file);
  let c = fileCache.get(file);
  if (c?.size === size) return c.rows;
  if (!c || size < c.size) c = { size: 0, offset: 0, rows: new Map() };
  const eat = line => {
    if (!line.includes('"usage"')) return;
    let o;
    try { o = JSON.parse(line); } catch { return; }
    const u = o?.message?.usage;
    if (o?.type !== 'assistant' || !u) return;
    const key = `${o.message.id || ''}:${o.requestId || ''}`; // 同一次请求会写好几行，按请求去重
    const marks = c.rows.get(key)?.marks || [];
    for (const b of Array.isArray(o.message.content) ? o.message.content : []) {
      if (b?.type === 'tool_use' && OUR_TOOL.test(b.name || '') && (b.input?.cwd || b.input?.taskId)) marks.push({ cwd: b.input.cwd || '', taskId: b.input.taskId || '' });
    }
    c.rows.set(key, {
      at: Date.parse(o.timestamp) || 0, sid: o.sessionId || '', marks,
      input: (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0),
      cache: u.cache_read_input_tokens || 0, output: u.output_tokens || 0
    });
  };
  let rest = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { start: c.offset, end: Math.max(c.offset, size - 1) })) {
    const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    const end = buf.lastIndexOf(10);
    if (end < 0) { rest = buf; continue; }
    for (const line of buf.toString('utf8', 0, end).split('\n')) eat(line);
    c.offset += end + 1;
    rest = buf.subarray(end + 1);
  }
  c.size = size;
  if (fileCache.size > 400) fileCache.clear();
  fileCache.set(file, c);
  return c.rows;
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

/**
 * Claude Code 把日志按「在哪个文件夹打开」分开放：~/.claude/projects/<路径里的符号都换成横线>/
 * - 在项目文件夹里打开的：全算这个项目的。
 * - 在上层文件夹（比如主目录）打开的：里面混着别的事，只算第一次到最后一次为这个项目派活、验收之间的部分。
 */
export async function scanClaudeUsage(cwd, { since = 0, taskIds = new Set(), home = homedir() } = {}) {
  let real = resolve(cwd);
  try { real = (realpathSync.native || realpathSync)(real); } catch {}
  const roots = [...new Set([resolve(cwd), real])];
  const isMine = m => (m.cwd ? roots.some(r => isInside(resolve(m.cwd), r)) : taskIds.has(m.taskId));
  const logRoot = join(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects');
  const dirs = new Map(); // 日志文件夹 -> 是不是项目自己的
  for (const r of roots) {
    for (let at = r, own = true; ; own = false) {
      const dir = join(logRoot, at.replace(/[^a-zA-Z0-9]/g, '-'));
      dirs.set(dir, own || dirs.get(dir) || false);
      if (dirname(at) === at) break;
      at = dirname(at);
    }
  }
  const sum = { requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
  for (const [dir, own] of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < since) continue;
        let rows = [...(await readUsageRows(file)).values()].filter(r => r.at >= since);
        if (!own) {
          const picked = [];
          let open = false;
          let pending = [];
          for (const r of rows) {
            const mine = r.marks.some(isMine);
            if (mine) { picked.push(...pending, r); pending = []; open = true; }
            else if (r.marks.length) { pending = []; open = false; }
            else if (open) pending.push(r);
          }
          rows = picked;
        }
        for (const r of rows) {
          sum.requests += 1;
          sum.inputTokens += r.input;
          sum.cacheReadTokens += r.cache;
          sum.outputTokens += r.output;
        }
      } catch {}
    }
  }
  return sum.requests ? sum : null;
}

/** 解析 `agy usage` 的文字输出，例如：Gemini Models  Weekly Limit Remaining  44%  2026-12-08 06:04 UTC */
export function parseAgyUsage(text) {
  const out = [];
  for (const raw of String(text || '').replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[a-zA-Z]/g, '').split(/[\r\n]+/)) {
    const m = raw.match(/^\s*(\S.*?)(?:\t|\s{2,})(.*?Limit)(?:\s+Remaining)?\s+(\d{1,3}(?:\.\d+)?)%(?:\s+(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)\s*(?:UTC|Z))?/i);
    if (!m) continue;
    const reset = m[4] && !m[4].startsWith('1970') ? Date.parse(`${m[4]}T${m[5]}Z`) : 0;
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
