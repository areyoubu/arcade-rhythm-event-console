/**
 * 公网远端入口的「白名单」和客户端 IP 解析（纯函数，便于测试）。
 *
 * 原则：公网只开放「现场签到」和「扫码选曲」，其余一律不转发。
 * 只暴露具体路径，不做 /api 前缀放行 —— 否则哪天新增控制接口会意外漏到公网。
 */

export const PUBLIC_GET = new Set([
  '/join',                 // 现场签到页
  '/pick',                 // 手机扫码选曲页
  '/mpick',                // 线下赛手机选曲页
  '/shared/style.css',     // 签到页使用的基础样式
  '/shared/font.css',      // 页面统一字体（字由文艺黑）
  '/api/music',            // 选曲搜索（页面内部使用）
  '/api/music/meta',       // 分类 / 难度元信息
  '/api/match/public',     // 已选曲目 / ban 列表（无分数、无选手）
  '/api/offline/public',   // 线下赛手机选曲公开状态（无后台赛程管理数据）
]);

/**
 * 前缀放行的只读静态资源。只允许固定前缀，且必须是 GET / HEAD ——
 * 选曲页的曲绘 <img> 和页面字体必须能加载，否则手机端曲绘 / 文字会缺。
 * 曲绘只是专辑封面（数据本就在 /api/music 里公开返回），不涉及控制数据。
 */
export const PUBLIC_GET_PREFIX = [
  '/covers/',              // 曲目封面（选曲页 <img src="/covers/…">）
  '/fonts/',               // 字体文件（font.css 里的 @font-face）
];

export const PUBLIC_POST = new Set([
  // 线下赛手机选曲：选手手机 ban 曲，不登录
  '/api/offline/pick/ban',
  '/api/offline/pick/select',
  '/api/offline/pick/confirm',
  '/api/offline/pick/unselect',
  '/api/match/pick',       // 提交选曲（进入导播确认队列）
  '/api/lottery/join',     // 提交现场签到
]);

/**
 * 纵深防御黑名单：即使将来由已认证 Agent 动态同步白名单，
 * Edge 也绝不允许放行控制台页面、OBS 渲染源、WebSocket 或后台管理 API。
 */
const DENIED_EXACT = new Set([
  '/ws', '/outputs', '/match', '/scoreboard', '/settings', '/overlay',
  '/director', '/replay', '/transitions', '/people', '/credits', '/media',
  '/templates', '/lottery', '/guests', '/music', '/offline', '/firststand',
  '/random', '/pickshow', '/standby', '/commentary', '/cast', '/cues',
  '/logs', '/admin-setup', '/libraries',
]);

const DENIED_PREFIX = [
  '/render/', '/media/', '/assets/', '/data/',
  '/api/admin', '/api/config', '/api/overlay', '/api/entities',
  '/api/templates', '/api/media', '/api/replay', '/api/obs',
  '/api/vmix', '/api/cues', '/api/logs', '/api/score', '/api/credits',
  '/api/settings', '/api/standby', '/api/commentary', '/api/health',
  '/api/match/state', '/api/match/pickUrl', '/api/match/qr',
  '/api/offline/state', '/api/lottery/state', '/api/lottery/qr',
  '/api/music/songs', '/api/music/import',
];

