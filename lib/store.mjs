import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_RECENT_TASKS = 120;
const KEEP_FULL_TASKS = 25; // 再往前的只留摘要，免得状态文件越来越大
export const MAX_TIMELINE_ITEMS = 60;
export const MAX_STORED_FINAL_TEXT = 64_000;
export const VALID_ENGINES = Object.freeze(['agy', 'dsh']);

export const VALID_DSH_EFFORTS = Object.freeze(['', 'off', 'low', 'medium', 'high', 'xhigh', 'max']);
export const MIN_TIMEOUT_MS = 1_000;
export const DEFAULT_TIMEOUT_MS = 3_600_000; // 60 min default execution ceiling
export const MAX_TIMEOUT_MS = 14_400_000;    // 4 hours hard cap

export function clampTimeoutMs(value, fallback = DEFAULT_TIMEOUT_MS) {
  const fbNum = Number(fallback);
  const clampedFb = (Number.isFinite(fbNum) && fbNum > 0)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(fbNum)))
    : DEFAULT_TIMEOUT_MS;
  const raw = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(raw) || raw <= 0) {
    return clampedFb;
  }
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(raw)));
}

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function readPluginVersion(pluginRoot = PLUGIN_ROOT) {
  try {
    const pkg = JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '1.0.0';
}

// Conservative reference pricing (USD per 1M tokens) for rough cost visibility
const REF_PRICING_PER_M = Object.freeze({
  dsh: { input: 0.28, cacheRead: 0.028, output: 0.42 },
  agy: { input: 1.25, cacheRead: 0.125, output: 5.0 }
});

export function resolveDataDir(override = '') {
  const fromArg = typeof override === 'string' ? override.trim() : '';
  const fromEnv = String(
    process.env.THREE_COBBLERS_DATA_DIR ||
    ''
  ).trim();
  const dir = fromArg || fromEnv || join(homedir(), '.three-cobblers');
  // 所有老板（Claude Code / Antigravity / Cursor …）共用这一个目录，才能进同一个控制台
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {}
  return dir;
}

export function getStatePaths(dataDir = resolveDataDir()) {
  return {
    dataDir,
    stateFile: join(dataDir, 'state.json'),
    settingsFile: join(dataDir, 'settings.json'),
    statsFile: join(dataDir, 'stats.json'),
    ticketsFile: join(dataDir, 'tickets.json'),
    projectsFile: join(dataDir, 'projects.json')
  };
}

function cleanupStaleTmpFiles(dir) {
  try {
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.tmp')) continue;
      const p = join(dir, name);
      try {
        const st = statSync(p);
        if (now - st.mtimeMs > 30_000) unlinkSync(p);
      } catch {}
    }
  } catch {}
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));
function sleepSyncMs(ms) {
  if (ms <= 0) return;
  try { Atomics.wait(SLEEP_ARRAY, 0, 0, ms); } catch {}
}

const HELD_STORE_LOCKS = new Set();

