import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { startAcpSession } from './acp-client.mjs';
import { createCheckpoint, listChanges, runVerify, workerGitGuardEnv } from './checkpoint.mjs';
import {
  applyEngineJsonEvent,
  buildEngineLaunch,
  captureWorkspaceSnapshot,
  checkPermissionCapability,
  detectAllEngines,
  diffWorkspaceSnapshots,
  ENGINE_CAPABILITIES,
  inspectWorkspaceDiff,
  killProcessTree,
  parseDshModelOverride,
  resolveAcpLaunch,
  resolveDshReasoningEffort,
  SUPPORTED_ENGINES,
  syncDshHeadlessConfig,
  verifyWorkerPidIdentity
} from './adapters.mjs';
import {
  buildRoutingPolicy,
  claimWorkspace,
  clampTimeoutMs,
  DEFAULT_TIMEOUT_MS,
  getTask,
  getUsageStats,
  isProcessAlive,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  pathsOverlap,
  readSettings,
  readState,
  reconcileStaleTasks,
  requestCrossProcessStop,
  resolveDataDir,
  upsertTask
} from './store.mjs';

export const DEFAULT_WAIT_MS = 150_000;
export const WEB_DEFAULT_WAIT_MS = 20_000; // Safely below MCP SuperAssistant's 30s SSE request timeout
export const IDE_MCP_MAX_WAIT_MS = 165_000; // Leave >=15s buffer below Antigravity IDE's hard 180s (3m0s) MCP call timeout
export const MAX_WAIT_MS = 300_000;
export { DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS, MIN_TIMEOUT_MS, clampTimeoutMs };

const ESCALATION_PROTOCOL_SUFFIX = [
  '',
  '[Orchestrator 协作与防断流规范]',
  '1. 大文件分步写入：若需新建超过 250 行的长文件（如完整单页 HTML/SVG 动画或大型源码），严禁在单次 write 工具调用里一次性输出数万字符（会触发网关流超时断连）；必须先用 write 写入基础骨架（控制在 180 行内），再用 edit 工具分 2～3 步依次填入样式、图形与交互脚本。',
  '2. 遇难自动退回：若遇到同一编译/测试报错连续尝试 2 次仍未解决、实际代码结构与假设严重冲突、或缺少关键权限，请立即停止盲改，保持代码干净，在最终回复首行输出 `[ESCALATE_TO_MAIN]` 并简述卡点，交回主脑模型接手。',
  '3. 需求歧义反问确认：若并非技术卡死，而是遇到关键需求歧义、破坏性变更或方案二选一需要主脑拍板，切勿盲猜硬改；请保持代码干净，在最终回复首行输出 `[ASK_MAIN]`，简洁列出待确认问题、备选方案与你的推荐项，等待主脑带原会话回复后继续执行。',
  '4. 闭环优先防内耗：优先推进核心功能实现、构建验证、自动化测试与临时文件清理闭环；文档中的单文件行数上限等属于软性参考，切勿为了凑行数或微调非关键排版反复编辑已成型文件而耗尽执行时长。'
].join('\n');

const HOST_SESSION_VARS = Object.freeze([
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'CODEX_SANDBOX'
]);

const REVIEW_PROTOCOL_RUBRIC = [
  '',
  '[代码审查标准（只看不改）]',
  '1. 只审查本次改动及其直接上下文：提出疑点前先核对项目里的调用方、设计取舍、文档与已有检查，勿凭空猜测或报纯代码风格问题。',
  '2. 仅输出真实可触发的问题，按 [高/中/低] 分级，每条写明「文件:行号 + 怎么发生 + 后果/同类位置」，同源问题合并为一条；若未发现问题请明确写“没有发现问题”。',
  '3. 严格保持只读：不得修改文件、不得执行 git commit / checkout / reset。'
].join('\n');

const COMMIT_RULE = '\n5. 只改文件，不提交：不要执行 git commit / push / reset / checkout，存档和提交由指挥来做；也不要为了通过检查去改测试或放宽标准。';

export const DEFAULT_VERIFY_TIMEOUT_MS = 300_000;
export const MAX_VERIFY_TIMEOUT_MS = 1_800_000;

export function detectEscalationSignal(text) {
  return typeof text === 'string' && /\[\s*ESCALATE_TO_MAIN\s*\]/i.test(text);
}

