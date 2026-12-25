/**
 * 控制台的数据层：把任务记录整理成人能看懂的「谁在等你、做成什么样了、大家在干嘛」。
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { createCheckpoint, diffText, isInside, listChanges, readFileAt, restoreChanges } from './checkpoint.mjs';
import {
  addAsk, answerAsk, getTask, hideProject, patchTask, pathsOverlap, projectKey, readProjects, readState, savePlan
} from './store.mjs';
import { BOSSES, findBoss, findWorker, listWorkers, needWorker, parseWorkerId, workerLabel } from './crew.mjs';
import { LONG_SESSION_TOKENS } from './runner.mjs';
import { claudeUsage, readQuota } from './usage.mjs';

const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg)$/i;
const PROSE = /\.(md|markdown|txt|rst|adoc)$/i;
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml' };

const label = t => t.who || (parseWorkerId(t.engine) ? workerLabel(t.engine, t.model) : t.engine);
const bare = s => String(s || '').replace(/\[\s*(ASK_MAIN|ESCALATE_TO_MAIN)\s*\]/gi, '').replace(/\*\*|__|`/g, '').replace(/^#+\s*/gm, '').trim();
const isWriter = t => t.permission !== 'read-only' && t.preset !== 'review';
const verifyBad = t => Boolean(t.verify && ['failed', 'timeout'].includes(t.verify.status));

/** 从「[ASK_MAIN] …」里拆出问题、说明和选项 */
export function parseQuestion(text) {
  // 「方案 A：… 方案 B：…」写在同一行时先拆开
  const lines = bare(text).replace(/([。；;，,？?\s])\s*(?=(?:方案|选项)\s*[A-H1-8][:：、.)）])/g, '$1\n').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const opt = /^(?:[-*•]\s*)?(?:方案\s*|选项\s*)?(?:[（(]?[A-Ha-h1-8][)）.、:：]|[A-H]\s+)\s*(.+)$/;
  const options = [];
  const rest = [];
  for (const l of lines) {
    const m = l.match(opt);
    if (m && m[1].length <= 80) options.push(m[1].trim().replace(/[。；;，,]$/, '')); else rest.push(l);
  }
  const q = rest.findIndex(l => /[?？]/.test(l));
  const title = (q >= 0 ? rest[q] : rest[0] || '有件事要你定').replace(/^(问题|待确认|请确认)[:：]\s*/, '');
  return { title: title.slice(0, 160), detail: rest.filter(l => l !== rest[q >= 0 ? q : 0]).join('\n').slice(0, 900), options: options.length > 1 && options.length <= 5 ? options : [] };
}

function reviewCard(task, dataDir) {
  const files = task.changes?.files || [];
  const r = task.report || {};
  const checks = [...(r.checks || [])];
  if (task.verify?.status === 'passed') checks.push(`验收命令通过：${task.verify.command}`);
  if (task.changes) checks.push(`改了 ${task.changes.count} 个文件，+${task.changes.added} −${task.changes.removed}`);
  const view = { taskId: task.id, engine: task.engine, who: label(task), at: task.finishedAt, brainChecked: Boolean(task.report) };
  const used = (task.sessionTokensBefore || 0) + usageSum(task.usage);
  const pics = files.filter(f => IMAGE.test(f.path) && f.status !== 'D');
  if (r.images?.length) view.images = r.images.map((im, i) => ({ ...im, at: 'report', i }));
  else if (pics.length && pics.length * 2 >= files.length) view.images = pics.slice(0, 12).map(f => ({ label: f.path, after: f.path, ...(f.status === 'A' ? {} : { before: f.path }), at: 'checkpoint' }));
  if (r.metrics?.length) view.metrics = r.metrics;
  if (r.text) view.text = r.text;
  else if (!view.images && files.length && files.every(f => PROSE.test(f.path))) view.prose = files[0].path;
  if (r.table) view.table = r.table;
  return {
    ...view,
    title: r.headline || `「${task.role}」做完了，看看对不对？`,
    detail: r.detail || bare(task.finalText).split(/\r?\n/).filter(Boolean).slice(0, 3).join(' ').slice(0, 260),
    warnings: [...(task.guardrailWarnings || []), ...(task.workspaceChangedCount === 0 ? ['它说做完了，但没有改动任何文件'] : []), ...(task.checkpoint?.error ? [`这一轮没有存档，不能一键换回旧版：${task.checkpoint.error}`] : []), ...(used > LONG_SESSION_TOKENS ? [`这个对话已经用了 ${Math.round(used / 10_000)} 万 Token，越往后越贵。下一批让老板开个新对话再派`] : [])],
    checks, files: files.slice(0, 60), fileCount: task.changes?.count ?? files.length,
    canRestore: Boolean(task.checkpoint?.before), canReturn: true
  };
}

