/**
 * 存档：每次派活前后，把项目状态存进一个独立的影子 Git 仓库。
 *
 * - 影子仓库放在数据目录里（<dataDir>/checkpoints/<项目哈希>/repo.git），
 *   不会碰项目自己的 .git，项目不是 Git 仓库也能用。
 * - 遵守项目的 .gitignore：被忽略的文件（.env、node_modules 等）不存，也就不能还原。
 * - 还原只动「这一轮改过的文件」，还原前先把当前状态存一份，所以还原本身也能撤销。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const MAX_CHECKPOINT_FILES = 40_000;
export const MAX_CHECKPOINT_BYTES = 1024 * 1024 * 1024; // 1 GB
const GIT_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SHA_RE = /^[a-f0-9]{40,64}$/;

// 依赖和缓存目录：体积大、可再生成，不存
const EXCLUDES = [
  '.git/', 'node_modules/', '.venv/', 'venv/', '__pycache__/', '.pytest_cache/', '.mypy_cache/',
  '.gradle/', '.next/', '.nuxt/', '.turbo/', '.parcel-cache/', '.cache/', 'Pods/', 'DerivedData/',
  '.DS_Store', 'Thumbs.db'
];

const canonical = p => {
  const abs = resolve(String(p || ''));
  try { return (realpathSync.native || realpathSync)(abs); } catch { return abs; }
};
const fold = p => (process.platform === 'win32' ? p.toLowerCase() : p);

/** a 等于 b，或 a 在 b 里面 */
export function isInside(a, b) {
  const rel = relative(fold(b), fold(a));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function checkpointDir(cwd, dataDir) {
  const key = createHash('sha256').update(fold(canonical(cwd))).digest('hex').slice(0, 20);
  return join(dataDir, 'checkpoints', key);
}

/** 不要让外面的 GIT_* 变量影响影子仓库 */
function cleanEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(k)) env[k] = v;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_AUTHOR_NAME: 'three-cobblers', GIT_AUTHOR_EMAIL: 'checkpoint@localhost',
    GIT_COMMITTER_NAME: 'three-cobblers', GIT_COMMITTER_EMAIL: 'checkpoint@localhost',
    LC_ALL: 'C',
    ...extra
  };
}

