import { spawn } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findBinaryOnPath, syncDshHeadlessConfig } from '../../lib/adapters.mjs';
import { handleConsoleRequest, readConsoleImage } from '../../lib/console.mjs';
import { createCliBridgeRunner } from '../../lib/runner.mjs';
import { renderConsole } from './console-page.mjs';
import { clearFinishedTasks, consumeDashboardTicket, isProcessAlive, projectFor, readPluginVersion, readState, resetUsageStats, resolveDataDir, writeSettings } from '../../lib/store.mjs';

process.stdout?.on?.('error', () => {});
process.stderr?.on?.('error', () => {});

const MONITOR_FILE = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(MONITOR_FILE), '..', '..');
const MONITOR_VERSION = readPluginVersion(PLUGIN_ROOT);
let MONITOR_SCRIPT_MTIME_MS = 0;
try {
  MONITOR_SCRIPT_MTIME_MS = Math.round(statSync(MONITOR_FILE).mtimeMs);
} catch {}

function pickFolderNativeDialog() {
  return new Promise(resolvePick => {
    if (process.platform === 'win32') {
      const psScript = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
        'Add-Type -AssemblyName System.Windows.Forms',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = "选择项目文件夹"',
        '$dlg.ShowNewFolderButton = $true',
        '$top = New-Object System.Windows.Forms.Form',
        '$top.TopMost = $true',
        'if ($dlg.ShowDialog($top) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
        '$top.Dispose()'
      ].join('; ');
      const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-Command', psScript], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => { out += d; });
      child.once('error', () => resolvePick(''));
      child.once('close', () => resolvePick(out.trim()));
      return;
    }
    if (process.platform === 'darwin') {
      const child = spawn('osascript', ['-e', 'POSIX path of (choose folder with prompt "选择项目文件夹")'], {
        stdio: ['ignore', 'pipe', 'ignore']
      });
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', d => { out += d; });
      child.once('error', () => resolvePick(''));
      child.once('close', () => resolvePick(out.trim()));
      return;
    }
    // Linux：GNOME 用 zenity，KDE 用 kdialog，都没有就让用户自己粘贴路径
    const zenity = findBinaryOnPath('zenity');
    const bin = zenity || findBinaryOnPath('kdialog');
    if (!bin || !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) { resolvePick(''); return; }
    const child = spawn(bin, zenity ? ['--file-selection', '--directory', '--title=选择文件夹'] : ['--getexistingdirectory', homedir()], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    child.once('error', () => resolvePick(''));
    child.once('close', () => resolvePick(out.trim()));
  });
}

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', err => fail(err));
  });
}

