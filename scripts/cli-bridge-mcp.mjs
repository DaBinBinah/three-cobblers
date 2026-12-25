import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectAllEngines, findNodeExecutable, inspectWorkspaceDiff, killProcessTree, syncDshHeadlessConfig } from '../lib/adapters.mjs';
import { addAsk, readProjects, saveReport, waitForDecision } from '../lib/console.mjs';
import { clampMcpWaitMs, createCliBridgeRunner } from '../lib/runner.mjs';
import { getTask, isProcessAlive, issueDashboardTicket, projectKey, readPluginVersion, readState, resolveDataDir, savePlan } from '../lib/store.mjs';
import { BOSSES, findBoss, findWorker, listWorkers, needWorker } from '../lib/crew.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const MONITOR_SCRIPT = join(PLUGIN_ROOT, 'sidecars', 'monitor', 'main.mjs');

let CURRENT_MONITOR_MTIME_MS = 0;
try {
  CURRENT_MONITOR_MTIME_MS = Math.round(statSync(MONITOR_SCRIPT).mtimeMs);
} catch {}

function probeHostPort(host, port, timeoutMs) {
  return new Promise(resolveProbe => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolveProbe(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

function probeLocalPort(port, timeoutMs = 180) {
  if (!Number.isInteger(port) || port <= 0) {
    return Promise.resolve(false);
  }
  return new Promise(resolveAll => {
    let settled = false;
    let remaining = 2;
    for (const host of ['127.0.0.1', '::1']) {
      probeHostPort(host, port, timeoutMs).then(ok => {
        if (settled) return;
        if (ok) {
          settled = true;
          resolveAll(true);
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolveAll(false);
        }
      });
    }
  });
}

function openExternalBrowser(url) {
  if (!url || !/^https?:\/\/127\.0\.0\.1:\d+\//i.test(url)) return false;
  try {
    if (process.platform === 'win32') {
      const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `start "" "${url}"`], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      });
      child.unref?.();
      return true;
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
    child.on('error', () => {}); // 没有这个命令（比如服务器版 Linux）时不能让整个服务崩掉
    child.unref?.();
    return Boolean(child.pid);
  } catch {
    return false;
  }
}

function quoteWinArg(arg) {
  return `"${String(arg).replace(/"/g, '\\"')}"`;
}

function spawnViaWmiWindows(cmdLine, cwd, env) {
  return new Promise(resolveWmi => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolveWmi(ok);
    };
    try {
      const child = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle', 'Hidden',
        '-Command',
        '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:THREE_COBBLERS_BG_CMD; CurrentDirectory = $env:THREE_COBBLERS_BG_CWD }; if ($r.ReturnValue -ne 0) { exit 1 }'
      ], {
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...env,
          THREE_COBBLERS_BG_CMD: cmdLine,
          THREE_COBBLERS_BG_CWD: cwd
        }
      });
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        finish(false);
      }, 6000);
      timer.unref?.();
      child.once('error', () => {
        clearTimeout(timer);
        finish(false);
      });
      child.once('exit', code => {
        clearTimeout(timer);
        finish(code === 0);
      });
    } catch {
      finish(false);
    }
  });
}

async function spawnDetachedDaemon(nodeBin, scriptArgs, { cwd = PLUGIN_ROOT, dataDir = resolveDataDir(), extraEnv = null } = {}) {
  const isNodeExe = /^node(?:\.exe)?$/i.test(nodeBin.split(/[\\/]/).pop() || '');
  const baseEnv = {
    ...process.env,
    ...(isNodeExe ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
    ...(extraEnv || {}),
    THREE_COBBLERS_DATA_DIR: dataDir
  };

  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const conhostExe = join(sysRoot, 'System32', 'conhost.exe');
    const useConhost = isNodeExe && existsSync(conhostExe);
    const cmdLine = useConhost
      ? `${quoteWinArg(conhostExe)} --headless ${quoteWinArg(nodeBin)} ${scriptArgs.map(quoteWinArg).join(' ')}`
      : `${quoteWinArg(nodeBin)} ${scriptArgs.map(quoteWinArg).join(' ')}`;

    const wmiOk = await spawnViaWmiWindows(cmdLine, cwd, baseEnv);
    if (wmiOk) return true;

    const spawnBin = useConhost ? conhostExe : nodeBin;
    const spawnArgs = useConhost ? ['--headless', nodeBin, ...scriptArgs] : scriptArgs;
    const child = spawn(spawnBin, spawnArgs, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: baseEnv
    });
    child.unref?.();
    return Boolean(child.pid);
  }

  const child = spawn(nodeBin, scriptArgs, {
    cwd,
    detached: true,
    stdio: 'ignore',
    env: baseEnv
  });
  child.unref?.();
  return Boolean(child.pid);
}

