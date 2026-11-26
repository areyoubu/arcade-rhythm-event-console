#!/usr/bin/env node
/**
 * 本地端统一启动器：
 *   1. 启动赛事主控制台（server/index.js），并自动注入 remote/agent.config.json 里的 remoteToken；
 *   2. 若已配置公网远端服务器（edgeUrl + token），自动启动内网 Agent 隧道，将本地公开选曲/签到服务转发到公网；
 *   3. 若未配置远端服务器（或传入 --local-only），仅以纯本地模式运行，选曲（/pick、/mpick）与签到（/join）直接在本地提供服务；
 *   4. 传入 --setup / --gui 时打开本地图形配置台，方便可视化填写远端地址与密钥。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG as AGENT_DEFAULT, startAgent } from '../remote/agent.mjs';

const TOOLS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TOOLS_DIR, '..');
const REMOTE_DIR = path.join(ROOT, 'remote');
const PLACEHOLDER_TOKEN = 'CHANGE-ME-TO-A-LONG-RANDOM-STRING';

const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`赛事控制软件 · 本地端统一启动器

用法：
  启动本地端.bat                启动主控制台；若已配置远端服务器则自动建立隧道
  启动本地端.bat --local-only   仅本地运行，不连接远端服务器
  启动本地端.bat --setup        打开本地端图形配置台（可视化配置远端服务器地址与密钥）

说明：
  · 未连接远端服务器（或远端服务器离线）时，主控与选曲服务（/pick、/mpick、/join）仍在本地正常提供服务；
  · 远端隧道配置文件：remote/agent.config.json（也可用环境变量 AGENT_CONFIG 指定）。`);
  process.exit(0);
}

// 图形配置台模式
if (args.includes('--setup') || args.includes('--gui')) {
  const setupArgs = [path.join(REMOTE_DIR, 'setup.mjs'), '--role=agent', '--auto-start'];
  const passThrough = args.filter((a) => a !== '--setup' && a !== '--gui');
  const child = spawn(process.execPath, [...setupArgs, ...passThrough], {
    cwd: ROOT,
    env: process.env,
    stdio: 'inherit',
    windowsHide: false,
  });
  child.on('exit', (code, sig) => process.exit(typeof code === 'number' ? code : (sig ? 1 : 0)));
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { try { child.kill(sig); } catch { /* ignore */ } });
  }
} else {
  runLocalMode();
}

function getLanIps() {
  const ips = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) ips.push(item.address);
    }
  }
  return ips;
}

function readAgentConfigRaw() {
  const explicit = process.env.AGENT_CONFIG;
  const file = explicit
    ? path.resolve(process.cwd(), explicit)
    : path.join(REMOTE_DIR, 'agent.config.json');
  const raw = { ...AGENT_DEFAULT };
  let exists = false;
  if (fs.existsSync(file)) {
    exists = true;
    try {
      Object.assign(raw, JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      console.warn(`[local] 读取 ${file} 失败（将回退为纯本地模式）：${e.message}`);
    }
  }
  if (process.env.AGENT_EDGE_URL !== undefined) raw.edgeUrl = String(process.env.AGENT_EDGE_URL);
  else if (process.env.EDGE_URL !== undefined) raw.edgeUrl = String(process.env.EDGE_URL);
  if (process.env.AGENT_TOKEN !== undefined) raw.token = String(process.env.AGENT_TOKEN);
  else if (process.env.EDGE_AGENT_TOKEN !== undefined) raw.token = String(process.env.EDGE_AGENT_TOKEN);
  if (process.env.AGENT_LOCAL_UPSTREAM !== undefined) raw.localUpstream = String(process.env.AGENT_LOCAL_UPSTREAM);
  if (process.env.AGENT_REMOTE_TOKEN !== undefined) raw.remoteToken = String(process.env.AGENT_REMOTE_TOKEN);
  return { file, exists, cfg: raw };
}

function isRemoteConfigured(cfg) {
  const edgeUrl = String(cfg.edgeUrl || '').trim();
  const token = String(cfg.token || '').trim();
  if (!edgeUrl || !token) return false;
  if (token === PLACEHOLDER_TOKEN) return false;
  if (/event\.example\.com/i.test(edgeUrl)) return false;
  try {
    const u = new URL(edgeUrl);
    return u.protocol === 'ws:' || u.protocol === 'wss:';
  } catch {
    return false;
  }
}

async function waitForLocalReady(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  const target = `${String(baseUrl).replace(/\/+$/, '')}/api/health`;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(target, { signal: AbortSignal.timeout(1000) });
      if (res.ok || res.status === 401) return true;
    } catch { /* 等待启动 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function runLocalMode() {
  const localOnly = args.includes('--local-only');
  const { file, cfg } = readAgentConfigRaw();
  const remoteToken = String(cfg.remoteToken || process.env.LP_REMOTE_TOKEN || '').trim();
  const wantRemote = !localOnly && isRemoteConfigured(cfg);
  const localBase = String(cfg.localUpstream || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const lanIps = getLanIps();

  console.log('==============================================================');
  console.log('[local] 正在启动街机音游赛事控制台（本地端）…');
  console.log(`[local] 本机控制台：${localBase}`);
  if (lanIps.length) {
    const port = (() => { try { return new URL(localBase).port || '3000'; } catch { return '3000'; } })();
    console.log(`[local] 局域网访问：http://${lanIps[0]}:${port}  （选曲 /pick  线下选曲 /mpick  签到 /join）`);
  }
  if (wantRemote) {
    console.log(`[local] 公网隧道：已启用 -> ${cfg.edgeUrl}（断线不影响本地选曲）`);
  } else if (localOnly) {
    console.log('[local] 公网隧道：已按 --local-only 关闭，纯本地运行。');
  } else {
    console.log('[local] 公网隧道：未配置，当前以纯本地模式运行（选曲与签到服务均在本地可用）。');
    console.log(`[local] 如需对接公网服务器，运行「启动本地端.bat --setup」或编辑 ${path.relative(ROOT, file)}`);
  }
  console.log('==============================================================');

  const env = { ...process.env };
  if (remoteToken) env.LP_REMOTE_TOKEN = remoteToken;

  const mainChild = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
    cwd: ROOT,
    env,
    stdio: 'inherit',
    windowsHide: false,
  });

  let agentHandle = null;
  let stopping = false;

  if (wantRemote) {
    waitForLocalReady(localBase, 8000).then(() => {
      if (stopping || mainChild.exitCode !== null) return;
      try {
        agentHandle = startAgent(cfg);
      } catch (e) {
        console.error(`[local] 启动公网隧道失败（本地服务不受影响）：${e.message}`);
      }
    });
  }

  function shutdown(sig) {
    if (stopping) return;
    stopping = true;
    console.log(`\n[local] 收到 ${sig}，正在关闭本地端…`);
    try { agentHandle?.stop(); } catch { /* ignore */ }
    try { mainChild.kill(sig); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 2000).unref();
  }

  mainChild.on('error', (e) => {
    console.error(`[local] 主控制台启动失败：${e.message}`);
    try { agentHandle?.stop(); } catch { /* ignore */ }
    process.exit(1);
  });

  mainChild.on('exit', (code, signal) => {
    try { agentHandle?.stop(); } catch { /* ignore */ }
    process.exit(typeof code === 'number' ? code : (signal ? 1 : 0));
  });

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
