/**
 * 安装的后半段，三个系统共用：
 * 1. 装了 Claude Code 就把插件装进去；2. 放一个 cobblers 命令；3. 报告还差什么。
 * 只写当前用户自己的目录，不需要管理员权限。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnSpec, detectAllEngines, findBinaryOnPath } from '../lib/adapters.mjs';
import { readPluginVersion, writeSettings } from '../lib/store.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const win = process.platform === 'win32';
const say = t => process.stdout.write(`${t}\n`);

function claude(bin, ...args) {
  const s = buildSpawnSpec(bin, args);
  return execFileSync(s.command, s.args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000, windowsHide: true, shell: s.useShell, windowsVerbatimArguments: Boolean(s.verbatimArgs), env: { ...process.env, ...s.extraEnv } });
}

function installClaudePlugin() {
  const bin = findBinaryOnPath('claude');
  if (!bin) { say('[跳过] 没找到 Claude Code。以后装了它，重新运行一次安装就行。'); return; }
  try {
    try { claude(bin, 'plugin', 'marketplace', 'add', root); } catch { claude(bin, 'plugin', 'marketplace', 'update', 'three-cobblers'); }
    // 已经装过就先卸掉旧的，否则不会更新
    try { claude(bin, 'plugin', 'uninstall', 'three-cobblers@three-cobblers', '--keep-data'); } catch {}
    claude(bin, 'plugin', 'install', 'three-cobblers@three-cobblers');
    say('[OK] 已装进 Claude Code。重新打开 Claude Code 后生效。');
  } catch (err) {
    say(`[注意] 没能自动装进 Claude Code：${String(err.stderr || err.message).trim().split('\n')[0]}`);
    say(`       手动装：在 Claude Code 里运行 /plugin marketplace add ${root}`);
    say('       然后运行 /plugin install three-cobblers@three-cobblers');
  }
}

function installCommand() {
  const boot = join(root, 'scripts', 'node-bootstrap.cjs');
  const cli = join(root, 'scripts', 'cli-bridge-cli.mjs');
  const npmDir = win && process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '';
  const dir = win ? (npmDir && existsSync(npmDir) ? npmDir : join(homedir(), '.three-cobblers', 'bin')) : join(homedir(), '.local', 'bin');
  mkdirSync(dir, { recursive: true });
  if (win) {
    writeFileSync(join(dir, 'cobblers.cmd'), `@echo off\r\nchcp 65001 >nul\r\nnode "${boot}" "${cli}" %*\r\n`, 'utf8');
  } else {
    const q = s => `'${s.replace(/'/g, `'\\''`)}'`;
    const file = join(dir, 'cobblers');
    writeFileSync(file, `#!/bin/sh\nexec node ${q(boot)} ${q(cli)} "$@"\n`, 'utf8');
    chmodSync(file, 0o755);
  }
  const onPath = (process.env.PATH || process.env.Path || '').split(delimiter).some(p => p && resolve(p) === resolve(dir));
  say(`[OK] 已放好 cobblers 命令：${dir}`);
  if (!onPath) say(win ? `[注意] 这个文件夹不在 PATH 里，要自己加，或者直接双击 start.cmd` : `[注意] 这个文件夹不在 PATH 里。把这行加进 ~/.zshrc 或 ~/.bashrc：export PATH="$HOME/.local/bin:$PATH"`);
}

say(`\n--- 三个臭皮匠 v${readPluginVersion()} ---`);
installCommand();
installClaudePlugin();
try { writeSettings({}); } catch {} // 按你之前的设置重新生成规则文件

const have = detectAllEngines({ force: true });
const row = (id, what, how) => say(have[id]?.installed ? `[OK] ${what}：已装` : `[还没装] ${what}：${how}`);
say('\n--- 干活的 AI，至少装一个 ---');
row('agy', 'Gemini（agy），做画面和图片', win ? 'irm https://antigravity.google/cli/install.ps1 | iex，装完运行一次 agy 登录' : 'curl -fsSL https://antigravity.google/cli/install.sh | bash，装完运行一次 agy 登录');
row('dsh', 'DeepSeek（dsh），写代码和体力活', 'npm install -g @deepseek-ai/dsh（需要 Node 24.22.3 以上），装完运行 dsh web 配好模型');
const others = Object.entries(have).filter(([id, e]) => e.installed && !['agy', 'dsh'].includes(id)).map(([, e]) => e.name);
if (others.length) say(`[OK] 也能用：${others.join('、')}`);
let git = '';
try { git = execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true }); } catch {}
if (!git) say('[还没装] Git：自动存档和“换回旧版”要用它，请先装 https://git-scm.com');
say('\n装好了。打开控制台：运行 cobblers，或者双击 start 文件。');