export function probeMonitorHealth(port, timeoutMs = 450) {
  return new Promise(resolveHealth => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: timeoutMs }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', d => { if (body.length < 2048) body += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 });
          return;
        }
        try {
          const parsed = JSON.parse(body);
          resolveHealth({
            ok: Boolean(parsed?.ok),
            ticketAuth: Boolean(parsed?.ticketAuth),
            version: typeof parsed?.version === 'string' ? parsed.version.trim() : '',
            scriptMtimeMs: Number(parsed?.scriptMtimeMs || 0) || 0,
            activeTasks: Number(parsed?.activeTasks || 0) || 0
          });
        } catch {
          resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 });
        }
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 });
    });
    req.on('error', () => resolveHealth({ ok: false, ticketAuth: false, version: '', scriptMtimeMs: 0, activeTasks: 0 }));
  });
}

export function isMonitorHealthCurrent(
  health,
  { expectedVersion = readPluginVersion(PLUGIN_ROOT), expectedMtimeMs = CURRENT_MONITOR_MTIME_MS } = {}
) {
  if (!health?.ok || !health?.ticketAuth) return false;
  if (expectedVersion && health.version !== expectedVersion) return false;
  if (expectedMtimeMs > 0 && health.scriptMtimeMs > 0 && Math.abs(health.scriptMtimeMs - expectedMtimeMs) > 1000) {
    return false;
  }
  return true;
}

export async function ensureStandaloneDashboardUrl(
  dataDir,
  { autoSpawn = false, openBrowser = false, issueTicket = true } = {}
) {
  const port = Number(process.env.THREE_COBBLERS_PORT || 3899) || 3899;
  let alive = await probeLocalPort(port);
  if (alive && (autoSpawn || openBrowser)) {
    const health = await probeMonitorHealth(port);
    if (!isMonitorHealthCurrent(health)) {
      const forcePreTicketRecycle = !health.ticketAuth;
      let hasActiveTasks = health.activeTasks > 0;
      if (!hasActiveTasks) {
        try {
          const st = readState(dataDir);
          hasActiveTasks = Array.isArray(st?.tasks)
            && st.tasks.some(t => t && (t.status === 'running' || t.status === 'retrying'));
        } catch {}
      }
      // Auto-recycle stale monitor daemon on upgrade (skipped while workers are active)
      if (forcePreTicketRecycle || !hasActiveTasks) {
        try {
          const candidatePids = new Set();
          for (const stateName of ['standalone-monitor.json']) {
            const sf = join(dataDir, stateName);
            if (!existsSync(sf)) continue;
            try {
              const prev = JSON.parse(readFileSync(sf, 'utf8'));
              for (const p of [Number(prev?.pid)]) {
                if (p > 0 && p !== process.pid && isProcessAlive(p)) candidatePids.add(p);
              }
            } catch {}
          }
          if (candidatePids.size === 0 && process.platform === 'win32') {
            const ps = spawnSync('powershell.exe', [
              '-NoProfile', '-NonInteractive', '-Command',
              `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine -match 'three-cobblers') { $p.ProcessId } }`
            ], { encoding: 'utf8', timeout: 3500, windowsHide: true });
            const foundPid = Number(String(ps.stdout || '').trim());
            if (foundPid > 0 && foundPid !== process.pid) candidatePids.add(foundPid);
          }
          if (candidatePids.size > 0) {
            for (const p of candidatePids) killProcessTree(p);
            for (let i = 0; i < 18; i++) {
              await new Promise(r => setTimeout(r, 100));
              if (!(await probeLocalPort(port))) {
                alive = false;
                break;
              }
            }
          }
        } catch {}
      }
    }
  }
  if ((autoSpawn || openBrowser) && !alive) {
    try {
      const nodeInfo = findNodeExecutable();
      await spawnDetachedDaemon(nodeInfo.command, [MONITOR_SCRIPT, '--port', String(port)], { cwd: PLUGIN_ROOT, dataDir, extraEnv: nodeInfo.extraEnv });
      if (!alive) {
        for (let i = 0; i < 80; i++) {
          await new Promise(r => setTimeout(r, 100));
          if (await probeLocalPort(port)) {
            alive = true;
            break;
          }
        }
      }
    } catch {}
  }
  if (!alive) return { alive: false, url: '', ticketUrl: '', opened: false };
  const baseUrl = `http://127.0.0.1:${port}/`;
  if (!issueTicket && !openBrowser) {
    return { alive: true, url: baseUrl, ticketUrl: '', opened: false };
  }
  const { ticket } = issueDashboardTicket(dataDir, { ttlMs: 90_000 });
  const ticketUrl = `${baseUrl}?ticket=${ticket}`;
  if (openBrowser) {
    const opened = openExternalBrowser(ticketUrl);
    return { alive, url: baseUrl, ticketUrl: opened ? '' : ticketUrl, opened };
  }
  return { alive, url: baseUrl, ticketUrl, opened: false };
}