function normalizeLockKey(dir) {
  const abs = resolve(dir);
  let real = abs;
  try {
    const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    real = fn(abs);
  } catch {}
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

/**
 * Determine whether an existing .store.lock payload is stale.
 * Only reclaim immediately when holderPid is dead or corrupt/missing; NEVER steal
 * a lock held by a verified live PID purely due to elapsed timestamp.
 */
export function isStoreLockInfoStale(info, checkNow = Date.now()) {
  const holderPid = Number(info?.pid) || 0;
  const holderTs = Number(info?.ts) || 0;
  if (holderPid > 0) {
    return !isProcessAlive(holderPid);
  }
  return holderTs <= 0 || checkNow - holderTs > 15_000;
}

export function withStoreLock(dataDir, fn) {
  if (typeof dataDir === 'function') {
    fn = dataDir;
    dataDir = resolveDataDir();
  }
  const resolvedDir = resolveDataDir(dataDir);
  const lockKey = normalizeLockKey(resolvedDir);
  if (HELD_STORE_LOCKS.has(lockKey)) {
    return fn();
  }

  const lockPath = join(resolvedDir, '.store.lock');
  const deadline = Date.now() + 6_000;
  let attempt = 0;

  while (true) {
    try {
      mkdirSync(resolvedDir, { recursive: true });
      const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY);
      try {
        writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      } finally {
        try { closeSync(fd); } catch {}
      }
      break;
    } catch (err) {
      const checkNow = Date.now();
      if (err?.code === 'EEXIST') {
        let stale = false;
        try {
          const raw = readFileSync(lockPath, 'utf8').trim();
          if (raw) {
            const info = JSON.parse(raw);
            if (isStoreLockInfoStale(info, checkNow)) {
              stale = true;
            }
          } else {
            const st = statSync(lockPath);
            if (checkNow - st.mtimeMs > 2_000) stale = true;
          }
        } catch {
          try {
            if (existsSync(lockPath)) {
              const st = statSync(lockPath);
              if (checkNow - st.mtimeMs > 2_000) stale = true;
            }
          } catch {}
        }
        if (stale) {
          try { unlinkSync(lockPath); } catch {}
          continue;
        }
        if (checkNow >= deadline) {
          const timeoutErr = new Error(`Timed out acquiring store lock after 6000ms: ${lockPath}`);
          timeoutErr.code = 'ELOCKTIMEOUT';
          throw timeoutErr;
        }
      } else if (
        (err?.code === 'EPERM' || err?.code === 'EACCES' || err?.code === 'EBUSY' || err?.code === 'ENOENT') &&
        checkNow < deadline
      ) {
        // Transient Windows NTFS DELETE_PENDING or directory race; backoff and retry
      } else {
        throw err;
      }

      const waitMs = Math.min(20, 2 + Math.floor(attempt * 1.5) + Math.floor(Math.random() * 4));
      attempt += 1;
      sleepSyncMs(waitMs);
    }
  }

  const releaseLock = () => {
    HELD_STORE_LOCKS.delete(lockKey);
    try {
      if (existsSync(lockPath)) {
        const raw = readFileSync(lockPath, 'utf8').trim();
        if (!raw || Number(JSON.parse(raw)?.pid) === process.pid) {
          unlinkSync(lockPath);
        }
      }
    } catch {}
  };

  HELD_STORE_LOCKS.add(lockKey);
  let asyncPending = false;
  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      asyncPending = true;
      return result.finally(releaseLock);
    }
    return result;
  } finally {
    if (!asyncPending) releaseLock();
  }
}

function readJsonSafe(filePath, { useBackup = false } = {}) {
  const delays = [0, 8, 18, 35];
  for (let i = 0; i < delays.length; i++) {
    if (delays[i] > 0) sleepSyncMs(delays[i]);
    if (!existsSync(filePath)) break;
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (raw.trim()) return JSON.parse(raw);
    } catch {
      // Retry on transient Windows EBUSY/EPERM lock or mid-write partial read
    }
  }
  if (useBackup) {
    const bakPath = `${filePath}.bak`;
    if (existsSync(bakPath)) {
      try {
        const bakRaw = readFileSync(bakPath, 'utf8');
        if (bakRaw.trim()) return JSON.parse(bakRaw);
      } catch {}
    }
  }
  return null;
}

function atomicWriteJson(filePath, data, { keepBackup = false } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const text = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(3).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, text, 'utf8');
    let renamed = false;
    let lastRenameErr = null;
    for (const waitMs of [0, 5, 12, 25, 45]) {
      if (waitMs > 0) sleepSyncMs(waitMs);
      try {
        renameSync(tmpPath, filePath);
        renamed = true;
        break;
      } catch (err) {
        lastRenameErr = err;
      }
    }
    if (!renamed) {
      throw lastRenameErr || new Error(`Failed to atomically rename ${tmpPath} -> ${filePath}`);
    }
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
  if (keepBackup) {
    try { copyFileSync(filePath, `${filePath}.bak`); } catch {}
  }
}

const PERMISSIONS = ['read-only', 'workspace-write', 'full-access'];
const DEFAULT_SETTINGS = Object.freeze({
  defaultWorker: '', // 新项目预选谁；项目自己指定的优先
  defaultPermission: 'workspace-write',
  defaultTimeoutMs: DEFAULT_TIMEOUT_MS,
  autoSyncDshHeadless: true,
  checkpoints: true,
  blockWorkerCommit: true,
  agySkipPermissions: false,
  dshReasoningEffort: ''
});
const isWorkerId = v => v === '' || /^(agy|dsh)(:.+)?$/.test(v);

/** 只认识上面这些设置，类型不对的一律不收 */
function mergeSettings(base, patch) {
  const next = { ...base };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return next;
  if (typeof patch.defaultWorker === 'string' && isWorkerId(patch.defaultWorker.trim())) next.defaultWorker = patch.defaultWorker.trim().slice(0, 200);
  if (PERMISSIONS.includes(patch.defaultPermission)) next.defaultPermission = patch.defaultPermission;
  if (patch.defaultTimeoutMs !== undefined) next.defaultTimeoutMs = clampTimeoutMs(patch.defaultTimeoutMs, next.defaultTimeoutMs);
  if (VALID_DSH_EFFORTS.includes(patch.dshReasoningEffort)) next.dshReasoningEffort = patch.dshReasoningEffort;
  for (const flag of ['autoSyncDshHeadless', 'checkpoints', 'blockWorkerCommit', 'agySkipPermissions']) {
    if (typeof patch[flag] === 'boolean') next[flag] = patch[flag];
  }
  return next;
}

