#!/usr/bin/env node
/**
 * 将公网远端转发服务器（remote/edge.mjs）打包为单个 Windows .exe 可执行文件。
 *
 * 原理：
 *   1. 将 node_modules/ws 与 remote/{policy,common,edge}.mjs 零外部依赖地打包为单个 CJS 文件；
 *   2. 调用 Node 26 原生 `node --build-sea` 生成单文件可执行程序 `dist/arcade-remote-server.exe`；
 *   3. 运行时同目录自动读取或生成 `edge.config.json`，并在本地端接入时动态同步最新公开 API 白名单。
 *
 * 用法：
 *   npm run build:remote
 *   node tools/build-remote-exe.mjs [--out dist/arcade-remote-server.exe]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TOOLS_DIR, '..');
const REMOTE_DIR = path.join(ROOT, 'remote');

const args = process.argv.slice(2);
let outArg = path.join(ROOT, 'dist', 'arcade-remote-server.exe');
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--out' && args[i + 1]) {
    outArg = path.resolve(process.cwd(), args[i + 1]);
    i += 1;
  }
}

/**
 * 将我们自己的 3 个轻量 ESM 模块（policy.mjs / common.mjs / edge.mjs）转换为 CJS 函数体。
 */
function transformRemoteEsmToCjs(src) {
  let code = src.replace(/^#!.*\r?\n/, '');
  const exported = [];

  // 处理 import { ... } from '...'（含多行）
  code = code.replace(
    /^import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?/gm,
    (_, names, spec) => {
      const cleaned = names.replace(/\s+as\s+/g, ': ');
      return `const {${cleaned}} = __req(${JSON.stringify(spec)});`;
    },
  );
  // 处理 import Default from '...'
  code = code.replace(
    /^import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"];?/gm,
    (_, name, spec) => `const ${name} = __req(${JSON.stringify(spec)});`,
  );

  // 处理 export const / let / var / function / async function
  code = code.replace(/^export\s+(const|let|var)\s+([A-Za-z_$][\w$]*)\b/gm, (_, kw, name) => {
    exported.push(name);
    return `${kw} ${name}`;
  });
  code = code.replace(/^export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)\b/gm, (_, asyncKw, name) => {
    exported.push(name);
    return `${asyncKw || ''}function ${name}`;
  });

  // 在 SEA CJS 环境中替换 import.meta.url，避免运行时报错
  code = code.replace(/\bimport\.meta\.url\b/g, "require('node:url').pathToFileURL(process.execPath).href");

  if (exported.length) {
    code += `\nmodule.exports = { ${exported.join(', ')} };\n`;
  }
  return code;
}