export const SERVER_INFO = {
  name: 'three-cobblers',
  version: readPluginVersion(PLUGIN_ROOT)
};

const text = description => ({ type: 'string', description });
const cwdArg = text('项目文件夹的绝对路径。');

export const TOOLS = [
  {
    name: 'cli_list_engines',
    description: '看这台电脑上谁能干活（workers）、各项目的分工、用量、正在做和最近做完的活。开工前先调一次，好让用户挑人。',
    inputSchema: { type: 'object', properties: { forceProbe: { type: 'boolean', description: '重新检测装了哪些程序。' } }, additionalProperties: false }
  },
  {
    name: 'cli_worker_run',
    description: '把活派给这个项目指定的人（用 cobblers_plan 定），也用来返工和等结果。项目还没指定人时会返回 need-worker 和 choices，先问用户再派。返回 stillRunning: true 就用 { taskId, waitOnly: true } 接着等，不要重发。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: cwdArg,
        prompt: text('任务说明。长内容写进项目里的任务书文件，这里只写先读哪个文件、做哪一批、汇报几行。'),
        role: text('这个活的名字，用户看得见，写大白话，2 到 8 个字。'),
        verify: text('验收命令，例如 "npm test"。做完后由工具自己跑，退出码为 0 才算完成。同一会话返工时自动沿用；传 "" 取消。有测试或构建命令就一定要带。'),
        sessionId: text('退回返工、回答问题时，带上原来的会话编号，会自动派给原来那个人。换新一批就不要带。'),
        image: { type: 'boolean', description: '要生成图片时设为 true，会派给负责做图的谷歌 AI。' },
        worker: text('只有用户点名要临时换人时才填，例如 "agy"、"dsh"、"hy4"。平时不填。'),
        preset: { type: 'string', enum: ['', 'review'], description: '"review"：只看不改，审查当前改动。' },
        permission: { type: 'string', enum: ['read-only', 'workspace-write', 'full-access'], description: '默认 workspace-write，只能改项目文件夹。full-access 能改整台电脑，用户明确同意才用。' },
        reasoningEffort: { type: 'string', enum: ['off', 'low', 'medium', 'high', 'xhigh', 'max'], description: '思考档位，只对 dsh 有效。' },
        taskId: text('waitOnly 时要等的任务编号。'),
        waitOnly: { type: 'boolean', description: '只等结果，不派新活。' },
        waitMs: { type: 'integer', description: '这次最多等多少毫秒，默认 150000，上限 165000；0 是派完就走。' },
        async: { type: 'boolean', description: '派完就走，不等。' },
        timeoutMs: { type: 'integer', description: '整个活的时间上限，默认 60 分钟，最多 4 小时。' },
        verifyTimeoutMs: { type: 'integer', description: '验收命令的时间上限，默认 5 分钟，最多 30 分钟。' },
        parentConversationId: text('可选：老板自己的对话编号。'),
        idempotencyKey: text('可选：防止同一个活重复派出去。')
      },
      additionalProperties: false
    }
  },
  {
    name: 'cli_worker_stop',
    description: '让正在干的活停下。',
    inputSchema: { type: 'object', properties: { taskId: text('任务编号或会话编号。') }, required: ['taskId'], additionalProperties: false }
  },
  {
    name: 'cli_sync_dsh_config',
    description: '把 dsh 网页版或桌面版里配好的模型同步给后台用。换过模型、或者 dsh 报没配置模型时调用。不会显示密钥。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'cli_workspace_diff',
    description: '看项目里改了什么，包括新建的文件。只读。',
    inputSchema: {
      type: 'object',
      properties: { cwd: cwdArg, file: text('只看这一个文件。'), maxChars: { type: 'integer', description: '最多返回多少字符，默认 24000，最多 48000。' } },
      required: ['cwd'],
      additionalProperties: false
    }
  },
  {
    name: 'cobblers_dashboard',
    description: '打开控制台，返回登录链接。用户想看进度、想拍板时用。',
    inputSchema: { type: 'object', properties: { openBrowser: { type: 'boolean', description: '直接在用户的浏览器里打开。' } }, additionalProperties: false }
  }
];