export function readSettings(dataDir = resolveDataDir()) {
  return mergeSettings(DEFAULT_SETTINGS, readJsonSafe(getStatePaths(dataDir).settingsFile, { useBackup: false }));
}

export function writeSettings(patch, dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const next = mergeSettings(readSettings(resolvedDir), patch);
    atomicWriteJson(getStatePaths(resolvedDir).settingsFile, next);
    return next;
  });
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/* ================= Persistent Token & Cost Ledger ================= */

function localDateKey(ts = Date.now()) {
  const d = new Date(Number(ts) || Date.now());
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function emptyBucket() {
  return {
    tasks: 0,
    completed: 0,
    failed: 0,
    stopped: 0,
    steps: 0,
    durationMs: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    cacheHitPercent: 0,
    estimatedCostUsd: 0,
    withoutCacheCostUsd: 0,
    cacheSavingsPercent: 0
  };
}

export function estimateUsageCostUsd({ engine = 'dsh', model = '', usage = {} } = {}) {
  const explicitCost = Number(usage?.costUsd ?? usage?.totalCostUsd ?? 0);
  const input = Math.max(0, Number(usage?.inputTokens || 0));
  const cacheRead = Math.max(0, Number(usage?.cacheReadTokens || 0));
  const output = Math.max(0, Number(usage?.outputTokens || 0));

  const rates = /deepseek/i.test(model) ? REF_PRICING_PER_M.dsh : REF_PRICING_PER_M[engine] || REF_PRICING_PER_M.dsh;

  const computed = (input * rates.input + cacheRead * rates.cacheRead + output * rates.output) / 1_000_000;
  const withoutCache = ((input + cacheRead) * rates.input + output * rates.output) / 1_000_000;
  return {
    estimatedCostUsd: explicitCost > 0 ? explicitCost : computed,
    withoutCacheCostUsd: Math.max(withoutCache, explicitCost > 0 ? explicitCost : computed)
  };
}

function getRawBucketCost(bucket, rawKey, mainKey) {
  if (bucket && bucket[rawKey] !== undefined) {
    const rawVal = Number(bucket[rawKey]);
    if (Number.isFinite(rawVal) && rawVal >= 0) return rawVal;
  }
  const mainVal = Number(bucket?.[mainKey]);
  return Number.isFinite(mainVal) && mainVal >= 0 ? mainVal : 0;
}

function normalizeRawBucket(bucket) {
  const b = { ...emptyBucket(), ...(bucket || {}) };
  const rawEst = getRawBucketCost(bucket, 'rawEstimatedCostUsd', 'estimatedCostUsd');
  const rawNoCache = getRawBucketCost(bucket, 'rawWithoutCacheCostUsd', 'withoutCacheCostUsd');
  const denom = (b.inputTokens || 0) + (b.cacheReadTokens || 0);
  b.cacheHitPercent = denom > 0 ? Number(((b.cacheReadTokens / denom) * 100).toFixed(1)) : 0;
  b.estimatedCostUsd = rawEst;
  b.withoutCacheCostUsd = rawNoCache;
  b.rawEstimatedCostUsd = rawEst;
  b.rawWithoutCacheCostUsd = rawNoCache;
  b.cacheSavingsPercent = rawNoCache > 0
    ? Number((((rawNoCache - rawEst) / rawNoCache) * 100).toFixed(1))
    : 0;
  return b;
}

function finalizeBucket(bucket) {
  const b = normalizeRawBucket(bucket);
  const rawEst = b.rawEstimatedCostUsd;
  const rawNoCache = b.rawWithoutCacheCostUsd;
  b.estimatedCostUsd = Number((rawEst || 0).toFixed(6));
  b.withoutCacheCostUsd = Number((rawNoCache || 0).toFixed(6));
  b.cacheSavingsPercent = rawNoCache > 0
    ? Number((((rawNoCache - rawEst) / rawNoCache) * 100).toFixed(1))
    : 0;
  return b;
}

function addTaskToBucket(bucket, task) {
  const u = task?.usage || {};
  const input = Math.max(0, Number(u.inputTokens || 0));
  const cacheRead = Math.max(0, Number(u.cacheReadTokens || 0));
  const output = Math.max(0, Number(u.outputTokens || 0));
  const { estimatedCostUsd, withoutCacheCostUsd } = estimateUsageCostUsd({
    engine: task?.engine,
    model: task?.model,
    usage: u
  });

  const nextEst = getRawBucketCost(bucket, 'rawEstimatedCostUsd', 'estimatedCostUsd') + estimatedCostUsd;
  const nextNoCache = getRawBucketCost(bucket, 'rawWithoutCacheCostUsd', 'withoutCacheCostUsd') + withoutCacheCostUsd;

  bucket.tasks = (bucket.tasks || 0) + 1;
  if (task?.status === 'completed') bucket.completed = (bucket.completed || 0) + 1;
  else if (task?.status === 'stopped') bucket.stopped = (bucket.stopped || 0) + 1;
  else if (task?.status === 'failed') bucket.failed = (bucket.failed || 0) + 1;
  bucket.steps = (bucket.steps || 0) + Math.max(0, Number(task?.step || 0));
  bucket.durationMs = (bucket.durationMs || 0) + Math.max(0, Number(task?.durationMs || 0));
  bucket.inputTokens = (bucket.inputTokens || 0) + input;
  bucket.cacheReadTokens = (bucket.cacheReadTokens || 0) + cacheRead;
  bucket.outputTokens = (bucket.outputTokens || 0) + output;
  bucket.estimatedCostUsd = nextEst;
  bucket.withoutCacheCostUsd = nextNoCache;
  bucket.rawEstimatedCostUsd = nextEst;
  bucket.rawWithoutCacheCostUsd = nextNoCache;
  return normalizeRawBucket(bucket);
}

function readRawStats(dataDir = resolveDataDir()) {
  const { statsFile } = getStatePaths(dataDir);
  const empty = {
    version: 1,
    updatedAt: Date.now(),
    recordedTaskIds: [],
    allTime: normalizeRawBucket(emptyBucket()),
    daily: {},
    byEngine: {}
  };
  const parsed = readJsonSafe(statsFile, { useBackup: true });
  if (!parsed || typeof parsed !== 'object') return empty;
  const daily = {};
  if (parsed.daily && typeof parsed.daily === 'object') {
    for (const [k, v] of Object.entries(parsed.daily)) {
      daily[k] = normalizeRawBucket(v);
    }
  }
  const byEngine = {};
  if (parsed.byEngine && typeof parsed.byEngine === 'object') {
    for (const [k, v] of Object.entries(parsed.byEngine)) {
      byEngine[k] = normalizeRawBucket(v);
    }
  }
  return {
    version: 1,
    updatedAt: Number(parsed.updatedAt) || Date.now(),
    recordedTaskIds: Array.isArray(parsed.recordedTaskIds) ? parsed.recordedTaskIds : [],
    allTime: normalizeRawBucket(parsed.allTime),
    daily,
    byEngine
  };
}

function saveRawStats(stats, dataDir = resolveDataDir()) {
  const { statsFile } = getStatePaths(dataDir);
  // Keep at most 90 recent days and 500 recorded IDs for deduplication
  const dailyKeys = Object.keys(stats.daily || {}).sort().slice(-90);
  const prunedDaily = {};
  for (const k of dailyKeys) prunedDaily[k] = normalizeRawBucket(stats.daily[k]);
  const next = {
    version: 1,
    updatedAt: Date.now(),
    recordedTaskIds: (stats.recordedTaskIds || []).slice(-500),
    allTime: normalizeRawBucket(stats.allTime),
    daily: prunedDaily,
    byEngine: Object.fromEntries(
      Object.entries(stats.byEngine || {}).map(([k, v]) => [k, normalizeRawBucket(v)])
    )
  };
  atomicWriteJson(statsFile, next, { keepBackup: true });
  return next;
}

export function recordTaskStats(task, dataDir = resolveDataDir()) {
  if (!task || !task.id || task.status === 'running') return null;
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const stats = readRawStats(resolvedDir);
    if (stats.recordedTaskIds.includes(task.id)) return stats;

    const dayKey = localDateKey(task.startedAt || task.finishedAt || Date.now());
    const engKey = VALID_ENGINES.includes(task.engine) ? task.engine : 'dsh';

    stats.recordedTaskIds.push(task.id);
    stats.allTime = addTaskToBucket(stats.allTime, task);
    stats.daily[dayKey] = addTaskToBucket(stats.daily[dayKey] || emptyBucket(), task);
    stats.byEngine[engKey] = addTaskToBucket(stats.byEngine[engKey] || emptyBucket(), task);
    return saveRawStats(stats, resolvedDir);
  });
}

