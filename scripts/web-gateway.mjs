#!/usr/bin/env node
/**
 * 网页版大模型的接口（SSE 版 MCP）。
 *
 * 浏览器扩展连到这里，这里再转给本机的「文件」和「三个臭皮匠」两个服务。
 * 只有带钥匙的地址才能用：别的网页就算知道端口号，也连不进来。
 *
 *   GET  /sse?key=…                  建立连接
 *   POST /message?key=…&session=…    发请求，结果从上面的连接返回
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { buildSpawnSpec, killProcessTree } from '../lib/adapters.mjs';
import { readPluginVersion, resolveDataDir } from '../lib/store.mjs';

const MAX_BODY = 4 * 1024 * 1024;
const MAX_SESSIONS = 8;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 钥匙存在数据目录，只有本人能读；重启不变，不用反复改扩展设置 */
export function readWebKey(dataDir = resolveDataDir(), { rotate = false } = {}) {
  const file = join(dataDir, 'web-key.txt');
  if (!rotate && existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{32,}$/.test(saved)) return saved;
  }
  const key = randomBytes(20).toString('hex');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(file, key, { encoding: 'utf8', mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return key;
}

const sameKey = (a, b) => timingSafeEqual(
  createHash('sha256').update(String(a || '')).digest(),
  createHash('sha256').update(String(b)).digest()
);

/** 一个走标准输入输出的 MCP 子服务 */
class Upstream {
  constructor(name, conf) {
    this.name = name;
    this.conf = conf;
    this.pending = new Map();
    this.seq = 0;
    this.tools = [];
    this.error = '';
  }

  async start() {
    const spec = /\.(cmd|bat)$/i.test(this.conf.command)
      ? buildSpawnSpec(this.conf.command, this.conf.args)
      : { command: this.conf.command, args: this.conf.args, useShell: false };
    this.child = spawn(spec.command, spec.args, {
      env: { ...process.env, ...this.conf.env }, shell: spec.useShell, windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.verbatimArgs), detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'inherit']
    });
    const dead = why => {
      this.error = why;
      for (const p of this.pending.values()) p.reject(new Error(`${this.name} 服务停了：${why}`));
      this.pending.clear();
    };
    this.child.on('error', err => dead(err.message));
    this.child.on('exit', code => dead(`退出码 ${code}`));
    this.child.stdin.on('error', () => {});
    createInterface({ input: this.child.stdout }).on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method && msg.id !== undefined) {
        // 子服务反过来问客户端的请求（例如 roots/list），网页端不支持，明确回绝
        this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Not supported' } });
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { rpc: msg.error }));
      else p.resolve(msg.result);
    });
    await this.call('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'three-cobblers-gateway', version: '1' } });
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.tools = (await this.call('tools/list', {})).tools || [];
  }

  write(obj) { try { this.child.stdin.write(`${JSON.stringify(obj)}\n`); } catch {} }

  call(method, params) {
    if (this.error) return Promise.reject(new Error(`${this.name} 服务不可用：${this.error}`));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  stop() { if (this.child?.pid) { try { killProcessTree(this.child.pid); } catch {} } }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startGateway({ servers, port, key, onLog = () => {} }) {
  const ups = Object.entries(servers).map(([n, c]) => new Upstream(n, c));
  await Promise.all(ups.map(u => u.start().catch(err => { u.error = err.message; onLog(`[${u.name}] 没能启动：${err.message}`); })));
  if (ups.every(u => u.error)) {
    for (const u of ups) u.stop();
    throw new Error(ups.map(u => `${u.name}: ${u.error}`).join('；'));
  }
  const sessions = new Map();

  async function handle(msg) {
    const { method, params = {} } = msg;
    if (method === 'initialize') {
      return {
        protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'three-cobblers', version: readPluginVersion() }
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') {
      return { tools: ups.filter(u => !u.error).flatMap(u => u.tools.map(t => ({ ...t, name: `${u.name}.${t.name}` }))) };
    }
    if (method === 'tools/call') {
      const name = String(params.name || '');
      const up = ups.find(u => name.startsWith(`${u.name}.`));
      const tool = up?.tools.find(t => `${up.name}.${t.name}` === name);
      if (!tool) throw Object.assign(new Error(`Unknown tool: ${name}`), { rpc: { code: -32602, message: `Unknown tool: ${name}` } });
      return up.call('tools/call', { ...params, name: tool.name });
    }
    if (method === 'resources/list') return { resources: [] };
    if (method === 'prompts/list') return { prompts: [] };
    throw Object.assign(new Error(method), { rpc: { code: -32601, message: `Method not found: ${method}` } });
  }

  const server = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { res.writeHead(400).end(); return; }
    // 防 DNS 重绑定：只认本机地址
    let host = '';
    try { host = new URL(`http://${req.headers.host}`).hostname; } catch {}
    if (!LOOPBACK.has(host)) { res.writeHead(403).end(); return; }
    // 没钥匙的请求不给任何跨域头，网页连响应内容都读不到
    if (!sameKey(url.searchParams.get('key'), key)) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' }).end('缺少钥匙，或钥匙不对。请从控制台复制完整地址。');
      return;
    }
    const origin = req.headers.origin;
    const cors = origin ? {
      'Access-Control-Allow-Origin': origin, Vary: 'Origin',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || 'content-type',
      ...(req.headers['access-control-request-private-network'] ? { 'Access-Control-Allow-Private-Network': 'true' } : {})
    } : {};
    if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }

    if (req.method === 'GET' && url.pathname === '/sse') {
      if (sessions.size >= MAX_SESSIONS) sessions.values().next().value.end();
      const id = randomBytes(16).toString('hex');
      res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
      res.write(`event: endpoint\ndata: /message?key=${key}&session=${id}\n\n`);
      sessions.set(id, res);
      const beat = setInterval(() => res.write(': keep-alive\n\n'), 20_000);
      res.on('close', () => { clearInterval(beat); sessions.delete(id); });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/message') {
      const out = sessions.get(url.searchParams.get('session'));
      if (!out) { res.writeHead(404, cors).end('session not found'); return; }
      let msg;
      try { msg = JSON.parse(await readBody(req)); } catch { res.writeHead(400, cors).end('bad json'); return; }
      res.writeHead(202, cors).end('Accepted');
      for (const m of Array.isArray(msg) ? msg : [msg]) {
        if (!m || typeof m !== 'object' || m.id === undefined || !m.method) continue;
        const reply = await handle(m).then(
          result => ({ jsonrpc: '2.0', id: m.id, result }),
          err => ({ jsonrpc: '2.0', id: m.id, error: err.rpc || { code: -32603, message: err.message } })
        );
        if (!out.writableEnded) out.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
      }
      return;
    }
    res.writeHead(404, cors).end();
  });

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  return {
    port: server.address().port,
    tools: () => ups.flatMap(u => u.tools.map(t => `${u.name}.${t.name}`)),
    close: () => new Promise(done => {
      for (const s of sessions.values()) s.end();
      for (const u of ups) u.stop();
      server.close(done);
      server.closeAllConnections?.();
    })
  };
}

const isMain = () => {
  try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; }
};
if (isMain()) {
  const arg = n => process.argv[process.argv.indexOf(n) + 1];
  const conf = JSON.parse(readFileSync(arg('--config'), 'utf8'));
  startGateway({ servers: conf.mcpServers, port: Number(arg('--port')) || 3016, key: readWebKey(), onLog: t => process.stderr.write(`${t}\n`) })
    .then(g => {
      const bye = () => g.close().then(() => process.exit(0));
      process.once('SIGINT', bye);
      process.once('SIGTERM', bye);
    })
    .catch(err => { process.stderr.write(`[网页接口] 启动失败：${err.message}\n`); process.exit(1); });
}