const usageSum = u => (u?.inputTokens || 0) + (u?.cacheReadTokens || 0) + (u?.outputTokens || 0);

function phaseText(t) {
  if (t.phase === 'queued') return `排队中，等「${t.waitingFor?.role || '别的任务'}」做完`;
  if (t.phase === 'verifying') return '写完了，工具正在自己跑验收';
  if (t.phase === 'retrying') return '网络断了一下，正在自动接着做';
  if (t.phase === 'stopping') return '正在停下来';
  const last = [...(t.timeline || [])].reverse().find(e => e.kind === 'text' || e.kind === 'tool_call');
  if (last?.kind === 'tool_call') return `${t.role}：正在用 ${last.tool}`;
  return `正在做：${t.role}`;
}

export async function buildConsole({ runner, dataDir, withClaude = true }) {
  const status = runner.listStatus();
  const workers = listWorkers(status.engines);
  const tasks = [...status.activeTasks, ...status.recentTasks];
  const saved = readProjects(dataDir);
  const map = new Map();
  const slot = cwd => {
    const key = projectKey(cwd);
    if (!map.has(key)) map.set(key, { key, cwd: resolve(cwd), tasks: [], plan: saved.projects[key] || null });
    return map.get(key);
  };
  for (const p of Object.values(saved.projects)) if (p?.cwd) slot(p.cwd);
  for (const t of tasks) if (t.cwd) slot(t.cwd).tasks.push(t);
  for (const a of saved.asks) if (!a.answeredAt) slot(a.cwd);

  const projects = [];
  for (const p of map.values()) {
    p.tasks.sort((a, b) => b.startedAt - a.startedAt);
    const newest = p.tasks[0];
    const openAsks = saved.asks.filter(a => !a.answeredAt && projectKey(a.cwd) === p.key);
    const touched = Math.max(newest?.updatedAt || 0, p.plan?.updatedAt || 0, ...openAsks.map(a => a.createdAt));
    if (p.plan?.hiddenAt && p.plan.hiddenAt >= touched) continue;

    // 同一个会话后面又有新任务的，说明这一轮已经有人接手，不用再问人
    const superseded = t => p.tasks.some(o => o.id !== t.id && t.sessionId && o.sessionId === t.sessionId && o.startedAt > t.startedAt);
    const live = p.tasks.filter(t => t.status !== 'running' && !superseded(t) && !t.review && !t.dismissedAt);

    const asks = openAsks.map(a => ({ type: 'ask', id: a.id, engine: 'boss', who: a.from, title: a.question, detail: a.detail, options: a.options, at: a.createdAt }));
    for (const t of live) {
      const base = { taskId: t.id, engine: t.engine, who: label(t), at: t.finishedAt };
      if (t.needsInput) asks.push({ ...base, type: 'question', ...parseQuestion(t.finalText) });
      else if (t.escalated) asks.push({ ...base, type: 'stuck', title: `「${t.role}」卡住了，需要换个人接手`, detail: bare(t.finalText).slice(0, 600) });
      else if (t.status === 'completed' && verifyBad(t)) asks.push({ ...base, type: 'verify', title: `「${t.role}」说做完了，但验收没过`, detail: t.verify.status === 'timeout' ? '验收命令跑太久，超时了。' : '工具自己跑了一遍检查，结果不对。', output: t.verify.output, command: t.verify.command });
      else if (t.status === 'failed') asks.push({ ...base, type: 'failed', title: `「${t.role}」中途停了`, detail: String(t.timedOut ? '到时间上限了，还没做完。' : t.error || '原因不明').slice(0, 400), canResume: Boolean(t.sessionId) });
    }
    asks.sort((a, b) => a.at - b.at);

    const waiting = live.filter(t => t.status === 'completed' && isWriter(t) && !t.needsInput && !t.escalated && !verifyBad(t) && (t.workspaceChangedCount !== 0 || t.report));
    const lastDecided = p.tasks.find(t => t.review && !superseded(t));
    const shown = waiting[0];
    const running = p.tasks.filter(t => t.status === 'running');

    // 项目指定的人在前面，派过活的其他人跟在后面
    const brain = p.tasks.find(t => t.brain)?.brain || '';
    const crew = new Map();
    const join = (id, role) => {
      const w = workers.find(x => x.id === id) || (parseWorkerId(id) && { ...parseWorkerId(id), id });
      if (!w) return;
      const who = w.label || workerLabel(w.engine, w.model);
      if (!crew.has(who)) crew.set(who, { engine: w.engine, model: w.model || w.detail || '', role });
    };
    join(p.plan?.worker, '干活');
    join(p.plan?.artist, '做图片');
    for (const t of p.tasks) if (!crew.has(label(t))) crew.set(label(t), { engine: t.engine, model: t.model || '', role: '帮手' });
    const team = [...crew].slice(0, 5).map(([who, c]) => {
      const mine = p.tasks.filter(t => label(t) === who);
      const run = mine.find(t => t.status === 'running' && t.phase !== 'queued') || mine.find(t => t.status === 'running');
      const stopped = !run && mine[0]?.status === 'stopped' && !superseded(mine[0]) && mine[0].sessionId ? mine[0] : null;
      return {
        engine: c.engine, who, model: run?.model || c.model, role: c.role,
        installed: Boolean(status.engines[c.engine]?.installed),
        state: run ? (run.phase === 'queued' ? 'queued' : 'working') : stopped ? 'stopped' : 'idle',
        text: run ? phaseText(run) : stopped ? `「${stopped.role}」停在半路，点「接着干」会从停下的地方继续` : mine[0] ? `上一个活：${mine[0].role}` : '这个项目还没给它派活',
        step: run?.step || 0, startedAt: run?.startedAt || 0, taskId: run?.id || stopped?.id || ''
      };
    });

    const byWorker = {};
    for (const t of p.tasks) {
      const u = byWorker[label(t)] ||= { engine: t.engine, tasks: 0, steps: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 };
      u.tasks += 1;
      u.steps += t.step || 0;
      for (const k of ['inputTokens', 'cacheReadTokens', 'outputTokens']) u[k] += t.usage?.[k] || 0;
    }
    const first = p.tasks.length ? p.tasks[p.tasks.length - 1].startedAt : p.plan?.createdAt || 0;
    const boss = withClaude && first
      ? await claudeUsage(p.cwd, { since: Math.min(first, p.plan?.createdAt || first) - 3_600_000, taskIds: new Set(p.tasks.map(t => t.id)) }).catch(() => null)
      : null;

    projects.push({
      key: p.key, cwd: p.cwd, name: p.plan?.name || basename(p.cwd) || p.cwd, kind: p.plan?.kind || '', goal: p.plan?.goal || '',
      batches: p.plan?.batches || [], current: p.plan?.current || 0, updatedAt: touched,
      brain, boss: p.plan?.boss || '', bossName: BOSSES[p.plan?.boss] || '', worker: p.plan?.worker || '', artist: p.plan?.artist || '', asks, waiting: asks.length + waiting.length, moreReviews: Math.max(0, waiting.length - 1),
      review: shown ? reviewCard(shown, dataDir) : null,
      decided: !shown && lastDecided ? { taskId: lastDecided.id, role: lastDecided.role, ...lastDecided.review } : null,
      running: running.length, team, usage: { byWorker, boss },
      jobs: p.tasks.slice(0, 60).map(t => ({
        id: t.id, role: t.role, engine: t.engine, who: label(t), model: t.model, at: t.startedAt, ms: t.durationMs, tokens: usageSum(t.usage),
        changes: t.changes ? { count: t.changes.count, added: t.changes.added, removed: t.changes.removed } : null, touched: (t.touchedFiles || []).length,
        session: t.sessionId || '', rework: p.tasks.some(o => o.sessionId && o.sessionId === t.sessionId && o.startedAt < t.startedAt), readOnly: !isWriter(t),
        state: t.status === 'running' ? (t.phase === 'queued' ? 'queued' : 'working')
          : t.review?.state || (t.status === 'stopped' ? 'stopped' : t.status === 'failed' ? 'failed' : superseded(t) ? 'continued'
            : t.needsInput ? 'asked' : t.escalated ? 'stuck' : verifyBad(t) ? 'unverified' : isWriter(t) && t.workspaceChangedCount !== 0 ? 'review' : 'done')
      })),
      log: p.tasks.slice(0, 12).flatMap(t => (t.timeline || []).slice(-25).map(e => ({ at: e.at, engine: t.engine, who: label(t), kind: e.kind, tool: e.tool || '', bad: e.status === 'error', text: String(e.text || '').slice(0, 400) })))
        .sort((a, b) => a.at - b.at).slice(-160)
    });
  }
  projects.sort((a, b) => (b.waiting > 0) - (a.waiting > 0) || (b.running > 0) - (a.running > 0) || b.updatedAt - a.updatedAt);
  return {
    ok: true, now: Date.now(), projects, settings: status.settings, stats: status.stats, workers,
    bosses: Object.entries(BOSSES).map(([id, name]) => ({ id, name })),
    engines: Object.fromEntries(Object.entries(status.engines).map(([id, e]) => [id, { id, name: e.name, installed: e.installed, version: e.version }]))
  };
}