export function getUsageStats(dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  let stats = readRawStats(resolvedDir);
  let state = readState(resolvedDir);

  // Backfill any finished tasks in state.json that predate stats.json
  const needsBackfill = state.tasks.some(
    task => task && task.id && task.status !== 'running' && !stats.recordedTaskIds.includes(task.id)
  );
  if (needsBackfill) {
    withStoreLock(resolvedDir, () => {
      stats = readRawStats(resolvedDir);
      state = readState(resolvedDir);
      let backfilled = false;
      for (const task of state.tasks) {
        if (!task || !task.id || task.status === 'running') continue;
        if (stats.recordedTaskIds.includes(task.id)) continue;
        const dayKey = localDateKey(task.startedAt || task.finishedAt || Date.now());
        const engKey = VALID_ENGINES.includes(task.engine) ? task.engine : 'dsh';
        stats.recordedTaskIds.push(task.id);
        stats.allTime = addTaskToBucket(stats.allTime, task);
        stats.daily[dayKey] = addTaskToBucket(stats.daily[dayKey] || emptyBucket(), task);
        stats.byEngine[engKey] = addTaskToBucket(stats.byEngine[engKey] || emptyBucket(), task);
        backfilled = true;
      }
      if (backfilled) {
        stats = saveRawStats(stats, resolvedDir);
      }
    });
  }

  // Merge in-flight running tasks into live view without mutating persisted ledger
  const todayKey = localDateKey();
  const liveAll = { ...stats.allTime };
  const liveToday = { ...(stats.daily[todayKey] || emptyBucket()) };
  const liveByEngine = {};
  for (const [k, v] of Object.entries(stats.byEngine || {})) {
    liveByEngine[k] = { ...v };
  }

  for (const task of state.tasks) {
    if (!task || task.status !== 'running') continue;
    const engKey = VALID_ENGINES.includes(task.engine) ? task.engine : 'dsh';
    addTaskToBucket(liveAll, task);
    if (localDateKey(task.startedAt || Date.now()) === todayKey) {
      addTaskToBucket(liveToday, task);
    }
    liveByEngine[engKey] = addTaskToBucket(liveByEngine[engKey] || emptyBucket(), task);
  }

  return {
    todayKey,
    today: finalizeBucket(liveToday),
    allTime: finalizeBucket(liveAll),
    byEngine: Object.fromEntries(
      Object.entries(liveByEngine).map(([k, v]) => [k, finalizeBucket(v)])
    )
  };
}

