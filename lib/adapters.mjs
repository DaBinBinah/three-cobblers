import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join, relative, resolve } from 'node:path';

/** 能动手干活的两个程序：谷歌 AI 自带一套；DeepSeek、混元等模型共用 dsh */
export const ENGINE_META = Object.freeze({
  agy: { id: 'agy', name: 'Antigravity CLI', shortName: '谷歌 AI', description: '反重力的命令行，能写代码、做画面、生成图片' },
  dsh: { id: 'dsh', name: 'DeepSeek Harness', shortName: 'DeepSeek', description: 'DeepSeek 官方命令行，也能换成混元、GLM 等其他模型' }
});

export const SUPPORTED_ENGINES = Object.freeze(Object.keys(ENGINE_META));

function collectModernNodeBinDirsFromRoots(roots, subSegments, isWin) {
  const candidates = [];
  for (const root of [...new Set(roots.filter(Boolean))]) {
    try {
      if (!existsSync(root)) continue;
      for (const name of readdirSync(root)) {
        const m = name.match(/^v?(\d+)\.(\d+)\.(\d+)$/);
        if (!m) continue;
        const major = Number(m[1]);
        if (major < 20) continue;
        const dir = join(root, name, ...subSegments);
        if (existsSync(dir)) {
          candidates.push({ dir, ver: [major, Number(m[2]), Number(m[3])] });
        }
      }
    } catch {}
  }
  candidates.sort((a, b) => (b.ver[0] - a.ver[0]) || (b.ver[1] - a.ver[1]) || (b.ver[2] - a.ver[2]));
  return candidates.map(c => c.dir);
}

/**
 * Discover installed Node >= 20 directories under NVM / fnm / Volta / mise / asdf / n / Homebrew, sorted newest version first.
 * Keeps modern AI CLIs (`agy`, `dsh`) and bridge daemons working seamlessly even
 * when the user runs `nvm use 10` / `nvm use 14` in a terminal for legacy frontend projects.
 */
function getModernNvmDirs(env = process.env, home = homedir()) {
  const isWin = process.platform === 'win32';
  const nvmRoots = isWin
    ? [env.NVM_HOME, env.APPDATA && join(env.APPDATA, 'nvm'), 'D:\\nvm', 'C:\\nvm', join(home, 'nvm')]
    : [env.NVM_DIR && join(env.NVM_DIR, 'versions', 'node'), join(home, '.nvm', 'versions', 'node')];
  const fnmRoots = isWin
    ? [env.FNM_DIR && join(env.FNM_DIR, 'node-versions'), env.APPDATA && join(env.APPDATA, 'fnm', 'node-versions'), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'fnm', 'node-versions'), join(home, '.fnm', 'node-versions')]
    : [env.FNM_DIR && join(env.FNM_DIR, 'node-versions'), join(home, 'Library', 'Application Support', 'fnm', 'node-versions'), join(home, '.local', 'share', 'fnm', 'node-versions'), join(home, '.fnm', 'node-versions')];
  const voltaRoots = [env.VOLTA_HOME && join(env.VOLTA_HOME, 'tools', 'image', 'node'), join(home, '.volta', 'tools', 'image', 'node')];
  const miseRoots = isWin
    ? [env.MISE_DATA_DIR && join(env.MISE_DATA_DIR, 'installs', 'node'), env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'mise', 'installs', 'node'), join(home, '.local', 'share', 'mise', 'installs', 'node')]
    : [env.MISE_DATA_DIR && join(env.MISE_DATA_DIR, 'installs', 'node'), join(home, '.local', 'share', 'mise', 'installs', 'node')];
  const asdfRoots = isWin
    ? []
    : [env.ASDF_DATA_DIR && join(env.ASDF_DATA_DIR, 'installs', 'nodejs'), join(home, '.asdf', 'installs', 'nodejs')];
  const nRoots = isWin
    ? []
    : [env.N_PREFIX && join(env.N_PREFIX, 'n', 'versions', 'node'), '/usr/local/n/versions/node', join(home, 'n', 'versions', 'node')];

  const dirs = [
    ...collectModernNodeBinDirsFromRoots(nvmRoots, isWin ? [] : ['bin'], isWin),
    ...collectModernNodeBinDirsFromRoots(fnmRoots, isWin ? ['installation'] : ['installation', 'bin'], isWin),
    ...collectModernNodeBinDirsFromRoots(voltaRoots, isWin ? [] : ['bin'], isWin),
    ...collectModernNodeBinDirsFromRoots(miseRoots, isWin ? ['bin'] : ['bin'], isWin),
    ...collectModernNodeBinDirsFromRoots(asdfRoots, ['bin'], isWin),
    ...collectModernNodeBinDirsFromRoots(nRoots, ['bin'], isWin)
  ];

  if (!isWin) {
    for (const brewBin of [
      '/opt/homebrew/opt/node@24/bin',
      '/opt/homebrew/opt/node@22/bin',
      '/opt/homebrew/opt/node@20/bin',
      '/usr/local/opt/node@24/bin',
      '/usr/local/opt/node@22/bin',
      '/usr/local/opt/node@20/bin'
    ]) {
      if (existsSync(join(brewBin, 'node')) && !dirs.includes(brewBin)) {
        dirs.push(brewBin);
      }
    }
  }
  return dirs;
}

/**
 * Pure in-process PATH lookup (zero subprocesses: never spawns `where.exe` or `which`).
 * Avoids periodic console/process-creation overhead in GUI hosts like Antigravity.exe.
 */
export function findBinaryOnPath(cmdName, pathEnv) {
  if (!cmdName || typeof cmdName !== 'string') return '';
  const isWin = process.platform === 'win32';
  const useDefaultPath = pathEnv === undefined;
  const effectivePath = useDefaultPath ? (process.env.PATH || process.env.Path || '') : pathEnv;
  const dirs = String(effectivePath)
    .split(delimiter)
    .map(d => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  if (useDefaultPath) {
    for (const nvmDir of getModernNvmDirs()) {
      if (!dirs.includes(nvmDir)) dirs.push(nvmDir);
    }
  }

  if (useDefaultPath) {
    // 从桌面图标启动的程序，PATH 往往不全；这些是各家安装脚本的默认位置
    const home = homedir();
    const extra = isWin
      ? [
          process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'agy', 'bin'),
          process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
          process.env.APPDATA && join(process.env.APPDATA, 'npm'),
          join(home, '.local', 'bin')
        ]
      : [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
    for (const d of extra) if (d && !dirs.includes(d)) dirs.push(d);
  }

  const exts = isWin ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, ext ? `${cmdName}${ext}` : cmdName);
      try {
        if (!existsSync(candidate)) continue;
        const st = statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          accessSync(candidate, fsConstants.X_OK);
        }
        return candidate;
      } catch {}
    }
  }
  return '';
}

let cachedPathNode = { path: '', major: 0 };
function probeNodeMajorCached(binPath) {
  if (!binPath || !existsSync(binPath)) return 0;
  if (cachedPathNode.path === binPath && cachedPathNode.major > 0) return cachedPathNode.major;
  try {
    const out = execFileSync(binPath, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const major = Number(String(out || '').trim().split('.')[0]) || 0;
    cachedPathNode = { path: binPath, major };
    return major;
  } catch {
    return 0;
  }
}

export function findNodeExecutable() {
  const isWin = process.platform === 'win32';
  const nodeBinName = isWin ? 'node.exe' : 'node';
  const explicit = String(process.env.THREE_COBBLERS_NODE_BIN || '').trim();
  if (explicit && existsSync(explicit)) {
    return { command: explicit, extraEnv: null };
  }
  // 1. Respect the user's active Node >= 20 process first (standard open-source environments).
  // Use realpathSync so Windows `nvm use 10` repointing the `C:\Program Files\nodejs` symlink mid-session
  // cannot break an already-resolved modern Node binary; if the symlink was already repointed to < 20, fall through.
  const curBase = basename(process.execPath || '').toLowerCase();
  const curMajor = Number(String(process.versions?.node || '0').split('.')[0]) || 0;
  if ((curBase === 'node' || curBase === 'node.exe') && curMajor >= 20) {
    let resolvedExec = process.execPath;
    try { resolvedExec = realpathSync(process.execPath); } catch {}
    const verMatch = resolvedExec.match(/[\\/]v?(\d+)\.\d+\.\d+[\\/]/i);
    const resolvedDirMajor = verMatch ? Number(verMatch[1]) : curMajor;
    if (resolvedDirMajor >= 20 && existsSync(resolvedExec)) {
      return { command: resolvedExec, extraEnv: null };
    }
  }
  // 2. Discover Node >= 20 from NVM / fnm / Volta / mise / asdf / n / Homebrew (zero subprocesses)
  for (const nvmDir of getModernNvmDirs()) {
    const candidate = join(nvmDir, nodeBinName);
    if (existsSync(candidate)) {
      return { command: candidate, extraEnv: null };
    }
  }
  // 3. When hosted inside an Electron GUI binary (e.g. Antigravity.exe Sidecar) on a machine without version managers,
  // check real `node` on PATH and verify it is >= 20 so legacy Node 10/14/16/18 on PATH is never picked.
  const pathNode = findBinaryOnPath('node');
  if (pathNode && probeNodeMajorCached(pathNode) >= 20) {
    return { command: pathNode, extraEnv: null };
  }
  // 4. Fallback to DSH bundled Node 24 runtime (or DSH Electron host with ELECTRON_RUN_AS_NODE=1) when installed on Windows
  const dshDesktop = findDshDesktopInstallation();
  if (dshDesktop?.nodeExe && existsSync(dshDesktop.nodeExe)) {
    return {
      command: dshDesktop.nodeExe,
      extraEnv: dshDesktop.isElectronHost ? { ELECTRON_RUN_AS_NODE: '1' } : null
    };
  }
  // 5. Last resort: use Electron host itself as a Node >= 20 runtime
  return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

function expandWinCmdEnvVars(rawPath) {
  if (!rawPath || process.platform !== 'win32') return rawPath;
  return String(rawPath).replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (full, name) => {
    for (const [k, v] of Object.entries(process.env)) {
      if (k.toLowerCase() === name.toLowerCase() && typeof v === 'string' && v) return v;
    }
    return full;
  });
}

/**
 * Resolve Windows npm/pnpm `.cmd` shim directly to its underlying `.exe` or `.js` entry
 * so Node spawns it with `shell: false` and `windowsHide: true` (zero quoting bugs, zero console flash).
 */
export function resolveWindowsCmdShim(cmdPath) {
  if (!cmdPath || !/\.(?:cmd|bat)$/i.test(cmdPath)) return null;
  try {
    const text = readFileSync(cmdPath, 'utf8');
    const dir = dirname(cmdPath);

    // 0a. Paired Electron host runtime (--expose-internals) + JS/ASAR entry (e.g. DSH 0.2.2+ desktop host)
    const electronHostMatch = text.match(/"([^"]+\.exe)"\s+--expose-internals\s+"([^"]+\.(?:m?js|cjs))"/i);
    if (electronHostMatch) {
      const runtimeExe = expandWinCmdEnvVars(electronHostMatch[1]);
      const jsPath = expandWinCmdEnvVars(electronHostMatch[2]);
      if (existsSync(runtimeExe)) {
        return {
          kind: 'electron-host-js',
          runtime: runtimeExe,
          target: jsPath,
          jsTarget: jsPath,
          extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
        };
      }
    }

    // 0b. Paired absolute Node runtime + JS entry (e.g. bundled Node 24 + DeepSeek Harness bin.js)
    const pairedMatch = text.match(/"([^"]+node\.exe)"\s+"([^"]+\.(?:m?js|cjs))"/i);
    if (pairedMatch) {
      const runtimeExe = expandWinCmdEnvVars(pairedMatch[1]);
      const jsPath = expandWinCmdEnvVars(pairedMatch[2]);
      if (existsSync(runtimeExe) && existsSync(jsPath)) {
        return { kind: 'runtime-js', runtime: runtimeExe, target: jsPath, jsTarget: jsPath };
      }
    }

    // 1. Check Node `.js`/`.mjs`/`.cjs` shim FIRST (standard npm shims include `IF EXIST "%dp0%\node.exe"` before the JS target!)
    const jsPatterns = [
      /"%dp0%\\([^"]+\.(?:m?js|cjs))"/i,
      /"%~dp0\\([^"]+\.(?:m?js|cjs))"/i,
      /"%\$basedir%\/([^"]+\.(?:m?js|cjs))"/i
    ];
    for (const re of jsPatterns) {
      const m = text.match(re);
      if (m) {
        const jsPath = resolve(dir, m[1]);
        if (existsSync(jsPath)) {
          return { kind: 'js', target: jsPath };
        }
      }
    }

    // 2. Direct native `.exe` shim (e.g. agy.cmd -> agy.exe; ignore node.exe)
    const exePatterns = [
      /"%dp0%\\([^"]+\.exe)"/gi,
      /"%~dp0\\([^"]+\.exe)"/gi,
      /"%\$basedir%\/([^"]+\.exe)"/gi
    ];
    for (const re of exePatterns) {
      for (const m of text.matchAll(re)) {
        const exePath = resolve(dir, m[1]);
        if (basename(exePath).toLowerCase() === 'node.exe') continue;
        if (existsSync(exePath)) return { kind: 'exe', target: exePath };
      }
    }
    return null;
  } catch {
    return null;
  }
}