const fail = (code, error, extra = {}) => ({ status: code === 'not-found' ? 404 : 400, data: { ok: false, code, error, ...extra } });
const good = data => ({ status: 200, data: { ok: true, ...data } });

/** 退回意见的写法来自「像什么 → 应该像什么 → 怎么算做到」这套经验 */
function reworkPrompt(note) {
  return `退回返工。用户亲自看过成品，意见原文如下：\n\n${note}\n\n要求：\n1. 逐条照着意见改，只改意见里提到的地方，已经通过的部分别动。\n2. 改完自己先核对每一条是不是真的做到了，再汇报。\n3. 汇报不超过 6 行：改了什么，哪一条没做到、为什么。`;
}

export async function reviewTask({ taskId, action, note = '', force = false }, { runner, dataDir }) {
  const task = getTask(taskId, dataDir);
  if (!task) return fail('not-found', '找不到这次派活的记录');
  if (task.status === 'running') return fail('still-running', '它还在干活，等做完再说');
  const save = review => patchTask(task.id, { review }, dataDir);
  const busy = () => readState(dataDir).tasks.find(t => t.status === 'running' && t.permission !== 'read-only' && pathsOverlap(t.cwd, task.cwd));

  if (action === 'accept') return good({ review: save({ state: 'accepted', at: Date.now(), note: String(note).slice(0, 2000) }).review });

  if (action === 'return') {
    const text = String(note).trim();
    if (!text) return fail('need-note', '先写一句意见，它才知道改哪里');
    const res = await runner.runTask({
      worker: task.worker || task.engine, cwd: task.cwd, sessionId: task.sessionId || '', permission: task.permission,
      role: `${String(task.role).replace(/（返工）$/, '')}（返工）`, brain: task.brain, async: true, ...(task.verifyCommand ? { verify: task.verifyCommand } : {}),
      prompt: task.sessionId ? reworkPrompt(text) : `之前的任务：${task.promptPreview}\n\n${reworkPrompt(text)}`
    });
    if (!res.ok && !res.id) return fail(res.code || 'run-failed', res.error || '没能派出去');
    return good({ review: save({ state: 'returned', at: Date.now(), note: text.slice(0, 2000), nextTaskId: res.id }).review, taskId: res.id });
  }

  if (action === 'restore') {
    if (!task.checkpoint?.before) return fail('no-checkpoint', task.checkpoint?.error || '这一轮没有存档');
    const other = busy();
    if (other) return fail('busy', `「${other.role}」正在改这个项目，先让它停下或等它做完`);
    let to = task.checkpoint.after;
    if (!to) {
      const cp = await createCheckpoint(task.cwd, dataDir, '补存');
      if (!cp.ok) return fail('backup-failed', cp.error);
      to = cp.id;
    }
    const out = await restoreChanges(task.cwd, dataDir, task.checkpoint.before, to, { force });
    if (!out.ok) return fail(out.code, out.error, { files: out.files });
    return good({ files: out.files, review: save({ state: 'restored', at: Date.now(), undo: out.undo }).review });
  }

  if (action === 'undo') {
    const r = task.review;
    if (!r) return good({});
    if (r.state === 'returned') return fail('cannot-undo', '已经派出去返工了，可以让它停下');
    if (r.state === 'restored' && r.undo) {
      const other = busy();
      if (other) return fail('busy', `「${other.role}」正在改这个项目，先等它做完`);
      const out = await restoreChanges(task.cwd, dataDir, r.undo.from, r.undo.to, { force });
      if (!out.ok) return fail(out.code, out.error, { files: out.files });
    }
    save(undefined);
    return good({});
  }
  return fail('bad-action', '不认识的操作');
}