const GET_ROUTES = new Set(['/api/status', '/api/console', '/api/quota', '/api/diff', '/api/text']);

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isAllowedHost(req) {
  const rawHost = String(req.headers.host || '').trim().toLowerCase();
  if (!rawHost) return false;
  try {
    const u = new URL(`http://${rawHost}`);
    return LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

function isAllowedOrigin(req) {
  const rawOrigin = String(req.headers.origin || '').trim();
  if (rawOrigin && rawOrigin !== 'null' && !rawOrigin.startsWith('vscode-webview://') && !rawOrigin.startsWith('file://')) {
    try {
      const u = new URL(rawOrigin);
      if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site' && !req.headers['x-sidecar-token']) {
    return false;
  }
  return true;
}

export async function handleMonitorApiRequest({ route, body = {}, runner, dataDir = resolveDataDir() }) {
  const cleanRoute = String(route || '').trim();
  const pathname = cleanRoute.split('?')[0];

  const handled = await handleConsoleRequest({ route: cleanRoute, body, runner, dataDir });
  if (handled) return handled;

  if (pathname === '/api/status') {
    return { status: 200, data: { ...runner.listStatus({ forceProbe: cleanRoute.includes('force=1') }), version: MONITOR_VERSION } };
  }

  if (pathname === '/api/pick-folder') {
    const picked = await pickFolderNativeDialog();
    return { status: 200, data: { ok: true, path: picked || '' } };
  }

  if (pathname === '/api/settings') {
    try {
      const saved = writeSettings(body, dataDir);
      return { status: 200, data: { ok: true, settings: saved } };
    } catch (err) {
      return { status: 400, data: { ok: false, error: err?.message || String(err) } };
    }
  }

  if (pathname === '/api/sync-dsh') {
    const result = syncDshHeadlessConfig();
    return { status: result.ok ? 200 : 400, data: result };
  }

  if (pathname === '/api/stop') {
    const result = runner.stopTask(body?.taskId);
    return { status: result.ok ? 200 : 404, data: result };
  }

  if (pathname === '/api/clear') {
    return { status: 200, data: { ok: true, remaining: clearFinishedTasks(dataDir) } };
  }

  if (pathname === '/api/stats/reset') {
    return { status: 200, data: { ok: true, stats: resetUsageStats(dataDir) } };
  }

  if (pathname === '/api/run') {
    const cwd = String(body?.cwd || '').trim();
    if (!cwd) return { status: 400, data: { ok: false, code: 'invalid-cwd', error: '先选一个文件夹' } };
    // 直接派的小活也顺手把人选记下来，下次不用再选
    if (body.worker && !projectFor(cwd, dataDir)?.worker) await handleConsoleRequest({ route: '/api/project/crew', body: { cwd, worker: body.worker }, runner, dataDir });
    const result = await runner.runTask({ worker: body.worker, prompt: body.prompt, cwd, role: body.role || '小活', async: true });
    return { status: result.ok ? 200 : 400, data: result };
  }

  return { status: 404, data: { ok: false, error: 'Not found' } };
}

function parseCookieValue(cookieHeader, name) {
  if (!cookieHeader || typeof cookieHeader !== 'string') return '';
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim();
    }
  }
  return '';
}

export function startMonitorServer({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.THREE_COBBLERS_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  dataDir = resolveDataDir()
} = {}) {
  const runner = createCliBridgeRunner({ dataDir });
  const preloadJs = findPreloadJs(process.env);
  const injectedToken = typeof token === 'string' ? token.trim() : '';
  const standaloneMode = !injectedToken;
  let effectiveToken = injectedToken;
  if (!effectiveToken) {
    if (Number.isInteger(port) && port > 0) {
      const tokenFile = join(dataDir, 'standalone-token.txt');
      try {
        if (existsSync(tokenFile)) {
          const savedTok = readFileSync(tokenFile, 'utf8').trim();
          if (savedTok.length >= 32) effectiveToken = savedTok;
        }
        if (!effectiveToken) {
          effectiveToken = randomBytes(24).toString('hex');
          mkdirSync(dataDir, { recursive: true });
          writeFileSync(tokenFile, effectiveToken, { encoding: 'utf8', mode: 0o600 });
        }
        try { chmodSync(tokenFile, 0o600); } catch {}
      } catch {
        effectiveToken = randomBytes(24).toString('hex');
      }
    } else {
      effectiveToken = randomBytes(24).toString('hex');
    }
  }

  const SESSION_COOKIE_NAME = 'three_cobblers_sess';
  const expectedSessionCookie = createHmac('sha256', effectiveToken)
    .update('three-cobblers-cookie-v1')
    .digest('hex');
  const buildSessionCookieHeader = () => `${SESSION_COOKIE_NAME}=${expectedSessionCookie}; HttpOnly; SameSite=Strict; Path=/`;

  const verifyToken = candidate => {
    const a = Buffer.from(String(candidate || ''), 'utf8');
    const b = Buffer.from(effectiveToken, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const verifySessionCookie = req => {
    const rawCookie = req.headers.cookie;
    const cookieStr = Array.isArray(rawCookie) ? rawCookie.join('; ') : String(rawCookie || '');
    const candidate = parseCookieValue(cookieStr, SESSION_COOKIE_NAME);
    if (!candidate) return false;
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(expectedSessionCookie, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const authorized = (req, url) => {
    if (req.method === 'GET' && (url.pathname === '/preload.js' || url.pathname === '/' || url.pathname === '/healthz')) {
      return true;
    }
    const rawHeader = req.headers['x-sidecar-token'];
    const headerToken = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (headerToken && verifyToken(headerToken)) {
      return true;
    }
    if (req.method === 'GET') {
      if (verifySessionCookie(req)) return true;
      return verifyToken(url.searchParams.get('token'));
    }
    if (verifySessionCookie(req)) {
      const secSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
      if (secSite && secSite !== 'same-origin' && secSite !== 'none') {
        return false;
      }
      const hasCustomHdr = String(req.headers['x-requested-with'] || '').trim().toLowerCase() === 'cobblers'
        || Object.hasOwn(req.headers, 'x-sidecar-token')
        || String(req.headers['content-type'] || '').toLowerCase().includes('application/json');
      return hasCustomHdr && isAllowedOrigin(req);
    }
    return false;
  };

  const server = createServer(async (req, res) => {
    if (!isAllowedHost(req) || !isAllowedOrigin(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden origin or host' }));
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${port || 80}`);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('ticket')) {
      const ticket = url.searchParams.get('ticket') || '';
      if (consumeDashboardTicket(ticket, dataDir)) {
        res.writeHead(302, {
          'Set-Cookie': buildSessionCookieHeader(),
          'Location': '/',
          'Cache-Control': 'no-store'
        });
        res.end();
        return;
      }
      const wantsJson = String(req.headers.accept || '').includes('application/json');
      res.writeHead(401, {
        'Content-Type': wantsJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(
        wantsJson
          ? JSON.stringify({
              ok: false,
              code: 'invalid-ticket',
              error: '一次性登录链接已过期或已使用，请重新调用 cobblers_dashboard 获取新链接'
            })
          : '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><title>链接已失效 · 三个臭皮匠</title></head><body style="background:#0b0d13;color:#fecdd3;font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',\'Microsoft YaHei\',sans-serif;padding:36px;"><h3>一次性登录链接已过期或已使用</h3><p style="margin-top:8px;color:#9aa6be;">一次性登录链接已过期或已使用，请重新调用 <code>cobblers_dashboard</code> 获取新链接。</p></body></html>'
      );
      return;
    }

    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/_sidecar/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ response: {} }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/healthz') {
      let activeTasks = 0;
      try {
        const st = readState(dataDir);
        activeTasks = Array.isArray(st?.tasks)
          ? st.tasks.filter(t => t && (t.status === 'running' || t.status === 'retrying')).length
          : 0;
      } catch {}
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        ticketAuth: true,
        version: MONITOR_VERSION,
        scriptMtimeMs: MONITOR_SCRIPT_MTIME_MS,
        activeTasks
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs || '// standalone mode');
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/image') {
      const img = await readConsoleImage(url.searchParams, dataDir).catch(() => null);
      if (!img) { res.writeHead(404).end(); return; }
      res.writeHead(200, {
        'Content-Type': img.type, 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox"
      });
      res.end(img.data);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const hasValidQueryToken = url.searchParams.has('token') && verifyToken(url.searchParams.get('token'));
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        ...(hasValidQueryToken ? { 'Set-Cookie': buildSessionCookieHeader() } : {})
      });
      res.end(renderConsole());
      return;
    }

    if (req.method === 'GET' && GET_ROUTES.has(url.pathname)) {
      const apiRes = await handleMonitorApiRequest({
        route: url.pathname + url.search,
        body: {},
        runner,
        dataDir
      });
      res.writeHead(apiRes.status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(apiRes.data));
      return;
    }

    if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
      try {
        const maxBytes = url.pathname === '/api/run' ? (512 * 1024) : (64 * 1024);
        const body = await readJsonBody(req, maxBytes);
        const apiRes = await handleMonitorApiRequest({
          route: url.pathname,
          body,
          runner,
          dataDir
        });
        res.writeHead(apiRes.status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(apiRes.data));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    const listenPort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : listenPort;
      const monitorPidFile = join(dataDir, 'standalone-monitor.json');
      if (standaloneMode && listenPort > 0) {
        try {
          mkdirSync(dataDir, { recursive: true });
          writeFileSync(monitorPidFile, JSON.stringify({ pid: process.pid, port: boundPort, startedAt: Date.now() }, null, 2), 'utf8');
        } catch {}
      }
      resolveStart({
        port: boundPort,
        token: effectiveToken,
        standaloneMode,
        close: () => new Promise(done => {
          if (standaloneMode && listenPort > 0) {
            try {
              if (existsSync(monitorPidFile)) {
                const cur = JSON.parse(readFileSync(monitorPidFile, 'utf8'));
                if (Number(cur?.pid) === process.pid) unlinkSync(monitorPidFile);
              }
            } catch {}
          }
          runner.shutdown();
          server.close(() => done());
        })
      });
    });
  });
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

if (isMainModule()) {
  // Parse optional CLI `--port <num>` for standalone testing
  const portArgIdx = process.argv.indexOf('--port');
  const cliPort = portArgIdx >= 0 ? Number(process.argv[portArgIdx + 1]) : 0;
  const targetPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || cliPort || process.env.THREE_COBBLERS_PORT || 0);

  if (targetPort > 0) {
    const started = await startMonitorServer({ port: targetPort });
    if (cliPort > 0 || started.standaloneMode) {
      try {
        process.stdout.write(`三个臭皮匠 面板已启动: http://127.0.0.1:${started.port}/?token=${started.token}\n`);
      } catch {}
    }
    const stop = async () => {
      await started.close();
      process.exit(0);
    };
    // Auto-exit on self file update when managed by Antigravity (`restart_policy: "always"`) so UI hot-reloads
    if (!started.standaloneMode && cliPort === 0) {
      const selfFile = fileURLToPath(import.meta.url);
      let bootMtime = 0;
      try { bootMtime = statSync(selfFile).mtimeMs; } catch {}
      if (bootMtime > 0) {
        setInterval(() => {
          try {
            if (statSync(selfFile).mtimeMs > bootMtime + 50) void stop();
          } catch {}
        }, 2500).unref?.();
      }
    }
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const bootstrapParentPid = Number(process.env.THREE_COBBLERS_BOOTSTRAP_PARENT_PID || 0);
    if (bootstrapParentPid > 0 && bootstrapParentPid !== process.pid) {
      setInterval(() => {
        if (!isProcessAlive(bootstrapParentPid)) void stop();
      }, 2500).unref?.();
    }
  } else {
    // Keep alive quietly if launched without a web port
    const keep = setInterval(() => {}, 60_000);
    process.once('SIGINT', () => { clearInterval(keep); process.exit(0); });
    process.once('SIGTERM', () => { clearInterval(keep); process.exit(0); });
  }
}