export function detectAskMainSignal(text) {
  return typeof text === 'string' && /(?:^|\r?\n)\s*(?:[>*#`-]+\s*)*\[\s*ASK_MAIN\s*\]/i.test(text);
}

export function normalizeWorkerEnv(baseEnv = process.env, extraEnv = {}) {
  const merged = {
    ...baseEnv
  };
  for (const hostVar of HOST_SESSION_VARS) {
    delete merged[hostVar];
  }
  Object.assign(merged, extraEnv || {}, {
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  });
  if (merged.THREE_COBBLERS_WORKER === undefined) {
    merged.THREE_COBBLERS_WORKER = '1';
  }
  const httpFallback = [merged.HTTPS_PROXY, merged.https_proxy, merged.HTTP_PROXY, merged.http_proxy]
    .find(v => typeof v === 'string' && /^https?:\/\//i.test(v.trim()));
  for (const key of ['ALL_PROXY', 'all_proxy']) {
    if (typeof merged[key] === 'string' && /^socks/i.test(merged[key].trim())) {
      if (httpFallback) merged[key] = httpFallback.trim();
      else delete merged[key];
    }
  }
  // Node.js 22.18+ / 24 built-in fetch (undici) ignores HTTP_PROXY/HTTPS_PROXY unless NODE_USE_ENV_PROXY=1 is set.
  // Enabling it automatically when an HTTP(S) proxy is present prevents Cloudflare China TLS ECONNRESET drops in DSH / Pi / Gemini.
  if (httpFallback && merged.NODE_USE_ENV_PROXY === undefined) {
    merged.NODE_USE_ENV_PROXY = '1';
    if (!merged.NO_PROXY && !merged.no_proxy) {
      merged.NO_PROXY = 'localhost,127.0.0.1,::1';
    }
  }
  return merged;
}

export function isRecoverableStreamDrop(errorText) {
  const msg = String(errorText || '');
  if (!msg) return false;
  if (/\b40[1234]\b|payment required|invalid.*api[-_ ]?key|unrecognized_model|model_not_found/i.test(msg)) {
    return false;
  }
  return /finish_reason:\s*(?:error|length)|connection error|network error|stream.*(?:closed|aborted|error|premature)|terminated|socket hang up|ECONNRESET|ETIMEDOUT|EPIPE|fetch failed|502\b|503\b|504\b|overloaded/i.test(msg);
}

const AUTO_CONTINUE_PROMPT = '刚才上游流式连接中断（可能是单次输出过长触发网关截断）。请基于当前会话已保存的上下文接着上一步继续完成剩余任务；若需写入体积较大的文件（如长 HTML/SVG/长源码），请先用 write 写入基础骨架，再用 edit 工具分 2~3 次分段补全，避免单次超长输出再次断流。';

function defaultWaitWindowMs() {
  return process.env.THREE_COBBLERS_WEB_MODE === '1' ? WEB_DEFAULT_WAIT_MS : DEFAULT_WAIT_MS;
}

function buildStillRunningMessage(snap) {
  // Web MCP proxies enforce a short SSE timeout (~30s), so keep Web waitOnly calls on the 20s default.
  // IDE stdio MCP enforces a 180s (3m0s) client tool-call deadline, so advise 150000ms (2.5m) for a 30s margin.
  const waitHint = process.env.THREE_COBBLERS_WEB_MODE === '1'
    ? ''
    : `, waitMs: ${DEFAULT_WAIT_MS}`;
  return `Task is still running in the background (${snap.engine}, step ${snap.step}). Call cli_worker_run({ taskId: "${snap.id}", waitOnly: true${waitHint} }) to continue waiting.`;
}

/**
 * Clamp MCP-provided waitMs so IDE stdio MCP calls cannot hit the host client's
 * 180s (3m0s) per-call deadline even when a caller explicitly passes waitMs >= 180000.
 */
export function clampMcpWaitMs(waitMs, { webMode = process.env.THREE_COBBLERS_WEB_MODE === '1' } = {}) {
  if (waitMs === undefined || waitMs === null || waitMs === '') return undefined;
  if (waitMs === 0 || waitMs === '0') return 0;
  const n = Number(waitMs);
  if (!Number.isFinite(n)) return waitMs;
  if (n <= 0) return 0;
  return webMode ? Math.min(MAX_WAIT_MS, n) : Math.min(IDE_MCP_MAX_WAIT_MS, Math.max(50, n));
}

const MAX_STDOUT_LINE_CHARS = 8 * 1024 * 1024; // Guard against OOM on huge un-newlined blobs
const CROSS_STOP_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try { Atomics.wait(CROSS_STOP_SLEEP, 0, 0, ms); } catch {}
}

function clampWaitWindowMs(waitMs, fallbackWait) {
  if (waitMs === 0 || waitMs === '0') return 0;
  const hasExplicit = waitMs !== undefined && waitMs !== null && waitMs !== '' && Number.isFinite(Number(waitMs));
  const raw = hasExplicit ? Number(waitMs) : fallbackWait;
  if (raw <= 0) return 0;
  return Math.min(MAX_WAIT_MS, Math.max(50, raw));
}

/** 跑完了不等于合格：设了验收命令的，验收过了才算 ok */
const isAccepted = snap => snap.status === 'completed' && !(snap.verify && snap.verified === false);

export function createCliBridgeRunner({ dataDir = resolveDataDir() } = {}) {
  const activeProcesses = new Map(); // taskId -> entry
  let stopWatcherTimer = null;

  function sanitizeRecord(record) {
    const now = Date.now();
    const durationMs = record.finishedAt
      ? Math.max(0, record.finishedAt - record.startedAt)
      : Math.max(0, now - record.startedAt);
    const escalated = Boolean(record.escalated || detectEscalationSignal(record.finalText));
    const needsInput = !escalated
      && record.status === 'completed'
      && Boolean(record.needsInput || detectAskMainSignal(record.finalText));
    const timedOut = Boolean(record.timedOut || record.phase === 'timeout' || /^Timed out after \d+s\./i.test(record.error || ''));
    const hasGuardrail = Array.isArray(record.guardrailWarnings) && record.guardrailWarnings.length > 0;
    const isWriteCompleted = record.status === 'completed'
      && record.permission !== 'read-only'
      && record.preset !== 'review';
    const verifyFailed = Boolean(record.verify && ['failed', 'timeout'].includes(record.verify.status));
    const noChanges = isWriteCompleted && !needsInput && !escalated && record.workspaceChangedCount === 0;
    let orchestratorHint = '';
    if (record.status === 'completed' && verifyFailed && !escalated && !needsInput) {
      const sid = record.sessionId ? ` "${record.sessionId}"` : '';
      orchestratorHint = `验收没过：工具自己跑了「${record.verify.command}」，${record.verify.status === 'timeout' ? '超时了' : `退出码 ${record.verify.exitCode}`}。不管它汇报里怎么说，都不算完成。先看 verify.output：要改的 ≤ 25 行就由你直接改；多就把报错原文带回原会话${sid} 返工（会自动再跑一次同样的验收）；已经退回过一次还不行，由你接手。`;
    } else if (hasGuardrail) {
      orchestratorHint = `护栏提醒：${record.guardrailWarnings.join('；')}。请结合 cli_workspace_diff 核实工作区改动后再采纳结果。`;
    } else if (timedOut) {
      orchestratorHint = `本地引擎已达单次执行时长上限（并非报错崩溃，已完成 ${record.step || 0} 步）。请先用 cli_workspace_diff 核对进度：若仅剩少量收尾工作，由主模型直接顺手补完最快最省 Token；若剩余批量工程任务较多且已有 sessionId，可传回原 sessionId 复用缓存继续完成。`;
    } else if (escalated || record.status === 'failed') {
      orchestratorHint = '本地引擎遇到难点未能独立闭环，请由主模型结合 cli_workspace_diff 亲自接手修改，不要把同一难题原样重派。';
    } else if (needsInput) {
      const sidHint = record.sessionId ? ` ("${record.sessionId}")` : '';
      orchestratorHint = `本地执行官发起了澄清反问（[ASK_MAIN]，并非报错也非完工）。请阅读 finalText 中的问题：① 若根据已有需求/代码上下文即可拍板，请直接带原 sessionId${sidHint} 调用 cli_worker_run 回复你的决定，让本地执行官复用缓存继续执行（无需亲自接管写代码）；② 若涉及用户偏好或业务取舍，请先简明转问用户，拿到答复后再带原 sessionId${sidHint} 回复继续。`;
    } else if (isWriteCompleted) {
      const sidHint = record.sessionId ? ` ("${record.sessionId}")` : '';
      if (record.workspaceChangedCount === 0) {
        orchestratorHint = `注意：它说做完了，但没有改动任何文件。`
          + `本地执行官已完成（当前工作区快照无残留文件改动：若为纯测试/巡检任务请直接按实测结果验收；若涉及子仓库或预期应有改动，可调用 cli_workspace_diff({ cwd }) 核查并按「小问题主脑直接改 · 大问题打回原会话${sidHint ? ` ${sidHint}` : ''}」闭环）。`;
      } else {
        orchestratorHint = `本地执行官已完成编码。请立即调用 cli_workspace_diff({ cwd }) 严格复审 diff，并按「小问题主脑直接改 · 大问题打回原会话」自动执行闭环（严禁停下来反问用户“打回去还是我来改”）：① 局部边界/条件/Lint 小问题（≤ 25 行）→ 主模型直接用 edit_file 顺手修完并复验；② 多处漏改、批量返工或测试未过且方向未偏（> 25 行）→ 直接传回原 sessionId${sidHint} 打回重改并再次验收；③ 核心逻辑改偏或打回 1 次仍未解决 → 停止外派，主模型亲自接管完成。`;
      }
    }
    return {
      ...record,
      escalated,
      needsInput,
      timedOut,
      durationMs,
      ...(record.verify ? { verified: record.verify.status === 'passed' } : {}),
      ...(noChanges ? { noChanges: true } : {}),
      stopped: record.status === 'stopped',
      stillRunning: record.status === 'running',
      ...(orchestratorHint ? { orchestratorHint } : {})
    };
  }

  function findActiveEntry(key) {
    if (!key) return null;
    const direct = activeProcesses.get(key);
    if (direct) return direct;
    // Search newest-first and prefer 'running' over dying/stopped entries sharing a resumed sessionId
    const candidates = [...activeProcesses.values()].reverse();
    const runningMatch = candidates.find(c => c.record.sessionId === key && c.record.status === 'running');
    if (runningMatch) return runningMatch;
    return candidates.find(c => c.record.sessionId === key) || null;
  }

  function persist(entry, immediate = false) {
    const flush = () => {
      if (entry.persistTimer) {
        clearTimeout(entry.persistTimer);
        entry.persistTimer = null;
      }
      let shouldTriggerExternalStop = false;
      let externalStopReason = 'Stopped by user.';
      try {
        if (entry.record.status === 'running') {
          const diskSnap = getTask(entry.record.id, dataDir);
          if (diskSnap?.status === 'stopped') {
            entry.stopRequested = true;
            entry.record.status = 'stopped';
            entry.record.phase = 'stopped';
            entry.record.finishedAt = diskSnap.finishedAt || Date.now();
            entry.record.error = diskSnap.error || 'Stopped by user.';
            entry.record.nextRetryAt = 0;
          } else if (diskSnap?.stopRequestedAt) {
            entry.record.stopRequestedAt = diskSnap.stopRequestedAt;
            if (!entry.stopRequested) {
              entry.record.phase = 'stopping';
              shouldTriggerExternalStop = true;
              externalStopReason = diskSnap.error || 'Stopped by user.';
            }
          }
        }
      } catch {}
      entry.record.durationMs = entry.record.finishedAt
        ? Math.max(0, entry.record.finishedAt - entry.record.startedAt)
        : Math.max(0, Date.now() - entry.record.startedAt);
      try {
        upsertTask(entry.record, dataDir);
      } catch (err) {
        entry.record.persistWarning = err?.message || String(err);
      }
      if (shouldTriggerExternalStop && !entry.stopRequested) {
        setImmediate(() => {
          if (!entry.stopRequested) stopLocalEntry(entry, externalStopReason);
        });
      }
    };
    if (immediate) {
      flush();
      return;
    }
    if (!entry.persistTimer) {
      entry.persistTimer = setTimeout(flush, 400);
      entry.persistTimer.unref?.();
    }
  }

  function stopLocalEntry(entry, reason = 'Stopped by user.') {
    if (!entry) return;
    const wasRetrying = entry.record.phase === 'retrying';
    const alreadyRequested = entry.stopRequested;
    entry.stopRequested = true;
    entry.verifyRun?.stop();
    entry.acpHandle?.requestStop?.(reason);
    const pid = entry.record.pid || entry.child?.pid;
    if (pid) killProcessTree(pid);
    try { entry.child?.kill('SIGTERM'); } catch {}
    entry.record.status = 'stopped';
    entry.record.phase = 'stopped';
    entry.record.finishedAt = entry.record.finishedAt || Date.now();
    entry.record.error = reason;
    entry.record.nextRetryAt = 0;
    persist(entry, true);
    if (wasRetrying) {
      entry.forceFinalize?.(null, 'SIGTERM');
      return;
    }
    if (!alreadyRequested) {
      // Force pipe teardown & promise settlement if OS/grandchild holds stdio open
      setTimeout(() => {
        try { entry.child?.stdout?.destroy(); } catch {}
        try { entry.child?.stderr?.destroy(); } catch {}
        entry.forceFinalize?.(null, 'SIGTERM');
      }, 300).unref?.();
    }
  }

  function stopStopWatcher() {
    if (stopWatcherTimer) {
      clearInterval(stopWatcherTimer);
      stopWatcherTimer = null;
    }
  }

  function syncStopWatcher() {
    if (activeProcesses.size === 0) {
      stopStopWatcher();
      return;
    }
    if (stopWatcherTimer) return;
    stopWatcherTimer = setInterval(() => {
      if (activeProcesses.size === 0) {
        stopStopWatcher();
        return;
      }
      try {
        const state = readState(dataDir);
        if (!Array.isArray(state?.tasks) || state.tasks.length === 0) return;
        for (const [id, entry] of activeProcesses.entries()) {
          if (entry.stopRequested) continue;
          const savedTask = state.tasks.find(t => t && t.id === id);
          if (savedTask?.stopRequestedAt || savedTask?.status === 'stopped') {
            entry.record.stopRequestedAt = savedTask.stopRequestedAt || Date.now();
            stopLocalEntry(entry, savedTask.error || 'Stopped by user.');
          }
        }
      } catch {}
    }, 200);
    stopWatcherTimer.unref?.();
  }

  function listStatus({ forceProbe = false } = {}) {
    const rawEngines = detectAllEngines({ force: forceProbe });
    const settings = readSettings(dataDir);
    const engines = {};
    for (const [id, e] of Object.entries(rawEngines)) {
      const configuredModel = String(settings.engineModels?.[id] || '').trim();
      const displayConfigured = id === 'dsh' && configuredModel
        ? (parseDshModelOverride(configuredModel, { defaultProvider: e.dshConfig?.activeProvider || '', catalog: e.availableModels || [] }).model || configuredModel)
        : configuredModel;
      engines[id] = {
        ...e,
        nativeModel: e.model,
        configuredModel,
        model: displayConfigured || e.model
      };
    }
    const state = reconcileStaleTasks(dataDir);
    const activeTasks = [];
    const recentTasks = [];
    for (const task of state.tasks) {
      const clean = sanitizeRecord(task);
      if (clean.status === 'running') activeTasks.push(clean);
      else recentTasks.push(clean);
    }
    return {
      ok: true,
      settings,
      routing: buildRoutingPolicy(settings),
      engines,
      capabilities: ENGINE_CAPABILITIES,
      stats: getUsageStats(dataDir),
      activeTasks,
      recentTasks,
      activeCount: activeTasks.length,
      totalCount: state.tasks.length,
      dataDir
    };
  }

  async function waitForTask(idOrSession, waitMs) {
    const key = String(idOrSession || '').trim();
    if (!key) {
      return { ok: false, code: 'missing-id', error: 'taskId or sessionId is required for waitOnly.' };
    }
    const fallbackWait = defaultWaitWindowMs();
    const clampedWait = clampWaitWindowMs(waitMs, fallbackWait);

    const entry = findActiveEntry(key);
    if (!entry) {
      reconcileStaleTasks(dataDir);
      let saved = getTask(key, dataDir);
      if (!saved) {
        return { ok: false, code: 'not-found', error: `No task found for "${key}".` };
      }
      if (clampedWait > 0 && saved.status === 'running') {
        const deadline = Date.now() + clampedWait;
        while (saved && saved.status === 'running' && Date.now() < deadline) {
          const sleepMs = Math.min(150, Math.max(20, deadline - Date.now()));
          await new Promise(r => setTimeout(r, sleepMs));
          reconcileStaleTasks(dataDir);
          const nextSaved = getTask(saved.id || key, dataDir);
          if (!nextSaved) break;
          saved = nextSaved;
        }
      }
      const snap = sanitizeRecord(saved);
      if (snap.status === 'running') {
        return {
          ok: true,
          ...snap,
          message: buildStillRunningMessage(snap)
        };
      }
      return {
        ok: isAccepted(snap),
        ...snap
      };
    }

    if (clampedWait > 0 && entry.record.status === 'running') {
      let timer;
      try {
        await Promise.race([
          entry.donePromise,
          new Promise(res => {
            timer = setTimeout(res, clampedWait);
          })
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    const snap = sanitizeRecord(entry.record);
    if (snap.status === 'running') {
      return {
        ok: true,
        ...snap,
        message: buildStillRunningMessage(snap)
      };
    }
    return {
      ok: isAccepted(snap),
      ...snap
    };
  }

  function stopTask(idOrSession) {
    const key = String(idOrSession || '').trim();
    if (!key) return { ok: false, code: 'missing-id', error: 'taskId or sessionId is required.' };

    const entry = findActiveEntry(key);
    if (entry) {
      stopLocalEntry(entry, 'Stopped by user.');
      return { ok: true, ...sanitizeRecord(entry.record) };
    }

    // Cross-process stop (e.g., Sidecar or CLI stopping MCP's worker)
    const saved = getTask(key, dataDir);
    if (!saved) {
      return { ok: false, code: 'not-found', error: `No task found for "${key}".` };
    }
    if (saved.status !== 'running') {
      return { ok: true, message: 'Task already finished.', ...sanitizeRecord(saved) };
    }

    const ownerAlive = Number.isInteger(saved.ownerPid)
      && saved.ownerPid > 0
      && saved.ownerPid !== process.pid
      && isProcessAlive(saved.ownerPid);

    requestCrossProcessStop(saved.id, dataDir);

    if (ownerAlive) {
      const deadline = Date.now() + 1200;
      let latest = getTask(saved.id, dataDir);
      while (latest && latest.status === 'running' && Date.now() < deadline) {
        const waitSlice = Math.min(80, Math.max(10, deadline - Date.now()));
        sleepSyncMs(waitSlice);
        latest = getTask(saved.id, dataDir);
      }
      if (latest && latest.status !== 'running') {
        return { ok: true, ...sanitizeRecord(latest) };
      }
      return {
        ok: true,
        stopping: true,
        message: 'Stop signal sent to owning runner; task is stopping.',
        ...sanitizeRecord(latest || { ...saved, phase: 'stopping' })
      };
    }

    // Orphan task whose owning runner already died
    const markOrphanStopped = () => {
      saved.status = 'stopped';
      saved.phase = 'stopped';
      saved.finishedAt = Date.now();
      saved.durationMs = Math.max(0, saved.finishedAt - (saved.startedAt || saved.finishedAt));
      saved.error = 'Stopped by user.';
      saved.nextRetryAt = 0;
      upsertTask(saved, dataDir);
      return { ok: true, ...sanitizeRecord(saved) };
    };

    if (!saved.pid) {
      return markOrphanStopped();
    }

    const check = verifyWorkerPidIdentity(saved.pid, saved);
    if (!check.alive) {
      return markOrphanStopped();
    }
    if (!check.verified) {
      return {
        ok: false,
        code: 'pid-verification-failed',
        error: `Refused to kill unverified PID ${saved.pid} (${check.reason}).`
      };
    }

    const killed = killProcessTree(saved.pid);
    if (!killed && isProcessAlive(saved.pid)) {
      return {
        ok: false,
        code: 'stop-failed',
        error: `Failed to terminate worker process PID ${saved.pid}.`
      };
    }
    return markOrphanStopped();
  }

  async function runTask({
    engine,
    tier = '',
    preset = '',
    prompt,
    cwd,
    role = '',
    permission,
    allowReadOnlyDowngrade = false,
    sessionId = '',
    model = '',
    reasoningEffort = '',
    waitMs,
    async: asyncFlag = false,
    timeoutMs,
    parentConversationId = '',
    idempotencyKey = '',
    verify = undefined,
    verifyTimeoutMs = undefined,
    brain = ''
  } = {}) {
    if (process.env.THREE_COBBLERS_WORKER === '1') {
      return {
        ok: false,
        code: 'nested-dispatch-blocked',
        error: 'Nested CLI worker dispatch is blocked inside an active three-cobblers worker session. Complete the task or emit [ESCALATE_TO_MAIN] instead of dispatching another worker.'
      };
    }

    const settings = readSettings(dataDir);
    const reqPreset = typeof preset === 'string' ? preset.trim() : '';
    if (reqPreset && !['default', 'review'].includes(reqPreset)) {
      return {
        ok: false,
        code: 'invalid-preset',
        error: `Unsupported preset "${reqPreset}". Expected "default" or "review".`
      };
    }
    const isReviewPreset = reqPreset === 'review';

    const reqEngine = typeof engine === 'string' ? engine.trim() : '';
    if (reqEngine && !SUPPORTED_ENGINES.includes(reqEngine)) {
      return {
        ok: false,
        code: 'unsupported-engine',
        error: `Unsupported CLI engine "${reqEngine}". Supported: ${SUPPORTED_ENGINES.join(', ')}.`
      };
    }
    const reqTier = typeof tier === 'string' ? tier.trim() : '';
    if (reqTier && !['fast', 'heavy', 'look'].includes(reqTier)) {
      return {
        ok: false,
        code: 'invalid-tier',
        error: `Unsupported tier "${reqTier}". Expected "fast", "heavy" or "look".`
      };
    }
    let targetEngine = reqEngine
      || (reqTier === 'fast' ? (settings.fastEngine || settings.defaultEngine) : '')
      || (reqTier === 'heavy' ? (settings.heavyEngine || settings.defaultEngine) : '')
      || (reqTier === 'look' ? (settings.lookEngine || settings.defaultEngine) : '')
      || settings.defaultEngine;

    const reqPerm = typeof permission === 'string' ? permission.trim() : '';
    const VALID_PERMS = ['read-only', 'workspace-write', 'full-access'];
    if (reqPerm && !VALID_PERMS.includes(reqPerm)) {
      return {
        ok: false,
        code: 'invalid-permission',
        error: `Unsupported permission "${reqPerm}". Expected one of: ${VALID_PERMS.join(', ')}.`
      };
    }
    const targetPermission = isReviewPreset ? 'read-only' : (reqPerm || settings.defaultPermission);
    const isWebMode = process.env.THREE_COBBLERS_WEB_MODE === '1';
    if (isWebMode && targetPermission === 'full-access') {
      return { ok: false, code: 'web-full-access-blocked', error: '网页版大模型派的活不允许 full-access（能改整台电脑）。请用 workspace-write。' };
    }

    const rawPrompt = typeof prompt === 'string' ? prompt.trim() : '';
    const cleanPrompt = rawPrompt || (isReviewPreset
      ? '请按高、中、低三个级别审查当前工作区未提交改动，核对调用方和原有设计取舍后列出真实问题；如无问题请写“没有发现问题”。'
      : '');
    if (!cleanPrompt) {
      return { ok: false, code: 'invalid-prompt', error: 'prompt is required.' };
    }

    const rawCwdInput = cwd ? String(cwd).trim() : '';
    const webFallbackCwd = (!rawCwdInput && process.env.THREE_COBBLERS_WEB_MODE === '1')
      ? (settings.lastWorkspaces?.[0] || '')
      : '';
    const resolvedCwd = (rawCwdInput || webFallbackCwd)
      ? resolve(rawCwdInput || webFallbackCwd)
      : process.cwd();
    try {
      if (!existsSync(resolvedCwd) || !statSync(resolvedCwd).isDirectory()) {
        const hint = settings.lastWorkspaces?.length ? ` Valid mounted workspaces: ${settings.lastWorkspaces.join(', ')}` : '';
        return { ok: false, code: 'invalid-cwd', error: `Workspace directory does not exist: ${resolvedCwd}.${hint}` };
      }
    } catch {
      return { ok: false, code: 'invalid-cwd', error: `Workspace directory is inaccessible: ${resolvedCwd}` };
    }

    if (isWebMode && !(settings.lastWorkspaces || []).some(w => pathsOverlap(w, resolvedCwd) && resolvedCwd.length >= resolve(w).length)) {
      return { ok: false, code: 'web-cwd-blocked', error: `网页版只能在挂载的文件夹里干活：${(settings.lastWorkspaces || []).join(', ') || '（还没挂载）'}` };
    }

    let engines = detectAllEngines({ force: false });
    const isEngineAvailable = engId => Boolean(
      engines[engId]?.installed ||
      (engId === 'acp' && (
        (engines.acp?.availableModels?.length > 0) ||
        String(settings.engineModels?.acp || '').trim().toLowerCase().startsWith('cmd::')
      ))
    );
    let engineFellBack = false;
    // 画面的活：agy 没装就用 Gemini CLI
    if (!reqEngine && reqTier === 'look' && targetEngine === 'agy' && !isEngineAvailable('agy') && isEngineAvailable('gemini')) {
      targetEngine = 'gemini';
      engineFellBack = true;
    }
    if (
      !reqEngine &&
      reqTier &&
      !isEngineAvailable(targetEngine) &&
      isEngineAvailable(settings.defaultEngine) &&
      targetEngine !== settings.defaultEngine
    ) {
      targetEngine = settings.defaultEngine;
      engineFellBack = true;
    }
    let engInfo = engines[targetEngine];

    const cleanSessionId = String(sessionId || '').trim();
    const permCap = checkPermissionCapability({
      engine: targetEngine,
      permission: targetPermission,
      isResume: Boolean(cleanSessionId),
      allowReadOnlyDowngrade: Boolean(allowReadOnlyDowngrade)
    });
    if (!permCap.supported) {
      return {
        ok: false,
        code: permCap.code || 'readonly-not-supported',
        error: permCap.error
      };
    }

    const explicitModel = typeof model === 'string' ? model.trim() : '';
    const slotModel = engineFellBack
      ? ''
      : ((!reqEngine && reqTier === 'fast')
          ? String(settings.fastModel || '').trim()
          : ((!reqEngine && reqTier === 'heavy') ? String(settings.heavyModel || '').trim()
            : ((!reqEngine && reqTier === 'look') ? String(settings.lookModel || '').trim() : '')));
    const configuredModel = String(settings.engineModels?.[targetEngine] || '').trim();
    const autoNativeFallback = (targetEngine === 'pi' || targetEngine === 'claude')
      && engInfo?.model
      && !['pi-default', 'claude-code'].includes(engInfo.model)
      ? engInfo.model
      : '';
    const effectiveModel = explicitModel || slotModel || configuredModel || autoNativeFallback;
    const rawEffectiveEffort = (targetEngine === 'dsh' || targetEngine === 'acp')
      ? String(reasoningEffort || settings.dshReasoningEffort || '').trim()
      : '';
    const dshEffortRes = targetEngine === 'dsh'
      ? resolveDshReasoningEffort(rawEffectiveEffort, {
          model: effectiveModel,
          dshDefaultProvider: engInfo?.dshConfig?.activeProvider || '',
          dshDefaultModel: engInfo?.dshConfig?.activeModel || '',
          dshDefaultEffort: engInfo?.dshConfig?.reasoningEffort || '',
          dshCatalog: engInfo?.availableModels || []
        })
      : null;
    const effectiveEffort = targetEngine === 'dsh'
      ? dshEffortRes.effort
      : rawEffectiveEffort;
    const launchEffort = (targetEngine === 'dsh' && dshEffortRes?.downgraded && !dshEffortRes.effort)
      ? 'off'
      : effectiveEffort;

    let acpLaunch = null;
    if (isWebMode && targetEngine === 'acp' && /^cmd::/i.test(effectiveModel)) {
      return { ok: false, code: 'web-custom-command-blocked', error: '网页版不允许用 cmd:: 执行自定义命令。' };
    }
    if (targetEngine === 'acp') {
      try {
        acpLaunch = resolveAcpLaunch(effectiveModel, engInfo?.availableModels || []);
      } catch (err) {
        const readyList = Object.values(engines).filter(e => e.installed).map(e => e.id).join(', ') || 'none';
        return {
          ok: false,
          code: 'engine-not-installed',
          error: `${err?.message || err} Installed engines: ${readyList}.`
        };
      }
    } else if (!engInfo || !engInfo.installed || !engInfo.path) {
      const readyList = Object.values(engines).filter(e => e.installed).map(e => e.id).join(', ') || 'none';
      return {
        ok: false,
        code: 'engine-not-installed',
        error: `CLI engine "${targetEngine}" is not installed or not found on PATH. Installed engines on this machine: ${readyList}. Retry immediately with one of the installed engines.`
      };
    }

    if (targetEngine === 'dsh' && settings.autoSyncDshHeadless && !engInfo.dshConfig?.headlessConfigured && engInfo.dshConfig?.syncSource) {
      syncDshHeadlessConfig();
      engines = detectAllEngines({ force: true });
      engInfo = engines[targetEngine] || engInfo;
    }

    const displayModel = acpLaunch
      ? (acpLaunch.subModel ? `${acpLaunch.agentId}::${acpLaunch.subModel}` : acpLaunch.agentId)
      : (targetEngine === 'dsh' && effectiveModel)
        ? (parseDshModelOverride(effectiveModel, { defaultProvider: engInfo.dshConfig?.activeProvider || '', catalog: engInfo.availableModels || [] }).model || effectiveModel)
        : (effectiveModel || engInfo.model || targetEngine);

    const fallbackWait = defaultWaitWindowMs();
    const effectiveWaitMs = asyncFlag ? 0 : clampWaitWindowMs(waitMs, fallbackWait);

    const configuredDefaultTimeout = clampTimeoutMs(settings?.defaultTimeoutMs, DEFAULT_TIMEOUT_MS);
    const clampedTimeout = clampTimeoutMs(timeoutMs, configuredDefaultTimeout);
    const cleanIdempotencyKey = String(idempotencyKey || '').trim().slice(0, 128);
    const cleanParentConvId = String(parentConversationId || '').trim();

    // Idempotent in-flight deduplication: prevent MCP client timeout retries (e.g. MCP SuperAssistant -32001)
    // from spawning duplicate identical CLI workers while the original worker is still running!
    if (cleanIdempotencyKey) {
      for (const existing of activeProcesses.values()) {
        if (existing.record.status !== 'running') continue;
        if (existing.record.idempotencyKey === cleanIdempotencyKey) {
          return waitForTask(existing.record.id, effectiveWaitMs);
        }
      }
    } else if (!cleanSessionId && !asyncFlag) {
      const normCwd = process.platform === 'win32' ? resolvedCwd.toLowerCase() : resolvedCwd;
      for (const existing of activeProcesses.values()) {
        if (existing.record.status !== 'running') continue;
        const exCwd = process.platform === 'win32' ? String(existing.record.cwd || '').toLowerCase() : existing.record.cwd;
        if (
          existing.record.engine === targetEngine &&
          existing.record.model === displayModel &&
          (existing.record.preset || '') === (isReviewPreset ? 'review' : '') &&
          existing.record.permission === targetPermission &&
          exCwd === normCwd &&
          existing.fullPrompt === cleanPrompt &&
          (existing.record.reasoningEffort || '') === effectiveEffort &&
          existing.record.timeoutMs === clampedTimeout &&
          (existing.record.parentConversationId || '') === cleanParentConvId
        ) {
          return waitForTask(existing.record.id, effectiveWaitMs);
        }
      }
    }

    // 验收命令：返工时不写就沿用上一轮的，防止越改越松
    const previous = cleanSessionId ? getTask(cleanSessionId, dataDir) : null;
    const verifyCommand = (isWebMode || targetPermission === 'read-only') ? ''
      : String(verify === undefined || verify === null ? (previous?.verify?.command || '') : verify).trim().slice(0, 2000);
    const verifyLimit = Math.min(MAX_VERIFY_TIMEOUT_MS, Math.max(1000, Number(verifyTimeoutMs) || previous?.verifyTimeoutMs || DEFAULT_VERIFY_TIMEOUT_MS));
    const isWriter = targetPermission !== 'read-only';

    const taskId = `${targetEngine}_${randomBytes(6).toString('hex')}`;
    const startedAt = Date.now();
    const initialTimeline = [
      { at: startedAt, kind: 'status', text: `启动 ${engInfo.name}${isReviewPreset ? ' [Review]' : ''} (${targetPermission})` }
    ];
    if (permCap.downgraded && permCap.warning) {
      initialTimeline.push({ at: startedAt, kind: 'status', text: `⚠️ 权限降级提醒: ${permCap.warning}` });
    }
    if (dshEffortRes?.downgraded && dshEffortRes.reason) {
      initialTimeline.push({ at: startedAt, kind: 'status', text: `ℹ️ ${dshEffortRes.reason}` });
    }
    const record = {
      id: taskId,
      sessionId: cleanSessionId,
      parentConversationId: cleanParentConvId,
      idempotencyKey: cleanIdempotencyKey,
      engine: targetEngine,
      engineName: engInfo.name,
      model: displayModel,
      reasoningEffort: effectiveEffort,
      timeoutMs: clampedTimeout,
      ...(verifyCommand ? { verifyCommand, verifyTimeoutMs: verifyLimit } : {}),
      ...(isReviewPreset ? { preset: 'review' } : {}),
      role: String(role || (isReviewPreset ? `${engInfo.shortName} 代码审查` : `${engInfo.shortName} 任务`)).trim().slice(0, 64),
      ...(brain ? { brain: String(brain).slice(0, 40) } : {}),
      promptPreview: cleanPrompt.replace(/\s+/g, ' ').slice(0, 240),
      cwd: resolvedCwd,
      permission: targetPermission,
      ownerPid: process.pid,
      pid: 0,
      childStartedAt: 0,
      spawnBin: '',
      nextRetryAt: 0,
      status: 'running',
      phase: 'starting',
      step: 0,
      startedAt,
      updatedAt: startedAt,
      finishedAt: null,
      durationMs: 0,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        contextTokens: 0,
        totalTokens: 0,
        cacheHitPercent: 0
      },
      touchedFiles: [],
      ...(permCap.downgraded && permCap.warning ? { guardrailWarnings: [permCap.warning] } : {}),
      timeline: initialTimeline,
      finalText: '',
      stderrTail: '',
      error: '',
      timedOut: false
    };

    let workerPrompt = cleanPrompt;
    if (isReviewPreset) {
      let diffAttach = '';
      if (!cleanSessionId && !/diff --git|^@@ /m.test(cleanPrompt)) {
        const diffInfo = inspectWorkspaceDiff({ cwd: resolvedCwd, maxChars: 24_000 });
        if (diffInfo.ok && diffInfo.isGitRepo && diffInfo.diff) {
          diffAttach = `\n\n[待审改动（${diffInfo.branch || 'HEAD'}）]\n\`\`\`diff\n${diffInfo.diff}\n\`\`\``;
        }
      }
      workerPrompt = `${cleanPrompt}${REVIEW_PROTOCOL_RUBRIC}${diffAttach}`;
    } else if (settings.autoEscalate !== false && targetPermission !== 'read-only') {
      workerPrompt = `${cleanPrompt}${ESCALATION_PROTOCOL_SUFFIX}${settings.blockWorkerCommit ? COMMIT_RULE : ''}`;
    }
    if (verifyCommand) {
      workerPrompt += `\n\n[验收]\n你做完后，工具会自己运行：${verifyCommand}\n通过才算完成。交活前先自己跑一遍；跑不过就继续改，不要改测试来凑。`;
    }

    let beforeSnap = null;
    let overlapped = false;
    const gitGuard = settings.blockWorkerCommit && isWriter ? workerGitGuardEnv(dataDir) : {};
    // 只读任务运行期间，如果有别的任务在改同一个项目，文件变动就不能算在它头上
    const noteOverlap = () => {
      if (isWriter || overlapped) return;
      try { overlapped = readState(dataDir).tasks.some(t => t && t.id !== taskId && t.permission !== 'read-only' && (t.status === 'running' || (t.finishedAt || 0) > startedAt) && pathsOverlap(t.cwd, resolvedCwd)); } catch {}
    };

    const entry = {
      child: null,
      acpHandle: null,
      record,
      fullPrompt: cleanPrompt,
      reasoningEffort: effectiveEffort,
      timeoutMs: clampedTimeout,
      idempotencyKey: cleanIdempotencyKey,
      stopRequested: false,
      timedOut: false,
      persistTimer: null,
      donePromise: null,
      forceFinalize: null
    };
    // 排上队就马上告诉派活的人，不让它一直等到前一个做完
    const queuedSignal = new Promise(r => { entry.markQueued = r; });

    const timeoutSec = Math.max(1, Math.round(clampedTimeout / 1000));
    const timeoutMsg = `Timed out after ${timeoutSec}s.`;
    const MAX_AUTO_CONTINUES = 3;
    const RETRY_BACKOFFS_MS = [2500, 6000, 12000];
    let autoContinueCount = 0;
    let launchFirstErr = null;

    entry.donePromise = new Promise(resolveDone => {
      let overallSettled = false;
      let retryBackoffTimer = null;

      const finishTask = (status, phase, errText = '') => {
        if (overallSettled) return;
        overallSettled = true;
        if (entry.shuttingDown || (!verifyCommand && !record.checkpoint?.before)) {
          settleTask(status, phase, errText);
          return;
        }
        entry.settleNow = () => settleTask(status, phase, errText);
        void (async () => {
          let [st, ph, er] = [status, phase, errText];
          const wantVerify = status === 'completed' && verifyCommand
            && !detectEscalationSignal(record.finalText) && !detectAskMainSignal(record.finalText);
          if (beforeSnap && wantVerify) {
            record.pid = 0;
            record.phase = 'verifying';
            record.timeline.push({ at: Date.now(), kind: 'status', text: `工具自己跑验收：${verifyCommand}` });
            persist(entry, true);
            const env = normalizeWorkerEnv(process.env);
            delete env.THREE_COBBLERS_WORKER;
            entry.verifyRun = runVerify(verifyCommand, resolvedCwd, { timeoutMs: verifyLimit, env, kill: killProcessTree });
            record.verify = await entry.verifyRun.promise;
            const label = { passed: '验收通过', failed: `验收没过（退出码 ${record.verify.exitCode}）`, timeout: '验收超时', stopped: '验收被中止' }[record.verify.status];
            record.timeline.push({ at: Date.now(), kind: 'status', text: label });
          }
          if (record.checkpoint?.before) {
            const after = await createCheckpoint(resolvedCwd, dataDir, `${record.role}（做完）`);
            if (after.ok) {
              record.checkpoint.after = after.id;
              const ch = await listChanges(resolvedCwd, dataDir, record.checkpoint.before, after.id);
              if (ch.ok) record.changes = { count: ch.files.length, added: ch.added, removed: ch.removed, files: ch.files.slice(0, 200) };
            }
          }
          if (entry.stopRequested && st === 'completed') [st, ph, er] = ['stopped', 'stopped', 'Stopped by user.'];
          settleTask(st, ph, er);
        })().catch(err => settleTask(status, phase, errText || err?.message || ''));
      };

      let taskSettled = false;
      const settleTask = (status, phase, errText = '') => {
        if (taskSettled) return;
        taskSettled = true;
        clearTimeout(timeoutHandle);
        if (retryBackoffTimer) {
          clearTimeout(retryBackoffTimer);
          retryBackoffTimer = null;
        }
        try {
          if (status !== 'stopped' || !record.finishedAt) record.finishedAt = Date.now();
          record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
          record.status = status;
          record.phase = phase;
          record.error = errText;
          record.nextRetryAt = 0;

          try {
            if (!beforeSnap) throw new Error('not started');
            noteOverlap();
            const afterSnap = captureWorkspaceSnapshot(resolvedCwd);
            const snapDiff = diffWorkspaceSnapshots(beforeSnap, afterSnap);
            const warnings = [];
            if (snapDiff.snapshotFailed) {
              warnings.push('工作区快照采集异常，无法完整核验文件变更');
            } else {
              // 有存档就以存档为准：能认出「提交后工作区变干净」这种情况
              record.workspaceChangedCount = record.changes ? Math.max(record.changes.count, snapDiff.changedFiles.length) : snapDiff.changedFiles.length;
            }
            if (snapDiff.headChanged) {
              warnings.push(`工作区 Git HEAD 发生变动 (${snapDiff.beforeHead.slice(0, 8)} → ${snapDiff.afterHead.slice(0, 8)})`);
            }
            if (record.deniedActions) {
              warnings.push(`有 ${record.deniedActions} 个操作被它自己的权限设置拦下了，结果可能不完整${targetEngine === 'agy' ? '（可在控制台「分工设置」里放宽 Gemini 的权限）' : ''}`);
            }
            if (!isWriter && overlapped) {
              // 分不清是谁改的，不冤枉它
            } else if (targetPermission === 'read-only' && snapDiff.changedFiles.length > 0) {
              warnings.push(`只读模式下工作区文件发生变动: ${snapDiff.changedFiles.slice(0, 12).join(', ')}`);
            } else if (snapDiff.changedFiles.length > 0) {
              if (!Array.isArray(record.touchedFiles)) record.touchedFiles = [];
              const normKey = p => (process.platform === 'win32' ? String(p).replace(/\//g, '\\').toLowerCase() : String(p));
              for (const f of snapDiff.changedFiles) {
                const kf = normKey(f);
                if (!record.touchedFiles.some(x => normKey(x) === kf)) {
                  record.touchedFiles.push(f);
                }
              }
            }
            if (warnings.length > 0) {
              const mergedWarnings = Array.isArray(record.guardrailWarnings) ? [...record.guardrailWarnings] : [];
              for (const w of warnings) {
                if (!mergedWarnings.includes(w)) mergedWarnings.push(w);
              }
              record.guardrailWarnings = mergedWarnings;
              record.timeline.push({ at: record.finishedAt, kind: 'status', text: `⚠️ 护栏提醒: ${warnings.join('；')}` });
            }
          } catch {}

          if (detectEscalationSignal(record.finalText)) {
            record.escalated = true;
            record.needsInput = false;
            record.timeline.push({ at: record.finishedAt, kind: 'status', text: '🙋 遇到硬骨头，已按协议请求主脑亲自接管' });
          } else if (record.status === 'completed' && detectAskMainSignal(record.finalText)) {
            record.needsInput = true;
            record.timeline.push({ at: record.finishedAt, kind: 'status', text: '💬 已向主脑提出澄清问题，等待带原 sessionId 回复续跑' });
          }
          if (record.timedOut) {
            record.timeline.push({
              at: record.finishedAt,
              kind: 'status',
              text: `⏱️ 已达单次执行时长上限 (${timeoutSec}s)，已完成 ${record.step || 0} 步`
            });
          } else if (record.status === 'failed' && record.error) {
            record.timeline.push({ at: record.finishedAt, kind: 'status', text: `异常结束: ${record.error.slice(0, 200)}` });
          }

          persist(entry, true);
        } finally {
          activeProcesses.delete(taskId);
          syncStopWatcher();
          resolveDone(record);
        }
      };

      let timeoutHandle = null;
      const startTimeout = () => { timeoutHandle = setTimeout(() => {
        if (overallSettled || entry.stopRequested) return;
        entry.timedOut = true;
        record.timedOut = true;
        if (retryBackoffTimer) {
          clearTimeout(retryBackoffTimer);
          retryBackoffTimer = null;
        }
        entry.acpHandle?.requestStop?.(timeoutMsg);
        const pid = record.pid || entry.child?.pid;
        if (pid) killProcessTree(pid);
        try { entry.child?.kill('SIGTERM'); } catch {}
        setTimeout(() => {
          try { entry.child?.stdout?.destroy(); } catch {}
          try { entry.child?.stderr?.destroy(); } catch {}
          finishTask('failed', 'timeout', timeoutMsg);
        }, 800).unref?.();
      }, clampedTimeout);
      timeoutHandle.unref?.(); };

      const startAttempt = (attemptPrompt, attemptSessionId, isInitial = false) => {
        if (targetEngine === 'acp' && acpLaunch) {
          try {
            const handle = startAcpSession({
              binPath: acpLaunch.binPath,
              binArgs: acpLaunch.args,
              cwd: resolvedCwd,
              env: normalizeWorkerEnv(process.env, gitGuard),
              prompt: attemptPrompt,
              permission: targetPermission,
              sessionId: attemptSessionId,
              subModel: acpLaunch.subModel,
              reasoningEffort: effectiveEffort,
              record,
              onPersist: immediate => persist(entry, immediate),
              onFinished: ({ status, error }) => {
                if (entry.stopRequested) {
                  finishTask('stopped', 'stopped', error || 'Stopped by user.');
                } else if (entry.timedOut) {
                  finishTask('failed', 'timeout', timeoutMsg);
                } else {
                  finishTask(status, status, error || '');
                }
              }
            });
            entry.acpHandle = handle;
            entry.child = handle.child;
            record.ownerPid = process.pid;
            record.pid = handle.child?.pid || 0;
            record.childStartedAt = Date.now();
            record.nextRetryAt = 0;
            record.spawnBin = basename(String(acpLaunch.binPath || ''));
            entry.forceFinalize = (code, sig) => {
              finishTask('stopped', 'stopped', record.error || `Stopped (${sig || code || 'SIGTERM'}).`);
            };
            if (isInitial) {
              activeProcesses.set(taskId, entry);
              syncStopWatcher();
              persist(entry, true);
            } else {
              persist(entry, true);
            }
          } catch (err) {
            if (isInitial) {
              launchFirstErr = err;
              overallSettled = true;
              clearTimeout(timeoutHandle);
              resolveDone(record);
              return;
            }
            finishTask('failed', 'failed', `Failed to launch ACP "${acpLaunch.agentId}": ${err?.message || err}`);
          }
          return;
        }
        let launch;
        let child;
        try {
          launch = buildEngineLaunch({
            engine: targetEngine,
            binPath: engInfo.path,
            runtimePath: engInfo.runtimePath || '',
            prompt: attemptPrompt,
            cwd: resolvedCwd,
            permission: targetPermission,
            sessionId: attemptSessionId,
            model: effectiveModel,
            reasoningEffort: launchEffort,
            dshDefaultProvider: engInfo.dshConfig?.activeProvider || '',
            dshDefaultModel: engInfo.dshConfig?.activeModel || '',
            dshDefaultEffort: engInfo.dshConfig?.reasoningEffort || '',
            dshCatalog: engInfo.availableModels || [],
            tempDir: join(dataDir, 'tmp'),
            agySkipPermissions: settings.agySkipPermissions
          });

          child = spawn(launch.command, launch.args, {
            cwd: resolvedCwd,
            shell: launch.useShell,
            detached: process.platform !== 'win32',
            windowsHide: true,
            windowsVerbatimArguments: Boolean(launch.verbatimArgs),
            stdio: ['pipe', 'pipe', 'pipe'],
            env: normalizeWorkerEnv(process.env, { ...gitGuard, ...launch.extraEnv })
          });
        } catch (err) {
          if (launch?.cleanupFile) {
            try { unlinkSync(launch.cleanupFile); } catch {}
          }
          if (isInitial) {
            launchFirstErr = err;
            overallSettled = true;
            clearTimeout(timeoutHandle);
            resolveDone(record);
            return;
          }
          finishTask('failed', 'failed', `Failed to resume "${targetEngine}": ${err?.message || err}`);
          return;
        }

        entry.child = child;
        record.ownerPid = process.pid;
        record.pid = child.pid || 0;
        record.childStartedAt = Date.now();
        record.nextRetryAt = 0;
        record.spawnBin = basename(String(launch.command || ''));
        if (isInitial) {
          activeProcesses.set(taskId, entry);
          syncStopWatcher();
          persist(entry, true);
        } else {
          persist(entry, true);
        }

        let attemptSettled = false;
        let exitDrainTimer = null;
        let stdoutBuf = '';
        const rawTextLines = [];
        let stderrBuf = '';

        const handleStdoutLine = rawLine => {
          const line = rawLine.trim();
          if (!line) return;
          let parsed = null;
          if (line.startsWith('{') && line.endsWith('}')) {
            try { parsed = JSON.parse(line); } catch {}
          }
          if (parsed) {
            if (applyEngineJsonEvent(targetEngine, parsed, record)) {
              persist(entry, false);
            }
          } else {
            rawTextLines.push(line);
            if (rawTextLines.length > 80) rawTextLines.shift();
          }
        };

        child.stdout.setEncoding('utf8');
        child.stdout.on('error', () => {});
        child.stdout.on('data', chunk => {
          if (attemptSettled || overallSettled) return;
          stdoutBuf += chunk;
          if (!stdoutBuf.includes('\n')) {
            if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) {
              stdoutBuf = stdoutBuf.slice(-65536);
            }
            return;
          }
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          if (stdoutBuf.length > MAX_STDOUT_LINE_CHARS) {
            stdoutBuf = stdoutBuf.slice(-65536);
          }
          for (const l of lines) {
            if (l.length <= MAX_STDOUT_LINE_CHARS) handleStdoutLine(l);
          }
        });

        child.stderr.setEncoding('utf8');
        child.stderr.on('error', () => {});
        child.stderr.on('data', chunk => {
          if (attemptSettled || overallSettled) return;
          stderrBuf += chunk;
          if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
          record.stderrTail = stderrBuf.trim().slice(-1200);
          persist(entry, false);
        });

        const settleAttempt = (code, signal, spawnErr = null) => {
          if (attemptSettled || overallSettled) return;
          attemptSettled = true;
          if (exitDrainTimer) clearTimeout(exitDrainTimer);
          if (launch.cleanupFile) {
            try { unlinkSync(launch.cleanupFile); } catch {}
          }
          if (stdoutBuf.trim()) handleStdoutLine(stdoutBuf);
          stdoutBuf = '';

          const latestOnDisk = getTask(taskId, dataDir);
          const externalStopped = Boolean(latestOnDisk && (latestOnDisk.status === 'stopped' || latestOnDisk.stopRequestedAt));

          if (entry.stopRequested || externalStopped) {
            entry.stopRequested = true;
            finishTask('stopped', 'stopped', record.error || latestOnDisk?.error || 'Stopped by user.');
            return;
          }
          if (entry.timedOut) {
            if (!record.finalText && rawTextLines.length) {
              record.finalText = rawTextLines.join('\n');
            }
            finishTask('failed', 'timeout', timeoutMsg);
            return;
          }
          if (spawnErr) {
            finishTask('failed', 'failed', spawnErr.message || String(spawnErr));
            return;
          }
          if (code === 0 && !record.error) {
            if (!record.finalText && rawTextLines.length) {
              record.finalText = rawTextLines.join('\n');
            }
            finishTask('completed', 'completed', '');
            return;
          }

          let failMsg = record.error;
          if (!failMsg) {
            const errLines = (record.stderrTail || '')
              .split(/\r?\n/)
              .map(s => s.trim())
              .filter(s => s && !s.startsWith('dsh: all_proxy') && !s.startsWith('dsh: warning:') && !s.startsWith('permission (@deepseek-ai/dsh-permission-presets)'));
            failMsg = errLines.slice(-3).join(' | ') || `Process exited with code ${code}${signal ? ` (${signal})` : ''}.`;
          }

          // Auto-continue seamlessly with saved sessionId when upstream gateway drops a long stream!
          if (record.sessionId && autoContinueCount < MAX_AUTO_CONTINUES && isRecoverableStreamDrop(failMsg)) {
            autoContinueCount += 1;
            const waitBackoff = RETRY_BACKOFFS_MS[Math.min(autoContinueCount - 1, RETRY_BACKOFFS_MS.length - 1)] || 5000;
            entry.child = null;
            record.error = '';
            record.status = 'running';
            record.phase = 'retrying';
            record.pid = 0;
            record.ownerPid = process.pid;
            record.nextRetryAt = Date.now() + waitBackoff;
            record.timeline.push({
              at: Date.now(),
              kind: 'status',
              text: `⚡ 检测到上游断流 (${failMsg.slice(0, 56)})，自动复用会话断点续跑 (${autoContinueCount}/${MAX_AUTO_CONTINUES})…`
            });
            persist(entry, true);
            retryBackoffTimer = setTimeout(() => {
              retryBackoffTimer = null;
              if (overallSettled || entry.stopRequested) {
                if (!overallSettled) {
                  finishTask('stopped', 'stopped', record.error || 'Stopped by user.');
                }
                return;
              }
              record.phase = 'thinking';
              record.nextRetryAt = 0;
              startAttempt(AUTO_CONTINUE_PROMPT, record.sessionId, false);
            }, waitBackoff);
            retryBackoffTimer.unref?.();
            return;
          }

          finishTask('failed', 'failed', failMsg);
        };

        entry.forceFinalize = (code, sig) => {
          if (retryBackoffTimer) clearTimeout(retryBackoffTimer);
          finishTask('stopped', 'stopped', record.error || `Stopped (${sig || code || 'SIGTERM'}).`);
        };

        child.once('error', err => settleAttempt(-1, null, err));
        child.once('exit', (code, signal) => {
          exitDrainTimer = setTimeout(() => {
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
            settleAttempt(code, signal, null);
          }, 1200);
          exitDrainTimer.unref?.();
        });
        child.once('close', (code, signal) => settleAttempt(code, signal, null));

        child.stdin.on('error', () => {});
        if (launch.stdinText) {
          try {
            child.stdin.write(launch.stdinText, 'utf8');
          } catch {}
        }
        try { child.stdin.end(); } catch {}
      };

      entry.forceFinalize = () => finishTask('stopped', 'stopped', record.error || 'Stopped by user.');

      // 开工前：排队等项目空出来 → 存档 → 拍快照 → 才真正启动
      entry.launched = (async () => {
        activeProcesses.set(taskId, entry);
        syncStopWatcher();
        if (isWriter) {
          let ahead = claimWorkspace(record, dataDir);
          if (ahead) {
            record.phase = 'queued';
            record.queuedAt = startedAt;
            record.waitingFor = ahead;
            record.timeline.push({ at: Date.now(), kind: 'status', text: `排队：${ahead.role} 正在改这个项目，等它做完再开始` });
            persist(entry, true);
            entry.markQueued();
            while (ahead && !entry.stopRequested && !overallSettled) {
              await new Promise(r => setTimeout(r, 700));
              if (entry.stopRequested || overallSettled) return;
              record.startedAt = Date.now();
              ahead = claimWorkspace(record, dataDir);
              if (ahead) { record.startedAt = startedAt; record.phase = 'queued'; }
            }
            if (entry.stopRequested || overallSettled) return;
            delete record.waitingFor;
            record.timeline.push({ at: Date.now(), kind: 'status', text: '轮到它了，开始干活' });
          }
          if (settings.checkpoints) {
            const cp = await createCheckpoint(resolvedCwd, dataDir, `${record.role}（开工前）`);
            if (cp.ok) {
              record.checkpoint = { before: cp.id, ...(cp.nested ? { nested: cp.nested } : {}) };
              if (cp.nested) record.timeline.push({ at: Date.now(), kind: 'status', text: `这些子仓库不在存档里：${cp.nested.join(', ')}` });
            } else {
              record.checkpoint = { error: cp.error };
              record.timeline.push({ at: Date.now(), kind: 'status', text: `没能存档，这一轮不能一键换回旧版：${cp.error}` });
            }
          }
        }
        if (entry.stopRequested || overallSettled) return;
        beforeSnap = captureWorkspaceSnapshot(resolvedCwd);
        noteOverlap();
        startTimeout();
        startAttempt(workerPrompt, record.sessionId, true);
      })().catch(err => {
        launchFirstErr = err;
        overallSettled = true;
        resolveDone(record);
      });
    });

    await Promise.race([entry.launched, queuedSignal]);

    if (launchFirstErr) {
      activeProcesses.delete(taskId);
      syncStopWatcher();
      record.status = 'failed';
      record.phase = 'failed';
      record.finishedAt = Date.now();
      record.error = launchFirstErr?.message || String(launchFirstErr);
      try { upsertTask(record, dataDir); } catch {}
      return {
        ok: false,
        code: 'spawn-error',
        error: `Failed to launch "${targetEngine}": ${launchFirstErr?.message || launchFirstErr}`
      };
    }

    const settled = await waitForTask(taskId, effectiveWaitMs);
    if (settled.phase === 'queued') {
      settled.message = `排队中：${record.waitingFor?.role || '另一个任务'} 正在改这个项目，做完会自动开始。${settled.message || ''}`;
    }
    return settled;
  }

  function shutdown() {
    stopStopWatcher();
    for (const entry of activeProcesses.values()) {
      try {
        entry.stopRequested = true;
        entry.shuttingDown = true;
        entry.verifyRun?.stop();
        if (entry.settleNow) { entry.settleNow(); continue; }
        entry.record.error = entry.record.error || 'Server shutting down.';
        entry.acpHandle?.requestStop?.('Server shutting down.');
        if (entry.record.pid) killProcessTree(entry.record.pid);
        entry.forceFinalize?.(null, 'SIGTERM');
      } catch {}
    }
    activeProcesses.clear();
    stopStopWatcher();
  }

  return {
    listStatus,
    runTask,
    waitForTask,
    stopTask,
    shutdown
  };
}