const okIds = task => task?.checkpoint?.before && { from: task.checkpoint.before, to: task.checkpoint.after };

/** 返回 null 表示不归这里管 */
export async function handleConsoleRequest({ route, body = {}, runner, dataDir }) {
  const url = new URL(route, 'http://localhost');
  const q = k => url.searchParams.get(k) ?? body?.[k] ?? '';
  const ctx = { runner, dataDir };
  switch (url.pathname) {
    case '/api/console': return { status: 200, data: await buildConsole(ctx) };
    case '/api/quota': return good(await readQuota({ force: q('force') === '1' }));
    case '/api/review': return reviewTask(body, ctx);
    case '/api/answer': {
      const text = String(body.text || '').trim();
      if (!text) return fail('need-text', '先写一句回答');
      if (body.id) {
        const a = answerAsk(body.id, text, dataDir);
        return a ? good({ ask: a }) : fail('not-found', '这个问题不在了');
      }
      const task = getTask(body.taskId, dataDir);
      if (!task) return fail('not-found', '找不到这个问题');
      if (!task.sessionId) return fail('no-session', '它没有留下会话，没法接着答，请重新派活');
      const res = await runner.runTask({
        worker: task.worker || task.engine, cwd: task.cwd, sessionId: task.sessionId, permission: task.permission, role: task.role, brain: task.brain, async: true,
        ...(task.verifyCommand ? { verify: task.verifyCommand } : {}), prompt: `用户的回答：${text}\n\n请按这个决定继续做完。`
      });
      return res.id ? good({ taskId: res.id }) : fail(res.code || 'run-failed', res.error || '没能派出去');
    }
    case '/api/resume': {
      const task = getTask(body.taskId, dataDir);
      if (!task?.sessionId) return fail('no-session', '它没有留下会话，没法接着干，请重新派活');
      const why = verifyBad(task) ? `验收没过。命令：${task.verify.command}\n输出：\n${task.verify.output}\n\n请找到原因改好，不要改测试来凑。` : '请接着上次停下的地方，把剩下的做完。';
      const res = await runner.runTask({
        worker: task.worker || task.engine, cwd: task.cwd, sessionId: task.sessionId, permission: task.permission, role: task.role, brain: task.brain, async: true,
        ...(task.verifyCommand ? { verify: task.verifyCommand } : {}), prompt: why
      });
      return res.id ? good({ taskId: res.id }) : fail(res.code || 'run-failed', res.error || '没能派出去');
    }
    case '/api/dismiss': return patchTask(body.taskId, { dismissedAt: Date.now() }, dataDir) ? good({}) : fail('not-found', '找不到这条记录');
    case '/api/project/crew': {
      if (!body.cwd) return fail('need-cwd', '缺少文件夹');
      const { engines } = runner.listStatus();
      const crew = {};
      if (body.worker) {
        const hit = findWorker(body.worker, engines);
        if (!hit) return fail('need-worker', needWorker(engines, body.worker).error);
        crew.worker = hit.id;
      }
      if (body.boss) {
        crew.boss = findBoss(body.boss);
        if (!crew.boss) return fail('bad-boss', '老板只能选 Claude 或反重力');
      }
      return good({ project: savePlan({ cwd: body.cwd, ...crew }, dataDir) });
    }
    case '/api/project/hide': return body.cwd ? good({ project: hideProject(body.cwd, dataDir) }) : fail('need-cwd', '缺少文件夹');
    case '/api/diff': {
      const task = getTask(q('task'), dataDir);
      const ids = okIds(task);
      if (!ids?.to) return fail('no-checkpoint', '这一轮没有存档，看不了改动');
      const out = await diffText(task.cwd, dataDir, ids.from, ids.to, q('file'));
      return out.ok ? good(out) : fail('diff-failed', out.error);
    }
    case '/api/text': {
      const task = getTask(q('task'), dataDir);
      const ids = okIds(task);
      if (!ids?.to) return fail('no-checkpoint', '这一轮没有存档');
      const [a, b] = await Promise.all([readFileAt(task.cwd, dataDir, ids.from, q('file')), readFileAt(task.cwd, dataDir, ids.to, q('file'))]);
      const cut = x => (x.ok ? x.data.toString('utf8').slice(0, 20_000) : '');
      return good({ before: cut(a), after: cut(b) });
    }
    default: return null;
  }
}

