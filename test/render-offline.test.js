/**
 * 线下赛赛程大屏（/render/offline）渲染测试：
 *   · 主题 & 深浅风格完整接入（render-theme.js / scene-bg.js / scene-light.css）
 *   · 纯 px 布局（无 vh/vw 单位破坏 ?fit=1 预览比例）
 *   · DAY1 / DAY2 / match / pick 四视图完整渲染、SVG 连线、实时高亮不缩放重叠
 *   · 接力赛模式与季军/殿军/冠军实名展示
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

const HTML = fs.readFileSync(path.join('public', 'render', 'offline.html'), 'utf8');
const JS = fs.readFileSync(path.join('public', 'render', 'offline.js'), 'utf8');
const THEME_JS = fs.readFileSync(path.join('public', 'shared', 'render-theme.js'), 'utf8');
const BG_JS = fs.readFileSync(path.join('public', 'shared', 'scene-bg.js'), 'utf8');

function mount(query = '?view=day1&demo=1') {
  const dom = new JSDOM(HTML, {
    url: `http://localhost/render/offline${query}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const handlers = new Map();
  const watchers = new Map();
  w.arcadeWS = {
    on(type, fn) { handlers.set(type, fn); },
    watch(p, fn) { watchers.set(p, fn); },
    path() { return null; },
    start() {},
    notify() {},
  };
  w.HTMLMediaElement.prototype.play = () => Promise.resolve();
  w.HTMLMediaElement.prototype.load = () => {};
  w.eval(BG_JS);
  w.eval(THEME_JS);
  w.eval(JS);
  return { w, handlers, watchers };
}

test('★★ 线下赛画面统一接入整屏主题系统，且不含有毒的 vh 布局与 emoji', () => {
  const visible = HTML.replace(/<!--[\s\S]*?-->/g, '');
  assert.match(visible, /\/shared\/scene-light\.css/, '必须引入 scene-light.css');
  assert.match(visible, /\/shared\/render-theme\.js/, '必须引入 render-theme.js');
  assert.match(visible, /\/shared\/scene-bg\.js/, '必须引入 scene-bg.js');
  assert.match(visible, /liveroom-background\.mp4/, '默认深色背景与其他整屏场景一致');
  assert.match(visible, /liveroom-background\.png/, '必须保留静态背景兜底');
  assert.ok(!/\b\d+vh\b/.test(visible), '1920×1080 舞台内不得使用 vh 单位，否则 ?fit=1 预览比例失真');
  assert.ok(!/🏆/.test(visible + JS), '不得使用 emoji 图标');
  assert.ok(!/(渲染失败|加载失败|出错了|Error:)/.test(visible), '画面不得包含用户可见错误文案');
});

test('★★ ?style=light 与 ?theme=official 正确切换主题变量与背景', () => {
  const { w } = mount('?view=day1&demo=1&theme=official&style=light');
  assert.equal(w.document.documentElement.dataset.theme, 'official');
  assert.equal(w.document.documentElement.dataset.style, 'light');
  assert.equal(w.document.documentElement.style.getPropertyValue('--accent'), '#00c8ff');
  assert.equal(w.document.documentElement.style.getPropertyValue('--ink'), '#0e1b26');
});

test('★★ DAY1 视图：三轮瑞士轮 + 战绩总览 + 直通 4 队 + 复活赛 + DAY2 6 队与 SVG 连线', () => {
  const { w } = mount('?view=day1&demo=1');
  const doc = w.document;
  assert.equal(doc.getElementById('flow').classList.contains('hidden'), false);
  assert.equal(doc.getElementById('viewMatch').classList.contains('hidden'), true);
  assert.equal(doc.getElementById('viewPick').classList.contains('hidden'), true);

  const nodes = doc.querySelectorAll('#nodes .node');
  assert.equal(nodes.length, 7, 'DAY1 应包含 R1/R2/R3/直通4队/战绩总览/复活赛/DAY2 6队 共 7 个节点');
  const paths = doc.querySelectorAll('#links path');
  assert.equal(paths.length, 6, 'DAY1 应绘制 6 条连线（含直通 4 队 → DAY2）');
  const liveNodes = doc.querySelectorAll('#nodes .node.live');
  assert.equal(liveNodes.length, 1, '当前进行中的瑞士轮 R3 应标为 live');
  assert.equal(liveNodes[0].style.transform, '', 'live 节点不得使用 transform: scale() 造成重叠');
  assert.match(doc.getElementById('nodes').textContent, /TBX/);
  assert.match(doc.getElementById('nodes').textContent, /复活赛 · 4 进 2/);
});

test('★★ DAY2 视图：小组积分与对阵 + 双败淘汰 + 殿军/季军/冠军实名 + 不缩放重叠', () => {
  const { w, handlers } = mount('?view=day2');
  const t = (id, name) => ({ id, name, players: {} });
  const teams = [t('t1', 'ALPHA'), t('t2', 'BETA'), t('t3', 'GAMMA'), t('t4', 'DELTA'), t('t5', 'EPSILON'), t('t6', 'ZETA')];
  const m = (id, stage, a, b, o = {}) => ({
    id, stage, kind: 'relay', teamAId: a.id, teamBId: b.id, teamA: a, teamB: b,
    done: !!o.done, winner: o.winner || null, aPoints: o.a || 0, bPoints: o.b || 0,
  });
  const g1 = m('g1', 'g1', teams[0], teams[3], { done: true, winner: 'a', a: 4030000, b: 4010000 });
  const g2 = m('g2', 'g2', teams[1], teams[4], { done: true, winner: 'b', a: 3990000, b: 4020000 });
  const g3 = m('g3', 'g3', teams[3], teams[4], { done: true, winner: 'a', a: 4025000, b: 4005000 });
  const fin = m('final', 'final', teams[0], teams[3], { done: false, a: 4, b: 2 });

  handlers.get('offline:state')({
    offline: {
      meta: { eventName: '测试线下赛' },
      teams,
      phase: { swiss: { round: 3 } },
      standings: {
        A: [{ rank: 1, team: teams[0], points: 10, wins: 2, losses: 0 }, { rank: 2, team: teams[1], points: 5, wins: 1, losses: 1 }, { rank: 3, team: teams[2], points: 1, wins: 0, losses: 2 }],
        B: [{ rank: 1, team: teams[3], points: 9, wins: 2, losses: 0 }, { rank: 2, team: teams[4], points: 6, wins: 1, losses: 1 }, { rank: 3, team: teams[5], points: 2, wins: 0, losses: 2 }],
      },
      groupMatches: { A: [], B: [] },
      playoffs: { g1, g2, g3, final: fin },
      current: fin,
      champion: null,
    },
  });

  const doc = w.document;
  const nodes = doc.querySelectorAll('#nodes .node');
  assert.equal(nodes.length, 9, 'DAY2 应包含 A/B 组 + G1/G2/G3/决赛 + 殿/季/冠军 共 9 个节点');
  const liveNodes = doc.querySelectorAll('#nodes .node.live');
  assert.equal(liveNodes.length, 1, '正在进行的总决赛应标为 live');
  assert.equal(liveNodes[0].style.transform, '', 'DAY2 live 节点不得使用 scale() 避免遮挡相邻节点');

  const text = doc.getElementById('nodes').textContent;
  assert.match(text, /BETA/, 'G2 败者应显示在殿军卡片中');
  assert.match(text, /EPSILON/, 'G3 败者应显示在季军卡片中');
  assert.equal(doc.querySelectorAll('#links path').length, 11, 'DAY2 应绘制 11 条晋级/淘汰连线');
});

test('★★ 当前对局视图：支持 4 小局积分赛与接力赛排行榜', () => {
  const { w } = mount('?view=match&demo=1');
  const doc = w.document;
  assert.equal(doc.getElementById('viewMatch').classList.contains('hidden'), false);
  assert.equal(doc.querySelectorAll('.ser-row').length, 4, '应完整展示 4 个小局');
  assert.equal(doc.querySelectorAll('.ser-row.cur').length, 1, '应高亮当前进行中的小局');
  assert.ok(doc.querySelectorAll('.song-chip').length >= 2, '已选曲的小局应显示曲目与成绩胶囊');

  // 切换到接力赛
  const { w: w2, handlers } = mount('?view=match');
  const teams = [{ id: 't1', name: 'RED' }, { id: 't2', name: 'BLUE' }, { id: 't3', name: 'GREEN' }, { id: 't4', name: 'GOLD' }];
  handlers.get('offline:state')({
    offline: {
      meta: { eventName: '测试赛' },
      teams,
      phase: {},
      current: {
        id: 'rev', label: 'DAY1 · 复活赛', kind: 'relay', relaySongs: 4,
        teamIds: ['t1', 't2', 't3', 't4'],
        songs: [{ name: 'Song A' }, { name: 'Song B' }, { name: 'Song C' }, { name: 'Song D' }],
        scores: [[1005000, 1004000, 1003000, 1002000], [1001000, 1000000, 999000, 998000], [990000, 990000, 990000, 990000], [980000, 980000, 980000, 980000]],
      },
    },
  });
  assert.equal(w2.document.querySelectorAll('.relay-tr:not(.head)').length, 4, '复活赛接力模式应显示 4 支队伍排行');
  assert.match(w2.document.getElementById('mtSeries').textContent, /RED/);
});

test('★★ 选曲与 BAN 视图：展示 4 张候选卡、BAN 印章与最终选用高亮', () => {
  const { w } = mount('?view=pick&demo=1');
  const doc = w.document;
  assert.equal(doc.getElementById('viewPick').classList.contains('hidden'), false);
  assert.equal(doc.querySelectorAll('.pick-card').length, 4, '应渲染 4 张候选曲目卡');
  assert.equal(doc.querySelectorAll('.pick-card.banned').length, 2, '应有 2 张被 BAN 卡片');
  assert.equal(doc.querySelectorAll('.pick-card.final').length, 2, '应有 2 张最终选用卡片');
  assert.equal(doc.querySelectorAll('.pc-ban-stamp').length, 2, '被 BAN 卡片应带 BANNED 印章');
});