export function resetUsageStats(dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = readState(resolvedDir);
    const existingFinishedIds = state.tasks.filter(t => t && t.status !== 'running' && t.id).map(t => t.id);
    const fresh = {
      version: 1,
      updatedAt: Date.now(),
      recordedTaskIds: existingFinishedIds.slice(-500),
      allTime: emptyBucket(),
      daily: {},
      byEngine: {}
    };
    saveRawStats(fresh, resolvedDir);
    return getUsageStats(resolvedDir);
  });
}

/* ================= Short-Lived Single-Use Dashboard Tickets ================= */

export function issueDashboardTicket(dataDir = resolveDataDir(), { ttlMs = 90_000 } = {}) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const { ticketsFile } = getStatePaths(resolvedDir);
    const now = Date.now();
    const parsed = readJsonSafe(ticketsFile, { useBackup: false });
    const rawTickets = (parsed && typeof parsed.tickets === 'object' && !Array.isArray(parsed.tickets))
      ? parsed.tickets
      : {};
    const tickets = {};
    for (const [k, v] of Object.entries(rawTickets)) {
      if (v && typeof v === 'object' && Number(v.expiresAt) > now) {
        tickets[k] = { expiresAt: Number(v.expiresAt) };
      }
    }
    const ticket = randomBytes(24).toString('hex');
    const expiresAt = now + Math.max(5_000, Number(ttlMs) || 90_000);
    tickets[ticket] = { expiresAt };
    atomicWriteJson(ticketsFile, { tickets });
    return { ticket, expiresAt };
  });
}