function git(repo, worktree, args, { input, env, encoding = 'utf8', timeout = GIT_TIMEOUT_MS } = {}) {
  return new Promise(done => {
    const child = execFile('git', [
      `--git-dir=${repo}`, `--work-tree=${worktree}`,
      '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false',
      ...args
    ], {
      cwd: worktree, env: cleanEnv(env), encoding, timeout, windowsHide: true, maxBuffer: MAX_BUFFER
    }, (err, stdout, stderr) => {
      done({
        ok: !err,
        code: err?.code ?? 0,
        out: stdout,
        err: String(stderr || err?.message || '').trim()
      });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
}

async function ensureRepo(cwd, dataDir) {
  const dir = checkpointDir(cwd, dataDir);
  const repo = join(dir, 'repo.git');
  if (!existsSync(join(repo, 'HEAD'))) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const init = await git(repo, cwd, ['init', '-q']);
    if (!init.ok) return { ok: false, code: init.code === 'ENOENT' ? 'no-git' : 'init-failed', error: init.err };
    for (const [k, v] of [
      ['core.autocrlf', 'false'], ['core.safecrlf', 'false'], ['core.longpaths', 'true'],
      ['core.bare', 'false'], ['gc.auto', '0'], ['commit.gpgsign', 'false'], ['advice.addEmbeddedRepo', 'false']
    ]) await git(repo, cwd, ['config', k, v]);
    writeFileSync(join(dir, 'project.json'), JSON.stringify({ cwd, createdAt: Date.now() }, null, 2), 'utf8');
  }
  mkdirSync(join(repo, 'info'), { recursive: true });
  writeFileSync(join(repo, 'info', 'exclude'), `${EXCLUDES.join('\n')}\n`, 'utf8');
  // attributes：不做换行转换，存进去是什么、拿出来就是什么
  writeFileSync(join(repo, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n', 'utf8');
  // 上次异常退出留下的锁
  const lock = join(repo, 'index.lock');
  try {
    if (Date.now() - statSync(lock).mtimeMs > GIT_TIMEOUT_MS + 10_000) unlinkSync(lock);
  } catch {}
  return { ok: true, repo };
}

function refuseReason(cwd, dataDir) {
  const home = canonical(homedir());
  if (dirname(cwd) === cwd) return '这是磁盘根目录';
  if (isInside(home, cwd)) return '这是整个用户目录，范围太大';
  if (isInside(canonical(dataDir), cwd)) return '工具自己的数据目录在这个文件夹里';
  return '';
}

/** 存之前先看体量，太大的项目不硬存，免得卡住 */
async function measure(repo, cwd) {
  const ls = await git(repo, cwd, ['ls-files', '-co', '--exclude-standard', '-z'], { timeout: 30_000 });
  if (!ls.ok) return { ok: false, error: ls.err || '列文件超时' };
  const files = ls.out.split('\0').filter(Boolean);
  if (files.length > MAX_CHECKPOINT_FILES) return { ok: false, error: `文件太多（${files.length} 个）` };
  let bytes = 0;
  for (const f of files) {
    try { bytes += lstatSync(join(cwd, f)).size; } catch {}
    if (bytes > MAX_CHECKPOINT_BYTES) return { ok: false, error: '项目超过 1 GB' };
  }
  return { ok: true, files: files.length, bytes };
}

/**
 * 存一份当前状态。成功返回 { ok, id, files, nested }；
 * 存不了返回 { ok:false, code, error }，由调用方决定要不要继续派活。
 */
export async function createCheckpoint(cwd, dataDir, label = '') {
  const root = canonical(cwd);
  const why = refuseReason(root, dataDir);
  if (why) return { ok: false, code: 'refused', error: why };
  try {
    const r = await ensureRepo(root, dataDir);
    if (!r.ok) return r;
    const size = await measure(r.repo, root);
    if (!size.ok) return { ok: false, code: 'too-large', error: size.error };
    const add = await git(r.repo, root, ['add', '-A', '--ignore-errors', '--', '.']);
    const tree = await git(r.repo, root, ['write-tree']);
    if (!tree.ok) return { ok: false, code: 'write-failed', error: tree.err || add.err };
    const treeId = tree.out.trim();
    const commit = await git(r.repo, root, ['commit-tree', treeId], { input: String(label || 'checkpoint').slice(0, 200) });
    if (!commit.ok) return { ok: false, code: 'write-failed', error: commit.err };
    const id = commit.out.trim();
    await git(r.repo, root, ['update-ref', `refs/checkpoints/${id}`, id]);
    // 项目里套着别的 Git 仓库时，影子仓库只记得住一个指针，存不下里面的内容
    const ls = await git(r.repo, root, ['ls-files', '-s', '-z']);
    const nested = ls.ok ? ls.out.split('\0').filter(l => l.startsWith('160000 ')).map(l => l.slice(l.indexOf('\t') + 1)) : [];
    return {
      ok: true, id, files: size.files, bytes: size.bytes,
      ...(nested.length ? { nested: nested.slice(0, 20) } : {}),
      ...(add.ok ? {} : { partial: add.err.split('\n').slice(0, 3).join('；').slice(0, 300) })
    };
  } catch (err) {
    return { ok: false, code: 'error', error: err?.message || String(err) };
  }
}

function openRepo(cwd, dataDir) {
  const root = canonical(cwd);
  const repo = join(checkpointDir(root, dataDir), 'repo.git');
  return existsSync(join(repo, 'HEAD')) ? { root, repo } : null;
}

const okId = id => SHA_RE.test(String(id || ''));

/** 两份存档之间改了哪些文件 */
export async function listChanges(cwd, dataDir, from, to) {
  const r = openRepo(cwd, dataDir);
  if (!r || !okId(from) || !okId(to)) return { ok: false, error: '没有这份存档' };
  const names = await git(r.repo, r.root, ['diff-tree', '-r', '-z', '--no-renames', '--name-status', from, to]);
  if (!names.ok) return { ok: false, error: names.err };
  const num = await git(r.repo, r.root, ['diff-tree', '-r', '-z', '--no-renames', '--numstat', from, to]);
  const lines = new Map();
  if (num.ok) {
    for (const row of num.out.split('\0')) {
      const m = row.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/);
      if (m) lines.set(m[3], { added: m[1] === '-' ? null : +m[1], removed: m[2] === '-' ? null : +m[2] });
    }
  }
  const parts = names.out.split('\0');
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const n = lines.get(parts[i + 1]) || {};
    files.push({ path: parts[i + 1], status: parts[i][0], added: n.added ?? null, removed: n.removed ?? null });
  }
  return {
    ok: true, files,
    added: files.reduce((a, f) => a + (f.added || 0), 0),
    removed: files.reduce((a, f) => a + (f.removed || 0), 0)
  };
}

export async function diffText(cwd, dataDir, from, to, file, maxChars = 60_000) {
  const r = openRepo(cwd, dataDir);
  if (!r || !okId(from) || !okId(to)) return { ok: false, error: '没有这份存档' };
  const res = await git(r.repo, r.root, ['--literal-pathspecs', 'diff-tree', '-p', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', from, to, ...(file ? ['--', file] : [])]);
  if (!res.ok) return { ok: false, error: res.err };
  return { ok: true, diff: res.out.slice(0, maxChars), truncated: res.out.length > maxChars };
}

/** 读某份存档里的一个文件，给对比图用 */
export async function readFileAt(cwd, dataDir, id, file) {
  const r = openRepo(cwd, dataDir);
  if (!r || !okId(id) || typeof file !== 'string' || !file || file.includes('\0')) return { ok: false, error: '没有这份存档' };
  const res = await git(r.repo, r.root, ['cat-file', 'blob', `${id}:${file}`], { encoding: 'buffer' });
  return res.ok ? { ok: true, data: res.out } : { ok: false, error: '那时候还没有这个文件' };
}

async function treeMap(r, id) {
  const res = await git(r.repo, r.root, ['ls-tree', '-r', '-z', id]);
  if (!res.ok) throw new Error(res.err || '读存档失败');
  const map = new Map();
  for (const row of res.out.split('\0')) {
    const tab = row.indexOf('\t');
    if (tab > 0) map.set(row.slice(tab + 1), row.slice(0, tab)); // "mode type sha"
  }
  return map;
}

/**
 * 把「from → to 之间改过的文件」恢复成 from 的样子。
 * 如果这些文件后来又被改过，先不动，返回 changed-since 和文件清单；确认后带 force 再来。
 */
export async function restoreChanges(cwd, dataDir, from, to, { force = false } = {}) {
  const r = openRepo(cwd, dataDir);
  if (!r || !okId(from) || !okId(to)) return { ok: false, code: 'not-found', error: '没有这份存档' };
  const now = await createCheckpoint(r.root, dataDir, '还原前自动存档');
  if (!now.ok) return { ok: false, code: 'backup-failed', error: `还原前没能存下当前状态，所以没有动任何文件：${now.error}` };
  try {
    const [a, b, cur] = [await treeMap(r, from), await treeMap(r, to), await treeMap(r, now.id)];
    const paths = [...new Set([...a.keys(), ...b.keys()])].filter(p => a.get(p) !== b.get(p) && cur.get(p) !== a.get(p));
    if (!paths.length) return { ok: true, files: [], undo: null };
    const later = paths.filter(p => cur.get(p) !== b.get(p));
    if (later.length && !force) {
      return { ok: false, code: 'changed-since', files: later.slice(0, 50), error: `有 ${later.length} 个文件后来又改过，换回旧版会把后来的改动也盖掉` };
    }
    const isLink = v => String(v || '').startsWith('160000 ');
    const skipped = paths.filter(p => isLink(a.get(p)) || isLink(cur.get(p)));
    const todo = paths.filter(p => !skipped.includes(p));
    const remove = todo.filter(p => !a.has(p));
    const write = todo.filter(p => a.has(p));
    // 先删后写：避免「文件变目录」之类的冲突
    for (const p of remove) {
      const full = join(r.root, p);
      if (!isInside(canonical(dirname(full)), r.root)) continue; // 上级是指到外面的链接，不动
      try { unlinkSync(full); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
      for (let d = dirname(full); d !== r.root && isInside(d, r.root); d = dirname(d)) {
        try { rmdirSync(d); } catch { break; }
      }
    }
    if (write.length) {
      const index = join(dirname(r.repo), `restore-${randomBytes(4).toString('hex')}.index`);
      try {
        const env = { GIT_INDEX_FILE: index };
        const read = await git(r.repo, r.root, ['read-tree', from], { env });
        const out = read.ok && await git(r.repo, r.root, ['checkout-index', '-f', '-z', '--stdin'], { env, input: `${write.join('\0')}\0` });
        if (!out?.ok) return { ok: false, code: 'restore-failed', error: `没能全部还原：${(out || read).err}`, undo: { from: now.id, to: from } };
      } finally {
        try { unlinkSync(index); } catch {}
      }
    }
    const after = await createCheckpoint(r.root, dataDir, '还原之后');
    return {
      ok: true, files: todo, ...(skipped.length ? { skipped } : {}),
      undo: after.ok ? { from: now.id, to: after.id } : null
    };
  } catch (err) {
    return { ok: false, code: 'restore-failed', error: err?.message || String(err) };
  }
}

/* ================= 不让干活的 AI 自己提交 ================= */

const GUARD_HOOKS = ['pre-commit', 'pre-merge-commit', 'pre-push'];

/**
 * 给干活的进程套一层 Git 钩子：git commit / git push 会被拦下并说明原因。
 * 用环境变量注入，不改用户的 Git 配置，也不改项目里的钩子。
 */
export function workerGitGuardEnv(dataDir, baseEnv = process.env) {
  try {
    const dir = join(dataDir, 'git-guard');
    mkdirSync(dir, { recursive: true });
    const body = '#!/bin/sh\necho "[three-cobblers] Commit/push is done by the orchestrator. Just edit files and report." >&2\necho "[三个臭皮匠] 提交和推送由指挥来做，你只管改文件。" >&2\nexit 1\n';
    for (const h of GUARD_HOOKS) {
      const f = join(dir, h);
      let same = false;
      try { same = readFileSync(f, 'utf8') === body; } catch {}
      if (!same) writeFileSync(f, body, { encoding: 'utf8', mode: 0o755 });
    }
    const n = Number(baseEnv.GIT_CONFIG_COUNT) || 0;
    return {
      GIT_CONFIG_COUNT: String(n + 1),
      [`GIT_CONFIG_KEY_${n}`]: 'core.hooksPath',
      [`GIT_CONFIG_VALUE_${n}`]: process.platform === 'win32' ? dir.replace(/\\/g, '/') : dir
    };
  } catch {
    return {};
  }
}

/* ================= 验收命令 ================= */

/**
 * 由工具自己跑验收命令（比如 npm test），不听干活的 AI 汇报。
 * 返回 { promise, stop }；结果是 { status: passed|failed|timeout|stopped, exitCode, ms, output }。
 */
export function runVerify(command, cwd, { timeoutMs = 300_000, env = process.env, kill = pid => process.kill(-pid, 'SIGKILL') } = {}) {
  const startedAt = Date.now();
  let out = '';
  let state = '';
  let finish;
  const promise = new Promise(res => { finish = res; });
  let child;
  const end = (status, exitCode = null) => {
    clearTimeout(timer);
    finish({ command, status: state || status, exitCode, ms: Date.now() - startedAt, output: out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trim().slice(-4000) });
  };
  const stop = why => {
    if (state) return;
    state = why;
    try { if (child?.pid) kill(child.pid); } catch {}
    setTimeout(() => end(why), 1500).unref?.();
  };
  const timer = setTimeout(() => stop('timeout'), timeoutMs);
  try {
    child = spawn(command, { cwd, shell: true, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    out = err?.message || String(err);
    end('failed', -1);
    return { promise, stop: () => {} };
  }
  const eat = d => { out = (out + d).slice(-20_000); };
  child.stdout.setEncoding('utf8').on('data', eat);
  child.stderr.setEncoding('utf8').on('data', eat);
  child.once('error', err => { eat(err.message); end('failed', -1); });
  child.once('exit', code => setTimeout(() => end(code === 0 ? 'passed' : 'failed', code), 150));
  return { promise, stop: () => stop('stopped') };
}