function isValidRouteString(p) {
  if (typeof p !== 'string') return false;
  if (!p.startsWith('/') || p.length < 2 || p.length > 200) return false;
  if (p.includes('..') || p.includes('//') || p.includes('\\')) return false;
  if (/[\s?#\x00-\x1f\x7f]/.test(p)) return false;
  return true;
}

export function isForbiddenPublicPath(pathname) {
  const p = String(pathname || '');
  if (!isValidRouteString(p)) return true;
  if (DENIED_EXACT.has(p)) return true;
  for (const prefix of DENIED_PREFIX) {
    if (prefix.endsWith('/')) {
      if (p.startsWith(prefix)) return true;
    } else if (p === prefix || p.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function isApiPath(pathname) {
  return pathname === '/api' || String(pathname).startsWith('/api/');
}

/**
 * 导出当前本地白名单，供 Agent 在隧道握手时同步给公网 Edge。
 * 以后新增/修改公开选曲页面或公开 API 时，只需更新本地并重启本地端，
 * 公网服务器（含单文件 .exe）会自动同步最新规则，无需重新打包部署。
 */
export function exportPolicy() {
  return {
    get: [...PUBLIC_GET],
    post: [...PUBLIC_POST],
    getPrefix: [...PUBLIC_GET_PREFIX],
  };
}

/**
 * 根据策略对象创建校验器；未传 spec 时退回内置静态白名单。
 * 动态同步的路由会经过格式与纵深黑名单校验，避免控制接口意外暴露。
 */
export function createPolicyMatcher(spec = null) {
  let getSet = PUBLIC_GET;
  let postSet = PUBLIC_POST;
  let getPrefix = PUBLIC_GET_PREFIX;
  let dynamic = false;

  if (spec && typeof spec === 'object') {
    const cleanExact = (arr) => {
      const out = new Set();
      if (!Array.isArray(arr)) return out;
      for (const raw of arr.slice(0, 256)) {
        const p = String(raw || '').trim();
        if (!isForbiddenPublicPath(p)) out.add(p);
      }
      return out;
    };
    const cleanPrefix = (arr) => {
      const out = [];
      const seen = new Set();
      if (!Array.isArray(arr)) return out;
      for (const raw of arr.slice(0, 64)) {
        const p = String(raw || '').trim();
        if (!isValidRouteString(p) || !p.endsWith('/') || p.length < 3) continue;
        // 禁止 /api/ 等过宽前缀，防止误放行控制接口
        if (p === '/api/' || isForbiddenPublicPath(p)) continue;
        if (!seen.has(p)) { seen.add(p); out.push(p); }
      }
      return out;
    };

    const g = cleanExact(spec.get);
    const po = cleanExact(spec.post);
    const gp = cleanPrefix(spec.getPrefix);
    if (g.size || po.size || gp.length) {
      getSet = g;
      postSet = po;
      getPrefix = gp;
      dynamic = true;
    }
  }

  return {
    dynamic,
    get: getSet,
    post: postSet,
    getPrefix,
    count: { get: getSet.size, post: postSet.size, getPrefix: getPrefix.length },
    isAllowed(method, pathname) {
      const m = String(method || '').toUpperCase();
      const p = String(pathname || '');
      if (isForbiddenPublicPath(p)) return false;
      if (m === 'GET' || m === 'HEAD') {
        if (getSet.has(p)) return true;
        return getPrefix.some((prefix) => p.startsWith(prefix));
      }
      if (m === 'POST') return postSet.has(p);
      return false;
    },
    isKnownPath(method, pathname) {
      const m = String(method || '').toUpperCase();
      const p = String(pathname || '');
      return getSet.has(p) || postSet.has(p)
        || ((m === 'GET' || m === 'HEAD') && getPrefix.some((prefix) => p.startsWith(prefix)));
    },
  };
}

/** @param {string} method @param {string} pathname 不含 query 的路径 */
export function isAllowed(method, pathname) {
  const m = String(method || '').toUpperCase();
  const p = String(pathname || '');
  if (m === 'GET' || m === 'HEAD') {
    if (PUBLIC_GET.has(p)) return true;
    return PUBLIC_GET_PREFIX.some((prefix) => p.startsWith(prefix));
  }
  if (m === 'POST') return PUBLIC_POST.has(p);
  return false;
}

export function normalizeIp(ip) {
  return String(ip || '').trim()
    .replace(/^::ffff:/i, '')
    .replace(/^\[|\]$/g, '');
}

/**
 * 远端看到的客户端 IP。
 * trustProxy 只应在「前面有自己可信的反代（Caddy / nginx / Cloudflare）」时开启；
 * 直接暴露公网时保持 false，否则任何人都能伪造 X-Forwarded-For 绕过限流。
 */
export function getClientIp(req, trustProxy = false) {
  if (trustProxy) {
    const h = req.headers || {};
    const first = String(h['x-forwarded-for'] || '').split(',')[0];
    const ip = normalizeIp(first || h['cf-connecting-ip'] || h['x-real-ip'] || '');
    if (ip) return ip;
  }
  return normalizeIp(req.socket?.remoteAddress || '') || 'unknown';
}