// Backward-compatible export alias

function quoteCmdArg(arg) {
  const s = String(arg ?? '');
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function buildSpawnSpec(binPath, args, { runtimePath = '' } = {}) {
  const isWin = process.platform === 'win32';
  const ext = extname(binPath || '').toLowerCase();
  if (runtimePath && /\.(?:m?js|cjs)$/i.test(binPath || '')) {
    const rtName = basename(runtimePath).toLowerCase();
    const isElectronHost = rtName !== 'node' && rtName !== 'node.exe';
    return {
      command: runtimePath,
      args: isElectronHost ? ['--expose-internals', binPath, ...args] : [binPath, ...args],
      useShell: false,
      verbatimArgs: false,
      ...(isElectronHost ? { extraEnv: { ELECTRON_RUN_AS_NODE: '1' } } : {})
    };
  }
  if (isWin && (ext === '.cmd' || ext === '.bat')) {
    const shim = resolveWindowsCmdShim(binPath);
    if (shim?.kind === 'electron-host-js') {
      return {
        command: shim.runtime,
        args: ['--expose-internals', shim.target, ...args],
        useShell: false,
        verbatimArgs: false,
        extraEnv: shim.extraEnv || { ELECTRON_RUN_AS_NODE: '1' }
      };
    }
    if (shim?.kind === 'runtime-js') {
      return {
        command: shim.runtime,
        args: [shim.target, ...args],
        useShell: false,
        verbatimArgs: false
      };
    }
    if (shim?.kind === 'exe') {
      return {
        command: shim.target,
        args,
        useShell: false,
        verbatimArgs: false,
        ...(shim.extraEnv ? { extraEnv: shim.extraEnv } : {})
      };
    }
    if (shim?.kind === 'js') {
      const nodeBin = findNodeExecutable();
      return {
        command: nodeBin.command,
        args: [shim.target, ...args],
        useShell: false,
        verbatimArgs: false,
        ...(nodeBin.extraEnv ? { extraEnv: nodeBin.extraEnv } : {})
      };
    }
    // Safe cmd.exe invocation supporting spaces in binPath and arguments
    const cmdLine = `"${quoteCmdArg(binPath)} ${args.map(quoteCmdArg).join(' ')}"`;
    return {
      command: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', cmdLine],
      useShell: false,
      verbatimArgs: true
    };
  }
  return { command: binPath, args, useShell: false, verbatimArgs: false };
}

/**
 * Zero-subprocess version lookup by inspecting the CLI package's `package.json`.
 * Prevents spawning 6+ `--version` child processes (and any Windows conhost flash) during polling.
 */
export function readVersionFromPackageJson(binPath) {
  if (!binPath) return '';
  let target = binPath;
  if (/\.(?:cmd|bat)$/i.test(binPath)) {
    const shim = resolveWindowsCmdShim(binPath);
    if (shim?.jsTarget) target = shim.jsTarget;
    else if (shim?.target) target = shim.target;
  } else {
    try { target = realpathSync(binPath); } catch {}
  }

  const asarMatch = target.match(/^(.*?[\\/]resources)[\\/]app\.asar(?:[\\/]|$)/i);
  if (asarMatch) {
    const verFile = join(asarMatch[1], 'runtime', 'versions.json');
    if (existsSync(verFile)) {
      try {
        const verJson = JSON.parse(readFileSync(verFile, 'utf8'));
        const v = verJson?.desktopVersion || verJson?.version;
        if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 80);
      } catch {}
    }
  }

  let curDir = dirname(target);
  for (let depth = 0; depth < 5; depth++) {
    const pkgPath = join(curDir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
        if (typeof pkg?.version === 'string' && pkg.version.trim()) {
          return pkg.version.trim().slice(0, 80);
        }
      } catch {}
    }
    const parent = dirname(curDir);
    if (parent === curDir) break;
    curDir = parent;
  }
  return '';
}

function probeVersion(binPath, { allowSubprocess = false, runtimePath = '' } = {}) {
  if (!binPath) return '';
  const fromPkg = readVersionFromPackageJson(binPath);
  if (fromPkg) return fromPkg;
  if (!allowSubprocess) return '';
  try {
    const spec = buildSpawnSpec(binPath, ['--version'], { runtimePath });
    const res = spawnSync(spec.command, spec.args, {
      encoding: 'utf8',
      timeout: 4500,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(spec.verbatimArgs),
      env: spec.extraEnv ? { ...process.env, ...spec.extraEnv } : process.env
    });
    const raw = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
    const first = raw.split(/\r?\n/).map(s => s.trim()).find(line =>
      line && !line.startsWith('dsh: all_proxy')
    );
    return first ? first.slice(0, 80) : '';
  } catch {
    return '';
  }
}

/* ================= DSH Profile Inspection & Auto-Sync ================= */

function getDshProfilesRoot(home = homedir()) {
  return join(home, '.dsh', 'profiles');
}

/**
 * Extract top-level YAML list items by `- id: <targetId>` from a cordis.patch.yml file.
 */