export function consumeDashboardTicket(ticket, dataDir = resolveDataDir()) {
  const key = String(ticket || '').trim();
  if (!/^[a-f0-9]{32,96}$/i.test(key)) return false;
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const { ticketsFile } = getStatePaths(resolvedDir);
    if (!existsSync(ticketsFile)) return false;
    const now = Date.now();
    const parsed = readJsonSafe(ticketsFile, { useBackup: false });
    const rawTickets = (parsed && typeof parsed.tickets === 'object' && !Array.isArray(parsed.tickets))
      ? parsed.tickets
      : {};
    const tickets = {};
    let pruned = false;
    for (const [k, v] of Object.entries(rawTickets)) {
      if (v && typeof v === 'object' && Number(v.expiresAt) > now) {
        tickets[k] = { expiresAt: Number(v.expiresAt) };
      } else {
        pruned = true;
      }
    }
    const entry = Object.hasOwn(tickets, key) ? tickets[key] : null;
    if (!entry || entry.expiresAt <= now) {
      if (pruned) {
        atomicWriteJson(ticketsFile, { tickets });
      }
      return false;
    }
    delete tickets[key];
    atomicWriteJson(ticketsFile, { tickets });
    return true;
  });
}

/* ================= Task State Persistence ================= */

export function readState(dataDir = resolveDataDir()) {
  const { stateFile } = getStatePaths(dataDir);
  const empty = { version: 1, updatedAt: Date.now(), tasks: [] };
  const raw = readJsonSafe(stateFile, { useBackup: true });
  if (!raw || !Array.isArray(raw.tasks)) return empty;
  return {
    version: 1,
    updatedAt: Number(raw.updatedAt) || Date.now(),
    tasks: raw.tasks
  };
}

export function writeState(state, dataDir = resolveDataDir()) {
  const { stateFile } = getStatePaths(dataDir);
  const all = Array.isArray(state?.tasks) ? state.tasks : [];
  const running = all.filter(t => t && t.status === 'running');
  const finished = all.filter(t => t && t.status !== 'running').slice(0, MAX_RECENT_TASKS)
    .map((t, i) => (i < KEEP_FULL_TASKS || (t.finalText || '').length + (t.timeline || []).length * 60 < 2400 ? t : {
      ...t, finalText: String(t.finalText || '').slice(0, 1500), timeline: (t.timeline || []).slice(-8), stderrTail: ''
    }));
  const tasks = [...running, ...finished];
  const next = {
    version: 1,
    updatedAt: Date.now(),
    tasks
  };
  atomicWriteJson(stateFile, next, { keepBackup: true });
  if (Math.random() < 0.05) cleanupStaleTmpFiles(dataDir);
  return next;
}

export function upsertTask(taskRecord, dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = readState(resolvedDir);
    const idx = state.tasks.findIndex(t => t && t.id === taskRecord.id);
    const existing = idx >= 0 ? state.tasks[idx] : null;

    const rawFinal = typeof taskRecord.finalText === 'string' ? taskRecord.finalText : '';
    const cappedFinal = rawFinal.length > MAX_STORED_FINAL_TEXT
      ? `${rawFinal.slice(0, MAX_STORED_FINAL_TEXT)}\n\n...[输出过长，状态缓存已截断，共 ${rawFinal.length} 字符]`
      : rawFinal;

    const copy = {
      ...taskRecord,
      finalText: cappedFinal,
      timeline: Array.isArray(taskRecord.timeline)
        ? taskRecord.timeline.slice(-MAX_TIMELINE_ITEMS)
        : [],
      updatedAt: Date.now()
    };

    // Never allow a delayed in-flight snapshot to resurrect a task already in a terminal state ('stopped'/'completed'/'failed')
    if (
      existing &&
      existing.status !== 'running' &&
      copy.status === 'running' &&
      (copy.startedAt || 0) <= (existing.startedAt || 0)
    ) {
      copy.status = existing.status;
      copy.phase = existing.phase || existing.status;
      copy.finishedAt = existing.finishedAt || copy.updatedAt;
      copy.durationMs = Math.max(0, copy.finishedAt - (copy.startedAt || copy.finishedAt));
      if (existing.error) copy.error = existing.error;
      if (existing.finalText && !copy.finalText) copy.finalText = existing.finalText;
    }

    // Preserve cross-process stop request against periodic running persist() snapshots
    if (
      existing &&
      existing.status === 'running' &&
      existing.stopRequestedAt &&
      copy.status === 'running' &&
      !copy.stopRequestedAt
    ) {
      copy.stopRequestedAt = existing.stopRequestedAt;
      if (copy.phase !== 'stopping') {
        copy.phase = 'stopping';
      }
    }

    if (idx >= 0) {
      state.tasks[idx] = copy;
    } else {
      state.tasks.unshift(copy);
    }
    state.tasks.sort((a, b) => {
      const aRun = a.status === 'running' ? 1 : 0;
      const bRun = b.status === 'running' ? 1 : 0;
      if (aRun !== bRun) return bRun - aRun;
      return (b.startedAt || 0) - (a.startedAt || 0);
    });
    writeState(state, resolvedDir);

    if (copy.status !== 'running') {
      try { recordTaskStats(copy, resolvedDir); } catch {}
    }

    return copy;
  });
}