TOOLS.push(
  {
    name: 'cobblers_plan',
    description: '登记项目：谁来干活、名字、目标、分几批、现在第几批。用户会在控制台里看到，所以要写大白话。开工前调一次，每进入新的一批再调一次（只传 cwd 和 current）。谁来干活由用户指定：用户没说就先问，不要替用户决定。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '项目文件夹的绝对路径。' },
        worker: text('谁来干活，用户指定的。写用户的说法就行：谷歌 AI、DeepSeek、Hy4，或 cli_list_engines 里的 id。'),
        artist: text('谁来生成图片。默认是谷歌 AI，一般不用填。'),
        boss: text('谁当老板：claude（默认）或 antigravity。不填就是你自己。'),
        name: { type: 'string', description: '项目名，8 个字以内最好。' },
        goal: { type: 'string', description: '一句话目标，用户的原话最好。' },
        kind: { type: 'string', description: '做网页 / 写程序 / 写文章 / 整理数据 / 其他。' },
        batches: { type: 'array', items: { type: 'string' }, description: '每一批的名字，按顺序。' },
        current: { type: 'integer', description: '现在第几批，从 1 开始。' }
      },
      required: ['cwd'],
      additionalProperties: false
    }
  },
  {
    name: 'cobblers_review',
    description: '你自己验收完（看过 diff、跑过测试、截过图）之后，把结果做成一张给人看的卡片，请用户拍板。不写这个，控制台会自动生成一张，但不如你写得明白。带 waitMs 可以等用户点「通过 / 退回 / 换回旧版」。用户退回时，意见会由控制台直接发回原会话返工，返回 nextTaskId，你不要重复派。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: 'cli_worker_run 返回的 id。' },
        headline: { type: 'string', description: '一个能用眼睛回答的问题，例如「食材像真的了吗？」「订单列表变快了，用新版吗？」。不要写术语。' },
        detail: { type: 'string', description: '一两句话：以前什么样，现在什么样，看哪里。' },
        checks: { type: 'array', items: { type: 'string' }, description: '你亲自核对过的事实，例如「48 项测试全部通过」。没核对过的不要写。' },
        images: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' } } }, description: '改前改后对比图，填项目文件夹里的相对路径。同机位截图最有用。' },
        metrics: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, before: { type: 'number' }, after: { type: 'number' }, unit: { type: 'string' } } }, description: '数字对比，例如打开页面 2.4 秒 → 0.6 秒。只填实测值。' },
        text: { type: 'object', properties: { before: { type: 'string' }, after: { type: 'string' } }, description: '文字对比，写文章类用。' },
        table: { type: 'object', properties: { before: { type: 'array' }, after: { type: 'array' } }, description: '抽几行数据对比，整理数据类用。每行是一个数组。' },
        waitMs: { type: 'integer', description: '等用户点按钮的毫秒数，最多 165000；不填就不等。' }
      },
      required: ['taskId'],
      additionalProperties: false
    }
  },
  {
    name: 'cobblers_ask',
    description: '有事要用户本人拍板时用：喜好、取舍、花钱、删东西、对外发布。问题会以醒目的卡片出现在控制台，带选项按钮。用 askId + waitMs 继续等回答。能从需求和代码里找到答案的，自己定，不要问。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '项目文件夹的绝对路径。' },
        question: { type: 'string', description: '一句大白话的问题。' },
        detail: { type: 'string', description: '为什么要问，你建议哪个、理由是什么。' },
        options: { type: 'array', items: { type: 'string' }, description: '2 到 4 个选项，把你推荐的放第一个。' },
        askId: { type: 'string', description: '继续等之前那个问题的回答。' },
        waitMs: { type: 'integer', description: '等回答的毫秒数，最多 165000；不填就不等。' }
      },
      additionalProperties: false
    }
  }
);