function resolveWsRoot() {
  const candidates = [
    path.join(ROOT, 'node_modules', 'ws'),
    path.join(REMOTE_DIR, 'node_modules', 'ws'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.js'))) return dir;
  }
  throw new Error('未找到 ws 依赖，请先在项目根目录执行 npm install');
}

function buildBundleSource() {
  const wsRoot = resolveWsRoot();
  const wsLibDir = path.join(wsRoot, 'lib');
  const modules = new Map();

  // 1. 收入 ws 全部纯 JS 文件
  modules.set('ws/index.js', fs.readFileSync(path.join(wsRoot, 'index.js'), 'utf8'));
  for (const name of fs.readdirSync(wsLibDir).sort()) {
    if (!name.endsWith('.js')) continue;
    modules.set(`ws/lib/${name}`, fs.readFileSync(path.join(wsLibDir, name), 'utf8'));
  }

  // 2. 收入 remote/{policy,common,edge}.mjs（转 CJS）
  for (const name of ['policy.mjs', 'common.mjs', 'edge.mjs']) {
    const raw = fs.readFileSync(path.join(REMOTE_DIR, name), 'utf8');
    modules.set(`remote/${name}`, transformRemoteEsmToCjs(raw));
  }

  const lines = [];
  lines.push("'use strict';");
  lines.push('// Auto-generated single-file bundle for Arcade Remote Server (Edge)');
  lines.push('const __hostRequire = require;');
  lines.push('const __path = __hostRequire("node:path");');
  lines.push('const __factories = Object.create(null);');
  lines.push('const __cache = Object.create(null);');
  lines.push('');

  for (const [id, code] of modules.entries()) {
    lines.push(`__factories[${JSON.stringify(id)}] = function(require, module, exports, __req) {`);
    lines.push(code);
    lines.push('};');
    lines.push('');
  }

  lines.push(`
function __resolveModuleId(fromId, request) {
  if (request === 'ws') return 'ws/index.js';
  if (request.startsWith('./') || request.startsWith('../')) {
    const baseDir = fromId.includes('/') ? fromId.slice(0, fromId.lastIndexOf('/')) : '';
    const joined = __path.posix.normalize(baseDir ? baseDir + '/' + request : request);
    if (__factories[joined]) return joined;
    if (__factories[joined + '.js']) return joined + '.js';
    if (__factories[joined + '.mjs']) return joined + '.mjs';
    if (__factories[joined + '/index.js']) return joined + '/index.js';
  }
  return null;
}

function __makeRequire(fromId) {
  return function localRequire(request) {
    const resolved = __resolveModuleId(fromId, request);
    if (resolved) return __load(resolved);
    return __hostRequire(request);
  };
}

function __load(id) {
  if (__cache[id]) return __cache[id].exports;
  const fn = __factories[id];
  if (!fn) {
    const err = new Error('Cannot find bundled module: ' + id);
    err.code = 'MODULE_NOT_FOUND';
    throw err;
  }
  const mod = { exports: {} };
  __cache[id] = mod;
  const req = __makeRequire(id);
  fn(req, mod, mod.exports, req);
  return mod.exports;
}

globalThis.__ARCADE_SEA_DIR__ = __path.dirname(process.execPath);
globalThis.__ARCADE_SEA_MAIN__ = true;
__load('remote/edge.mjs');
`);

  return lines.join('\n');
}

function main() {
  const [major] = process.versions.node.split('.').map(Number);
  if (major < 24) {
    console.warn(`[build:remote] 当前 Node ${process.version}，建议使用支持 --build-sea 的 Node 26+。`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'arcade-remote-sea-'));
  try {
    const bundlePath = path.join(tmpDir, 'edge-bundle.cjs');
    const seaConfigPath = path.join(tmpDir, 'sea-config.json');

    console.log('[build:remote] 1/3 正在打包 remote/edge.mjs 与 ws 依赖…');
    const bundleCode = buildBundleSource();
    fs.writeFileSync(bundlePath, bundleCode, 'utf8');

    // 先做一次语法与 --help 预检
    console.log('[build:remote] 2/3 正在校验打包产物…');
    execFileSync(process.execPath, [bundlePath, '--help'], { stdio: 'pipe' });

    fs.mkdirSync(path.dirname(outArg), { recursive: true });
    if (fs.existsSync(outArg)) {
      fs.unlinkSync(outArg);
    }

    const seaConfig = {
      main: bundlePath,
      output: outArg,
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
    };
    fs.writeFileSync(seaConfigPath, `${JSON.stringify(seaConfig, null, 2)}\n`, 'utf8');

    console.log(`[build:remote] 3/3 正在调用 Node --build-sea 生成单文件 exe…`);
    execFileSync(process.execPath, [`--build-sea=${seaConfigPath}`], {
      cwd: ROOT,
      stdio: 'inherit',
    });

    const stat = fs.statSync(outArg);
    const mb = (stat.size / (1024 * 1024)).toFixed(1);
    console.log('==============================================================');
    console.log(`[build:remote] 打包成功：${outArg} (${mb} MB)`);
    console.log('[build:remote] 部署方式：仅需把该 .exe 复制到有公网 IP 的 Windows 机器并双击运行。');
    console.log('[build:remote] 首次运行会自动在同目录生成 edge.config.json 与随机密钥。');
    console.log('[build:remote] 后续本地新增/修改公开选曲 API 无需重新打包服务器端。');
    console.log('==============================================================');
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main();