/** 只改任务记录里的几个字段，不影响状态流转 */
export function patchTask(id, patch, dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = readState(resolvedDir);
    const task = state.tasks.find(t => t && t.id === id);
    if (!task) return null;
    Object.assign(task, typeof patch === 'function' ? patch(task) : patch, { updatedAt: Date.now() });
    writeState(state, resolvedDir);
    return { ...task };
  });
}

const foldPath = p => {
  let real = resolve(String(p || ''));
  try { real = (realpathSync.native || realpathSync)(real); } catch {}
  return process.platform === 'win32' ? real.toLowerCase() : real;
};

/** 两个目录相同，或一个在另一个里面 */
export function pathsOverlap(a, b) {
  const [x, y] = [foldPath(a), foldPath(b)];
  const inside = (p, q) => p === q || p.startsWith(q.endsWith(sep) ? q : q + sep);
  return inside(x, y) || inside(y, x);
}

/**
 * 项目锁：同一个项目同一时间只让一个 AI 改文件，其他的排队。
 * 返回挡在前面的任务；没有就把自己登记为正在干活并返回 null。
 */
export function claimWorkspace(record, dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = reconcileStaleTasks(resolvedDir);
    const mine = record.queuedAt || record.startedAt;
    const ahead = state.tasks.find(t => t && t.id !== record.id && t.status === 'running'
      && t.permission !== 'read-only' && pathsOverlap(t.cwd, record.cwd)
      && (t.phase !== 'queued' || (t.queuedAt || t.startedAt) < mine
        || ((t.queuedAt || t.startedAt) === mine && t.id < record.id)));
    if (ahead) return { id: ahead.id, engine: ahead.engine, role: ahead.role };
    record.phase = 'starting';
    upsertTask(record, resolvedDir);
    return null;
  });
}

/* ================= 项目计划、验收结论、等人拍板的事 ================= */

const cut = (v, n) => String(v ?? '').trim().slice(0, n);

export function readProjects(dataDir = resolveDataDir()) {
  const raw = readJsonSafe(getStatePaths(resolveDataDir(dataDir)).projectsFile, { useBackup: true });
  return {
    projects: raw?.projects && typeof raw.projects === 'object' ? raw.projects : {},
    asks: Array.isArray(raw?.asks) ? raw.asks : []
  };
}

function editProjects(dataDir, fn) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const data = readProjects(resolvedDir);
    const out = fn(data);
    // 答完的问题留最近 40 条就够了
    const open = data.asks.filter(a => !a.answeredAt);
    data.asks = [...open, ...data.asks.filter(a => a.answeredAt).slice(-40)];
    atomicWriteJson(getStatePaths(resolvedDir).projectsFile, data, { keepBackup: true });
    return out;
  });
}

export function savePlan({ cwd, name, goal, kind, batches, current, boss, worker, artist } = {}, dataDir) {
  return editProjects(dataDir, data => {
    const key = foldPath(cwd);
    const p = data.projects[key] || { cwd: resolve(cwd), createdAt: Date.now() };
    if (name !== undefined) p.name = cut(name, 40);
    if (goal !== undefined) p.goal = cut(goal, 400);
    if (boss) p.boss = boss;
    if (worker) p.worker = cut(worker, 200);
    if (artist !== undefined) p.artist = cut(artist, 200);
    if (kind !== undefined) p.kind = cut(kind, 20);
    if (Array.isArray(batches)) p.batches = batches.slice(0, 40).map(b => cut(b, 60)).filter(Boolean);
    if (Number.isInteger(current)) p.current = Math.max(0, Math.min(current, p.batches?.length || 99));
    p.updatedAt = Date.now();
    data.projects[key] = p;
    return p;
  });
}

/** 这个文件夹属于哪个登记过的项目；在子文件夹里干活也算 */
export function projectFor(cwd, dataDir) {
  const target = resolve(cwd);
  return Object.values(readProjects(dataDir).projects)
    .filter(p => p?.cwd && pathsOverlap(p.cwd, target) && resolve(p.cwd).length <= target.length)
    .sort((a, b) => b.cwd.length - a.cwd.length)[0] || null;
}

export function hideProject(cwd, dataDir) {
  return editProjects(dataDir, data => {
    const key = foldPath(cwd);
    const p = data.projects[key] || { cwd: resolve(cwd), createdAt: Date.now() };
    p.hiddenAt = Date.now();
    data.projects[key] = p;
    return p;
  });
}

