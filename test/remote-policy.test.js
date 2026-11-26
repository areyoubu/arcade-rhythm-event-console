/**
 * 公网远端入口白名单 —— 控制接口绝不能漏出去。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowed, isApiPath, getClientIp, exportPolicy, createPolicyMatcher, isForbiddenPublicPath,
} from '../remote/policy.mjs';

test('★★ 只放行签到 / 选曲所需的公共路径', () => {
  for (const p of ['/join', '/pick', '/mpick', '/shared/style.css', '/shared/font.css', '/api/music', '/api/music/meta', '/api/match/public', '/api/offline/public']) {
    assert.equal(isAllowed('GET', p), true, `GET ${p} 应放行`);
    assert.equal(isAllowed('HEAD', p), true, `HEAD ${p} 应放行`);
  }
  for (const p of ['/api/match/pick', '/api/lottery/join']) {
    assert.equal(isAllowed('POST', p), true, `POST ${p} 应放行`);
  }
});

test('★★ 选曲页曲绘与字体（前缀路径）放行，但仍是只读', () => {
  for (const p of ['/covers/487.webp', '/covers/1234.webp', '/fonts/zihui-wenyihei.ttf']) {
    assert.equal(isAllowed('GET', p), true, `GET ${p} 应放行`);
    assert.equal(isAllowed('HEAD', p), true, `HEAD ${p} 应放行`);
  }
  // 前缀路径绝不允许 POST / 其他方法
  assert.equal(isAllowed('POST', '/covers/487.webp'), false, '曲绘不能走 POST');
  assert.equal(isAllowed('DELETE', '/covers/487.webp'), false, '曲绘不能走 DELETE');
  assert.equal(isAllowed('POST', '/fonts/zihui-wenyihei.ttf'), false, '字体不能走 POST');
});

test('★★ 控制接口 / OBS 源 / 设置 / WebSocket 一律不放行', () => {
  const denied = [
    '/ws', '/outputs', '/match', '/scoreboard', '/settings', '/overlay',
    '/render/match', '/render/score', '/api/match/state', '/api/offline/state', '/api/lottery/state',
    '/api/config', '/api/entities', '/api/score/state', '/api/match/pickUrl',
    '/api/match/qr', '/api/lottery/qr', '/api/overlay/state',
    '/api/music/songs', '/api/music/import', '/api/music/1',
    '/media/x.png', '/assets/x.png', '/data/covers/1.webp',
  ];
  for (const p of denied) assert.equal(isAllowed('GET', p), false, `GET ${p} 不应放行`);
  assert.equal(isAllowed('POST', '/api/music/import'), false, '曲目库导入是控制端接口，不能走公网');
  assert.equal(isAllowed('POST', '/api/music/songs'), false, '曲目增改删不能走公网');
  assert.equal(isAllowed('GET', '/api/match/pick'), false, '选曲提交只允许 POST');
  assert.equal(isAllowed('POST', '/api/match/public'), false, '公开状态只允许 GET');
  assert.equal(isApiPath('/api/match/state'), true);
});

test('★ 客户端 IP：直连取 socket；可信反代才读 XFF', () => {
  const req = {
    socket: { remoteAddress: '::ffff:203.0.113.9' },
    headers: { 'x-forwarded-for': '198.51.100.1, 10.0.0.1' },
  };
  assert.equal(getClientIp(req, false), '203.0.113.9', '直连不能信任客户端自带的 XFF');
  assert.equal(getClientIp(req, true), '198.51.100.1', '可信反代取第一个 XFF');
});

test('★★ 动态白名单同步：允许新公开 API，同时纵深黑名单始终拦住管理/控制路径', () => {
  const exported = exportPolicy();
  assert.ok(exported.get.includes('/pick'));
  assert.ok(exported.get.includes('/mpick'));
  assert.ok(exported.post.includes('/api/match/pick'));
  assert.ok(exported.getPrefix.includes('/covers/'));

  const matcher = createPolicyMatcher({
    get: [...exported.get, '/vote', '/api/vote/public', '/api/config', '/settings', '/api/admin/status', '/api/match/state', '../etc/passwd'],
    post: [...exported.post, '/api/vote/submit', '/api/config', '/api/music/import'],
    getPrefix: [...exported.getPrefix, '/badges/', '/api/', '/render/'],
  });

  assert.equal(matcher.dynamic, true);
  assert.equal(matcher.isAllowed('GET', '/vote'), true, '新增公开页面应放行');
  assert.equal(matcher.isAllowed('GET', '/api/vote/public'), true, '新增公开 GET API 应放行');
  assert.equal(matcher.isAllowed('POST', '/api/vote/submit'), true, '新增公开 POST API 应放行');
  assert.equal(matcher.isAllowed('GET', '/badges/top8.png'), true, '新增公开静态前缀应放行');

  // 即使动态策略里夹带了管理/控制/过宽前缀，也必须被纵深黑名单拦截
  assert.equal(matcher.isAllowed('GET', '/api/config'), false);
  assert.equal(matcher.isAllowed('POST', '/api/config'), false);
  assert.equal(matcher.isAllowed('GET', '/api/admin/status'), false);
  assert.equal(matcher.isAllowed('GET', '/api/match/state'), false);
  assert.equal(matcher.isAllowed('POST', '/api/music/import'), false);
  assert.equal(matcher.isAllowed('GET', '/settings'), false);
  assert.equal(matcher.isAllowed('GET', '/render/match'), false);
  assert.equal(matcher.isAllowed('GET', '/api/anything-unlisted'), false, '/api/ 过宽前缀不能生效');
  assert.equal(isForbiddenPublicPath('/ws'), true);
});