/** 对比图：只给图片，只给这次任务自己的存档或项目里的图 */
export async function readConsoleImage(search, dataDir) {
  const task = getTask(search.get('task') || '', dataDir);
  const side = search.get('side') === 'before' ? 'before' : 'after';
  const shot = search.has('i') ? task?.report?.images?.[Number(search.get('i'))] : null;
  const file = search.has('i') ? shot?.[side] || '' : search.get('file') || '';
  const type = MIME[extname(file).slice(1).toLowerCase()];
  if (!task || !type) return null;
  // 老板验收时自己截的图不在存档里，从硬盘读；只读这个项目文件夹里面的
  if (shot && shot.before !== shot.after) {
    try {
      const real = realpathSync(resolve(task.cwd, file));
      if (isInside(real, realpathSync(task.cwd)) && statSync(real).size < 30_000_000) return { type, data: readFileSync(real) };
    } catch {}
  }
  const id = task.checkpoint?.[side];
  if (!id) return null;
  const out = await readFileAt(task.cwd, dataDir, id, file);
  return out.ok ? { type, data: out.data } : null;
}

/* ================= 给老板用的工具 ================= */

const str = (v, n) => String(v ?? '').trim().slice(0, n);

/** 老板验收后交的「给人看的报告」，决定控制台那张卡片长什么样 */
export function saveReport(args, dataDir) {
  const task = getTask(args.taskId, dataDir);
  if (!task) return { ok: false, code: 'not-found', error: `没有这个任务：${args.taskId}` };
  if (task.status === 'running') return { ok: false, code: 'still-running', error: '任务还没做完' };
  const report = { headline: str(args.headline, 60), detail: str(args.detail, 300), at: Date.now() };
  if (Array.isArray(args.checks)) report.checks = args.checks.slice(0, 8).map(c => str(c, 80)).filter(Boolean);
  if (Array.isArray(args.metrics)) {
    report.metrics = args.metrics.slice(0, 6).map(m => ({ label: str(m?.label, 40), before: Number(m?.before), after: Number(m?.after), unit: str(m?.unit, 12) }))
      .filter(m => m.label && Number.isFinite(m.before) && Number.isFinite(m.after));
  }
  if (args.text && typeof args.text === 'object') report.text = { before: str(args.text.before, 1500), after: str(args.text.after, 1500) };
  if (args.table && typeof args.table === 'object') {
    const rows = r => (Array.isArray(r) ? r : []).slice(0, 8).map(x => (Array.isArray(x) ? x : [x]).slice(0, 6).map(c => str(c, 60)));
    report.table = { before: rows(args.table.before), after: rows(args.table.after) };
  }
  const missing = [];
  if (Array.isArray(args.images)) {
    const inTree = f => (task.changes?.files || []).some(x => x.path === f);
    report.images = args.images.slice(0, 12).map(i => ({ label: str(i?.label, 60), before: str(i?.before, 400), after: str(i?.after, 400) }))
      .filter(i => i.after || i.before);
    for (const i of report.images) {
      for (const side of ['before', 'after']) {
        const f = i[side];
        if (!f) continue;
        if (!IMAGE.test(f)) { missing.push(f); i[side] = ''; continue; }
        const full = resolve(task.cwd, f);
        if (!inTree(f) && !(existsSync(full) && statSync(full).isFile())) missing.push(f);
      }
    }
  }
  patchTask(task.id, { report }, dataDir);
  return { ok: true, taskId: task.id, ...(missing.length ? { warning: `这些图找不到，控制台里不会显示：${missing.join(', ')}` } : {}) };
}

/** 等人在控制台里点按钮 */
export async function waitForDecision(read, waitMs) {
  const until = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const got = read();
    if (got || Date.now() >= until) return got;
    await new Promise(r => setTimeout(r, Math.min(600, Math.max(20, until - Date.now()))));
  }
}

export { addAsk, readProjects, listChanges };