const brainLabel = name => (/claude/i.test(name) ? 'Claude' : /gemini|antigravity/i.test(name) ? '反重力' : /codex/i.test(name) ? 'Codex' : /cursor/i.test(name) ? 'Cursor' : name || '老板');

const MAX_MCP_FINAL_TEXT = 48_000;
const MAX_LIST_PREVIEW_TEXT = 280;
const MAX_MCP_RECENT_TASKS = 8;

function sendJson(obj, useContentLength = false) {
  try {
    const body = JSON.stringify(obj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(body, 'utf8');
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${body}`);
    } else {
      process.stdout.write(body + '\n');
    }
  } catch {}
}

/**
 * Shape a single task response for the LLM context window:
 * - Full `timeline` stays on disk (`state.json`) for the visual Sidecar UI.
 * - Completed MCP tool results omit bulky intermediate `timeline`/`stderrTail` to save ~3k-5k main-model tokens per call.
 * - Running/failed/stopped results retain the latest 10 timeline events for progress/error inspection.
 */
function stripAnsi(str) {
  return typeof str === 'string' ? str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '') : '';
}

function compactTaskForMcp(task, { isList = false } = {}) {
  if (!task || typeof task !== 'object') return task;
  const maxFinal = isList ? MAX_LIST_PREVIEW_TEXT : MAX_MCP_FINAL_TEXT;
  const rawFinal = stripAnsi(typeof task.finalText === 'string' ? task.finalText : '');
  const finalText = rawFinal.length > maxFinal
    ? `${rawFinal.slice(0, maxFinal)}${isList ? '…' : `\n\n...[MCP 返回已截断，完整输出共 ${rawFinal.length} 字符]`}`
    : rawFinal;

  if (isList) {
    return {
      id: task.id,
      sessionId: task.sessionId || '',
      engine: task.engine,
      model: task.model,
      role: task.role,
      status: task.status,
      stillRunning: Boolean(task.stillRunning),
      ...(task.timedOut ? { timedOut: true } : {}),
      ...(task.escalated ? { escalated: true } : {}),
      ...(task.needsInput ? { needsInput: true } : {}),
      step: task.step || 0,
      durationMs: task.durationMs || 0,
      usage: task.usage,
      touchedFiles: task.touchedFiles || [],
      ...(Array.isArray(task.guardrailWarnings) && task.guardrailWarnings.length ? { guardrailWarnings: task.guardrailWarnings } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(finalText ? { finalPreview: finalText } : {})
    };
  }

  const out = { ...task, finalText };
  if (rawFinal.length > maxFinal) out.finalTextTruncated = true;
  if (task.status === 'completed') {
    delete out.timeline;
    delete out.stderrTail;
  } else if (Array.isArray(task.timeline) && task.timeline.length > 10) {
    out.timeline = task.timeline.slice(-10);
  }
  return out;
}

function sanitizeMcpPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (Array.isArray(payload.activeTasks) || Array.isArray(payload.recentTasks)) {
    let compactEngines = payload.engines;
    if (payload.engines && typeof payload.engines === 'object') {
      compactEngines = {};
      for (const [id, eng] of Object.entries(payload.engines)) {
        if (!eng || typeof eng !== 'object') continue;
        const { availableModels, ...rest } = eng;
        compactEngines[id] = {
          ...rest,
          availableModelsCount: Array.isArray(availableModels) ? availableModels.length : 0,
          ...(Array.isArray(availableModels) && availableModels.length > 0
            ? { sampleModels: availableModels.slice(0, 6).map(m => m.value) }
            : {})
        };
      }
    }
    return {
      ...payload,
      ...(compactEngines ? { engines: compactEngines } : {}),
      ...(Array.isArray(payload.activeTasks)
        ? { activeTasks: payload.activeTasks.map(t => compactTaskForMcp(t, { isList: true })) }
        : {}),
      ...(Array.isArray(payload.recentTasks)
        ? { recentTasks: payload.recentTasks.slice(0, MAX_MCP_RECENT_TASKS).map(t => compactTaskForMcp(t, { isList: true })) }
        : {})
    };
  }
  if (typeof payload.id === 'string' && typeof payload.status === 'string') {
    return compactTaskForMcp(payload, { isList: false });
  }
  return payload;
}

function makeToolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(sanitizeMcpPayload(payload), null, 2) }],
    isError: Boolean(isError)
  };
}

export function createBridgeMcpServer({ dataDir = resolveDataDir(), send = obj => sendJson(obj, false) } = {}) {
  const runner = createCliBridgeRunner({ dataDir });
  let brain = '';

  async function handleToolCall(name, args = {}) {
    if (name === 'cli_list_engines') {
      const res = runner.listStatus({ forceProbe: Boolean(args.forceProbe) });
      return makeToolResult({ ...res, workers: listWorkers(res.engines).slice(0, 40), projects: Object.values(readProjects(dataDir).projects).filter(p => !p.hiddenAt).slice(-12).map(({ cwd, name, boss, worker, artist, current }) => ({ cwd, name, boss, worker, artist, current })) }, false);
    }
    if (name === 'cli_worker_run') {
      const safeWaitMs = clampMcpWaitMs(args.waitMs);
      if (args.waitOnly) {
        const key = args.taskId || args.sessionId;
        const res = await runner.waitForTask(key, safeWaitMs);
        return makeToolResult(res, !res.ok);
      }
      const res = await runner.runTask({ ...args, brain, waitMs: safeWaitMs });
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_worker_stop') {
      const res = runner.stopTask(args.taskId);
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_sync_dsh_config') {
      const res = syncDshHeadlessConfig();
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cli_workspace_diff') {
      const res = inspectWorkspaceDiff({
        cwd: args.cwd,
        file: args.file,
        maxChars: args.maxChars
      });
      return makeToolResult(res, !res.ok);
    }
    if (name === 'cobblers_plan') {
      if (!args.cwd || !existsSync(args.cwd)) return makeToolResult({ ok: false, code: 'invalid-cwd', error: 'cwd 必须是存在的项目文件夹' }, true);
      const engines = detectAllEngines();
      const crew = {};
      for (const k of ['worker', 'artist']) {
        if (args[k] === undefined || args[k] === '') continue;
        const hit = findWorker(args[k], engines);
        if (!hit) return makeToolResult(needWorker(engines, args[k]), true);
        if (k === 'artist' && !hit.image) return makeToolResult({ ok: false, code: 'no-image-worker', error: `${hit.label}不会生成图片，做图请选谷歌 AI。` }, true);
        crew[k] = hit.id;
      }
      const before = readProjects(dataDir).projects[projectKey(args.cwd)];
      const boss = args.boss ? findBoss(args.boss) : before?.boss || findBoss(brain) || 'claude';
      if (!boss) return makeToolResult({ ok: false, code: 'bad-boss', error: `老板只能是：${Object.values(BOSSES).join('、')}` }, true);
      const plan = savePlan({ ...args, ...crew, boss }, dataDir);
      return makeToolResult(plan.worker ? { ok: true, plan } : { ...needWorker(engines), ok: true, plan });
    }
    if (name === 'cobblers_review') {
      const saved = args.headline || args.detail || args.images || args.checks ? saveReport(args, dataDir) : { ok: true, taskId: args.taskId };
      if (!saved.ok) return makeToolResult(saved, true);
      const wait = args.waitMs === undefined ? 0 : clampMcpWaitMs(args.waitMs);
      const review = await waitForDecision(() => getTask(args.taskId, dataDir)?.review, wait);
      return makeToolResult({
        ...saved, decision: review?.state || 'waiting', ...(review?.note ? { note: review.note } : {}), ...(review?.nextTaskId ? { nextTaskId: review.nextTaskId } : {}),
        hint: !review ? '用户还没看。可以带 waitMs 再问一次，或先去做别的。'
          : review.state === 'accepted' ? '用户通过了，可以继续下一批。'
            : review.state === 'returned' ? '用户退回了，意见已经由控制台发回原会话返工。不要再派一次，用 nextTaskId 等结果，然后照常验收。'
              : '用户换回了旧版，这一轮的改动已撤掉。先问清楚为什么，再决定下一步。'
      });
    }
    if (name === 'cobblers_ask') {
      let id = args.askId;
      if (!id) {
        if (!args.cwd || !args.question) return makeToolResult({ ok: false, code: 'missing', error: '需要 cwd 和 question' }, true);
        id = addAsk({ ...args, from: brainLabel(brain) }, dataDir).id;
      }
      const wait = args.waitMs === undefined ? 0 : clampMcpWaitMs(args.waitMs);
      const find = () => readProjects(dataDir).asks.find(a => a.id === id);
      if (!find()) return makeToolResult({ ok: false, code: 'not-found', error: `没有这个问题：${id}` }, true);
      const got = await waitForDecision(() => { const a = find(); return a?.answeredAt ? a : null; }, wait);
      return makeToolResult(got ? { ok: true, askId: id, answered: true, answer: got.answer }
        : { ok: true, askId: id, answered: false, hint: '用户还没回答。用同一个 askId 加 waitMs 继续等，不要自己替用户决定。' });
    }
    if (name === 'cobblers_dashboard') {
      const isDefaultDataDir = dataDir === resolveDataDir('');
      const standalone = await ensureStandaloneDashboardUrl(dataDir, {
        autoSpawn: isDefaultDataDir,
        openBrowser: Boolean(args?.openBrowser)
      });
      if (!standalone.alive) return makeToolResult({ ok: false, code: 'dashboard-failed', error: '控制台没能启动。请用户在终端运行 cobblers 看报错。' }, true);
      return makeToolResult(standalone.opened ? { ok: true, opened: true, url: standalone.url } : { ok: true, opened: false, url: standalone.ticketUrl || standalone.url, hint: '把这个链接发给用户点开，90 秒内有效，只能用一次。' });
    }
    return makeToolResult({ ok: false, error: `Unknown tool: ${name}` }, true);
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const hasId = Object.hasOwn(msg, 'id');
    const id = msg.id;
    const method = msg.method;

    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }

    if (method === 'initialize') {
      brain = String(msg.params?.clientInfo?.name || '').slice(0, 40);
      const clientProto = typeof msg.params?.protocolVersion === 'string' && msg.params.protocolVersion.trim()
        ? msg.params.protocolVersion.trim()
        : '2024-11-05';
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientProto,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO
          }
        });
      }
      return;
    }

    if (method === 'ping') {
      if (hasId) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'prompts/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(msg.params?.name, msg.params?.arguments || {});
        if (hasId) send({ jsonrpc: '2.0', id, result });
      } catch (err) {
        if (hasId) {
          send({
            jsonrpc: '2.0',
            id,
            result: makeToolResult({ ok: false, error: err?.message || String(err) }, true)
          });
        }
      }
      return;
    }

    if (hasId) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
      });
    }
  }

  return {
    dispatchMessage,
    handleToolCall,
    shutdown: () => runner.shutdown()
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(fileURLToPath(import.meta.url));
    const b = realpathSync(process.argv[1]);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

/**
 * Dual-framing stdio stream parser supporting BOTH:
 *   1. Newline-delimited JSON (MCP 2025+ standard)
 *   2. LSP-style `Content-Length: <bytes>\r\n\r\n<payload>` framing (older Claude Desktop / Cursor / MCP Inspector)
 */
export function createStdioFrameParser(onMessage, onError) {
  let rawBuf = Buffer.alloc(0);
  let detectedContentLengthMode = false;
  const MAX_FRAME_BYTES = 16 * 1024 * 1024;

  function feed(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawBuf = rawBuf.length === 0 ? incoming : Buffer.concat([rawBuf, incoming]);
    if (rawBuf.length > MAX_FRAME_BYTES) {
      rawBuf = Buffer.alloc(0);
      onError?.(detectedContentLengthMode);
      return;
    }

    while (rawBuf.length > 0) {
      // Skip leading whitespace / blank CR-LF between frames
      let start = 0;
      while (start < rawBuf.length && (rawBuf[start] === 0x20 || rawBuf[start] === 0x09 || rawBuf[start] === 0x0d || rawBuf[start] === 0x0a)) {
        start++;
      }
      if (start > 0) {
        rawBuf = rawBuf.subarray(start);
        if (rawBuf.length === 0) break;
      }

      // Check for Content-Length header
      const headPreview = rawBuf.subarray(0, Math.min(rawBuf.length, 64)).toString('ascii');
      if (/^content-length\s*:/i.test(headPreview)) {
        detectedContentLengthMode = true;
        let sepIdx = rawBuf.indexOf('\r\n\r\n');
        let sepLen = 4;
        if (sepIdx < 0) {
          sepIdx = rawBuf.indexOf('\n\n');
          sepLen = 2;
        }
        if (sepIdx < 0) break; // Wait for full header

        const headerStr = rawBuf.subarray(0, sepIdx).toString('ascii');
        const m = headerStr.match(/content-length\s*:\s*(\d+)/i);
        if (!m) {
          rawBuf = rawBuf.subarray(sepIdx + sepLen);
          onError?.(true);
          continue;
        }
        const bodyLen = Number(m[1]);
        const bodyStart = sepIdx + sepLen;
        if (rawBuf.length < bodyStart + bodyLen) break; // Wait for full body

        const jsonText = rawBuf.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
        rawBuf = rawBuf.subarray(bodyStart + bodyLen);
        onMessage(jsonText, true);
        continue;
      }

      // Otherwise newline-delimited JSON
      const nlIdx = rawBuf.indexOf(0x0a); // '\n'
      if (nlIdx < 0) break;
      const lineText = rawBuf.subarray(0, nlIdx).toString('utf8').trim();
      rawBuf = rawBuf.subarray(nlIdx + 1);
      if (lineText) {
        onMessage(lineText, detectedContentLengthMode);
      }
    }
  }

  function flush() {
    if (rawBuf.length > 0) {
      const rem = rawBuf.toString('utf8').trim();
      rawBuf = Buffer.alloc(0);
      if (rem && rem.startsWith('{')) {
        onMessage(rem, detectedContentLengthMode);
      }
    }
  }

  return { feed, flush };
}

if (isMainModule()) {
  let useContentLengthReply = false;
  const reply = obj => sendJson(obj, useContentLengthReply);
  const server = createBridgeMcpServer({ dataDir: resolveDataDir(), send: reply });
  const inFlight = new Set();
  let closing = false;

  const handleFrame = (jsonText, isContentLength) => {
    useContentLengthReply = Boolean(isContentLength);
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const p = server.dispatchMessage(parsed).catch(err => {
      if (Object.hasOwn(parsed, 'id')) {
        reply({ jsonrpc: '2.0', id: parsed.id, error: { code: -32603, message: err?.message || 'Internal error' } });
      }
    }).finally(() => {
      inFlight.delete(p);
    });
    inFlight.add(p);
  };

  const parser = createStdioFrameParser(handleFrame, isCl => {
    sendJson({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, isCl);
  });

  process.stdout.on('error', () => {});
  process.stdin.on('data', chunk => {
    if (closing) return;
    parser.feed(chunk);
  });

  const gracefulExit = async () => {
    if (closing) return;
    closing = true;
    parser.flush();
    if (inFlight.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise(res => setTimeout(res, 3000))
      ]);
    }
    server.shutdown();
    process.exit(0);
  };

  const immediateClose = () => {
    server.shutdown();
    process.exit(0);
  };

  process.stdin.on('end', () => { void gracefulExit(); });
  process.once('SIGINT', immediateClose);
  process.once('SIGTERM', immediateClose);

  const bootstrapParentPid = Number(process.env.THREE_COBBLERS_BOOTSTRAP_PARENT_PID || 0);
  if (bootstrapParentPid > 0 && bootstrapParentPid !== process.pid) {
    setInterval(() => {
      if (!isProcessAlive(bootstrapParentPid)) {
        immediateClose();
      }
    }, 2500).unref?.();
  }

  if (process.env.THREE_COBBLERS_WEB_MODE !== '1' && process.env.THREE_COBBLERS_NO_AUTO_DAEMON !== '1') {
    const autoDaemonTimer = setTimeout(() => {
      void ensureStandaloneDashboardUrl(resolveDataDir(), {
        autoSpawn: true,
        startWebMcp: false, // 网页接口必须由用户在控制台里手动打开
        openBrowser: false,
        issueTicket: false
      }).catch(() => {});
    }, 250);
    autoDaemonTimer.unref?.();
  }
}