function extractTopLevelYamlBlock(yamlText, targetId) {
  if (!yamlText) return '';
  const lines = yamlText.split(/\r?\n/);
  let capturing = false;
  const out = [];
  for (const line of lines) {
    if (/^- /.test(line)) {
      if (capturing) break;
      const trimmed = line.trim().replace(/\s+#.*$/, '').trim();
      if (
        trimmed === `- id: ${targetId}` ||
        trimmed === `- id: "${targetId}"` ||
        trimmed === `- id: '${targetId}'`
      ) {
        capturing = true;
        out.push(line);
      }
      continue;
    }
    if (capturing) {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}

function parseDshModelFromPatch(yamlText) {
  const block = extractTopLevelYamlBlock(yamlText, 'agent-default-model');
  if (!block) return { provider: '', model: '', reasoningEffort: '' };
  const provider = (block.match(/^\s*provider:\s*([^\r\n#]+)/m)?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  const model = (block.match(/^\s*model:\s*([^\r\n#]+)/m)?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  const reasoningEffort = (block.match(/^\s*reasoningEffort:\s*([^\r\n#]+)/m)?.[1] || '').trim().replace(/^['"]|['"]$/g, '');
  return { provider, model, reasoningEffort };
}

export function inspectDshConfig(home = homedir()) {
  const profilesRoot = getDshProfilesRoot(home);
  const headlessPatchPath = join(profilesRoot, 'headless', 'cordis.patch.yml');
  const desktopPatchPath = join(profilesRoot, 'desktop', 'cordis.patch.yml');
  const webPatchPath = join(profilesRoot, 'web', 'cordis.patch.yml');

  const headlessText = existsSync(headlessPatchPath) ? readFileSync(headlessPatchPath, 'utf8') : '';
  const desktopText = existsSync(desktopPatchPath) ? readFileSync(desktopPatchPath, 'utf8') : '';
  const webText = existsSync(webPatchPath) ? readFileSync(webPatchPath, 'utf8') : '';

  const headlessModel = parseDshModelFromPatch(headlessText);
  const desktopModel = parseDshModelFromPatch(desktopText);
  const webModel = parseDshModelFromPatch(webText);

  const hasEnvKey = Boolean(process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY);
  const headlessConfigured = Boolean(headlessModel.model || hasEnvKey);
  const syncSource = desktopModel.model
    ? { profile: 'desktop', path: desktopPatchPath, ...desktopModel }
    : (webModel.model ? { profile: 'web', path: webPatchPath, ...webModel } : null);

  return {
    profilesRoot,
    headlessPatchPath,
    headlessConfigured,
    activeModel: headlessModel.model || (hasEnvKey ? 'deepseek-official' : ''),
    activeProvider: headlessModel.provider || '',
    reasoningEffort: headlessModel.reasoningEffort || '',
    syncSource
  };
}

export function syncDshHeadlessConfig(home = homedir()) {
  const info = inspectDshConfig(home);
  if (!info.syncSource) {
    return {
      ok: false,
      error: '未在 ~/.dsh/profiles/desktop 或 web 中找到已配置的模型路由。请先运行一次 dsh web 配置模型，或设置 DEEPSEEK_API_KEY 环境变量。'
    };
  }
  const sourceText = readFileSync(info.syncSource.path, 'utf8');
  const piAiBlock = extractTopLevelYamlBlock(sourceText, 'llm-pi-ai');
  const deepseekBlock = extractTopLevelYamlBlock(sourceText, 'llm-deepseek');
  const defaultModelBlock = extractTopLevelYamlBlock(sourceText, 'agent-default-model');

  const blocks = [
    `# Auto-synced by three-cobblers from ~/.dsh/profiles/${info.syncSource.profile}/cordis.patch.yml`,
    '- id: credentials\n  disabled: false'
  ];
  if (piAiBlock) blocks.push(piAiBlock);
  if (deepseekBlock) blocks.push(deepseekBlock);
  if (defaultModelBlock) blocks.push(defaultModelBlock);

  mkdirSync(dirname(info.headlessPatchPath), { recursive: true });
  // Back up any non-trivial pre-existing headless patch file before overwriting
  if (existsSync(info.headlessPatchPath)) {
    try {
      const cur = readFileSync(info.headlessPatchPath, 'utf8').trim();
      if (cur && cur !== '[]' && !cur.startsWith('# Auto-synced by three-cobblers')) {
        const cleanLines = cur.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#'));
        if (!(cleanLines.length === 1 && cleanLines[0] === '[]')) {
          copyFileSync(info.headlessPatchPath, `${info.headlessPatchPath}.bak`);
        }
      }
    } catch {}
  }
  writeFileSync(info.headlessPatchPath, blocks.join('\n\n') + '\n', 'utf8');

  return {
    ok: true,
    sourceProfile: info.syncSource.profile,
    provider: info.syncSource.provider,
    model: info.syncSource.model,
    reasoningEffort: info.syncSource.reasoningEffort,
    targetPath: info.headlessPatchPath
  };
}

function hasAsarEntry(asarPath, relPath) {
  let fd;
  try {
    fd = openSync(asarPath, 'r');
    const pre = Buffer.allocUnsafe(16);
    if (readSync(fd, pre, 0, 16, 0) < 16) return false;
    const jsonSize = pre.readUInt32LE(12);
    if (!jsonSize || jsonSize > 16 * 1024 * 1024) return false;
    const hdr = Buffer.allocUnsafe(jsonSize);
    if (readSync(fd, hdr, 0, jsonSize, 16) < jsonSize) return false;
    let cur = JSON.parse(hdr.toString('utf8'));
    for (const seg of relPath.split('/')) {
      cur = cur?.files?.[seg];
      if (!cur) return false;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

function findDshShortcutDirs() {
  const dirs = [];
  const bases = [process.env.APPDATA, process.env.ProgramData].filter(Boolean);
  for (const base of bases) {
    const progDir = join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
    for (const lnk of [
      join(progDir, 'DeepSeek Harness.lnk'),
      join(progDir, 'DeepSeek.lnk'),
      join(progDir, 'DeepSeek Harness', 'DeepSeek Harness.lnk')
    ]) {
      if (!existsSync(lnk)) continue;
      try {
        const buf = readFileSync(lnk);
        for (const enc of ['utf16le', 'latin1']) {
          const matches = buf.toString(enc).match(/[A-Za-z]:\\[^:\r\n\x00]+?DeepSeek(?: Harness)?\.exe/gi) || [];
          for (const m of matches) {
            if (existsSync(m)) dirs.push(dirname(m));
          }
        }
      } catch {}
    }
  }
  return dirs;
}

export function findDshDesktopInstallation(home = homedir(), { extraDirs = [], includeDefaultDirs = true } = {}) {
  if (process.platform !== 'win32') return null;
  const nodeCandidates = [
    join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
    join(home, '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'node.exe')
  ];
  const nodeExe = nodeCandidates.find(p => existsSync(p)) || '';

  const installDirs = [...extraDirs];
  try {
    const restartCmd = join(home, '.dsh', 'tools', 'dsh-restart-host.cmd');
    if (existsSync(restartCmd)) {
      const txt = readFileSync(restartCmd, 'utf8');
      const m = txt.match(/set\s+(?:ASAR|EXE)=(.+?)(?:\\resources\\|\\DeepSeekRuntime\.exe|\\DeepSeek Harness\.exe)/i);
      if (m?.[1]) installDirs.push(m[1].trim().replace(/^"|"$/g, ''));
    }
  } catch {}
  if (includeDefaultDirs) {
    installDirs.push(...findDshShortcutDirs());
    const localAppData = process.env.LOCALAPPDATA || '';
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
    if (localAppData) {
      installDirs.push(join(localAppData, 'Programs', 'DeepSeek Harness'));
      installDirs.push(join(localAppData, 'Programs', 'DeepSeek'));
      installDirs.push(join(localAppData, 'DeepSeekHarness'));
    }
    installDirs.push(join(programFiles, 'DeepSeek Harness'), join(programFiles, 'DeepSeek'));
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      installDirs.push(`${drive}\\dshDesktop`, `${drive}\\DeepSeek Harness`, `${drive}\\DeepSeek`);
    }
  }

  for (const dir of [...new Set(installDirs)]) {
    if (nodeExe) {
      const binJs = join(dir, 'resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
      if (existsSync(binJs)) {
        return { nodeExe, binJs };
      }
    }
    const hostExe = ['DeepSeek Harness.exe', 'DeepSeekRuntime.exe']
      .map(name => join(dir, name))
      .find(p => existsSync(p));
    if (!hostExe) continue;
    const relCli = 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js';
    const relParts = relCli.split('/');
    for (const rootName of ['app.asar.unpacked', 'app']) {
      const unpackedCli = join(dir, 'resources', rootName, ...relParts);
      if (existsSync(unpackedCli)) {
        return { nodeExe: hostExe, binJs: unpackedCli, isElectronHost: true };
      }
    }
    const asarFile = join(dir, 'resources', 'app.asar');
    if (existsSync(asarFile) && hasAsarEntry(asarFile, relCli)) {
      return { nodeExe: hostExe, binJs: join(asarFile, ...relParts), isElectronHost: true };
    }
  }
  return null;
}

/**
 * Parse available `{ provider, model, name, reasoningEfforts }` entries from a DSH cordis.patch.yml `llm-pi-ai` block.
 * Never reads or returns API keys, tokens, or base URLs.
 */
export function parseDshModelsCatalog(yamlText) {
  const block = extractTopLevelYamlBlock(yamlText, 'llm-pi-ai');
  if (!block) return [];
  const lines = block.split(/\r?\n/);
  const items = [];
  const seen = new Set();
  let inProviders = false;
  let provIndent = -1;
  let currentProvider = '';
  let inModels = false;
  let modelsIndent = -1;
  let pendingId = '';
  let pendingName = '';
  let pendingEfforts = [];
  let inReasoningEfforts = false;
  let effortsIndent = -1;

  const flushPending = () => {
    inReasoningEfforts = false;
    effortsIndent = -1;
    if (!pendingId || !currentProvider) {
      pendingId = '';
      pendingName = '';
      pendingEfforts = [];
      return;
    }
    const value = `${currentProvider}::${pendingId}`;
    if (!seen.has(value)) {
      seen.add(value);
      const cleanName = pendingName && pendingName !== pendingId ? `${pendingName} (${pendingId})` : pendingId;
      items.push({
        value,
        label: `${cleanName} · ${currentProvider}`,
        provider: currentProvider,
        model: pendingId,
        reasoningEfforts: [...pendingEfforts]
      });
    }
    pendingId = '';
    pendingName = '';
    pendingEfforts = [];
  };

  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const ind = rawLine.search(/\S/);
    const trimmed = rawLine.trim();

    if (/^providers:\s*(?:#.*)?$/.test(trimmed)) {
      flushPending();
      inProviders = true;
      provIndent = ind + 2;
      currentProvider = '';
      inModels = false;
      continue;
    }
    if (!inProviders) continue;
    if (ind < provIndent) {
      flushPending();
      inProviders = false;
      inModels = false;
      continue;
    }
    if (ind === provIndent && /^['"]?[a-zA-Z0-9_.-]+['"]?:\s*(?:#.*)?$/.test(trimmed)) {
      flushPending();
      currentProvider = trimmed.replace(/\s*#.*$/, '').replace(/:$/, '').replace(/^['"]|['"]$/g, '');
      inModels = false;
      continue;
    }
    if (!currentProvider) continue;
    if (/^models:\s*(?:#.*)?$/.test(trimmed)) {
      flushPending();
      inModels = true;
      modelsIndent = ind;
      continue;
    }
    if (inModels) {
      if (ind <= modelsIndent && !trimmed.startsWith('-')) {
        flushPending();
        inModels = false;
        continue;
      }
      const idMatch = trimmed.match(/^-\s+id:\s*([^\r\n#]+)/);
      if (idMatch) {
        flushPending();
        pendingId = idMatch[1].trim().replace(/^['"]|['"]$/g, '');
        continue;
      }
      if (!pendingId) continue;
      if (inReasoningEfforts) {
        if (ind <= effortsIndent) {
          inReasoningEfforts = false;
          effortsIndent = -1;
        } else {
          const effMatch = trimmed.match(/^['"]?([a-zA-Z0-9_-]+)['"]?\s*:\s*([^\r\n#]*)/);
          if (effMatch) {
            const effKey = effMatch[1].trim().toLowerCase();
            const effVal = effMatch[2].trim().replace(/^['"]|['"]$/g, '').toLowerCase();
            if (effKey === 'off' || (effVal !== 'null' && effVal !== '~' && effVal !== 'false')) {
              if (!pendingEfforts.includes(effKey)) pendingEfforts.push(effKey);
            }
          }
          continue;
        }
      }
      const nameMatch = trimmed.match(/^name:\s*([^\r\n#]+)/);
      if (nameMatch) {
        pendingName = nameMatch[1].trim().replace(/^['"]|['"]$/g, '');
        continue;
      }
      if (/^reasoningEfforts:\s*(?:\{\})?\s*(?:#.*)?$/.test(trimmed)) {
        if (!trimmed.includes('{}')) {
          inReasoningEfforts = true;
          effortsIndent = ind;
        }
        continue;
      }
    }
  }
  flushPending();
  return items;
}

export function readDshAvailableModels(home = homedir()) {
  const profilesRoot = getDshProfilesRoot(home);
  const paths = [
    join(profilesRoot, 'desktop', 'cordis.patch.yml'),
    join(profilesRoot, 'headless', 'cordis.patch.yml'),
    join(profilesRoot, 'web', 'cordis.patch.yml')
  ];
  const merged = [];
  const byValue = new Map();
  const addItem = item => {
    if (!item?.value) return;
    const existing = byValue.get(item.value);
    if (existing) {
      if (Array.isArray(item.reasoningEfforts) && (!Array.isArray(existing.reasoningEfforts) || (existing.reasoningEfforts.length === 0 && item.reasoningEfforts.length > 0))) {
        existing.reasoningEfforts = [...item.reasoningEfforts];
      }
      if (existing.label === `${existing.model} · ${existing.provider}` && item.label) {
        existing.label = item.label;
      }
      return;
    }
    const cloned = {
      ...item,
      ...(Array.isArray(item.reasoningEfforts) ? { reasoningEfforts: [...item.reasoningEfforts] } : {})
    };
    byValue.set(cloned.value, cloned);
    merged.push(cloned);
  };

  const info = inspectDshConfig(home);
  if (info.activeProvider && info.activeModel && info.activeModel !== 'deepseek-official') {
    addItem({
      value: `${info.activeProvider}::${info.activeModel}`,
      label: `${info.activeModel} · ${info.activeProvider}`,
      provider: info.activeProvider,
      model: info.activeModel
    });
  }
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      const txt = readFileSync(p, 'utf8');
      for (const item of parseDshModelsCatalog(txt)) addItem(item);
    } catch {}
  }
  return merged;
}

export function parseDshModelOverride(rawModel, { defaultProvider = '', catalog = [] } = {}) {
  const clean = String(rawModel || '').replace(/[\r\n]+/g, '').trim();
  if (!clean) return { provider: '', model: '' };
  const sepIdx = clean.indexOf('::');
  if (sepIdx > 0) {
    return {
      provider: clean.slice(0, sepIdx).trim(),
      model: clean.slice(sepIdx + 2).trim()
    };
  }
  const hit = (Array.isArray(catalog) ? catalog : []).find(
    item => item && (item.model === clean || item.value === clean)
  );
  if (hit) {
    return { provider: hit.provider || defaultProvider, model: hit.model || clean };
  }
  return { provider: String(defaultProvider || '').trim(), model: clean };
}

/* ================= Engine Discovery Cache ================= */

const ENGINE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min (pure in-process scan, zero subprocesses)
let cachedEngines = null;
let cachedEnginesAt = 0;
let cachedEnginesHome = '';

function refreshEngineModels(engines, home = homedir()) {
  if (!engines) return engines;
  if (engines.dsh) {
    engines.dsh.dshConfig = inspectDshConfig(home);
    engines.dsh.model = engines.dsh.dshConfig.activeModel || 'deepseek';
    engines.dsh.availableModels = readDshAvailableModels(home);
  }
  if (engines.agy) {
    const am = readAgyDefaultModel(home);
    engines.agy.model = am || 'agy 默认';
    engines.agy.availableModels = am ? [{ value: am, label: am }] : [];
  }
  return engines;
}

export function detectAllEngines({ force = false, home = homedir() } = {}) {
  const now = Date.now();
  if (!force && cachedEngines && cachedEnginesHome === home && now - cachedEnginesAt < ENGINE_CACHE_TTL_MS) {
    return refreshEngineModels(cachedEngines, home);
  }

  const out = {};
  for (const id of SUPPORTED_ENGINES) {
    let binPath = findBinaryOnPath(id);
    let runtimePath = '';
    if (!binPath && id === 'dsh') {
      const desktop = findDshDesktopInstallation(home);
      if (desktop) {
        binPath = desktop.binJs;
        runtimePath = desktop.nodeExe;
      }
    }
    const installed = Boolean(binPath);
    // Read version straight from package.json (0 subprocesses); only fall back to `--version` when `force: true`
    const version = installed ? probeVersion(binPath, { allowSubprocess: force, runtimePath }) : '';
    const entry = {
      ...ENGINE_META[id],
      installed,
      path: binPath,
      ...(runtimePath ? { runtimePath } : {}),
      version,
      model: '',
      availableModels: []
    };
    out[id] = entry;
  }
  refreshEngineModels(out, home);
  cachedEngines = out;
  cachedEnginesAt = now;
  cachedEnginesHome = home;
  return out;
}

/* ================= Engine Command & Event Adapters ================= */

const DSH_EFFORT_FALLBACK_ORDER = Object.freeze({
  minimal: ['minimal', 'low', 'medium', 'high'],
  low: ['low', 'medium', 'high', 'xhigh', 'max'],
  medium: ['medium', 'high', 'low', 'xhigh', 'max'],
  high: ['high', 'medium', 'low', 'xhigh', 'max'],
  xhigh: ['xhigh', 'high', 'max', 'medium', 'low'],
  max: ['max', 'xhigh', 'high', 'medium', 'low'],
  ultra: ['ultra', 'max', 'xhigh', 'high', 'medium', 'low']
});

/**
 * Resolve effective DSH reasoning effort against the target model's declared capabilities.
 * Prevents UNSUPPORTED_REASONING_EFFORT failures when global settings or callers pass an
 * unsupported effort (e.g. `xhigh` on `deepseek-v4.1-flash` or any effort on `global:*`).
 */
export function resolveDshReasoningEffort(requestedEffort = '', {
  model = '',
  dshDefaultProvider = '',
  dshDefaultModel = '',
  dshDefaultEffort = '',
  dshCatalog = []
} = {}) {
  const cleanModel = String(model || '').replace(/[\r\n]+/g, '').trim();
  const cleanEffort = String(requestedEffort || '').replace(/[\r\n]+/g, '').trim().toLowerCase();
  const defProvider = String(dshDefaultProvider || '').trim();
  const defModel = String(dshDefaultModel || '').trim();
  const defEffort = String(dshDefaultEffort || '').trim().toLowerCase();

  const parsed = cleanModel
    ? parseDshModelOverride(cleanModel, { defaultProvider: defProvider, catalog: dshCatalog })
    : { provider: defProvider, model: defModel };
  const sameAsProfileDefault = !cleanModel || (
    parsed.model === defModel &&
    (!parsed.provider || parsed.provider === defProvider)
  );

  if (cleanEffort === 'off') {
    return { provider: parsed.provider, model: parsed.model, effort: '', requestedEffort: 'off', downgraded: false, unsupported: false, reason: '' };
  }
  const desired = cleanEffort || (sameAsProfileDefault ? defEffort : '');
  if (!desired || desired === 'off') {
    return { provider: parsed.provider, model: parsed.model, effort: '', requestedEffort: desired, downgraded: false, unsupported: false, reason: '' };
  }

  const catalogArr = Array.isArray(dshCatalog) ? dshCatalog : [];
  const entry = catalogArr.find(item =>
    item && (
      (parsed.provider && item.provider === parsed.provider && item.model === parsed.model) ||
      (!parsed.provider && item.model === parsed.model)
    )
  );
  if (entry && Array.isArray(entry.reasoningEfforts)) {
    const supportedLevels = entry.reasoningEfforts.map(x => String(x || '').trim().toLowerCase()).filter(x => x && x !== 'off');
    if (supportedLevels.length === 0) {
      return {
        provider: parsed.provider,
        model: parsed.model,
        effort: '',
        requestedEffort: desired,
        downgraded: true,
        unsupported: true,
        reason: `模型 ${entry.value || parsed.model} 不支持思考档位，已自动关闭 reasoningEffort（原配置: ${desired}）`
      };
    }
    if (supportedLevels.includes(desired)) {
      return { provider: parsed.provider, model: parsed.model, effort: desired, requestedEffort: desired, downgraded: false, unsupported: false, reason: '' };
    }
    const ladder = DSH_EFFORT_FALLBACK_ORDER[desired] || ['high', 'medium', 'low', 'xhigh', 'max'];
    const fallback = ladder.find(c => supportedLevels.includes(c)) || supportedLevels[0] || '';
    return {
      provider: parsed.provider,
      model: parsed.model,
      effort: fallback,
      requestedEffort: desired,
      downgraded: true,
      unsupported: false,
      reason: `模型 ${entry.value || parsed.model} 不支持思考档位 "${desired}"，已自动调整为 "${fallback}"`
    };
  }

  return { provider: parsed.provider, model: parsed.model, effort: desired, requestedEffort: desired, downgraded: false, unsupported: false, reason: '' };
}

export function buildEngineLaunch({
  engine,
  binPath,
  runtimePath = '',
  prompt,
  cwd,
  permission = 'workspace-write',
  sessionId = '',
  model = '',
  reasoningEffort = '',
  dshDefaultProvider = '',
  dshDefaultModel = '',
  dshDefaultEffort = '',
  dshCatalog = [],
  tempDir = tmpdir(),
  agySkipPermissions = false
}) {
  if (engine === 'dsh') {
    const args = ['--profile', 'headless'];
    let patchFile = '';
    const cleanModel = String(model || '').replace(/[\r\n]+/g, '').trim();
    const cleanEffort = String(reasoningEffort || '').replace(/[\r\n]+/g, '').trim();
    const effortRes = resolveDshReasoningEffort(cleanEffort, {
      model: cleanModel,
      dshDefaultProvider,
      dshDefaultModel,
      dshDefaultEffort,
      dshCatalog
    });
    if (cleanModel || cleanEffort || effortRes.downgraded) {
      const parsed = cleanModel
        ? parseDshModelOverride(cleanModel, { defaultProvider: dshDefaultProvider, catalog: dshCatalog })
        : { provider: String(dshDefaultProvider || '').trim(), model: String(dshDefaultModel || '').trim() };
      const finalEffort = effortRes.effort;
      if (parsed.model) {
        const cfgLines = [
          '- id: agent-default-model',
          '  name: "@deepseek-ai/dsh-agent-default-model"',
          '  config:'
        ];
        if (parsed.provider) cfgLines.push(`    provider: ${JSON.stringify(parsed.provider)}`);
        cfgLines.push(`    model: ${JSON.stringify(parsed.model)}`);
        if (finalEffort) cfgLines.push(`    reasoningEffort: ${JSON.stringify(finalEffort)}`);
        mkdirSync(tempDir, { recursive: true });
        patchFile = join(tempDir, `dsh_model_patch_${process.pid}_${Date.now()}_${randomBytes(3).toString('hex')}.yml`);
        writeFileSync(patchFile, cfgLines.join('\n') + '\n', 'utf8');
        args.push('--patch', patchFile);
      }
    }
    args.push('--json', '--approval-policy', 'never');
    const dshMode = permission === 'read-only'
      ? 'read-only'
      : (permission === 'full-access' ? 'danger-full-access' : 'workspace-write');
    if (sessionId) args.push('--session-id', sessionId);
    args.push('-');
    const spec = buildSpawnSpec(binPath, args, { runtimePath });
    return {
      ...spec,
      stdinText: prompt,
      ...(patchFile ? { cleanupFile: patchFile } : {}),
      extraEnv: { ...(spec.extraEnv || {}), DSH_PERMISSION_MODE: dshMode }
    };
  }

  if (engine === 'agy') {
    // 任务书走标准输入：不受命令行长度限制，三个系统一样用
    const args = ['--output-format', 'stream-json'];
    if (permission === 'read-only') args.push('--mode', 'plan');
    else if (permission === 'full-access' || agySkipPermissions) args.push('--dangerously-skip-permissions');
    else args.push('--mode', 'auto');
    if (model) args.push('--model', model);
    if (sessionId) args.push('--conversation', sessionId);
    return { ...buildSpawnSpec(binPath, args), stdinText: prompt };
  }

  throw new Error(`Unsupported engine: ${engine}`);
}

export function shortPreview(value, maxLen = 220) {
  const s = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean;
}

function normalizeTouchedPath(rawPath) {
  let clean = String(rawPath || '').trim().replace(/^["']|["']$/g, '');
  if (!clean) return '';
  if (process.platform === 'win32') {
    clean = clean.replace(/^([a-z]):([\\/])/, (_, drive, sep) => `${drive.toUpperCase()}:${sep}`);
  }
  return clean;
}

function touchedPathKey(filePath) {
  return process.platform === 'win32'
    ? String(filePath).replace(/\//g, '\\').toLowerCase()
    : String(filePath);
}

export function collectTouchedFile(task, maybePath) {
  if (!maybePath || typeof maybePath !== 'string') return;
  const clean = normalizeTouchedPath(maybePath);
  if (!clean || clean.length > 260) return;
  if (!Array.isArray(task.touchedFiles)) task.touchedFiles = [];
  const key = touchedPathKey(clean);
  if (!task.touchedFiles.some(existing => touchedPathKey(existing) === key)) {
    task.touchedFiles.push(clean);
  }
}

export function extractFilesFromTool(toolName, input, resultText, task) {
  const lower = String(toolName || '').toLowerCase();
  const isReadOnlyTool = /^(read|view|get|list|find|search|glob|grep|stat|cat|open|inspect|head|tail)([_-]|$)/.test(lower);
  if (isReadOnlyTool) return;
  const isMutatingTool = /(write|edit|patch|create|str_replace|apply|save|replace|delete|remove|rename|move|append|touch|modify)/.test(lower);
  if (input && typeof input === 'object' && isMutatingTool) {
    const candidate = input.path || input.file_path || input.filePath || input.target_file;
    if (candidate) {
      collectTouchedFile(task, candidate);
    }
  }
  if (typeof resultText === 'string') {
    // Ignore read-only file dumps (`<type>file</type><content>...`) whose body text may contain words like "Modified"
    if (/<type>\s*file\s*<\/type>\s*<content>/i.test(resultText)) return;
    const headerPart = resultText.replace(/<content>[\s\S]*$/i, '');
    const pathTag = headerPart.match(/<path>([^<]+)<\/path>/i);
    if (pathTag && /(Created|Updated|Wrote|Edited|Modified)/i.test(headerPart)) {
      collectTouchedFile(task, pathTag[1]);
    }
  }
}

/**
 * Update token telemetry without inflating context window size across multi-step cache reads.
 * - `inputTokens`: cumulative uncached new input tokens (including Anthropic cache-write tokens)
 * - `outputTokens`: cumulative generated output tokens
 * - `cacheReadTokens`: cumulative cache read tokens (for true overall cacheHitPercent)
 * - `contextTokens`: peak single-step context window size (`input + cacheRead + output`)
 * - `cumulative: true`: used for terminal summary events (e.g., Claude `result`) to avoid double-counting per-turn totals
 * - `inputIncludesCache: true`: used when `input_tokens` is total prompt tokens including cached tokens (OpenAI Codex & Gemini CLI)
 */
export function updateUsage(task, usage, { cumulative = false, inputIncludesCache = false } = {}) {
  if (!usage || typeof usage !== 'object') return;
  const rawInput = Number(usage.inputTokens ?? usage.input_tokens ?? usage.input ?? 0) || 0;
  const cacheWrite = Number(usage.cache_creation_input_tokens ?? usage.cacheWriteTokens ?? 0) || 0;
  const output = Number(usage.outputTokens ?? usage.output_tokens ?? usage.output ?? 0) || 0;
  const cacheRead = Number(
    usage.cacheReadTokens ??
    usage.cached_input_tokens ??
    usage.cache_read_input_tokens ??
    usage.cacheRead ??
    0
  ) || 0;
  const uncachedBase = (inputIncludesCache && rawInput >= cacheRead) ? (rawInput - cacheRead) : rawInput;
  const input = uncachedBase + cacheWrite;
  const stepContext = Number(usage.totalTokens ?? usage.total_tokens ?? (input + output + cacheRead)) || 0;
  const costUsd = Number(usage.costUsd ?? usage.total_cost_usd ?? usage.cost?.total ?? 0) || 0;

  if (cumulative) {
    const hadPerTurn = (task.usage.inputTokens || 0) > 0
      || (task.usage.outputTokens || 0) > 0
      || (task.usage.cacheReadTokens || 0) > 0;
    if (hadPerTurn) {
      // Avoid double-counting when per-turn assistant usage was already accumulated
      task.usage.inputTokens = Math.max(task.usage.inputTokens || 0, input);
      task.usage.outputTokens = Math.max(task.usage.outputTokens || 0, output);
      task.usage.cacheReadTokens = Math.max(task.usage.cacheReadTokens || 0, cacheRead);
    } else {
      task.usage.inputTokens = input;
      task.usage.outputTokens = output;
      task.usage.cacheReadTokens = cacheRead;
      task.usage.contextTokens = Math.max(task.usage.contextTokens || 0, stepContext, input + cacheRead + output);
    }
    task.usage.totalTokens = task.usage.contextTokens;
    if (costUsd > 0) {
      task.usage.costUsd = Number(costUsd.toFixed(6));
    }
  } else {
    task.usage.inputTokens = (task.usage.inputTokens || 0) + input;
    task.usage.outputTokens = (task.usage.outputTokens || 0) + output;
    task.usage.cacheReadTokens = (task.usage.cacheReadTokens || 0) + cacheRead;
    task.usage.contextTokens = Math.max(task.usage.contextTokens || 0, stepContext, input + cacheRead + output);
    task.usage.totalTokens = task.usage.contextTokens;
    if (costUsd > 0) {
      task.usage.costUsd = Number(((task.usage.costUsd || 0) + costUsd).toFixed(6));
    }
  }

  const denom = task.usage.inputTokens + task.usage.cacheReadTokens;
  if (denom > 0) {
    task.usage.cacheHitPercent = Number(((task.usage.cacheReadTokens / denom) * 100).toFixed(1));
  }
}

export function pushTimeline(task, item) {
  if (!Array.isArray(task.timeline)) task.timeline = [];
  task.timeline.push({ at: Date.now(), ...item });
  if (task.timeline.length > 60) {
    task.timeline.splice(0, task.timeline.length - 60);
  }
}

/** agy 的默认模型写在它自己的 settings.json 里，只读这一项 */
export function readAgyDefaultModel(home = homedir()) {
  try {
    const raw = JSON.parse(readFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), 'utf8'));
    return typeof raw?.model === 'string' ? raw.model.trim() : '';
  } catch {
    return '';
  }
}

/**
 * agy --output-format stream-json 的事件：init / step_update / result。
 * 服务端重试时会先吐半截草稿再重来，草稿要丢掉，不能和正式回答拼在一起。
 */
function applyAgyEvent(obj, task) {
  const cid = obj.conversation_id || obj.init?.conversation_id || obj.step_update?.conversation_id || obj.result?.conversation_id;
  if (cid) task.sessionId = String(cid);
  // 真账号核对过：input_tokens 不含缓存；思考用量已经算在 output_tokens 里
  const usageOf = (u, cumulative) => u && updateUsage(task, {
    inputTokens: u.input_tokens, outputTokens: u.output_tokens, cacheReadTokens: u.cache_read_tokens
  }, { cumulative });

  if (obj.event === 'init') {
    if (obj.init?.model) task.model = String(obj.init.model);
    task.phase = 'thinking';
    return true;
  }

  if (obj.event === 'step_update' && obj.step_update) {
    const s = obj.step_update;
    const state = String(s.state || '').toUpperCase();
    const bad = /ERROR|FAIL|CANCEL/.test(state) || /^error/.test(String(s.step_type || '')) || Boolean(s.error_message);
    const st = task.agyStream || (Object.defineProperty(task, 'agyStream', { value: { index: null, done: true, from: 0 }, writable: true, enumerable: false }), task.agyStream);
    if (s.usage && /DONE/.test(state) && st.counted !== s.step_index) {
      st.counted = s.step_index;
      task.stepUsage = true;
      usageOf(s.usage, false);
    }
    if (s.step_type === 'tool' || s.step_type === 'tool_call') {
      const info = s.tool_info || {};
      const name = String(s.tool_name || info.name || 'tool');
      const p = info.parameters || info.args || {};
      if (st.tool !== s.step_index) {
        st.tool = s.step_index;
        st.done = true;
        task.step = (task.step || 0) + 1;
        task.phase = 'tool';
        extractFilesFromTool(name, p, '', task);
        pushTimeline(task, { kind: 'tool_call', tool: name, text: shortPreview(p, 180) });
      }
      const err = info.error?.message || s.error_message;
      if (err && st.toolErr !== s.step_index) {
        st.toolErr = s.step_index;
        pushTimeline(task, { kind: 'tool_result', tool: name, status: 'error', text: shortPreview(err, 180) });
        if (/denied|permission/i.test(err)) task.deniedActions = (task.deniedActions || 0) + 1;
      }
      return true;
    }
    if (bad) {
      if (!st.done) { task.finalText = (task.finalText || '').slice(0, st.from); st.done = true; st.index = null; }
      pushTimeline(task, { kind: 'status', text: shortPreview(s.error_message || '上游出错，正在自动重试', 180) });
      return true;
    }
    if (s.step_type === 'agent_response') {
      if (st.index !== s.step_index) {
        if (!st.done) task.finalText = (task.finalText || '').slice(0, st.from);
        st.index = s.step_index;
        st.done = false;
        st.from = (task.finalText || '').length;
      }
      if (typeof s.text_delta === 'string') task.finalText = (task.finalText || '') + s.text_delta;
      task.phase = 'responding';
      if (/DONE/.test(state)) {
        st.done = true;
        const text = (task.finalText || '').slice(st.from).trim();
        if (text) pushTimeline(task, { kind: 'text', text: shortPreview(text, 220) });
      }
      return true;
    }
    return false;
  }

  // 参数校验失败时，agy 会直接吐一行没有 event 的错误
  const res = obj.event === 'result' ? (obj.result || {})
    : (typeof obj.status === 'string' && typeof obj.error === 'string' ? obj : null);
  if (res) {
    // 这里报的是整个对话的累计；续接时会把以前几轮也算进来，所以有每一步的数字就不用它
    if (!task.stepUsage) usageOf(res.usage, true);
    delete task.stepUsage;
    if (typeof res.response === 'string' && res.response.trim()) task.finalText = res.response;
    const denied = Array.isArray(res.denied_actions) ? res.denied_actions.length : 0;
    if (denied) task.deniedActions = Math.max(task.deniedActions || 0, denied);
    if (String(res.status).toUpperCase() !== 'SUCCESS') {
      const why = typeof res.error === 'string' ? res.error : res.error?.message;
      task.error = why || `agy 没有正常结束（${res.finished_reason || res.status || '原因不明'}）`;
    } else if (res.finished_reason && res.finished_reason !== 'completed') {
      task.error = `agy 提前停了（${res.finished_reason}），结果不完整`;
    }
    return true;
  }
  return false;
}

export function applyEngineJsonEvent(engine, obj, task) {
  if (!obj || typeof obj !== 'object') return false;

  if (engine === 'dsh') {
    if (obj.type === 'session' && obj.sessionId) {
      task.sessionId = String(obj.sessionId);
      return true;
    }
    if (obj.type === 'status') {
      if (obj.phase === 'step_start') {
        task.step = Math.max(task.step || 0, Number(obj.step) || (task.step + 1));
        task.phase = 'thinking';
      } else if (obj.phase === 'step_end') {
        if (obj.usage) updateUsage(task, obj.usage);
      } else if (obj.phase === 'turn_end' && obj.reason?.kind === 'error') {
        task.error = obj.reason?.error?.message || 'DSH turn error';
      }
      return true;
    }
    if (obj.type === 'thinking' && obj.text) {
      task.phase = 'thinking';
      pushTimeline(task, { kind: 'thinking', text: shortPreview(obj.text, 260) });
      return true;
    }
    if (obj.type === 'tool_call') {
      task.phase = 'tool';
      const toolName = String(obj.tool || 'tool');
      const desc = obj.input?.description || obj.input?.command || obj.input?.path || shortPreview(obj.input, 160);
      extractFilesFromTool(toolName, obj.input, '', task);
      pushTimeline(task, { kind: 'tool_call', tool: toolName, text: shortPreview(desc, 180) });
      return true;
    }
    if (obj.type === 'tool_result') {
      const resultStr = typeof obj.result === 'string' ? obj.result : JSON.stringify(obj.result ?? '');
      extractFilesFromTool('file', null, resultStr, task);
      pushTimeline(task, {
        kind: 'tool_result',
        status: obj.status || 'completed',
        text: shortPreview(resultStr, 180)
      });
      return true;
    }
    if (obj.type === 'text' && obj.text) {
      task.phase = 'responding';
      task.finalText = String(obj.text);
      pushTimeline(task, { kind: 'text', text: shortPreview(obj.text, 220) });
      return true;
    }
    if (obj.type === 'final') {
      if (obj.sessionId) task.sessionId = String(obj.sessionId);
      if (typeof obj.text === 'string' && obj.text.trim()) {
        task.finalText = obj.text;
      }
      if (obj.reason?.kind === 'error') {
        task.error = obj.reason?.error?.message || 'DSH execution failed';
      }
      return true;
    }
    return false;
  }

  if (engine === 'agy') return applyAgyEvent(obj, task);

  return false;
}

function runGitCommand(targetDir, gitArgs, timeoutMs = 8000) {
  const res = spawnSync('git', ['--no-optional-locks', '-C', targetDir, '-c', 'core.quotePath=false', ...gitArgs], {
    cwd: targetDir,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024
  });
  const errorCode = res.error?.code || '';
  const signal = res.signal || '';
  const timedOut = errorCode === 'ETIMEDOUT' || Boolean(signal);
  const maxBufferExceeded = errorCode === 'ENOBUFS';
  return {
    ok: res.status === 0 && !res.error && !signal,
    status: res.status,
    signal,
    errorCode,
    timedOut,
    maxBufferExceeded,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || '').trim()
  };
}

function collectUntrackedDiffs(targetDir, untrackedFiles, remainingBudget) {
  const chunks = [];
  const skipped = [];
  let usedBytes = 0;
  const maxFileBytes = 256 * 1024;
  for (const rel of untrackedFiles) {
    const full = join(targetDir, rel);
    let size = 0;
    try {
      const st = lstatSync(full);
      if (!st.isFile()) continue;
      size = st.size;
    } catch {
      continue;
    }
    if (size > maxFileBytes || chunks.length >= 40 || usedBytes + Math.min(size, 64_000) > remainingBudget) {
      skipped.push(rel);
      continue;
    }
    const res = spawnSync('git', ['--no-optional-locks', '-C', targetDir, '-c', 'core.quotePath=false', 'diff', '--no-index', '--no-color', '--', '/dev/null', rel], {
      cwd: targetDir,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024
    });
    const out = String(res.stdout || '').trimEnd();
    if (out) {
      chunks.push(out);
      usedBytes += out.length;
    }
  }
  if (skipped.length) {
    chunks.push(`# 另有 ${skipped.length} 个未跟踪新文件未展开内容（超出单次 diff 体积上限）: ${skipped.slice(0, 20).join(', ')}`);
  }
  return chunks.join('\n\n');
}

const nativeRealpath = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;

function canonicalPathSync(targetPath) {
  const abs = resolve(targetPath);
  try {
    return nativeRealpath(abs);
  } catch {
    return abs;
  }
}

function hasAncestorDotGit(startDir) {
  let cur = resolve(startDir);
  while (true) {
    if (existsSync(join(cur, '.git'))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

const SUBREPO_SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', 'venv', '__pycache__']);

export function inspectDirectSubRepos(
  targetDir,
  { maxSubRepos = 12, totalBudgetMs = 3_500, gitRunner = runGitCommand } = {}
) {
  const results = [];
  let truncated = false;
  let names = [];
  try {
    names = readdirSync(targetDir);
  } catch {
    return { subRepos: results, truncated };
  }
  const budget = Math.max(1, Number(totalBudgetMs) || 3_500);
  const deadline = Date.now() + budget;
  for (const name of names) {
    if (!name || name.startsWith('.') || SUBREPO_SKIP_DIRS.has(name)) continue;
    const childDir = join(targetDir, name);
    try {
      const st = lstatSync(childDir);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (!existsSync(join(childDir, '.git'))) continue;
    } catch {
      continue;
    }
    if (results.length >= maxSubRepos) {
      truncated = true;
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const statusRes = gitRunner(childDir, ['status', '--short', '-uall'], Math.min(800, Math.max(50, remaining)));
    const branchRemaining = deadline - Date.now();
    const branchRes = branchRemaining > 50
      ? gitRunner(childDir, ['branch', '--show-current'], Math.min(400, branchRemaining))
      : { ok: false, stdout: '', timedOut: true };
    const branch = branchRes.ok ? branchRes.stdout.trim() : '';
    const statusText = statusRes.ok ? statusRes.stdout.trim() : '';
    const clean = Boolean(statusRes.ok && !statusRes.timedOut && !statusRes.maxBufferExceeded && !statusText);
    results.push({
      name,
      path: canonicalPathSync(childDir),
      branch,
      clean,
      status: statusRes.ok
        ? (statusText || '(clean)')
        : `git status failed (${statusRes.errorCode || statusRes.signal || statusRes.status})`
    });
  }
  return { subRepos: results, truncated };
}

/**
 * Fast, read-only workspace git status + diff inspector so main models (including Gemini Web)
 * can review CLI worker changes in ~50ms without reading whole files or spawning another LLM turn.
 */
export function inspectWorkspaceDiff({ cwd = process.cwd(), file = '', maxChars = 24_000 } = {}) {
  const rawTargetDir = resolve(String(cwd || process.cwd()).trim());
  if (!existsSync(rawTargetDir)) {
    return { ok: false, error: `Workspace directory does not exist: ${rawTargetDir}` };
  }
  const targetDir = canonicalPathSync(rawTargetDir);
  const cap = Math.min(48_000, Math.max(2000, Number(maxChars) || 24_000));
  const cleanFile = typeof file === 'string' ? file.trim() : '';
  const runGit = gitArgs => runGitCommand(targetDir, gitArgs);

  const probe = runGit(['rev-parse', '--is-inside-work-tree']);
  if (probe.timedOut || probe.maxBufferExceeded) {
    return {
      ok: false,
      cwd: targetDir,
      isGitRepo: null,
      clean: false,
      partial: true,
      code: 'git-probe-timeout',
      error: `Git 状态探测超时或输出超限 (${probe.errorCode || probe.signal || 'timeout'})`
    };
  }
  const isNotGitRepo = probe.errorCode === 'ENOENT'
    || (/not a git repository/i.test(probe.stderr) && !hasAncestorDotGit(targetDir))
    || (probe.ok && probe.stdout.trim() !== 'true');
  const subScan = cleanFile ? { subRepos: [], truncated: false } : inspectDirectSubRepos(targetDir);
  const subRepos = subScan.subRepos;
  if (isNotGitRepo) {
    // Graceful fallback for non-Git folders (e.g. Desktop quick tests or fresh scratch folders)
    const recentFiles = [];
    try {
      for (const name of readdirSync(targetDir)) {
        if (name.startsWith('.')) continue;
        const full = join(targetDir, name);
        try {
          const st = lstatSync(full);
          if (st.isFile()) {
            recentFiles.push({ name, bytes: st.size, mtimeMs: Math.round(st.mtimeMs) });
          }
        } catch {}
      }
      recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {}
    const baseNote = subRepos.length
      ? '当前目录本身不是 Git 仓库，但检测到直属嵌套子仓，见 subRepos；可传子仓路径查看详细 diff。'
      : '当前目录不是 Git 仓库，已返回目录内最近修改的文件列表供核对。';
    return {
      ok: true,
      cwd: targetDir,
      isGitRepo: false,
      note: subScan.truncated ? `${baseNote}（子仓较多或部分超时，已按耗时上限提前截断）` : baseNote,
      recentFiles: recentFiles.slice(0, 15),
      ...(subRepos.length ? { subRepos } : {}),
      ...(subScan.truncated ? { subReposTruncated: true } : {})
    };
  }
  if (!probe.ok) {
    return {
      ok: false,
      cwd: targetDir,
      isGitRepo: true,
      clean: false,
      code: 'git-error',
      error: probe.stderr || `git rev-parse failed (status ${probe.status})`
    };
  }

  const topRes = runGit(['rev-parse', '--show-toplevel']);
  const gitRoot = (topRes.ok && topRes.stdout.trim()) ? canonicalPathSync(topRes.stdout.trim()) : targetDir;
  const sameRoot = process.platform === 'win32'
    ? gitRoot.toLowerCase() === targetDir.toLowerCase()
    : gitRoot === targetDir;
  const branchRes = runGit(['branch', '--show-current']);
  const branch = branchRes.ok ? branchRes.stdout.trim() : '';
  const hasHead = runGit(['rev-parse', '--verify', 'HEAD']).ok;

  const statusArgs = ['-c', 'status.relativePaths=true', 'status', '--short', '-uall'];
  const statUnstagedArgs = ['diff', '--stat'];
  const statStagedArgs = ['diff', '--cached', '--stat'];
  const statHeadArgs = ['diff', 'HEAD', '--stat'];
  const diffArgs = ['diff', '--no-color'];
  const stagedArgs = ['diff', '--cached', '--no-color'];
  const untrackedArgs = ['ls-files', '--others', '--exclude-standard', '-z'];
  const scopeFilter = cleanFile || (!sameRoot ? '.' : '');
  if (scopeFilter) {
    statusArgs.push('--', scopeFilter);
    statUnstagedArgs.push('--', scopeFilter);
    statStagedArgs.push('--', scopeFilter);
    statHeadArgs.push('--', scopeFilter);
    diffArgs.push('--', scopeFilter);
    stagedArgs.push('--', scopeFilter);
    untrackedArgs.push('--', scopeFilter);
  }

  const statusRes = runGit(statusArgs);
  if (!statusRes.ok || statusRes.timedOut || statusRes.maxBufferExceeded) {
    return {
      ok: false,
      cwd: targetDir,
      isGitRepo: true,
      branch,
      clean: false,
      partial: true,
      code: 'git-status-failed',
      error: statusRes.stderr || `git status failed (${statusRes.errorCode || statusRes.signal || statusRes.status})`
    };
  }

  const gitWarnings = [];
  let partial = false;
  const statusText = statusRes.stdout.trim();

  const untrackedRes = runGit(untrackedArgs);
  if (!untrackedRes.ok || untrackedRes.timedOut || untrackedRes.maxBufferExceeded) {
    partial = true;
    gitWarnings.push(`git ls-files 未完整完成 (${untrackedRes.stderr || untrackedRes.errorCode || untrackedRes.signal || untrackedRes.status})`);
  }
  const untrackedFromLs = untrackedRes.stdout
    .split('\0')
    .filter(p => p && p !== '..' && !p.startsWith('../') && !p.startsWith('..\\'));
  const untrackedFiles = untrackedFromLs.length
    ? untrackedFromLs
    : (statusText ? statusText.split(/\r?\n/).filter(l => l.startsWith('?? ')).map(l => l.slice(3).trim()) : []);

  let statText = '';
  if (hasHead) {
    const statHeadRes = runGit(statHeadArgs);
    if (!statHeadRes.ok || statHeadRes.timedOut || statHeadRes.maxBufferExceeded) {
      partial = true;
      gitWarnings.push(`git diff HEAD --stat 未完整完成 (${statHeadRes.stderr || statHeadRes.errorCode || statHeadRes.signal || statHeadRes.status})`);
    }
    statText = statHeadRes.stdout.trim();
  } else {
    const statStagedRes = runGit(statStagedArgs);
    const statUnstagedRes = runGit(statUnstagedArgs);
    if (
      !statStagedRes.ok || statStagedRes.timedOut || statStagedRes.maxBufferExceeded ||
      !statUnstagedRes.ok || statUnstagedRes.timedOut || statUnstagedRes.maxBufferExceeded
    ) {
      partial = true;
      gitWarnings.push('git diff --stat 未完整完成');
    }
    statText = [statStagedRes.stdout.trim(), statUnstagedRes.stdout.trim()].filter(Boolean).join('\n');
  }

  const unstagedRes = runGit(diffArgs);
  if (!unstagedRes.ok || unstagedRes.timedOut || unstagedRes.maxBufferExceeded) {
    partial = true;
    gitWarnings.push(`未暂存 git diff 读取不完整 (${unstagedRes.stderr || unstagedRes.errorCode || unstagedRes.signal || unstagedRes.status})`);
  }
  const stagedRes = runGit(stagedArgs);
  if (!stagedRes.ok || stagedRes.timedOut || stagedRes.maxBufferExceeded) {
    partial = true;
    gitWarnings.push(`已暂存 git diff 读取不完整 (${stagedRes.stderr || stagedRes.errorCode || stagedRes.signal || stagedRes.status})`);
  }

  const unstaged = unstagedRes.stdout;
  const staged = stagedRes.stdout;
  const baseLen = (staged ? staged.length : 0) + (unstaged ? unstaged.length : 0);
  const untrackedDiff = untrackedFiles.length
    ? collectUntrackedDiffs(targetDir, untrackedFiles, Math.max(4000, cap - baseLen))
    : '';
  const combined = [
    staged ? `# Staged Changes\n${staged.trimEnd()}` : '',
    unstaged ? `# Unstaged Changes\n${unstaged.trimEnd()}` : '',
    untrackedDiff ? `# Untracked New Files\n${untrackedDiff}` : ''
  ].filter(Boolean).join('\n\n');

  const truncated = combined.length > cap;
  const diff = truncated
    ? `${combined.slice(0, cap)}\n\n...[diff 已截断，共 ${combined.length} 字符；可传 file 参数单独查看某文件]`
    : combined;

  return {
    ok: true,
    cwd: targetDir,
    isGitRepo: true,
    branch,
    clean: !partial && !statusText,
    status: statusText || (partial ? '(status clean, but diff commands reported warnings)' : '(working tree clean)'),
    stat: statText,
    untrackedFiles,
    diff,
    truncated,
    totalDiffChars: combined.length,
    ...(subRepos.length ? { subRepos } : {}),
    ...(subScan.truncated ? { subReposTruncated: true } : {}),
    ...(partial ? { partial: true, warnings: gitWarnings } : {})
  };
}

/**
 * Capture lightweight physical workspace snapshot (Git HEAD + dirty/untracked file sizes/mtimes,
 * or bounded shallow scan outside Git) for post-run tamper audit & no-commit guardrail verification.
 */
export function captureWorkspaceSnapshot(cwd) {
  const rawTargetDir = resolve(String(cwd || process.cwd()).trim());
  if (!existsSync(rawTargetDir)) return { isGitRepo: false, head: '', entries: new Map(), truncated: false };
  const targetDir = canonicalPathSync(rawTargetDir);

  const probe = runGitCommand(targetDir, ['rev-parse', '--is-inside-work-tree'], 4000);
  if (probe.ok && probe.stdout.trim() === 'true') {
    const topRes = runGitCommand(targetDir, ['rev-parse', '--show-toplevel'], 4000);
    const gitRoot = (topRes.ok && topRes.stdout.trim()) ? canonicalPathSync(topRes.stdout.trim()) : targetDir;
    const headRes = runGitCommand(targetDir, ['rev-parse', 'HEAD'], 4000);
    const head = headRes.ok ? headRes.stdout.trim() : '';
    const statusRes = runGitCommand(targetDir, ['status', '--porcelain', '-uall', '-z'], 5000);
    const entries = new Map();
    if (!statusRes.ok || statusRes.timedOut || statusRes.maxBufferExceeded) {
      return {
        isGitRepo: true,
        head,
        entries,
        snapshotError: statusRes.stderr || statusRes.errorCode || (statusRes.timedOut ? 'git-status-timeout' : 'git-status-failed')
      };
    }
    if (statusRes.stdout) {
      const tokens = statusRes.stdout.split('\0');
      for (let i = 0; i < tokens.length; i++) {
        const entry = tokens[i];
        if (!entry || entry.length <= 3) continue;
        const stCode = entry.slice(0, 2);
        const relFromRoot = entry.slice(3);
        const fullPath = join(gitRoot, relFromRoot);
        let stamp = '';
        try {
          const st = lstatSync(fullPath);
          stamp = st.isSymbolicLink() ? 'symlink' : `${st.size}:${Math.round(st.mtimeMs)}`;
        } catch {
          stamp = 'missing';
        }
        const relToTarget = relative(targetDir, fullPath).replace(/\\/g, '/');
        entries.set(relToTarget || relFromRoot, `${stCode}|${stamp}`);
        if ((stCode.includes('R') || stCode.includes('C')) && i + 1 < tokens.length && tokens[i + 1]) {
          i += 1;
        }
      }
    }
    return { isGitRepo: true, head, entries };
  }

  const entries = new Map();
  const SKIP_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', 'venv', '__pycache__']);
  const MAX_VISITED = 1500;
  const MAX_DEPTH = 6;
  const MAX_SCAN_MS = 800;
  const scanStart = Date.now();
  const stack = [{ dir: targetDir, depth: 0 }];
  let visited = 0;
  let timeExceeded = false;
  let depthExceeded = false;

  outer: while (stack.length > 0 && visited < MAX_VISITED) {
    if (Date.now() - scanStart > MAX_SCAN_MS) {
      timeExceeded = true;
      break;
    }
    const { dir, depth } = stack.pop();
    let names;
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (visited >= MAX_VISITED) break outer;
      if (Date.now() - scanStart > MAX_SCAN_MS) {
        timeExceeded = true;
        break outer;
      }
      visited += 1;
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      try {
        const st = lstatSync(full);
        const rel = relative(targetDir, full).replace(/\\/g, '/');
        if (st.isSymbolicLink()) {
          entries.set(rel, 'symlink');
          continue;
        }
        if (st.isDirectory()) {
          if (depth + 1 <= MAX_DEPTH) {
            stack.push({ dir: full, depth: depth + 1 });
          } else {
            depthExceeded = true;
          }
        } else if (st.isFile()) {
          entries.set(rel, `${st.size}:${Math.round(st.mtimeMs)}`);
        }
      } catch {}
    }
  }

  const scanTruncated = visited >= MAX_VISITED || timeExceeded || depthExceeded || (Date.now() - scanStart > MAX_SCAN_MS);
  const nonGitProbeErr = (!probe.ok && probe.errorCode !== 'ENOENT' && (!/not a git repository/i.test(probe.stderr) || hasAncestorDotGit(targetDir)))
    ? (probe.stderr || probe.errorCode || 'git-probe-failed')
    : '';
  return {
    isGitRepo: false,
    head: '',
    entries,
    truncated: scanTruncated,
    ...(nonGitProbeErr ? { snapshotError: nonGitProbeErr } : {})
  };
}

export function diffWorkspaceSnapshots(before, after) {
  if (!before || !after) {
    return {
      headChanged: false,
      beforeHead: '',
      afterHead: '',
      changedFiles: [],
      snapshotFailed: true,
      error: 'Missing workspace snapshot'
    };
  }
  const snapshotError = before.snapshotError || after.snapshotError || '';
  const snapshotFailed = Boolean(snapshotError);
  const truncated = Boolean(before.truncated || after.truncated);
  const headChanged = Boolean(before.isGitRepo && after.isGitRepo && before.head !== after.head);
  const keys = new Set([...(before.entries?.keys() || []), ...(after.entries?.keys() || [])]);
  const changedFiles = [];
  for (const key of keys) {
    if (before.entries?.get(key) !== after.entries?.get(key)) {
      changedFiles.push(key);
    }
  }
  changedFiles.sort();
  return {
    headChanged,
    beforeHead: before.head || '',
    afterHead: after.head || '',
    changedFiles,
    snapshotFailed,
    ...(truncated ? { truncated: true } : {}),
    ...(snapshotError ? { error: snapshotError } : {})
  };
}

const WORKER_WRAPPER_BINS = Object.freeze([
  'node', 'cmd.exe', 'cmd', 'conhost', 'powershell', 'pwsh', 'bash', 'sh', 'python', 'antigravity', 'deepseek harness'
]);

const KNOWN_WORKER_BINS = Object.freeze([
  ...WORKER_WRAPPER_BINS,
  'dsh', 'agy'
]);

function matchesWorkerBinaryToken(haystack, token) {
  const h = String(haystack || '').toLowerCase();
  const cleanTok = String(token || '').trim().toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
  if (!h || !cleanTok) return false;
  const esc = cleanTok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[\\\\/.\\s"'_=-])${esc}(?:\\.(?:exe|cmd|bat|ps1|sh|m?js|cjs)|[0-9.]*)?(?:$|[\\\\/.\\s"'_=-])`, 'i');
  return re.test(h);
}

function parsePsElapsedSeconds(raw) {
  const s = String(raw || '').trim();
  if (!s) return NaN;
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return NaN;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  return (((days * 24 + hours) * 60 + mins) * 60) + secs;
}

function probePidAlive(pid) {
  try {
    process.kill(pid, 0);
    return { alive: true, reason: 'alive' };
  } catch (err) {
    if (err?.code === 'ESRCH') return { alive: false, reason: 'not-running' };
    if (err?.code === 'EPERM') return { alive: true, reason: 'permission-denied' };
    return { alive: false, reason: err?.code || 'probe-error' };
  }
}

export function verifyWorkerPidIdentity(pid, taskRecord = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { verified: false, alive: false, reason: 'invalid-pid' };
  }
  const initialProbe = probePidAlive(pid);
  if (!initialProbe.alive) {
    return { verified: false, alive: false, reason: 'not-running' };
  }
  if (initialProbe.reason === 'permission-denied') {
    return { verified: false, alive: true, reason: 'permission-denied' };
  }

  let procName = '';
  let procCmd = '';
  let createdMs = NaN;

  if (process.platform === 'win32') {
    const psScript = [
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue;`,
      'if ($p) {',
      '  $dt = if ($p.CreationDate -is [datetime]) { $p.CreationDate } elseif ($p.CreationDate) { [Management.ManagementDateTimeConverter]::ToDateTime([string]$p.CreationDate) } else { $null };',
      '  $ms = if ($dt) { [DateTimeOffset]::new($dt).ToUnixTimeMilliseconds() } else { 0 };',
      '  [pscustomobject]@{ name = [string]$p.Name; cmd = [string]$p.CommandLine; createdMs = $ms } | ConvertTo-Json -Compress',
      '}'
    ].join(' ');
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      encoding: 'utf8',
      timeout: 3500,
      windowsHide: true
    });
    const rawOut = String(res.stdout || '').trim();
    if (!rawOut) {
      const recheck = probePidAlive(pid);
      if (!recheck.alive) return { verified: false, alive: false, reason: 'not-running' };
      return { verified: false, alive: true, reason: 'inspect-failed' };
    }
    try {
      const parsed = JSON.parse(rawOut);
      procName = String(parsed?.name || '').trim();
      procCmd = String(parsed?.cmd || '').trim();
      const rawCreated = Number(parsed?.createdMs);
      createdMs = Number.isFinite(rawCreated) && rawCreated > 0 ? rawCreated : NaN;
    } catch {
      const recheck = probePidAlive(pid);
      if (!recheck.alive) return { verified: false, alive: false, reason: 'not-running' };
      return { verified: false, alive: true, reason: 'inspect-parse-failed' };
    }
  } else {
    let res = spawnSync('ps', ['-p', String(pid), '-o', 'etimes=,comm=,args='], {
      encoding: 'utf8',
      timeout: 2500
    });
    if (res.status !== 0 || !String(res.stdout || '').trim()) {
      res = spawnSync('ps', ['-p', String(pid), '-o', 'etime=,comm=,args='], {
        encoding: 'utf8',
        timeout: 2500
      });
    }
    const line = String(res.stdout || '').trim().split(/\r?\n/)[0]?.trim() || '';
    if (!line) {
      const recheck = probePidAlive(pid);
      if (!recheck.alive) return { verified: false, alive: false, reason: 'not-running' };
      return { verified: false, alive: true, reason: 'inspect-failed' };
    }
    const m = line.match(/^(\S+)\s+([\s\S]*)$/);
    if (!m) {
      return { verified: false, alive: true, reason: 'inspect-parse-failed' };
    }
    const elapsedSec = parsePsElapsedSeconds(m[1]);
    if (Number.isFinite(elapsedSec) && elapsedSec >= 0) {
      createdMs = Date.now() - (elapsedSec * 1000);
    }
    const rest = m[2].trim();
    const sp = rest.indexOf(' ');
    procName = sp > 0 ? rest.slice(0, sp) : rest;
    procCmd = sp > 0 ? rest.slice(sp + 1).trim() : rest;
  }

  const refStart = Number(taskRecord?.childStartedAt || taskRecord?.startedAt || 0);
  if (refStart > 0) {
    if (!Number.isFinite(createdMs) || createdMs <= 0) {
      return { verified: false, alive: true, reason: 'missing-start-time' };
    }
    if (createdMs > refStart + 5_000) {
      return { verified: false, alive: true, reason: 'pid-reused-newer-process' };
    }
  }

  const combinedLower = `${procName}\n${procCmd}`.toLowerCase();
  const spawnBinRaw = taskRecord?.spawnBin ? String(taskRecord.spawnBin).trim().toLowerCase() : '';
  let commandMatched = false;
  if (spawnBinRaw) {
    const spawnBase = basename(spawnBinRaw);
    const engTok = taskRecord?.engine ? String(taskRecord.engine).trim().toLowerCase() : '';
    commandMatched = combinedLower.includes(spawnBinRaw)
      || matchesWorkerBinaryToken(procName, spawnBase)
      || matchesWorkerBinaryToken(procCmd, spawnBase)
      || (engTok ? (matchesWorkerBinaryToken(procName, engTok) || matchesWorkerBinaryToken(procCmd, engTok)) : false)
      || WORKER_WRAPPER_BINS.some(tok => matchesWorkerBinaryToken(procName, tok) || matchesWorkerBinaryToken(procCmd, tok));
  } else {
    commandMatched = KNOWN_WORKER_BINS.some(
      tok => matchesWorkerBinaryToken(procName, tok) || matchesWorkerBinaryToken(procCmd, tok)
    );
  }

  if (!commandMatched) {
    return { verified: false, alive: true, reason: 'command-mismatch' };
  }
  return { verified: true, alive: true, reason: 'matched' };
}

function sleepSyncMs(ms) {
  if (!(ms > 0)) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
  }

  try {
    if (process.platform === 'win32') {
      const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true
      });
      if (res.status === 0) return true;
      try {
        process.kill(pid, 0);
        return false;
      } catch (err) {
        return err?.code === 'ESRCH';
      }
    }

    // POSIX: deliver SIGTERM to process group (-pid) or pid first
    let termSent = false;
    try {
      process.kill(-pid, 'SIGTERM');
      termSent = true;
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
        termSent = true;
      } catch {
        return false;
      }
    }
    if (!termSent) return false;

    for (let i = 0; i < 10; i++) {
      if (!probePidAlive(pid).alive) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        return true;
      }
      sleepSyncMs(25);
    }

    // Still alive after ~250ms: escalate to SIGKILL immediately
    let killSent = false;
    try {
      process.kill(-pid, 'SIGKILL');
      killSent = true;
    } catch {}
    try {
      process.kill(pid, 'SIGKILL');
      killSent = true;
    } catch (err) {
      if (err?.code === 'ESRCH') return true;
    }

    for (let i = 0; i < 6; i++) {
      if (!probePidAlive(pid).alive) return true;
      sleepSyncMs(25);
    }

    setTimeout(() => {
      try { process.kill(-pid, 'SIGKILL'); } catch {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }, 500).unref?.();

    return killSent && !probePidAlive(pid).alive;
  } catch {
    return false;
  }
}