export function addAsk({ cwd, question, detail, options, from } = {}, dataDir) {
  return editProjects(dataDir, data => {
    const ask = {
      id: `ask_${randomBytes(6).toString('hex')}`, cwd: resolve(cwd), from: cut(from, 40) || '老板',
      question: cut(question, 200), detail: cut(detail, 800),
      options: (Array.isArray(options) ? options : []).slice(0, 5).map(o => cut(o, 60)).filter(Boolean),
      createdAt: Date.now()
    };
    data.asks.push(ask);
    return ask;
  });
}

export function answerAsk(id, answer, dataDir) {
  return editProjects(dataDir, data => {
    const ask = data.asks.find(a => a.id === id);
    if (!ask) return null;
    if (!ask.answeredAt) { ask.answer = cut(answer, 2000); ask.answeredAt = Date.now(); }
    return ask;
  });
}

export const projectKey = foldPath;

export function requestCrossProcessStop(idOrSession, dataDir = resolveDataDir()) {
  const key = String(idOrSession || '').trim();
  if (!key) {
    return { found: false, alreadyFinished: false, task: null };
  }
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = readState(resolvedDir);
    const task = state.tasks.find(t => t && t.id === key)
      || state.tasks.find(t => t && t.sessionId === key && t.status === 'running')
      || state.tasks.find(t => t && t.sessionId === key)
      || null;
    if (!task) {
      return { found: false, alreadyFinished: false, task: null };
    }
    if (task.status !== 'running') {
      return { found: true, alreadyFinished: true, task: { ...task } };
    }
    const now = Date.now();
    task.stopRequestedAt = task.stopRequestedAt || now;
    task.phase = 'stopping';
    task.updatedAt = now;
    writeState(state, resolvedDir);
    return { found: true, alreadyFinished: false, task: { ...task } };
  });
}

export function getTask(idOrSession, dataDir = resolveDataDir()) {
  const key = String(idOrSession || '').trim();
  if (!key) return null;
  const state = readState(dataDir);
  const byId = state.tasks.find(t => t && t.id === key);
  if (byId) return byId;
  return state.tasks.find(t => t && t.sessionId === key) || null;
}

export function clearFinishedTasks(dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = readState(resolvedDir);
    // Ensure finished tasks are flushed into stats.json before clearing from task list
    for (const task of state.tasks) {
      if (task && task.status !== 'running') {
        try { recordTaskStats(task, resolvedDir); } catch {}
      }
    }
    const running = state.tasks.filter(t => t && t.status === 'running');
    writeState({ ...state, tasks: running }, resolvedDir);
    return running.length;
  });
}

export function reconcileStaleTasks(dataDir = resolveDataDir()) {
  const resolvedDir = resolveDataDir(dataDir);
  return withStoreLock(resolvedDir, () => {
    const state = readState(resolvedDir);
    let changed = false;
    const now = Date.now();
    const markFailed = (task, reason) => {
      task.status = 'failed';
      task.phase = 'failed';
      task.finishedAt = task.finishedAt || now;
      task.durationMs = Math.max(0, task.finishedAt - (task.startedAt || task.finishedAt));
      task.updatedAt = now;
      task.error = task.error || reason;
      try { recordTaskStats(task, resolvedDir); } catch {}
      changed = true;
    };

    for (const task of state.tasks) {
      if (!task || task.status !== 'running') continue;
      const ageMs = now - (task.updatedAt || task.startedAt || now);
      const totalRunMs = now - (task.startedAt || now);
      // 上限跟着任务自己的时限走（最长可设 4 小时），多留 10 分钟收尾
      if (totalRunMs > Math.max(3_900_000, (Number(task.timeoutMs) || 0) + (Number(task.verifyTimeoutMs) || 0) + 600_000) && task.phase !== 'queued') {
        markFailed(task, 'Worker exceeded maximum lifetime.');
        continue;
      }

      const rawOwnerPid = Number(task.ownerPid);
      const ownerAlive = Number.isInteger(rawOwnerPid) && rawOwnerPid > 0
        ? isProcessAlive(rawOwnerPid)
        : null;
      if (ownerAlive === true) {
        continue;
      }

      if (task.phase === 'retrying' && ownerAlive === false) {
        markFailed(task, 'Owning runner exited during stream-drop retry.');
        continue;
      }

      const childAlive = task.pid ? isProcessAlive(task.pid) : (ageMs < 15_000);
      if (!childAlive && ageMs > 4_000) {
        markFailed(task, 'Worker process exited unexpectedly.');
      }
    }
    if (changed) writeState(state, resolvedDir);
    return state;
  });
}
