#!/usr/bin/env node
/**
 * Zero-dependency CLI entry point for Skill-only hosts & installers.
 * Invoke via: node scripts/node-bootstrap.cjs scripts/cli-bridge-cli.mjs <command> [options]
 */

import {
  findDshDesktopInstallation,
  inspectDshConfig,
  inspectWorkspaceDiff,
  syncDshHeadlessConfig
} from '../lib/adapters.mjs';
import { listWorkers } from '../lib/crew.mjs';
import { createCliBridgeRunner, MAX_WAIT_MS } from '../lib/runner.mjs';
import { resolveDataDir } from '../lib/store.mjs';

function parseCliFlags(argv) {
  const opts = {};
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
      } else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
        opts[a.slice(2)] = argv[++i];
      } else {
        opts[a.slice(2)] = 'true';
      }
    } else {
      positionals.push(a);
    }
  }
  return { opts, positionals };
}

async function runUntilSettled(runner, params) {
  let res = await runner.runTask({ ...params, waitMs: MAX_WAIT_MS });
  while (res?.stillRunning && res.id) {
    res = await runner.waitForTask(res.id, MAX_WAIT_MS);
  }
  return res;
}

async function main() {
  const [cmd = '', ...rest] = process.argv.slice(2);
  const { opts, positionals } = parseCliFlags(rest);
  const dataDir = resolveDataDir(opts['data-dir'] || '');

  if (!cmd || cmd === 'dashboard' || cmd === 'open') {
    const { ensureStandaloneDashboardUrl } = await import('./cli-bridge-mcp.mjs');
    const r = await ensureStandaloneDashboardUrl(dataDir, { autoSpawn: true, openBrowser: opts['no-open'] !== 'true', issueTicket: true });
    if (!r.alive) {
      process.stdout.write('控制台没能启动。请运行 cobblers engines，看看有没有报错。\n');
      process.exitCode = 1;
    } else if (r.opened) {
      process.stdout.write('已经在浏览器里打开控制台，关掉终端也不影响。\n没弹出来的话，运行 cobblers dashboard --no-open，自己复制链接打开。\n');
    } else {
      process.stdout.write(`在浏览器里打开这个链接，90 秒内有效，只能用一次：\n${r.ticketUrl}\n`);
    }
    return;
  }

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write([
      '三个臭皮匠 / Three Cobblers',
      '',
      '用法：cobblers <命令> [选项]',
      '',
      '  （不写命令）                 打开控制台',
      '  dashboard [--no-open]       同上；--no-open 只给链接，不弹浏览器',
      '  engines                     这台电脑上谁能干活',
      '  run --cwd <文件夹> --prompt <任务> [--worker <agy|dsh|hy4…>] [--image] [--verify <命令>] [--session <会话>] [--permission <档位>] [--timeout-min <分钟>]',
      '  review --cwd <文件夹>        只看不改，审查当前改动',
      '  diff --cwd <文件夹>          看改了什么',
      '  stop --task <任务编号>       停下',
      '  install-sync                把 dsh 里配好的模型同步给后台用'
    ].join('\n') + '\n');
    return;
  }

  if (cmd === 'dsh-desktop') {
    process.stdout.write(JSON.stringify(findDshDesktopInstallation()) + '\n');
    return;
  }

  if (cmd === 'install-sync') {
    const info = inspectDshConfig();
    if (!info.headlessConfigured && info.syncSource) {
      process.stdout.write(JSON.stringify(syncDshHeadlessConfig()) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ skipped: true, configured: info.headlessConfigured, model: info.activeModel }) + '\n');
    }
    return;
  }

  if (cmd === 'diff') {
    const res = inspectWorkspaceDiff({
      cwd: opts.cwd || positionals[0] || process.cwd(),
      file: opts.file || '',
      maxChars: opts['max-chars'] ? Number(opts['max-chars']) : 24_000
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const runner = createCliBridgeRunner({ dataDir });
  try {
    if (cmd === 'engines') {
      const status = runner.listStatus({ forceProbe: opts.force === 'true' });
      const workers = listWorkers(status.engines);
      if (opts.json === 'true') process.stdout.write(JSON.stringify({ workers, settings: status.settings, stats: status.stats }, null, 2) + '\n');
      else process.stdout.write(workers.length ? `能干活的 AI：\n${workers.map(w => `  ${w.label}${w.detail ? `（${w.detail}）` : ''}  编号 ${w.id}`).join('\n')}\n` : '还没装能干活的 AI。至少装一个：谷歌 AI（agy）或 DeepSeek（dsh）。\n');
      return;
    }

    if (cmd === 'stop') {
      const res = runner.stopTask(opts.task || opts.id || positionals[0] || '');
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'run' || cmd === 'review') {
      const prompt = opts.prompt || positionals.join(' ');
      const rawTimeoutMs = opts.timeout ? Number(opts.timeout) : (opts['timeout-min'] ? Number(opts['timeout-min']) * 60_000 : undefined);
      const res = await runUntilSettled(runner, {
        worker: opts.worker || '',
        image: opts.image === 'true',
        preset: cmd === 'review' ? 'review' : (opts.preset || ''),
        prompt,
        cwd: opts.cwd || process.cwd(),
        role: opts.role || '',
        permission: opts.permission || '',
        reasoningEffort: opts.effort || '',
        sessionId: opts.session || opts['session-id'] || '',
        ...(opts.verify !== undefined ? { verify: opts.verify === 'true' ? '' : opts.verify } : {}),
        ...(Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? { timeoutMs: rawTimeoutMs } : {})
      });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      if (!res.ok) process.exitCode = 1;
      return;
    }

    process.stderr.write(`Unknown command: ${cmd}\n`);
    process.exitCode = 1;
  } finally {
    runner.shutdown();
  }
}

main().catch(err => {
  process.stderr.write(`[cli-bridge-cli] ${err?.message || err}\n`);
  process.exit(1);
});
