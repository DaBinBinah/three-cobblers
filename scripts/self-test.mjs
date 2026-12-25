#!/usr/bin/env node
/**
 * Zero-dependency self-test & regression suite for three-cobblers.
 * Run: node scripts/self-test.mjs
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  applyEngineJsonEvent,
  buildEngineLaunch,
  buildSpawnSpec,
  captureWorkspaceSnapshot,
  detectAllEngines,
  diffWorkspaceSnapshots,
  findBinaryOnPath,
  findDshDesktopInstallation,
  findNodeExecutable,
  inspectDshConfig,
  inspectDirectSubRepos,
  inspectWorkspaceDiff,
  parseDshModelOverride,
  parseDshModelsCatalog,
  readDshAvailableModels,
  readVersionFromPackageJson,
  resolveDshReasoningEffort,
  resolveWindowsCmdShim,
  syncDshHeadlessConfig
} from '../lib/adapters.mjs';
import {
  clearFinishedTasks,
  getStatePaths,
  getTask,
  getUsageStats,
  isStoreLockInfoStale,
  issueDashboardTicket,
  readPluginVersion,
  readSettings,
  readState,
  reconcileStaleTasks,
  recordTaskStats,
  resetUsageStats,
  upsertTask,
  VALID_DSH_EFFORTS,
  withStoreLock,
  writeSettings
} from '../lib/store.mjs';
import { clampMcpWaitMs, createCliBridgeRunner, DEFAULT_TIMEOUT_MS, DEFAULT_WAIT_MS, detectAskMainSignal, IDE_MCP_MAX_WAIT_MS, isRecoverableStreamDrop, MAX_TIMEOUT_MS, MAX_WAIT_MS, normalizeWorkerEnv } from '../lib/runner.mjs';
import { createBridgeMcpServer, createStdioFrameParser, isMonitorHealthCurrent, probeMonitorHealth, TOOLS } from './cli-bridge-mcp.mjs';
import { startMonitorServer } from '../sidecars/monitor/main.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function rawHttpRequest({ port, method = 'GET', path = '/', headers = {}, body = '' }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', rejectReq);
    if (body) req.write(body);
    req.end();
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), 'three-cobblers-selftest-'));
const dataDir = join(tempRoot, 'data');
const routeDataDir = join(tempRoot, 'route-data');

// 用假的 agy 走完整流程，不联网、不花钱
const mockBin = join(tempRoot, 'mock-bin');
mkdirSync(mockBin);
const fakeAgy = join(PLUGIN_ROOT, 'test', 'fixtures', 'fake-agy.mjs');
if (process.platform === 'win32') {
  writeFileSync(join(mockBin, 'agy.cmd'), `@echo off\r\n"${process.execPath}" "${fakeAgy}" %*\r\n`);
} else {
  writeFileSync(join(mockBin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${fakeAgy}" "$@"\n`);
  chmodSync(join(mockBin, 'agy'), 0o755);
}
process.env.PATH = `${mockBin}${delimiter}${process.env.PATH || ''}`;
if (process.platform === 'win32') process.env.Path = process.env.PATH;

try {
  // 1. Persistent Token & Cost Ledger + Anti-regression
  upsertTask({
    id: 'dsh_old',
    engine: 'dsh',
    model: 'deepseek-v4.1-flash',
    sessionId: 'sess-shared',
    status: 'completed',
    step: 10,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 10_000,
    durationMs: 10_000,
    usage: { inputTokens: 10_000, cacheReadTokens: 190_000, outputTokens: 5_000, contextTokens: 25_000 },
    finalText: 'old'
  }, dataDir);

  // Clearing finished tasks MUST preserve stats.json ledger!
  clearFinishedTasks(dataDir);
  const statsAfterClear = getUsageStats(dataDir);
  assert.equal(statsAfterClear.allTime.tasks, 1);
  assert.equal(statsAfterClear.allTime.steps, 10);
  assert.equal(statsAfterClear.allTime.cacheReadTokens, 190_000);
  assert.equal(statsAfterClear.allTime.cacheHitPercent, 95);
  assert.ok(statsAfterClear.allTime.estimatedCostUsd > 0 && statsAfterClear.allTime.cacheSavingsPercent > 50);

  // Re-upserting same task id must NOT double-count
  upsertTask({
    id: 'dsh_old',
    engine: 'dsh',
    status: 'completed',
    step: 10,
    startedAt: Date.now() - 20_000,
    finishedAt: Date.now() - 10_000,
    usage: { inputTokens: 10_000, cacheReadTokens: 190_000, outputTokens: 5_000 }
  }, dataDir);
  assert.equal(getUsageStats(dataDir).allTime.tasks, 1, 'Ledger must deduplicate by task id');

  // Stopped anti-regression
  upsertTask({ id: 'dsh_race', sessionId: 'sess-race', status: 'running', startedAt: Date.now() }, dataDir);
  upsertTask({ id: 'dsh_race', sessionId: 'sess-race', status: 'stopped', phase: 'stopped', finishedAt: Date.now() }, dataDir);
  const raced = upsertTask({ id: 'dsh_race', sessionId: 'sess-race', status: 'running', step: 2 }, dataDir);
  assert.equal(raced.status, 'stopped');

  // Reset stats
  const resetSt = resetUsageStats(dataDir);
  assert.equal(resetSt.allTime.tasks, 0);

  // 2. DSH large YAML sync & backup
  const fakeHome = join(tempRoot, 'home');
  mkdirSync(join(fakeHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(fakeHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  writeFileSync(join(fakeHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'),
    '- id: agent-default-model\n  config:\n    default:\n      provider: demo\n      model: deepseek-v4.1-flash\n      reasoningEffort: high\n', 'utf8');
  writeFileSync(join(fakeHome, '.dsh', 'profiles', 'headless', 'cordis.patch.yml'), '- id: custom\n  disabled: false\n', 'utf8');
  assert.equal(inspectDshConfig(fakeHome).syncSource?.model, 'deepseek-v4.1-flash');
  assert.equal(syncDshHeadlessConfig(fakeHome).ok, true);
  assert.ok(existsSync(join(fakeHome, '.dsh', 'profiles', 'headless', 'cordis.patch.yml.bak')));

  // 3. Workspace diff tool (staged + unstaged + untracked + unborn HEAD)
  const unbornDir = join(tempRoot, 'unborn-repo');
  mkdirSync(unbornDir, { recursive: true });
  spawnSync('git', ['init'], { cwd: unbornDir, windowsHide: true });
  writeFileSync(join(unbornDir, 'first.txt'), 'hello\n', 'utf8');
  spawnSync('git', ['add', 'first.txt'], { cwd: unbornDir, windowsHide: true });
  const unbornDiff = inspectWorkspaceDiff({ cwd: unbornDir });
  assert.equal(unbornDiff.ok, true);
  assert.ok(unbornDiff.stat.includes('first.txt'), 'Unborn repo staged file must appear in stat');
  assert.ok(unbornDiff.diff.includes('+hello'));

  const gitDir = join(tempRoot, 'repo');
  mkdirSync(gitDir, { recursive: true });
  spawnSync('git', ['init'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['config', 'user.name', 'Test'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'demo.txt'), 'line1\n', 'utf8');
  spawnSync('git', ['add', 'demo.txt'], { cwd: gitDir, windowsHide: true });
  spawnSync('git', ['commit', '-m', 'init'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'demo.txt'), 'line1\nline2\n', 'utf8');
  writeFileSync(join(gitDir, 'staged.txt'), 'staged-val\n', 'utf8');
  spawnSync('git', ['add', 'staged.txt'], { cwd: gitDir, windowsHide: true });
  writeFileSync(join(gitDir, 'brandnew.txt'), 'new\n', 'utf8');
  writeFileSync(join(gitDir, '中文新文件.txt'), '你好UTF8\n', 'utf8');
  const diffRes = inspectWorkspaceDiff({ cwd: gitDir });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.clean, false);
  assert.ok(diffRes.stat.includes('staged.txt') && diffRes.stat.includes('demo.txt'), 'stat must include both staged and unstaged changes');
  assert.ok(diffRes.untrackedFiles.includes('brandnew.txt') && diffRes.untrackedFiles.includes('中文新文件.txt'), 'UTF-8 paths must not be octal-escaped');
  assert.ok(diffRes.diff.includes('+line2') && diffRes.diff.includes('+staged-val'));
  assert.ok(diffRes.diff.includes('+new') && diffRes.diff.includes('+你好UTF8'), 'inspectWorkspaceDiff must include untracked new file content');

  // 4. Runner strict validation (reject unknown engine & permission typos)
  const runner = createCliBridgeRunner({ dataDir });
  const badEng = await runner.runTask({ engine: 'deepseek-typo', prompt: 'hi', cwd: gitDir });
  assert.equal(badEng.ok, false);
  assert.equal(badEng.code, 'unsupported-engine');
  const badPerm = await runner.runTask({ engine: 'dsh', permission: 'sudo-all', prompt: 'hi', cwd: gitDir });
  assert.equal(badPerm.ok, false);
  assert.equal(badPerm.code, 'invalid-permission');
  runner.shutdown();

  // 5. Monitor UI <script> syntax + iframe-safe UI + Security + API boundaries
  const mon = await startMonitorServer({ port: 0, token: '', dataDir });
  try {
    const homeRes = await rawHttpRequest({ port: mon.port, method: 'GET', path: '/' });
    assert.equal(homeRes.status, 200);
    const homeScript = homeRes.body.match(/<script>([\s\S]*?)<\/script>/)[1];
    new Function(homeScript);
    assert.ok(!/\bconfirm\s*\(/.test(homeScript) && homeScript.includes('execCommand'), '首页也要能在 IDE 的嵌入页里用');
    assert.equal((await rawHttpRequest({ port: mon.port, method: 'GET', path: '/api/console' })).status, 401);
    assert.equal((await rawHttpRequest({ port: mon.port, method: 'GET', path: '/api/image?task=x' })).status, 401);
    assert.equal(homeRes.headers['cache-control'], 'no-store');
    assert.equal((await rawHttpRequest({ port: mon.port, method: 'GET', path: '/pro', headers: { 'x-sidecar-token': mon.token } })).status, 404);

    assert.equal((await rawHttpRequest({ port: mon.port, method: 'GET', path: '/api/status' })).status, 401);
    assert.equal((await rawHttpRequest({
      port: mon.port, method: 'POST', path: `/api/clear?token=${mon.token}`, headers: { 'Content-Type': 'application/json' }, body: '{}'
    })).status, 401);
    assert.equal((await rawHttpRequest({
      port: mon.port, method: 'GET', path: '/api/status', headers: { Host: 'evil.com', 'x-sidecar-token': mon.token }
    })).status, 403);
    assert.equal((await rawHttpRequest({
      port: mon.port, method: 'POST', path: '/api/clear',
      headers: { Origin: 'https://evil.com', 'x-sidecar-token': mon.token, 'Content-Type': 'application/json' }, body: '{}'
    })).status, 403);

    const statusOk = await rawHttpRequest({
      port: mon.port, method: 'GET', path: '/api/status', headers: { 'x-sidecar-token': mon.token }
    });
    assert.equal(statusOk.status, 200);
    assert.equal(statusOk.headers['cache-control'], 'no-store');
    const parsedStatus = JSON.parse(statusOk.body);
    assert.ok(parsedStatus.stats && parsedStatus.stats.today && parsedStatus.stats.allTime);

    // POST /api/run with empty cwd & no saved lastWorkspaces must reject with 400 (never silently run in sidecars/monitor!)
    const noCwdRes = await rawHttpRequest({
      port: mon.port, method: 'POST', path: '/api/run',
      headers: { 'x-sidecar-token': mon.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ worker: 'dsh', prompt: '你好世界中文测试' })
    });
    assert.equal(noCwdRes.status, 400);
    assert.equal(JSON.parse(noCwdRes.body).code, 'invalid-cwd');

    // POST /api/stats/reset works cleanly
    const resetRes = await rawHttpRequest({
      port: mon.port, method: 'POST', path: '/api/stats/reset',
      headers: { 'x-sidecar-token': mon.token, 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(resetRes.status, 200);
    assert.equal(JSON.parse(resetRes.body).ok, true);
  } finally {
    await mon.close();
  }

  // 6. MCP server handlers (cli_workspace_diff)
  const mcp = createBridgeMcpServer({ dataDir });
  const mcpDiff = await mcp.handleToolCall('cli_workspace_diff', { cwd: gitDir });
  assert.equal(mcpDiff.isError, false);
  assert.ok(JSON.parse(mcpDiff.content[0].text).diff.includes('+line2'));

  mcp.shutdown();

  // 7. Windows .cmd wrapper direct native .exe (zero conhost flash!)
  const fakeBinDir = join(tempRoot, 'fake-npm');
  mkdirSync(join(fakeBinDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin'), { recursive: true });
  writeFileSync(join(fakeBinDir, 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'), JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.9.9' }), 'utf8');
  const fakeClaudeExe = join(fakeBinDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  writeFileSync(fakeClaudeExe, 'stub', 'utf8');
  const fakeClaudeCmd = join(fakeBinDir, 'claude.cmd');
  writeFileSync(fakeClaudeCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n', 'utf8');

  // .cmd 里写的是反斜杠路径，只有 Windows 能解析
  if (process.platform === 'win32') {
    const claudeShim = resolveWindowsCmdShim(fakeClaudeCmd);
    assert.equal(claudeShim?.kind, 'exe');
    assert.equal(claudeShim?.target, fakeClaudeExe);
    assert.equal(readVersionFromPackageJson(fakeClaudeCmd), '2.9.9');
  }

  if (process.platform === 'win32') assert.equal(findBinaryOnPath('claude', fakeBinDir), fakeClaudeCmd);

  const cmdSpec = buildSpawnSpec('C:\\fake\\dsh.cmd', ['--profile', 'headless']);
  assert.equal(cmdSpec.useShell, false);

  // 8. Zero-subprocess detectAllEngines performance (< 500ms, zero child processes)
  const t0 = Date.now();
  const detected = detectAllEngines({ force: false });
  const elapsed = Date.now() - t0;
  assert.ok(detected && detected.dsh && detected.agy);
  assert.ok(elapsed < 500, `detectAllEngines() should be pure in-process (<500ms), took ${elapsed}ms`);

  // 9. Dual-framing MCP stdio parser (Content-Length + NDJSON + multi-byte UTF-8 split)
  const parsedFrames = [];
  const frameParser = createStdioFrameParser((jsonStr, isCl) => {
    parsedFrames.push({ obj: JSON.parse(jsonStr), isCl });
  });
  const clPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', note: '中文测试🚀' });
  const clBytes = Buffer.from(`Content-Length: ${Buffer.byteLength(clPayload, 'utf8')}\r\n\r\n${clPayload}`, 'utf8');
  // Feed split right inside a multi-byte UTF-8 character!
  frameParser.feed(clBytes.subarray(0, clBytes.length - 5));
  frameParser.feed(clBytes.subarray(clBytes.length - 5));
  assert.equal(parsedFrames.length, 1);
  assert.equal(parsedFrames[0].isCl, true);
  assert.equal(parsedFrames[0].obj.note, '中文测试🚀');

  const ndFrames = [];
  const ndParser = createStdioFrameParser((jsonStr, isCl) => {
    ndFrames.push({ obj: JSON.parse(jsonStr), isCl });
  });
  ndParser.feed('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\r\n');
  assert.equal(ndFrames.length, 1);
  assert.equal(ndFrames[0].isCl, false);

  // 10. Corrupt stats.json / state.json automatic .bak shadow recovery + terminal anti-resurrection
  const bakDir = join(tempRoot, 'bak-test');
  upsertTask({
    id: 'dsh_done_1',
    engine: 'dsh',
    status: 'completed',
    phase: 'completed',
    step: 5,
    startedAt: 1000,
    finishedAt: 2000,
    usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 500 },
    finalText: 'saved'
  }, bakDir);
  // Delayed running snapshot with same startedAt must NOT resurrect completed task
  const resurrected = upsertTask({ id: 'dsh_done_1', engine: 'dsh', status: 'running', startedAt: 1000, step: 4 }, bakDir);
  assert.equal(resurrected.status, 'completed', 'Completed task must never regress back to running');

  // Corrupt primary stats.json mid-write -> must recover from stats.json.bak!
  const { statsFile } = getStatePaths(bakDir);
  writeFileSync(statsFile, '{corrupted-half-json', 'utf8');
  const recoveredStats = getUsageStats(bakDir);
  assert.equal(recoveredStats.allTime.tasks, 1, 'stats.json must recover from .bak when primary is corrupted');
  assert.equal(recoveredStats.allTime.cacheReadTokens, 9000);

  // 11. Paired runtime-js .cmd shim + DSH --patch model/effort override + catalog parser
  const fakeNode24 = join(fakeBinDir, 'node.exe');
  writeFileSync(fakeNode24, 'stub', 'utf8');
  const fakeDshPkgDir = join(fakeBinDir, 'dsh-pkg');
  mkdirSync(join(fakeDshPkgDir, 'lib'), { recursive: true });
  writeFileSync(join(fakeDshPkgDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-test' }), 'utf8');
  const fakeDshJs = join(fakeDshPkgDir, 'lib', 'bin.js');
  writeFileSync(fakeDshJs, '// dsh bin stub', 'utf8');
  const fakeDshCmd = join(fakeBinDir, 'dsh.cmd');
  writeFileSync(fakeDshCmd, `@ECHO off\r\n"${fakeNode24}" "${fakeDshJs}" %*\r\n`, 'utf8');
  const dshShim = resolveWindowsCmdShim(fakeDshCmd);
  assert.equal(dshShim?.kind, 'runtime-js');
  assert.equal(dshShim?.runtime, fakeNode24);
  assert.equal(dshShim?.target, fakeDshJs);
  assert.equal(readVersionFromPackageJson(fakeDshCmd), '0.2.2-test');

  const sampleCatalogYaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      wb:',
    '        models:',
    '          - id: cn:glm-5.3',
    '            name: GLM-5.3',
    '          - id: cn:deepseek-v4.1-flash',
    '            name: DeepSeek-V4.1-Flash'
  ].join('\n');
  const parsedCatalog = parseDshModelsCatalog(sampleCatalogYaml);
  assert.equal(parsedCatalog.length, 2);
  assert.equal(parsedCatalog[0].value, 'wb::cn:glm-5.3');
  assert.deepEqual(parseDshModelOverride('cn:glm-5.3', { catalog: parsedCatalog }), { provider: 'wb', model: 'cn:glm-5.3' });

  const dshPatchLaunch = buildEngineLaunch({
    engine: 'dsh',
    binPath: fakeDshJs,
    runtimePath: fakeNode24,
    prompt: 'hello dsh',
    cwd: tempRoot,
    model: 'wb::cn:glm-5.3',
    reasoningEffort: 'high',
    tempDir: join(tempRoot, 'dsh-tmp')
  });
  assert.equal(dshPatchLaunch.command, fakeNode24);
  assert.equal(dshPatchLaunch.args[0], fakeDshJs);
  assert.equal(dshPatchLaunch.args[1], '--profile');
  assert.equal(dshPatchLaunch.args[2], 'headless');
  assert.equal(dshPatchLaunch.args[3], '--patch');
  assert.ok(dshPatchLaunch.cleanupFile && existsSync(dshPatchLaunch.cleanupFile));
  const patchText = spawnSync(process.execPath, ['-e', `console.log(require('fs').readFileSync(${JSON.stringify(dshPatchLaunch.cleanupFile)}, 'utf8'))`], { encoding: 'utf8' }).stdout;
  assert.ok(patchText.includes('provider: "wb"') && patchText.includes('model: "cn:glm-5.3"') && patchText.includes('reasoningEffort: "high"'));

  // 12. Non-Git folder fallback (e.g. Desktop) + In-flight duplicate runTask deduplication
  const nonGitDir = join(tempRoot, 'desktop-like');
  mkdirSync(nonGitDir, { recursive: true });
  writeFileSync(join(nonGitDir, 'demo.html'), '<h1>ok</h1>', 'utf8');
  const nonGitRes = inspectWorkspaceDiff({ cwd: nonGitDir });
  assert.equal(nonGitRes.ok, true);
  assert.equal(nonGitRes.isGitRepo, false);
  assert.ok(Array.isArray(nonGitRes.recentFiles) && nonGitRes.recentFiles.some(f => f.name === 'demo.html'));

  // 13. SOCKS-to-HTTP Proxy Env Normalization + NODE_USE_ENV_PROXY + Stream-Drop Auto-Continuation Detection
  const normEnv = normalizeWorkerEnv({
    ALL_PROXY: 'socks5://127.0.0.1:7897',
    HTTPS_PROXY: 'http://127.0.0.1:7897',
    ANTIGRAVITY_AGENT: '1',
    CLAUDECODE: '1',
    CODEX_THREAD_ID: 't-host'
  }, { DSH_PERMISSION_MODE: 'workspace-write' });
  assert.equal(normEnv.ANTIGRAVITY_AGENT, undefined, 'Host session vars must be stripped from worker env');
  assert.equal(normEnv.CLAUDECODE, undefined);
  assert.equal(normEnv.CODEX_THREAD_ID, undefined);
  assert.equal(normEnv.THREE_COBBLERS_WORKER, '1', 'Worker recursion lock marker must be injected');
  assert.equal(normEnv.ALL_PROXY, 'http://127.0.0.1:7897', 'SOCKS ALL_PROXY must rewrite to HTTP proxy so Node/DSH CLI does not fall back to direct connection');
  assert.equal(normEnv.NODE_USE_ENV_PROXY, '1', 'Node 22/24 built-in fetch requires NODE_USE_ENV_PROXY=1 when HTTP_PROXY/HTTPS_PROXY is present');
  assert.equal(normEnv.NO_PROXY, 'localhost,127.0.0.1,::1');
  const explicitNoProxyEnv = normalizeWorkerEnv({ HTTPS_PROXY: 'http://127.0.0.1:7897', NODE_USE_ENV_PROXY: '0' }, {});
  assert.equal(explicitNoProxyEnv.NODE_USE_ENV_PROXY, '0');
  const strippedSocksEnv = normalizeWorkerEnv({ all_proxy: 'socks5://127.0.0.1:1080' }, {});
  assert.equal(strippedSocksEnv.all_proxy, undefined);
  assert.equal(strippedSocksEnv.NODE_USE_ENV_PROXY, undefined);
  assert.equal(isRecoverableStreamDrop('Provider finish_reason: error'), true);
  assert.equal(isRecoverableStreamDrop('fetch failed: ECONNRESET'), true);
  assert.equal(isRecoverableStreamDrop('Connection error.'), true);
  assert.equal(isRecoverableStreamDrop('Invalid API key 401'), false);
  assert.equal(isRecoverableStreamDrop('unexpected status 402 Payment Required'), false);
  assert.equal(isRecoverableStreamDrop('[claude-code:unrecognized_model] 404 model_not_found'), false);

  // 14. Node 10 Compatibility Bootstrapper + Modern Node Discovery
  const require = createRequire(import.meta.url);
  const bootstrapMod = require('./node-bootstrap.cjs');
  assert.deepEqual(bootstrapMod.parseSemverTuple('v24.14.0'), [24, 14, 0]);
  const modernNode = bootstrapMod.findModernNodeBinary();
  // 没装 nvm / fnm / Volta 的机器上可以找不到；但只要返回了路径，就必须真的存在
  assert.ok(!modernNode || existsSync(modernNode), 'findModernNodeBinary must return an existing executable');
  const execNode = findNodeExecutable();
  assert.ok(execNode?.command && existsSync(execNode.command));

  // 15. Anti-Recursion Lock + Physical Workspace Snapshot Guardrail + Review Preset Validation
  const snapBefore = captureWorkspaceSnapshot(gitDir);
  writeFileSync(join(gitDir, 'guardrail-probe.txt'), 'changed\n', 'utf8');
  const snapAfter = captureWorkspaceSnapshot(gitDir);
  const snapDiff = diffWorkspaceSnapshots(snapBefore, snapAfter);
  assert.equal(snapDiff.headChanged, false);
  assert.ok(snapDiff.changedFiles.includes('guardrail-probe.txt'));

  const prevWorkerMark = process.env.THREE_COBBLERS_WORKER;
  process.env.THREE_COBBLERS_WORKER = '1';
  try {
    const rNested = createCliBridgeRunner({ dataDir });
    const blocked = await rNested.runTask({ engine: 'dsh', prompt: 'hi', cwd: gitDir });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'nested-dispatch-blocked');
    rNested.shutdown();
  } finally {
    if (prevWorkerMark === undefined) delete process.env.THREE_COBBLERS_WORKER;
    else process.env.THREE_COBBLERS_WORKER = prevWorkerMark;
  }

  const rPreset = createCliBridgeRunner({ dataDir });
  const badPreset = await rPreset.runTask({ engine: 'dsh', preset: 'unknown-preset', prompt: 'hi', cwd: gitDir });
  assert.equal(badPreset.ok, false);
  assert.equal(badPreset.code, 'invalid-preset');
  rPreset.shutdown();

  // 16. 到时间上限：算超时不算报错，留着会话能接着做
  const timeRunner = createCliBridgeRunner({ dataDir: routeDataDir });
  const timed = await timeRunner.runTask({ worker: 'agy', prompt: '#挂机', cwd: gitDir, timeoutMs: 1_500, waitMs: 12_000 });
  assert.equal(timed.ok, false);
  assert.equal(timed.status, 'failed');
  assert.equal(timed.phase, 'timeout');
  assert.equal(timed.timedOut, true, JSON.stringify(timed));
  assert.equal(timed.stopped, false);
  assert.ok(timed.sessionId, '会话要留着，才能接着做');
  assert.ok(timed.orchestratorHint.includes('到时间上限了') && timed.orchestratorHint.includes('sessionId'));
  timeRunner.shutdown();

  // Skill CLI wrapper smoke check (`engines` + `diff`) & multi-Node compatibility check
  const cliEngines = spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'node-bootstrap.cjs'), join(PLUGIN_ROOT, 'scripts', 'cli-bridge-cli.mjs'), 'engines', '--json', '--data-dir', routeDataDir], {
    encoding: 'utf8',
    windowsHide: true
  });
  assert.equal(cliEngines.status, 0);
  assert.ok(JSON.parse(cliEngines.stdout).workers.some(w => w.id === 'agy'));

  // Verify open-source Node >= 20 direct in-process execution (zero extra child process when already on Node >= 20)
  const bootstrapProbe = spawnSync(
    process.execPath,
    [join(PLUGIN_ROOT, 'scripts', 'node-bootstrap.cjs'), '--find-node'],
    { encoding: 'utf8', windowsHide: true }
  );
  assert.equal(bootstrapProbe.status, 0);
  assert.equal(bootstrapProbe.stdout.trim(), process.execPath);

  // 17. Multi-Process Store Concurrency (40/40 tasks), >50 Running Non-Eviction, Retry Backoff & Micro-Cost Ledger (#1, #9, #10, #14)
  const mpDataDir = join(tempRoot, 'mp-store-dir');
  mkdirSync(mpDataDir, { recursive: true });
  const storeModuleUrl = pathToFileURL(join(PLUGIN_ROOT, 'lib', 'store.mjs')).href;
  const mpWorkerScript = join(tempRoot, 'mp-writer.mjs');
  writeFileSync(mpWorkerScript, `
    import { upsertTask } from ${JSON.stringify(storeModuleUrl)};
    const [prefix, dir] = process.argv.slice(2);
    for (let i = 0; i < 20; i++) {
      const now = Date.now();
      upsertTask({
        id: prefix + '_' + i,
        engine: 'dsh',
        model: 'deepseek-v4.1-flash',
        role: 'Concurrent Writer ' + prefix,
        status: 'completed',
        phase: 'completed',
        step: 1,
        startedAt: now - 50,
        finishedAt: now,
        durationMs: 50,
        usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 },
        finalText: 'ok ' + i
      }, dir);
    }
  `, 'utf8');
  const runMpWriter = prefix => new Promise((resP, rejP) => {
    const p = spawn(process.execPath, [mpWorkerScript, prefix, mpDataDir], { stdio: 'pipe', windowsHide: true });
    let err = '';
    p.stderr.on('data', d => { err += d.toString(); });
    p.on('error', rejP);
    p.on('close', code => code === 0 ? resP() : rejP(new Error(`mp-writer ${prefix} exited ${code}: ${err}`)));
  });
  await Promise.all([runMpWriter('procA'), runMpWriter('procB')]);
  const mpStateAfter40 = readState(mpDataDir);
  assert.equal(mpStateAfter40.tasks.length, 40, '2 concurrent processes writing 20 tasks each must preserve all 40/40 tasks');
  const mpStatsAfter40 = getUsageStats(mpDataDir);
  assert.equal(mpStatsAfter40.allTime.tasks, 40, 'all 40 concurrent tasks must be recorded in stats ledger');

  // #14: Add 60 more 100-input-token DSH tasks (total 100 tasks * 100 input tokens = 10,000 tokens * $0.28/1M = $0.0028)
  for (let i = 0; i < 60; i++) {
    recordTaskStats({
      id: `micro_cost_${i}`,
      engine: 'dsh',
      model: 'deepseek-v4.1-flash',
      status: 'completed',
      step: 1,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      durationMs: 10,
      usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 0 }
    }, mpDataDir);
  }
  const microStats = getUsageStats(mpDataDir);
  assert.equal(microStats.allTime.tasks, 100);
  assert.equal(microStats.allTime.estimatedCostUsd, 0.0028, '100 micro-tasks of 100 DSH input tokens must accumulate to exact $0.0028 instead of rounding to $0');

  // #9: 55 running tasks must NEVER evict the earliest running task
  const capDataDir = join(tempRoot, 'running-cap-dir');
  for (let i = 1; i <= 55; i++) {
    upsertTask({
      id: `run_slot_${i}`,
      engine: 'dsh',
      status: 'running',
      phase: 'thinking',
      ownerPid: process.pid,
      startedAt: 1_700_000_000_000 + i
    }, capDataDir);
  }
  assert.ok(getTask('run_slot_1', capDataDir), '51st+ running task must never evict earliest running task run_slot_1');
  assert.ok(getTask('run_slot_55', capDataDir));

  // #10: Stream-drop retry backoff task with live ownerPid and pid=0 must survive reconcileStaleTasks
  const retryDataDir = join(tempRoot, 'retry-backoff-dir');
  upsertTask({
    id: 'retry_backoff_1',
    engine: 'dsh',
    status: 'running',
    phase: 'retrying',
    pid: 0,
    ownerPid: process.pid,
    nextRetryAt: Date.now() + 12_000,
    startedAt: Date.now() - 20_000
  }, retryDataDir);
  reconcileStaleTasks(retryDataDir);
  assert.equal(getTask('retry_backoff_1', retryDataDir)?.status, 'running', 'retrying task owned by a live runner must not be killed as stale');

  // 18. Cross-Runner waitForTask / stopTask, PID-Reuse Protection & Dedupe
  const crossDataDir = join(tempRoot, 'cross-runner-dir');
  mkdirSync(crossDataDir, { recursive: true });
  const ownerHolderScript = join(tempRoot, 'owner-runner-holder.mjs');
  const runnerModuleUrl = pathToFileURL(join(PLUGIN_ROOT, 'lib', 'runner.mjs')).href;
  writeFileSync(ownerHolderScript, `
    import { createCliBridgeRunner } from ${JSON.stringify(runnerModuleUrl)};
    const [dataDir, cwd] = process.argv.slice(2);
    const runner = createCliBridgeRunner({ dataDir });
    const started = await runner.runTask({
      worker: 'agy',
      prompt: '#慢慢做15000',
      cwd,
      async: true
    });
    process.stdout.write('STARTED:' + started.id + '\\n');
    await runner.waitForTask(started.id, 25000);
    runner.shutdown();
    process.exit(0);
  `, 'utf8');

  const ownerProc = spawn(process.execPath, [ownerHolderScript, crossDataDir, gitDir], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  const crossTaskId = await new Promise((resId, rejId) => {
    let out = '';
    const t = setTimeout(() => rejId(new Error('Timed out waiting for owner runner start: ' + out)), 8000);
    ownerProc.stdout.on('data', chunk => {
      out += chunk.toString();
      const m = out.match(/STARTED:([^\r\n]+)/);
      if (m) {
        clearTimeout(t);
        resId(m[1].trim());
      }
    });
    ownerProc.once('error', err => { clearTimeout(t); rejId(err); });
  });

  const observerRunner = createCliBridgeRunner({ dataDir: crossDataDir });
  // #7: Cross-runner waitForTask must respect waitMs (~350ms) and return { ok: true, stillRunning: true }
  const tWait0 = Date.now();
  const crossWaitRes = await observerRunner.waitForTask(crossTaskId, 350);
  const crossWaitElapsed = Date.now() - tWait0;
  assert.ok(crossWaitElapsed >= 280, `Cross-runner waitForTask must honor waitMs=350 (elapsed=${crossWaitElapsed}ms)`);
  assert.equal(crossWaitRes.ok, true, 'Cross-runner waitForTask on a live task must return ok: true');
  assert.equal(crossWaitRes.stillRunning, true);
  assert.equal(crossWaitRes.status, 'running');

  // #2: Cross-runner stopTask delegates to live owning runner and settles cleanly to stopped
  const crossStopRes = observerRunner.stopTask(crossTaskId);
  assert.equal(crossStopRes.ok, true);
  await new Promise(r => ownerProc.once('close', r));
  const afterCrossStop = getTask(crossTaskId, crossDataDir);
  assert.equal(afterCrossStop?.status, 'stopped', 'Owning runner must honor cross-process stop signal and persist stopped');

  // #2: Orphan task with dead ownerPid and mismatched/reused PID must NOT kill unrelated live process
  upsertTask({
    id: 'orphan_reused_pid',
    engine: 'dsh',
    status: 'running',
    phase: 'tool',
    ownerPid: 99999991,
    pid: process.pid,
    spawnBin: 'nonexistent-foreign-cli',
    startedAt: Date.now() - 120_000,
    childStartedAt: Date.now() - 120_000
  }, crossDataDir);
  const badKillRes = observerRunner.stopTask('orphan_reused_pid');
  assert.equal(badKillRes.ok, false, 'Must refuse to kill unverified/reused PID when owner runner is dead');
  assert.equal(badKillRes.code, 'pid-verification-failed');
  assert.equal(getTask('orphan_reused_pid', crossDataDir)?.status, 'running', 'Failed PID verification must not falsely mark task stopped');

  // 同样的任务，来自不同的对话，不能当成同一个
  const dupRunner = createCliBridgeRunner({ dataDir: join(tempRoot, 'dedupe-dir') });
  const one = await dupRunner.runTask({ worker: 'agy', prompt: '#挂机', cwd: gitDir, parentConversationId: 'conv_alpha', async: true });
  const same = await dupRunner.runTask({ worker: 'agy', prompt: '#挂机', cwd: gitDir, parentConversationId: 'conv_alpha', waitMs: 80 });
  const other = await dupRunner.runTask({ worker: 'agy', prompt: '#挂机', cwd: gitDir, parentConversationId: 'conv_beta', async: true });
  assert.equal(same.id, one.id);
  assert.notEqual(other.id, one.id);
  for (const t of [other, one]) dupRunner.stopTask(t.id);
  for (const t of [other, one]) await dupRunner.waitForTask(t.id, 8000);
  dupRunner.shutdown();
  observerRunner.shutdown();

  // 19. Trust Boundaries: Single-Use Tickets, CSRF & default permission
  const trustDataDir = join(tempRoot, 'trust-boundary-dir');
  writeSettings({ defaultPermission: 'read-only' }, trustDataDir);
  const trustSrv = await startMonitorServer({ port: 0, dataDir: trustDataDir });
  try {
    // #4: MCP cobblers_dashboard must NOT leak standalone-token.txt into tool text
    const sentMcp = [];
    const trustMcp = createBridgeMcpServer({ dataDir: trustDataDir, send: m => sentMcp.push(m) });
    const dashRes = await trustMcp.handleToolCall('cobblers_dashboard', { openBrowser: false });
    const dashText = dashRes.content?.[0]?.text || '';
    assert.ok(!dashText.includes(trustSrv.token), 'MCP cobblers_dashboard response must NEVER contain long-lived standalone token');
    const ticketMatch = dashText.match(/\?ticket=([a-f0-9]+)/i) || (() => {
      const issued = issueDashboardTicket(trustDataDir);
      return [`?ticket=${issued.ticket}`, issued.ticket];
    })();
    const oneTimeTicket = ticketMatch[1];

    // Redeem single-use ticket -> 302 + HttpOnly SameSite=Strict cookie
    const redeem1 = await rawHttpRequest({ port: trustSrv.port, method: 'GET', path: `/?ticket=${oneTimeTicket}` });
    assert.equal(redeem1.status, 302, 'Valid dashboard ticket must 302 redirect to clean /');
    const setCookieHdr = Array.isArray(redeem1.headers['set-cookie']) ? redeem1.headers['set-cookie'][0] : (redeem1.headers['set-cookie'] || '');
    assert.ok(setCookieHdr.includes('three_cobblers_sess=') && /HttpOnly/i.test(setCookieHdr) && /SameSite=Strict/i.test(setCookieHdr));
    const cookiePair = setCookieHdr.split(';')[0];

    // Replay same ticket -> 401 rejected!
    const redeemReplay = await rawHttpRequest({ port: trustSrv.port, method: 'GET', path: `/?ticket=${oneTimeTicket}` });
    assert.equal(redeemReplay.status, 401, 'Single-use ticket replay must be rejected with 401');

    // Cookie-authenticated POST without CSRF header -> 401 rejected
    const csrfBlocked = await rawHttpRequest({
      port: trustSrv.port,
      method: 'POST',
      path: '/api/run',
      headers: { Cookie: cookiePair, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ cwd: gitDir, prompt: 'hi' })
    });
    assert.equal(csrfBlocked.status, 401, 'Cookie-only POST without JSON/cobblers CSRF header must be blocked');

    // 没写权限时用设置里的默认权限，不能悄悄放宽
    const apiRun = await rawHttpRequest({
      port: trustSrv.port,
      method: 'POST',
      path: '/api/run',
      headers: { Cookie: cookiePair, 'Content-Type': 'application/json', 'x-requested-with': 'cobblers' },
      body: JSON.stringify({ worker: 'agy', cwd: gitDir, prompt: '看看' })
    });
    assert.equal(apiRun.status, 200, apiRun.body);
    const ranId = JSON.parse(apiRun.body).id;
    assert.equal(getTask(ranId, trustDataDir).permission, 'read-only');
    for (let i = 0; i < 100 && getTask(ranId, trustDataDir).status === 'running'; i++) await new Promise(r => setTimeout(r, 100));
    trustMcp.shutdown();
  } finally {
    await trustSrv.close();
  }

  // 20. Git Subdirectory Snapshot, Corrupt Git Honesty, Non-Git Symlink Bound & Chinese .cmd
  // #13: Modify an already-untracked file inside repo/sub when cwd = repo/sub, and verify inspectWorkspaceDiff scopes strictly to repo/sub
  writeFileSync(join(gitDir, 'root-only-untracked.txt'), 'outside sub\n', 'utf8');
  const gitSubDir = join(gitDir, 'sub');
  mkdirSync(gitSubDir, { recursive: true });
  const subUntracked = join(gitSubDir, 'a.txt');
  writeFileSync(subUntracked, 'v1', 'utf8');
  const subSnapBefore = captureWorkspaceSnapshot(gitSubDir);
  writeFileSync(subUntracked, 'version-2-modified-length', 'utf8');
  const subSnapAfter = captureWorkspaceSnapshot(gitSubDir);
  const subDiff = diffWorkspaceSnapshots(subSnapBefore, subSnapAfter);
  assert.deepEqual(subDiff.changedFiles, ['a.txt'], 'captureWorkspaceSnapshot from Git subdirectory repo/sub must detect edits to untracked sub/a.txt');
  const subInspect = inspectWorkspaceDiff({ cwd: gitSubDir });
  assert.equal(subInspect.ok, true);
  assert.deepEqual(subInspect.untrackedFiles, ['a.txt'], 'inspectWorkspaceDiff from repo/sub must not leak ../root-only-untracked.txt');
  const nativeGitDir = (realpathSync.native || realpathSync)(gitDir);
  if (process.platform === 'win32' && /^[A-Z]:/.test(nativeGitDir)) {
    const lowerDriveGitDir = nativeGitDir[0].toLowerCase() + nativeGitDir.slice(1);
    const lowerInspect = inspectWorkspaceDiff({ cwd: lowerDriveGitDir });
    assert.equal(lowerInspect.ok, true);
    assert.ok(lowerInspect.untrackedFiles.includes('root-only-untracked.txt'), 'Lowercase Windows drive letter cwd must match git --show-toplevel root');
  }

  // #15: Corrupt Git repo must NOT return clean: true or pretend it is a non-Git directory
  const corruptGitDir = join(tempRoot, 'corrupt-git');
  mkdirSync(join(corruptGitDir, '.git'), { recursive: true });
  writeFileSync(join(corruptGitDir, '.git', 'HEAD'), 'corrupt-not-a-ref\n', 'utf8');
  const corruptDiff = inspectWorkspaceDiff({ cwd: corruptGitDir });
  assert.equal(corruptDiff.ok, false, 'Corrupt .git directory must fail inspectWorkspaceDiff instead of returning ok: true');
  assert.notEqual(corruptDiff.clean, true, 'Failed Git inspection must never report clean: true');

  // #16: Non-Git snapshot bounds directory entries (1500 cap) and does not follow directory symlinks/junctions
  const bigNonGit = join(tempRoot, 'big-nongit');
  mkdirSync(bigNonGit, { recursive: true });
  for (let i = 0; i < 1600; i++) {
    mkdirSync(join(bigNonGit, `empty_dir_${i}`));
  }
  try {
    symlinkSync(bigNonGit, join(bigNonGit, 'loop_link'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {}
  const tScan0 = Date.now();
  const nonGitSnap = captureWorkspaceSnapshot(bigNonGit);
  assert.ok(Date.now() - tScan0 < 1500, 'Bounded non-Git snapshot must finish promptly');
  assert.equal(nonGitSnap.truncated, true, '1600 empty directories must hit the 1500 visited entry cap');

  // #19: Windows UTF-8 no-BOM .cmd shim with Chinese + space paths executes cleanly under cmd.exe
  if (process.platform === 'win32') {
    const unicodeDir = join(tempRoot, '三个臭皮匠 中文 空格目录');
    mkdirSync(unicodeDir, { recursive: true });
    const targetMjs = join(unicodeDir, 'echo-unicode.mjs');
    writeFileSync(targetMjs, `process.stdout.write('UNICODE_PATH_OK:' + process.argv.slice(2).join(','));\n`, 'utf8');
    const shimCmd = join(unicodeDir, 'run-unicode.cmd');
    writeFileSync(shimCmd, `@ECHO off\r\nchcp 65001 >nul\r\n"${process.execPath}" "${targetMjs}" %*\r\n`, { encoding: 'utf8' });
    const cmdOut = spawnSync('cmd.exe', ['/d', '/c', shimCmd, 'hello'], { encoding: 'utf8', windowsHide: true });
    assert.equal(cmdOut.status, 0, `Unicode .cmd shim failed: ${cmdOut.stderr}`);
    assert.equal(cmdOut.stdout.trim(), 'UNICODE_PATH_OK:hello');
  }

  // 21. DSH YAML inline comments + Electron ASAR desktop discovery & launch spec (PR #1)
  const commentedHome = join(tempRoot, 'dsh-commented-home');
  mkdirSync(join(commentedHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(commentedHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  writeFileSync(join(commentedHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), [
    '- id: llm-pi-ai # magpie',
    '  config:',
    '    providers:',
    '      magpie:',
    '        models:',
    '          - id: group/cheap-first',
    '            name: deepseekv41flash',
    '- id: agent-default-model # magpie',
    '  config:',
    '    provider: magpie',
    '    model: group/cheap-first',
    '    reasoningEffort: high'
  ].join('\n'), 'utf8');
  const commentedInfo = inspectDshConfig(commentedHome);
  assert.equal(commentedInfo.syncSource?.provider, 'magpie');
  assert.equal(commentedInfo.syncSource?.model, 'group/cheap-first');
  assert.equal(syncDshHeadlessConfig(commentedHome).ok, true);
  assert.equal(inspectDshConfig(commentedHome).activeModel, 'group/cheap-first');

  if (process.platform === 'win32') {
    const fakeAsarDir = join(tempRoot, 'fake-dsh-desktop');
    mkdirSync(join(fakeAsarDir, 'resources', 'runtime'), { recursive: true });
    writeFileSync(join(fakeAsarDir, 'DeepSeek Harness.exe'), '', 'utf8');
    writeFileSync(join(fakeAsarDir, 'resources', 'runtime', 'versions.json'), JSON.stringify({ desktopVersion: '0.2.2-rc.5' }), 'utf8');
    const hdrJson = JSON.stringify({
      files: {
        dsh: { files: { node_modules: { files: { '@deepseek-ai': { files: { 'dsh-desktop-host': { files: { lib: { files: { 'cli.js': { size: 1, offset: '0' } } } } } } } } } } }
      }
    });
    const jsonBuf = Buffer.from(hdrJson, 'utf8');
    const hdrBuf = Buffer.alloc(16 + jsonBuf.length);
    hdrBuf.writeUInt32LE(4, 0);
    hdrBuf.writeUInt32LE(jsonBuf.length + 8, 4);
    hdrBuf.writeUInt32LE(jsonBuf.length + 4, 8);
    hdrBuf.writeUInt32LE(jsonBuf.length, 12);
    jsonBuf.copy(hdrBuf, 16);
    writeFileSync(join(fakeAsarDir, 'resources', 'app.asar'), hdrBuf);

    const foundAsar = findDshDesktopInstallation(commentedHome, { extraDirs: [fakeAsarDir], includeDefaultDirs: false });
    assert.equal(foundAsar?.isElectronHost, true);
    assert.equal(foundAsar?.nodeExe, join(fakeAsarDir, 'DeepSeek Harness.exe'));
    assert.equal(readVersionFromPackageJson(foundAsar?.binJs), '0.2.2-rc.5');

    const electronLaunch = buildEngineLaunch({
      engine: 'dsh',
      binPath: foundAsar.binJs,
      runtimePath: foundAsar.nodeExe,
      prompt: 'test asar',
      cwd: tempRoot,
      tempDir: join(tempRoot, 'dsh-asar-tmp')
    });
    assert.equal(electronLaunch.command, foundAsar.nodeExe);
    assert.equal(electronLaunch.args[0], '--expose-internals');
    assert.equal(electronLaunch.args[1], foundAsar.binJs);
    assert.equal(electronLaunch.extraEnv?.ELECTRON_RUN_AS_NODE, '1');
  }

  // 22. DSH touchedFiles read isolation + Windows drive dedup, configurable >1h timeout & subRepos diff
  const dshTouchedTask = { step: 0, phase: 'starting', usage: {}, timeline: [], touchedFiles: [], finalText: '' };
  applyEngineJsonEvent('dsh', { type: 'tool_call', tool: 'read', input: { file_path: 'src/ReadOnly.java' } }, dshTouchedTask);
  applyEngineJsonEvent('dsh', {
    type: 'tool_result',
    status: 'completed',
    result: '<path>D:\\Sy\\gc2026\\mes-server\\ReadOnly.java</path>\n<type>file</type>\n<content>// Modified & Updated by author</content>'
  }, dshTouchedTask);
  assert.deepEqual(dshTouchedTask.touchedFiles, [], 'DSH read tool_result containing Modified/Updated must NOT pollute touchedFiles');

  applyEngineJsonEvent('dsh', { type: 'tool_call', tool: 'write', input: { path: process.platform === 'win32' ? 'd:\\Sy\\tmp\\Demo.js' : '/tmp/Demo.js' } }, dshTouchedTask);
  applyEngineJsonEvent('dsh', {
    type: 'tool_result',
    status: 'completed',
    result: process.platform === 'win32' ? '<path>D:\\Sy\\tmp\\Demo.js</path>\nWrote file cleanly.' : '<path>/tmp/Demo.js</path>\nWrote file cleanly.'
  }, dshTouchedTask);
  assert.equal(dshTouchedTask.touchedFiles.length, 1, 'Repeated/case-variant paths on touchedFiles must deduplicate to 1 entry');

  assert.equal(DEFAULT_TIMEOUT_MS, 3_600_000, 'Default worker timeout ceiling should be 60 min (1 hour)');
  assert.equal(MAX_TIMEOUT_MS, 14_400_000, 'Hard timeout cap should support up to 4 hours');
  assert.equal(readSettings(dataDir).defaultTimeoutMs, 3_600_000);
  writeSettings({ defaultTimeoutMs: 7_200_000 }, dataDir);
  assert.equal(readSettings(dataDir).defaultTimeoutMs, 7_200_000, 'Custom 2h defaultTimeoutMs must persist in settings');
  writeSettings({ defaultTimeoutMs: 99_999_999 }, dataDir);
  assert.equal(readSettings(dataDir).defaultTimeoutMs, 14_400_000, 'Timeout setting above MAX_TIMEOUT_MS must clamp cleanly to 4 hours');

  const timeoutDataDir = join(tempRoot, 'timeout-cfg-data');
  mkdirSync(timeoutDataDir, { recursive: true });
  writeSettings({ defaultTimeoutMs: 7_200_000 }, timeoutDataDir);
  const timeoutRunner = createCliBridgeRunner({ dataDir: timeoutDataDir });
  const inheritedRes = await timeoutRunner.runTask({
    worker: 'agy',
    prompt: '#光说不做',
    cwd: gitDir,
    waitMs: 10_000
  });
  assert.equal(inheritedRes.ok, true);
  assert.equal(inheritedRes.timeoutMs, 7_200_000, 'Omitting timeoutMs must inherit configured 2h settings.defaultTimeoutMs');
  assert.equal(inheritedRes.workspaceChangedCount, 0);
  assert.ok(inheritedRes.orchestratorHint.includes('没有改动任何文件'));
  timeoutRunner.shutdown();

  // Verify inspectWorkspaceDiff detects direct child dirty subRepos (multi-repo support)
  const polyParent = join(tempRoot, 'polyrepo-parent');
  const childDirtyRepo = join(polyParent, 'child-app');
  mkdirSync(childDirtyRepo, { recursive: true });
  spawnSync('git', ['init'], { cwd: childDirtyRepo, windowsHide: true });
  writeFileSync(join(childDirtyRepo, 'button.xml'), '<Button />', 'utf8');
  const polyNonGitDiff = inspectWorkspaceDiff({ cwd: polyParent });
  assert.equal(polyNonGitDiff.ok, true);
  assert.equal(polyNonGitDiff.isGitRepo, false);
  assert.equal(polyNonGitDiff.subRepos?.length, 1);
  assert.equal(polyNonGitDiff.subRepos[0].name, 'child-app');
  assert.equal(polyNonGitDiff.subRepos[0].clean, false);

  spawnSync('git', ['init'], { cwd: polyParent, windowsHide: true });
  writeFileSync(join(polyParent, '.gitignore'), 'child-app/\n', 'utf8');
  spawnSync('git', ['add', '.gitignore'], { cwd: polyParent, windowsHide: true });
  spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { cwd: polyParent, windowsHide: true });
  const polyGitDiff = inspectWorkspaceDiff({ cwd: polyParent });
  assert.equal(polyGitDiff.isGitRepo, true);
  assert.equal(polyGitDiff.subRepos?.length, 1);
  assert.equal(polyGitDiff.subRepos[0].name, 'child-app');
  assert.equal(polyGitDiff.subRepos[0].clean, false);

  // 23. Wait window (150s default / 165s MCP ceiling) & monitor /healthz version hot-recycle guard
  assert.equal(DEFAULT_WAIT_MS, 150_000, 'IDE default wait window should be 150s (2.5 min) with 30s cushion below 180s IDE MCP limit');
  assert.equal(IDE_MCP_MAX_WAIT_MS, 165_000, 'IDE MCP per-call wait cap must stay at 165s below 180s client cutoff');
  assert.equal(MAX_WAIT_MS, 300_000, 'Direct CLI per-call wait ceiling should remain 300s (5 min)');
  assert.equal(clampMcpWaitMs(undefined), undefined);
  assert.equal(clampMcpWaitMs(0), 0);
  assert.equal(clampMcpWaitMs('0'), 0);
  assert.equal(clampMcpWaitMs(120_000), 120_000);
  assert.equal(clampMcpWaitMs(240_000), IDE_MCP_MAX_WAIT_MS);
  assert.equal(clampMcpWaitMs(300_000), IDE_MCP_MAX_WAIT_MS);
  const runToolSchemaDesc = TOOLS.find(t => t.name === 'cli_worker_run')?.inputSchema?.properties?.waitMs?.description || '';
  assert.ok(runToolSchemaDesc.includes('150000') && runToolSchemaDesc.includes('165000'), 'MCP waitMs schema must document 150000 default and 165000 IDE MCP cap');

  const waitHintDataDir = join(tempRoot, 'wait-hint-data');
  mkdirSync(waitHintDataDir, { recursive: true });
  const runningSampleId = 'dsh_wait_hint_01';
  upsertTask({
    id: runningSampleId,
    engine: 'dsh',
    status: 'running',
    phase: 'thinking',
    step: 3,
    cwd: gitDir,
    ownerPid: process.pid,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    timeoutMs: 3_600_000
  }, waitHintDataDir);
  const waitHintRunner = createCliBridgeRunner({ dataDir: waitHintDataDir });
  const ideWaitRes = await waitHintRunner.waitForTask(runningSampleId, 50);
  assert.equal(ideWaitRes.stillRunning, true);
  assert.ok(ideWaitRes.message?.includes('waitOnly'), ideWaitRes.message);
  waitHintRunner.shutdown();

  const healthMonitor = await startMonitorServer({ port: 0, dataDir: waitHintDataDir, standaloneMode: false });
  try {
    const curHealth = await probeMonitorHealth(healthMonitor.port);
    assert.equal(curHealth.ok, true);
    assert.equal(curHealth.ticketAuth, true);
    assert.equal(curHealth.version, readPluginVersion(PLUGIN_ROOT));
    assert.ok(curHealth.scriptMtimeMs > 0);
    assert.equal(curHealth.activeTasks, 1, '/healthz must count active running task safely');
    assert.equal(isMonitorHealthCurrent(curHealth), true);
    assert.equal(isMonitorHealthCurrent({ ...curHealth, version: '1.6.1' }), false, 'Old monitor version must trigger hot-recycle check');
    assert.equal(isMonitorHealthCurrent({ ...curHealth, scriptMtimeMs: curHealth.scriptMtimeMs - 5000 }), false, 'Stale monitor script mtime must trigger hot-recycle check');
  } finally {
    await healthMonitor.close();
  }

  // 24. Stale store-lock live-PID safety & inspectDirectSubRepos total time budget guard
  const deadProbeChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  const deadSamplePid = Number(deadProbeChild.pid) || 9999999;
  const lockNow = Date.now();
  assert.equal(
    isStoreLockInfoStale({ pid: process.pid, ts: lockNow - 60_000 }, lockNow),
    false,
    'Live holder PID must NEVER be considered stale solely due to elapsed timestamp'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: deadSamplePid, ts: lockNow }, lockNow),
    true,
    'Dead holder PID must be marked stale immediately'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: 0, ts: lockNow - 20_000 }, lockNow),
    true,
    'Lock without valid PID must become stale after 15s grace window'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: 0, ts: lockNow - 1_000 }, lockNow),
    false,
    'Lock without valid PID must preserve 15s grace window'
  );
  assert.equal(
    isStoreLockInfoStale({ pid: 0, ts: 0 }, lockNow),
    true,
    'Corrupt zeroed lock payload must be marked stale immediately'
  );
  const staleLockDataDir = join(tempRoot, 'stale-lock-reclaim-dir');
  mkdirSync(staleLockDataDir, { recursive: true });
  writeFileSync(join(staleLockDataDir, '.store.lock'), JSON.stringify({ pid: deadSamplePid, ts: Date.now() }), 'utf8');
  assert.equal(withStoreLock(staleLockDataDir, () => 'reclaimed'), 'reclaimed', 'Dead-PID lock file should be reclaimed immediately');

  const subBudgetParent = join(tempRoot, 'subrepo-budget-parent');
  for (const name of ['repo-a', 'repo-b', 'repo-c']) {
    mkdirSync(join(subBudgetParent, name, '.git'), { recursive: true });
  }
  let fakeGitCalls = 0;
  const slowWaitBuf = new Int32Array(new SharedArrayBuffer(4));
  const slowGitRunner = () => {
    fakeGitCalls += 1;
    try { Atomics.wait(slowWaitBuf, 0, 0, 15); } catch {}
    return { ok: true, timedOut: false, maxBufferExceeded: false, stdout: 'main\n', stderr: '' };
  };
  const budgeted = inspectDirectSubRepos(subBudgetParent, { maxSubRepos: 12, totalBudgetMs: 20, gitRunner: slowGitRunner });
  assert.equal(budgeted.truncated, true, 'inspectDirectSubRepos must stop and mark truncated when totalBudgetMs expires');
  assert.ok(budgeted.subRepos.length < 3 && fakeGitCalls < 6, 'Budget cutoff must prevent scanning all remaining slow subRepos');
  const exactTwoDir = join(tempRoot, 'subrepo-exact-two');
  for (const name of ['r1', 'r2']) mkdirSync(join(exactTwoDir, name, '.git'), { recursive: true });
  const fastGitRunner = () => ({ ok: true, timedOut: false, maxBufferExceeded: false, stdout: '', stderr: '' });
  assert.equal(inspectDirectSubRepos(exactTwoDir, { maxSubRepos: 2, totalBudgetMs: 1000, gitRunner: fastGitRunner }).truncated, false);
  assert.equal(inspectDirectSubRepos(subBudgetParent, { maxSubRepos: 2, totalBudgetMs: 1000, gitRunner: fastGitRunner }).truncated, true);

  // 25. DSH per-model reasoningEfforts catalog parsing + safe fallback/suppression
  const effortCatalogHome = join(tempRoot, 'dsh-effort-catalog-home');
  mkdirSync(join(effortCatalogHome, '.dsh', 'profiles', 'desktop'), { recursive: true });
  mkdirSync(join(effortCatalogHome, '.dsh', 'profiles', 'headless'), { recursive: true });
  const effortYaml = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      hongchen:',
    '        models:',
    '          - id: deepseek-v4.1-flash',
    '            name: deepseek-v4.1-flash',
    '            input:',
    '              - text',
    '            reasoningEfforts:',
    '              off: null',
    '              low: low',
    '              medium: medium',
    '              high: high',
    '              max: max',
    '          - id: global:deepseek-v4.1-flash',
    '            name: global:deepseek-v4.1-flash',
    '          - id: particle-ai/particle-1:free',
    '            name: particle-ai/particle-1:free',
    '            reasoningEfforts:',
    '              off: null',
    '              high: high',
    '              xhigh: xhigh',
    '- id: agent-default-model',
    '  config:',
    '    provider: hongchen',
    '    model: deepseek-v4.1-flash',
    '    reasoningEffort: high'
  ].join('\n');
  writeFileSync(join(effortCatalogHome, '.dsh', 'profiles', 'desktop', 'cordis.patch.yml'), effortYaml, 'utf8');
  const effortCatalog = parseDshModelsCatalog(effortYaml);
  assert.equal(effortCatalog.length, 3);
  assert.deepEqual(effortCatalog[0].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max']);
  assert.deepEqual(effortCatalog[1].reasoningEfforts, []);
  assert.deepEqual(effortCatalog[2].reasoningEfforts, ['off', 'high', 'xhigh']);

  const mergedAvailable = readDshAvailableModels(effortCatalogHome);
  assert.equal(mergedAvailable[0].value, 'hongchen::deepseek-v4.1-flash');
  assert.deepEqual(mergedAvailable[0].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max']);

  // Unsupported xhigh on deepseek-v4.1-flash must map to high (matching DeepSeek effort mapping),
  // ultra -> max, minimal -> low
  const clampedFlash = resolveDshReasoningEffort('xhigh', {
    model: 'hongchen::deepseek-v4.1-flash',
    dshCatalog: effortCatalog
  });
  assert.equal(clampedFlash.effort, 'high');
  assert.equal(clampedFlash.downgraded, true);
  assert.equal(resolveDshReasoningEffort('ultra', { model: 'hongchen::deepseek-v4.1-flash', dshCatalog: effortCatalog }).effort, 'max');
  assert.equal(resolveDshReasoningEffort('minimal', { model: 'hongchen::deepseek-v4.1-flash', dshCatalog: effortCatalog }).effort, 'low');

  // Model without reasoningEfforts must suppress any non-off effort
  const suppressedGlobal = resolveDshReasoningEffort('xhigh', {
    model: 'hongchen::global:deepseek-v4.1-flash',
    dshCatalog: effortCatalog
  });
  assert.equal(suppressedGlobal.effort, '');
  assert.equal(suppressedGlobal.downgraded, true);
  assert.equal(suppressedGlobal.unsupported, true);

  // buildEngineLaunch must emit clamped effort for flash and omit reasoningEffort for global model
  const launchClamped = buildEngineLaunch({
    engine: 'dsh',
    binPath: fakeDshJs,
    runtimePath: fakeNode24,
    prompt: 'hello clamped',
    cwd: tempRoot,
    model: 'hongchen::deepseek-v4.1-flash',
    reasoningEffort: 'xhigh',
    dshCatalog: effortCatalog,
    tempDir: join(tempRoot, 'dsh-effort-tmp')
  });
  const clampedPatchText = readFileSync(launchClamped.cleanupFile, 'utf8');
  assert.ok(clampedPatchText.includes('reasoningEffort: "high"'), `Expected clamped reasoningEffort "high", got:\n${clampedPatchText}`);

  const launchSuppressed = buildEngineLaunch({
    engine: 'dsh',
    binPath: fakeDshJs,
    runtimePath: fakeNode24,
    prompt: 'hello suppressed',
    cwd: tempRoot,
    model: 'hongchen::global:deepseek-v4.1-flash',
    reasoningEffort: 'xhigh',
    dshCatalog: effortCatalog,
    tempDir: join(tempRoot, 'dsh-effort-tmp')
  });
  const suppressedPatchText = readFileSync(launchSuppressed.cleanupFile, 'utf8');
  assert.ok(!suppressedPatchText.includes('reasoningEffort:'), `Expected omitted reasoningEffort for model without reasoningEfforts, got:\n${suppressedPatchText}`);

  // writeSettings accepts 'max' as a valid DSH effort and keeps max > xhigh ordering across store, MCP & monitor UI
  const maxEffortCfg = writeSettings({ dshReasoningEffort: 'max' }, routeDataDir);
  assert.equal(maxEffortCfg.dshReasoningEffort, 'max');
  assert.ok(VALID_DSH_EFFORTS.indexOf('xhigh') < VALID_DSH_EFFORTS.indexOf('max'), 'VALID_DSH_EFFORTS must order xhigh before max');
  const runEffortEnum = TOOLS.find(t => t.name === 'cli_worker_run')?.inputSchema?.properties?.reasoningEffort?.enum || [];
  assert.ok(runEffortEnum.indexOf('xhigh') >= 0 && runEffortEnum.indexOf('xhigh') < runEffortEnum.indexOf('max'), 'cli_worker_run reasoningEffort enum must order xhigh before max');

  // 26. [ASK_MAIN] clarification protocol: line-start detection, dedicated orchestratorHint, escalation precedence, MCP list & monitor UI badge
  assert.equal(detectAskMainSignal('[ASK_MAIN]\n1. 请确认用方案 A 还是方案 B？'), true);
  assert.equal(detectAskMainSignal('**[ASK_MAIN]** 需要确认接口字段命名'), true);
  assert.equal(detectAskMainSignal('> [ask_main] 是否允许修改现有表结构？'), true);
  assert.equal(detectAskMainSignal('已完成修改，并在 runner.mjs 中新增了 [ASK_MAIN] 澄清协议支持。'), false, 'Inline prose mentioning [ASK_MAIN] must NOT false-trigger needsInput');
  assert.equal(detectAskMainSignal('normal completion output'), false);

  const askDataDir = join(tempRoot, 'ask-main-data');
  const askRunner = createCliBridgeRunner({ dataDir: askDataDir });
  try {
    const askRes = await askRunner.runTask({ worker: 'agy', prompt: '#要提问', cwd: gitDir, waitMs: 10_000 });
    assert.equal(askRes.status, 'completed');
    assert.equal(askRes.needsInput, true);
    assert.equal(askRes.escalated, false);
    assert.ok(askRes.orchestratorHint.includes('停下来问问题') && askRes.orchestratorHint.includes(askRes.sessionId));
    const stuck = await askRunner.runTask({ worker: 'agy', prompt: '#卡住', cwd: gitDir, waitMs: 10_000 });
    assert.equal(stuck.escalated, true);
    assert.equal(stuck.needsInput, false);
    assert.ok(stuck.orchestratorHint.includes('亲自接手'));
    const askMcp = createBridgeMcpServer({ dataDir: askDataDir });
    const listed = JSON.parse((await askMcp.handleToolCall('cli_list_engines', {})).content[0].text).recentTasks;
    assert.equal(listed.find(t => t.id === askRes.id)?.needsInput, true);
    assert.equal(listed.find(t => t.id === stuck.id)?.escalated, true);
    askMcp.shutdown();
  } finally {
    askRunner.shutdown();
  }

  console.log(`[PASS] 自检 26 项全过（检测程序用时 ${elapsed}ms）`);
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
