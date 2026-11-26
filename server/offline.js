/**
 * 模块 H —— 线下赛（两天赛程）。
 *
 * 赛程结构（全部落在同一份状态里，画面与控制页读同一份数据）：
 *
 *   DAY1  瑞士轮 8 进 4（3 轮 / 最多 10 场）：同战绩配对、2 胜晋级、2 负淘汰
 *         复活赛 4 进 2：4 队打 4 首随机曲（每队每人 1 首），总分前二晋级
 *
 *   DAY2  小组赛：6 队分 A/B 两组（1/2/3 号种子各一支），组内单循环 3 场
 *         淘汰赛：G1（A1vB1）→ G2（A2vB2）→ G3（G1 败 v G2 胜）
 *         决赛：4 小局 × 3 首
 *
 * 三种对局形态：
 *   series  两队 4 小局（先锋/中坚/副将/大将），每局 2 首，按完胜/险胜/惜败算分
 *   relay   N 首单曲，两队各录 N 个分数（复活赛 4 首、淘汰赛 4 首）
 *   final   4 小局各 3 首：前两首选4禁2、第三首裁判随机；逐首比高低 + 总分加成
 *
 * 曲目一律由导播录入（现场用随机选曲大屏抽），模块只校验定数范围。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ROOT, getConfig } from './config.js';
import { set } from './state.js';
import * as entities from './entities.js';
import * as music from './music.js';
import * as hub from './ws-hub.js';
import * as score from './score.js';
import * as libs from './song-libraries.js';
import * as match from './match.js';
import * as pickshow from './pickshow.js';
import * as log from './logger.js';

const FILE = () => process.env.LP_OFFLINE_FILE || path.join(ROOT, 'data', 'offline.json');

export const EVENT_NAME = '线下赛';
export const TEAM_SLOTS = 8;

/** 小局顺序（与「一/二/三/四号位」对应：四号位打先锋，一号位打大将） */
export const SERIES_DEFS = [
  { key: 'vanguard', name: '先锋战', pos: 4, points: 2 },
  { key: 'center', name: '中坚战', pos: 3, points: 2 },
  { key: 'vice', name: '副将战', pos: 2, points: 2 },
  { key: 'general', name: '大将战', pos: 1, points: 3 },
];

/** 各阶段每位选手的定数范围（按位置 4/3/2/1） */
export const POSITION_RANGES = {
  day1: { 4: [14.7, 15.1], 3: [14.9, 15.3], 2: [14.9, 15.3], 1: [15.1, 15.5] },
  day2: { 4: [14.8, 15.2], 3: [15.0, 15.4], 2: [15.0, 15.4], 1: [15.2, 15.6] },
};

/** 复活赛 / 淘汰赛的固定曲目定数区间 */
export const REVIVAL_RANGES = [[14.7, 14.9], [14.9, 15.1], [15.1, 15.3], [15.3, 15.5]];
export const PLAYOFF_RANGES = [[14.8, 15.0], [15.0, 15.2], [15.2, 15.4], [15.4, 15.6]];

const STAGES = {
  d1r1: { label: 'DAY1 · 瑞士轮 R1', day: 1 },
  d1r2: { label: 'DAY1 · 瑞士轮 R2', day: 1 },
  d1r3: { label: 'DAY1 · 瑞士轮 R3', day: 1 },
  revival: { label: 'DAY1 · 复活赛 4 进 2', day: 1 },
  groupA: { label: 'DAY2 · A 组循环赛', day: 2 },
  groupB: { label: 'DAY2 · B 组循环赛', day: 2 },
  g1: { label: 'DAY2 · 淘汰赛 G1', day: 2 },
  g2: { label: 'DAY2 · 淘汰赛 G2', day: 2 },
  g3: { label: 'DAY2 · 淘汰赛 G3', day: 2 },
  final: { label: 'DAY2 · 决赛', day: 2 },
};

const st = {
  meta: { eventName: EVENT_NAME, seededAt: 0 },
  /** 8 个队伍位：{ id, entityId, name, image, players: {1..4} } */
  teams: [],
  /** 全部对局：id -> match */
  matches: {},
  /** 流程进度 */
  phase: {
    swiss: { round: 0, done: false },      // 0=未抽签 1..3=当前轮次
    revival: { done: false },
    groupDraw: { done: false },
    playoffs: { done: false },
    final: { done: false },
  },
  current: null,      // 当前进行中的 matchId
  champion: null,
  revision: 0,
};

// ─────────────────────────────────────────────────────────────
// 工具
// ─────────────────────────────────────────────────────────────
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clampScore = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 0 && n <= 10_100_000 ? n : null;
};

function nack(code, msg) { return { ok: false, nack: { code, msg } }; }
function ok(extra = {}) { return { ok: true, state: snapshot(), ...extra }; }

function teamById(id) { return st.teams.find((t) => t.id === id) || null; }
function matchById(id) { return st.matches[id] || null; }

/** 某一阶段的对局列表（按生成顺序） */
function matchesOf(stage) {
  return Object.values(st.matches).filter((m) => m.stage === stage).sort((a, b) => a.order - b.order);
}

// ─────────────────────────────────────────────────────────────
// 纯函数：判分（可单测）
// ─────────────────────────────────────────────────────────────

/**
 * 两首曲目的小局判分。
 *
 *   两首都高 → 完胜（满额分，如 2 / 大将 3）
 *   两首都低 → 完败（0）
 *   一高一低 → 总分高者险胜（满额分）、低者惜败（1 分）
 *   一高一低但总分相同 → 平（双方各 1 分）
 *   有单曲平分 → 该曲不算「高」，按剩余曲目判
 *
 * @param {[number,number]} a 队伍 A 两首分数
 * @param {[number,number]} b 队伍 B 两首分数
 * @param {number} maxPoints 该小局满额分（先锋/中坚/副将 2，大将 3）
 */
export function judgeSeries(a, b, maxPoints = 2) {
  const av = a.map((x) => num(x, 0));
  const bv = b.map((x) => num(x, 0));
  const wins = av.map((x, i) => (x > bv[i] ? 1 : 0));   // 1 = A 高
  const totalA = av.reduce((x, y) => x + y, 0);
  const totalB = bv.reduce((x, y) => x + y, 0);
  const aWins = wins.reduce((x, y) => x + y, 0);
  const bWins = av.filter((x, i) => x < bv[i]).length;

  let kind;
  let aPoints = 0;
  let bPoints = 0;
  if (aWins > 0 && bWins === 0) {
    kind = 'complete';            // A 完胜（不败且至少赢 1 首）
    aPoints = maxPoints;
  } else if (bWins > 0 && aWins === 0) {
    kind = 'crushed';             // A 完败
    bPoints = maxPoints;
  } else if (aWins === 0 && bWins === 0) {
    kind = 'split-tie';           // 全部曲目同分：各 1 分
    aPoints = 1;
    bPoints = 1;
  } else {
    // 一高一低
    if (totalA > totalB) {
      kind = 'narrow-win';        // A 险胜
      aPoints = maxPoints;
      bPoints = 1;
    } else if (totalA < totalB) {
      kind = 'narrow-loss';       // A 惜败
      bPoints = maxPoints;
      aPoints = 1;
    } else {
      kind = 'split-tie';         // 总分相同：各 1 分
      aPoints = 1;
      bPoints = 1;
    }
  }
  return { kind, aPoints, bPoints, totalA, totalB, songWins: wins };
}

/** 逐首比高低的赛制（决赛 / 接力赛）：每首赢家得 perSong 分，总分高者再加 1 分 */
export function judgeBySongs(a, b, { perSong = 1, bonus = 1 } = {}) {
  const av = a.map((x) => num(x, 0));
  const bv = b.map((x) => num(x, 0));
  let aPoints = 0;
  let bPoints = 0;
  let aSongs = 0;
  let bSongs = 0;
  av.forEach((x, i) => {
    if (x > bv[i]) { aPoints += perSong; aSongs++; }
    else if (x < bv[i]) { bPoints += perSong; bSongs++; }
  });
  const totalA = av.reduce((x, y) => x + y, 0);
  const totalB = bv.reduce((x, y) => x + y, 0);
  if (totalA > totalB) aPoints += bonus;
  else if (totalA < totalB) bPoints += bonus;
  return { aPoints, bPoints, totalA, totalB, aSongs, bSongs };
}

/** 一组分数是否填满 */
export function filled(arr, n) {
  return Array.isArray(arr) && arr.length >= n && arr.slice(0, n).every((x) => Number.isFinite(Number(x)) && x !== null && x !== '');
}

// ─────────────────────────────────────────────────────────────
// 持久化
// ─────────────────────────────────────────────────────────────

export function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    st.meta = { ...st.meta, ...(raw.meta || {}) };
    st.teams = Array.isArray(raw.teams) ? raw.teams : [];
    st.matches = raw.matches && typeof raw.matches === 'object' ? raw.matches : {};
    st.phase = { ...st.phase, ...(raw.phase || {}) };
    st.current = raw.current || null;
    st.champion = raw.champion || null;
  } catch { /* 首次启动没有文件 */ }
  broadcast();
  return snapshot();
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.writeFileSync(FILE(), `${JSON.stringify({
      meta: st.meta, teams: st.teams, matches: st.matches,
      phase: st.phase, current: st.current, champion: st.champion, savedAt: Date.now(),
    }, null, 2)}\n`, 'utf8');
  } catch (e) {
    log.warn('offline', '线下赛数据写盘失败（不影响本次比赛）', { err: e.message });
  }
}

function changed() { save(); broadcast(); }

// ─────────────────────────────────────────────────────────────
// 视图
// ─────────────────────────────────────────────────────────────

function teamView(t) {
  if (!t) return null;
  const players = {};
  for (const pos of [1, 2, 3, 4]) players[pos] = t.players?.[pos] || null;
  return {
    id: t.id, entityId: t.entityId || '', name: t.name || '—', image: t.image || '',
    players,
  };
}

function matchView(m) {
  if (!m) return null;
  return {
    ...m,
    teamA: teamView(teamById(m.teamAId)),
    teamB: teamView(teamById(m.teamBId)),
  };
}

/** 某场比赛的胜方队伍 id（winner 存的是 'a' / 'b' 侧） */
function winnerTeamId(m) {
  if (!m || !m.winner) return null;
  return m.winner === 'a' ? m.teamAId : m.teamBId;
}

/** 瑞士轮战绩 */
function swissRecords() {
  const rec = new Map(st.teams.map((t) => [t.id, { w: 0, l: 0, played: [] }]));
  for (const stage of ['d1r1', 'd1r2', 'd1r3']) {
    for (const m of matchesOf(stage)) {
      if (!m.done) continue;
      const win = winnerTeamId(m);
      if (!win) continue;
      const lose = win === m.teamAId ? m.teamBId : m.teamAId;
      if (rec.has(win)) { rec.get(win).w++; rec.get(win).played.push(stage); }
      if (rec.has(lose)) { rec.get(lose).l++; rec.get(lose).played.push(stage); }
    }
  }
  return rec;
}

/** 组内积分榜 */
function groupStandings(group) {
  const ids = st.phase.groupDraw?.groups?.[group] || [];
  const rows = ids.map((id) => ({ teamId: id, points: 0, matches: 0, wins: 0, losses: 0 }));
  const byId = new Map(rows.map((r) => [r.teamId, r]));
  for (const m of matchesOf(`group${group}`)) {
    if (!m.done || !m.winner) continue;
    const a = byId.get(m.teamAId);
    const b = byId.get(m.teamBId);
    if (a) { a.matches++; a.points += m.detail?.aPoints || 0; }
    if (b) { b.matches++; b.points += m.detail?.bPoints || 0; }
    if (m.winner === 'a' && a) { a.wins++; if (b) b.losses++; }
    if (m.winner === 'b' && b) { b.wins++; if (a) a.losses++; }
  }
  rows.sort((x, y) => (y.points - x.points) || (y.wins - x.wins));
  return rows.map((r, i) => ({ ...r, rank: i + 1, team: teamView(teamById(r.teamId)) }));
}

/** 公开手机选曲页（/mpick）用的最小状态：不含后台赛程管理细节 */
export function publicPickState() {
  const m = st.current ? matchById(st.current) : null;
  if (!m) return { enabled: isScheduleSource(), current: null };
  const teamA = teamById(m.teamAId);
  const teamB = teamById(m.teamBId);
  return {
    enabled: isScheduleSource(),
    current: {
      id: m.id,
      label: m.label || '',
      kind: m.kind,
      teamA: teamA ? { name: teamA.name || 'A 队' } : null,
      teamB: teamB ? { name: teamB.name || 'B 队' } : null,
      currentSeries: m.currentSeries || null,
      series: Array.isArray(m.series)
        ? m.series.map((ser) => ({
          key: ser.key,
          name: ser.name,
          pos: ser.pos,
          done: !!ser.done,
          pick: ser.pick || null,
        }))
        : [],
    },
  };
}

export function snapshot() {
  const swiss = swissRecords();
  const swissTable = st.teams.map((t) => {
    const r = swiss.get(t.id) || { w: 0, l: 0 };
    return {
      team: teamView(t), w: r.w, l: r.l,
      status: r.w >= 2 ? 'advanced' : (r.l >= 2 ? 'out' : 'alive'),
    };
  }).sort((a, b) => (b.w - a.w) || (a.l - b.l) || String(a.team.name).localeCompare(String(b.team.name), 'zh'));

  const revival = matchesOf('revival')[0] ? matchView(matchesOf('revival')[0]) : null;

  const groups = {
    A: (st.phase.groupDraw?.groups?.A || []).map((id) => teamView(teamById(id))),
    B: (st.phase.groupDraw?.groups?.B || []).map((id) => teamView(teamById(id))),
  };

  return {
    meta: { ...st.meta },
    teams: st.teams.map(teamView),
    teamsReady: st.teams.filter((t) => t.name && t.players?.[1] && t.players?.[2] && t.players?.[3] && t.players?.[4]).length,
    phase: JSON.parse(JSON.stringify(st.phase)),
    swiss: {
      table: swissTable,
      rounds: ['d1r1', 'd1r2', 'd1r3'].map((stage, i) => ({
        stage, no: i + 1, matches: matchesOf(stage).map(matchView),
      })),
    },
    revival,
    groups,
    standings: { A: groupStandings('A'), B: groupStandings('B') },
    groupMatches: {
      A: matchesOf('groupA').map(matchView),
      B: matchesOf('groupB').map(matchView),
    },
    playoffs: {
      g1: matchView(matchById('g1')),
      g2: matchView(matchById('g2')),
      g3: matchView(matchById('g3')),
      final: matchView(matchById('final')),
    },
    current: st.current ? matchView(matchById(st.current)) : null,
    champion: st.champion,
    revision: st.revision,
    stageLabel: STAGES[st.current ? matchById(st.current)?.stage : '']?.label || '',
    linkage: { source: isScheduleSource() ? 'offline' : 'match', label: scheduleLabel(), upcoming: nextPending() },
  };
}

/**
 * 当前赛程的文字标签（给解说赛程条 / 待机画面用）。
 * 有进行中的场次就写「阶段 · A vs B」，否则写阶段名。
 */
export function scheduleLabel() {
  const m = st.current ? matchById(st.current) : null;
  if (m) {
    const a = teamById(m.teamAId)?.name || '待定';
    const b = teamById(m.teamBId)?.name || '待定';
    const stage = (m.label || '').replace('DAY1 · ', '').replace('DAY2 · ', '');
    return `${stage}${m.day === 2 ? '' : ''} · ${a} vs ${b}`;
  }
  if (st.champion) {
    const t = teamById(st.champion.teamId);
    return `冠军 · ${t?.name || '—'}`;
  }
  const sw = st.phase?.swiss || {};
  if (sw.round) return `DAY1 · 瑞士轮 R${sw.round}`;
  if (st.phase?.groupDraw?.done) return 'DAY2 · 小组赛';
  return st.meta?.eventName || EVENT_NAME;
}

/** 下一场待打的对局（赛程条的「即将进行」） */
function nextPending() {
  const list = Object.values(st.matches)
    .filter((m) => !m.done && m.teamAId && m.teamBId && m.id !== st.current)
    .sort((a, b) => (a.order - b.order));
  const m = list[0];
  if (!m) return '';
  const a = teamById(m.teamAId)?.name || '待定';
  const b = teamById(m.teamBId)?.name || '待定';
  return `${(m.label || '').replace('DAY1 · ', '').replace('DAY2 · ', '')} · ${a} vs ${b}`;
}

/** 线下赛联动总开关（设置 → 线下赛联动 → 启用线下赛模式） */
export function isScheduleSource() {
  return getConfig().offline?.enabled === true;
}

export function broadcast() {
  st.revision++;
  const s = snapshot();
  s.revision = st.revision;
  set('offline.state', s);

  // ── 跨模块联动：赛程来源是线下赛时，把赛程条与共享 schedule 一起更新 ──
  if (isScheduleSource()) {
    const label = scheduleLabel();
    set('schedule', {
      source: 'offline',
      label,
      current: label,
      upcoming: nextPending(),
      at: Date.now(),
    });
    set('match.ticker', {
      current: label,
      upcoming: nextPending(),
      status: st.champion ? 'finished' : 'live',
      updatedAt: Date.now(),
    });
  }

  /*
   * 联动：本模块每变一次（录分 / 结算 / 切场次 / 改选手）都要立刻推给其他模块，
   * 而不是等「重新开关一次线下赛模式」。
   *   score.refresh() → 比分条（/render/score）
   *   match.refresh() → 比赛计分（/match）与总比分画面（/render/match）
   *     —— 这两处读的是 match.state，不推就一直是旧数据。
   */
  if (isScheduleSource()) {
    try { score.refresh(); } catch { /* 比分条异常不影响赛程 */ }
    try { match.refresh(); } catch { /* 比赛计分异常不影响赛程 */ }
    try { pickshow.refresh(); } catch { /* 选曲展示异常不影响赛程 */ }
  }

  hub.toRenderers({ t: 'offline:state', offline: s }, 'offline');
  return s;
}

// ─────────────────────────────────────────────────────────────
// 队伍与人员
// ─────────────────────────────────────────────────────────────

/** 可直接选的队伍（人物库里的 team）+ 每队的选手 */
export function candidates() {
  const teams = entities.teams();
  return teams.map((t) => ({
    entityId: t.id,
    name: t.name,
    image: t.image || '',
    players: entities.list({ kind: 'player' })
      .filter((p) => p.teamId === t.id)
      .map((p) => ({ entityId: p.id, name: p.name, image: p.image || '' })),
  }));
}

/** 初始化 8 个队伍位 */
export function initTeams(actor = 'operator') {
  if (st.teams.length) return nack('exists', '队伍位已经初始化，若要重来请先「重置赛事」');
  st.teams = Array.from({ length: TEAM_SLOTS }, (_, i) => ({
    id: `t${i + 1}`,
    entityId: '',
    name: '',
    image: '',
    players: { 1: null, 2: null, 3: null, 4: null },
  }));
  log.audit('offline', 'init-teams', { actor });
  changed();
  return ok();
}

/** 设置某个队伍位的队伍（连带载入队内选手） */
export function setTeam(slotId, { entityId = '', name = '', image = '' } = {}, actor = 'operator') {
  const t = teamById(slotId);
  if (!t) return nack('not_found', '没有这个队伍位');
  if (entityId) {
    const e = entities.get(entityId);
    if (!e || e.kind !== 'team') return nack('unknown_team', '队伍库里没有这支队伍');
    t.entityId = e.id;
    t.name = String(name || e.name).slice(0, 40);
    t.image = image || e.image || '';
    // 默认按队内选手顺序填 1..4 号位（可在界面上继续改）
    const members = entities.list({ kind: 'player' }).filter((p) => p.teamId === e.id);
    for (const pos of [1, 2, 3, 4]) {
      const p = members[pos - 1];
      t.players[pos] = p ? { entityId: p.id, name: p.name, image: p.image || '' } : null;
    }
  } else {
    t.entityId = '';
    t.name = String(name || '').slice(0, 40);
    t.image = image || '';
  }
  log.audit('offline', 'set-team', { slotId, name: t.name, actor });
  changed();
  return ok();
}

/** 设置某队某号位的选手（position 1–4） */
export function setPlayer(slotId, position, playerEntityId, actor = 'operator') {
  const t = teamById(slotId);
  if (!t) return nack('not_found', '没有这个队伍位');
  const pos = Math.round(Number(position));
  if (![1, 2, 3, 4].includes(pos)) return nack('bad_position', '号位只能是 1–4');
  if (!playerEntityId) {
    t.players[pos] = null;
  } else {
    const p = entities.get(playerEntityId);
    if (!p || p.kind !== 'player') return nack('unknown_player', '选手库里没有这个人');
    t.players[pos] = { entityId: p.id, name: p.name, image: p.image || '' };
  }
  log.audit('offline', 'set-player', { slotId, pos, name: t.players[pos]?.name || '', actor });
  changed();
  return ok();
}

// ─────────────────────────────────────────────────────────────
// 对局构造
// ─────────────────────────────────────────────────────────────

function emptySongs(n, range) {
  return Array.from({ length: n }, () => ({
    musicId: null, name: '', level: null, levelText: '', difficulty: null,
    levelLimit: range ? { min: range[0], max: range[1] } : null,
  }));
}

function newMatch({ id: customId = null, stage, order, teamAId, teamBId, kind, songsPerSeries, ranges, relaySongs }) {
  const id = customId || `${stage}-${order}-${randomUUID().slice(0, 4)}`;
  const base = {
    id, stage, order, kind,
    label: STAGES[stage]?.label || stage,
    day: STAGES[stage]?.day || 1,
    teamAId, teamBId,
    done: false, winner: null, tie: false,
  };
  if (kind === 'series' || kind === 'final') {
    return {
      ...base,
      // 一开始就把「当前小局」标出来（比分条小字显示：先锋战 / 中坚战…）
      seriesWins: { a: 0, b: 0 },
      settledSeries: 0,
      currentSeries: { key: SERIES_DEFS[0].key, name: SERIES_DEFS[0].name, pos: SERIES_DEFS[0].pos },
      displaySeries: { key: SERIES_DEFS[0].key, name: SERIES_DEFS[0].name, pos: SERIES_DEFS[0].pos, done: false },
      series: SERIES_DEFS.map((d) => ({
        key: d.key, name: d.name, pos: d.pos, maxPoints: d.points,
        songs: emptySongs(kind === 'final' ? 3 : 2, ranges?.[d.pos]),
        scores: { a: Array(kind === 'final' ? 3 : 2).fill(null), b: Array(kind === 'final' ? 3 : 2).fill(null) },
      })),
    };
  }
  // relay（复活赛 / 淘汰赛）：N 首单曲，每支队伍各录 N 个分数
  // scores[i] 对应 teamIds[i]（复活赛 4 队，淘汰赛 2 队）
  return {
    ...base,
    songs: emptySongs(relaySongs || 4, null),
    relaySongs: relaySongs || 4,
    teamIds: [teamAId, teamBId].filter(Boolean),
    scores: [[], []].map(() => Array(relaySongs || 4).fill(null)),
  };
}

function addMatch(m) { st.matches[m.id] = m; return m; }

// ─────────────────────────────────────────────────────────────
// DAY1 瑞士轮
// ─────────────────────────────────────────────────────────────

/** 已交手过的对手（避免重复对阵） */
function faced(teamId) {
  const out = new Set();
  for (const m of Object.values(st.matches)) {
    if (!m.done || !m.winner) continue;
    if (!String(m.stage).startsWith('d1')) continue;
    if (m.teamAId === teamId) out.add(m.teamBId);
    if (m.teamBId === teamId) out.add(m.teamAId);
  }
  return out;
}

/**
 * 抽签生成下一轮瑞士轮配对：同战绩互打、尽量不重复交手。
 * @returns {{pairs:Array<[string,string]>, relaxed:boolean}}
 */
export function pairSwissRound() {
  const rec = swissRecords();
  const pool = st.teams
    // 只配对**填了名字**的队伍：空队伍位参与配对会打出「待定 vs Team3」这种场次
    .filter((t) => t.name)
    .map((t) => ({ id: t.id, ...(rec.get(t.id) || { w: 0, l: 0 }) }))
    .filter((t) => t.w < 2 && t.l < 2);

  const groups = new Map();
  for (const t of pool) {
    const key = `${t.w}-${t.l}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const pairs = [];
  let relaxed = false;
  for (const [, list] of groups) {
    const shuffled = [...list].sort(() => Math.random() - 0.5);
    const used = new Set();
    for (let i = 0; i < shuffled.length; i++) {
      const a = shuffled[i];
      if (used.has(a.id)) continue;
      // 优先挑没交手过的
      let partner = shuffled.find((b) => b.id !== a.id && !used.has(b.id) && !faced(a.id).has(b.id));
      if (!partner) {
        partner = shuffled.find((b) => b.id !== a.id && !used.has(b.id));
        if (partner) relaxed = true;
      }
      if (!partner) continue;
      used.add(a.id); used.add(partner.id);
      pairs.push([a.id, partner.id]);
    }
  }
  return { pairs, relaxed };
}

/** 开启下一轮瑞士轮（最多 3 轮） */
export function startSwissRound(actor = 'operator') {
  const sw = st.phase.swiss || {};
  if ((sw.round || 0) >= 3) return nack('finished', '瑞士轮已经是第 3 轮');
  const ready = st.teams.filter((t) => t.name);
  if (ready.length < 2) return nack('not_enough', '先把队伍填好');
  const prev = matchesOf(`d1r${sw.round || 0}`);
  if (prev.some((m) => !m.done)) return nack('incomplete', '上一轮还有比赛没结算');

  const no = (sw.round || 0) + 1;
  const stage = `d1r${no}`;
  if (matchesOf(stage).length) return nack('exists', '这一轮已经抽过签了');

  const { pairs, relaxed } = pairSwissRound();
  if (!pairs.length) return nack('no_pair', '没有可配对的队伍（可能已经全部晋级或淘汰）');
  pairs.forEach(([a, b], i) => addMatch(newMatch({
    stage, order: i, teamAId: a, teamBId: b, kind: 'series', ranges: POSITION_RANGES.day1,
  })));
  st.phase.swiss = { round: no, done: false };
  st.current = matchesOf(stage)[0]?.id || st.current;
  log.audit('offline', 'swiss-round', { round: no, pairs: pairs.length, relaxed, actor });
  changed();
  return ok({ relaxed });
}

// ─────────────────────────────────────────────────────────────
// DAY1 复活赛
// ─────────────────────────────────────────────────────────────

/** 复活赛参赛队：瑞士轮未晋级的 4 支（2 负的 2 支 + 1-1 输掉的 2 支） */
export function revivalTeams() {
  const rec = swissRecords();
  const out = st.teams.filter((t) => (rec.get(t.id)?.l || 0) >= 2).map((t) => t.id);
  if (out.length === 4) return out;
  // 兜底：按“未晋级”的队里取 4 支
  const notAdvanced = st.teams.filter((t) => (rec.get(t.id)?.w || 0) < 2).map((t) => t.id);
  return notAdvanced.slice(0, 4);
}

export function startRevival(actor = 'operator') {
  if (matchesOf('revival').length) return nack('exists', '复活赛已经建过了');
  const ids = revivalTeams();
  if (ids.length < 2) return nack('not_enough', '没有可参加复活赛的队伍');
  const m = newMatch({
    stage: 'revival', order: 0, teamAId: ids[0], teamBId: ids[1], kind: 'relay', relaySongs: 4,
  });
  // 复活赛是 4 队同场：每队各 4 个分数
  m.teamIds = ids.slice(0, 4);
  m.scores = m.teamIds.map(() => Array(4).fill(null));
  m.songs = m.songs.map((s, i) => ({ ...s, levelLimit: { min: REVIVAL_RANGES[i][0], max: REVIVAL_RANGES[i][1] } }));
  addMatch(m);
  st.phase.revival = { done: false };
  st.current = m.id;
  log.audit('offline', 'revival-start', { teams: ids, actor });
  changed();
  return ok();
}

// ─────────────────────────────────────────────────────────────
// DAY2 分组
// ─────────────────────────────────────────────────────────────

/** 6 支正赛队伍：瑞士轮晋级 4 + 复活赛晋级 2 */
export function qualifiedTeams() {
  const rec = swissRecords();
  const swissAdv = st.teams
    .filter((t) => (rec.get(t.id)?.w || 0) >= 2)
    .sort((a, b) => ((rec.get(b.id)?.w || 0) - (rec.get(a.id)?.w || 0)));
  const revivalAdv = st.phase.revival?.advanced || [];
  return [...swissAdv.map((t) => t.id), ...revivalAdv].slice(0, 6);
}

/** 按种子池抽签分组：每组各一支 1/2/3 号种子 */
export function drawGroups(actor = 'operator') {
  const ids = qualifiedTeams();
  if (ids.length < 6) return nack('not_enough', `晋级队伍不足 6 支（现在 ${ids.length}）`);
  // 种子顺序 = 名次顺序
  const seed1 = ids.slice(0, 2);
  const seed2 = ids.slice(2, 4);
  const seed3 = ids.slice(4, 6);
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const a1 = pick(seed1);
  const a2 = pick(seed2);
  const a3 = pick(seed3);
  const groups = {
    A: [a1, a2, a3],
    B: [seed1.find((x) => x !== a1), seed2.find((x) => x !== a2), seed3.find((x) => x !== a3)],
  };
  st.phase.groupDraw = { done: true, groups, at: Date.now() };
  // 组内单循环 3 场
  for (const g of ['A', 'B']) {
    const [x, y, z] = groups[g];
    const pairs = [[x, y], [x, z], [y, z]];
    pairs.forEach(([a, b], i) => addMatch(newMatch({
      stage: `group${g}`, order: i, teamAId: a, teamBId: b, kind: 'series', ranges: POSITION_RANGES.day2,
    })));
  }
  if (!st.current || matchById(st.current)?.done) {
    st.current = matchesOf('groupA')[0]?.id || st.current;
  }
  log.audit('offline', 'group-draw', { groups, actor });
  changed();
  return ok({ groups });
}

// ─────────────────────────────────────────────────────────────
// DAY2 淘汰赛
// ─────────────────────────────────────────────────────────────

function groupRank(group, n) {
  const rows = groupStandings(group);
  return rows[n - 1]?.teamId || null;
}

/** 建淘汰赛（G1/G2 先建；G3/决赛等结果出来再补） */
export function startPlayoffs(actor = 'operator') {
  if (!st.phase.groupDraw?.done) return nack('bad_phase', '先抽签分组');
  for (const g of ['A', 'B']) {
    if (matchesOf(`group${g}`).some((m) => !m.done)) return nack('incomplete', `${g} 组还有比赛没结算`);
  }
  if (!matchById('g1')) {
    addMatch(newMatch({
      id: 'g1', stage: 'g1', order: 0, teamAId: groupRank('A', 1), teamBId: groupRank('B', 1),
      kind: 'relay', relaySongs: 4,
    }));
  }
  if (!matchById('g2')) {
    addMatch(newMatch({
      id: 'g2', stage: 'g2', order: 1, teamAId: groupRank('A', 2), teamBId: groupRank('B', 2),
      kind: 'relay', relaySongs: 4,
    }));
  }
  for (const id of ['g1', 'g2']) {
    const m = matchById(id);
    m.songs = m.songs.map((s, i) => ({ ...s, levelLimit: { min: PLAYOFF_RANGES[i][0], max: PLAYOFF_RANGES[i][1] } }));
    m.teamIds = [m.teamAId, m.teamBId];
  }
  if (!st.current || matchById(st.current)?.done) st.current = 'g1';
  log.audit('offline', 'playoffs-start', { actor });
  changed();
  return ok();
}

/** G3：G1 败者 vs G2 胜者 */
export function startG3(actor = 'operator') {
  const g1 = matchById('g1');
  const g2 = matchById('g2');
  if (!g1?.done || !g2?.done) return nack('incomplete', 'G1 / G2 还没打完');
  if (matchById('g3')) return nack('exists', 'G3 已经建过了');
  const loser1 = g1.winner === 'a' ? g1.teamBId : g1.teamAId;
  const winner2 = g2.winner === 'a' ? g2.teamAId : g2.teamBId;
  const m = newMatch({ id: 'g3', stage: 'g3', order: 2, teamAId: loser1, teamBId: winner2, kind: 'relay', relaySongs: 4 });
  m.songs = m.songs.map((s, i) => ({ ...s, levelLimit: { min: PLAYOFF_RANGES[i][0], max: PLAYOFF_RANGES[i][1] } }));
  m.teamIds = [loser1, winner2];
  addMatch(m);
  if (!st.current || matchById(st.current)?.done) st.current = 'g3';
  log.audit('offline', 'g3-start', { actor });
  changed();
  return ok();
}

/** 决赛：G1 胜者 vs G3 胜者 */
export function startFinal(actor = 'operator') {
  const g1 = matchById('g1');
  const g3 = matchById('g3');
  if (!g1?.done || !g3?.done) return nack('incomplete', 'G1 / G3 还没打完');
  if (matchById('final')) return nack('exists', '决赛已经建过了');
  const w1 = g1.winner === 'a' ? g1.teamAId : g1.teamBId;
  const w3 = g3.winner === 'a' ? g3.teamAId : g3.teamBId;
  const m = newMatch({
    id: 'final', stage: 'final', order: 3, teamAId: w1, teamBId: w3, kind: 'final', ranges: POSITION_RANGES.day2,
  });
  // 决赛每个小局第 3 首由裁判随机：范围沿用该位置
  m.series.forEach((s) => { s.songs[2].judge = true; });
  addMatch(m);
  if (!st.current || matchById(st.current)?.done) st.current = 'final';
  log.audit('offline', 'final-start', { teams: [w1, w3], actor });
  changed();
  return ok();
}

// ─────────────────────────────────────────────────────────────
// 录曲目 / 录分 / 结算
// ─────────────────────────────────────────────────────────────

export function setSong(matchId, seriesIndex, songIndex, musicId, difficulty, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.done) return nack('done', '这场比赛已经结算');
  const si = Math.round(Number(seriesIndex));
  const i = Math.round(Number(songIndex));
  const arr = m.kind === 'relay' ? m.songs : m.series?.[si]?.songs;
  if (!arr || !Number.isInteger(i) || i < 0 || i >= arr.length) return nack('bad_index', '曲目序号不正确');
  const slot = arr[i];
  const range = slot.levelLimit;
  const desc = music.describe(Number(musicId), difficulty);
  if (!desc) return nack('unknown_song', '曲目或难度不存在');
  if (range && (Number(desc.level) < range.min || Number(desc.level) > range.max)) {
    return nack('level_out_of_range', `这首只能选 ${range.min}–${range.max} 的谱面，选中了 ${desc.levelText}`);
  }
  arr[i] = {
    musicId: Number(musicId), name: desc.title || '', artist: desc.artist || '',
    // 与比赛计分里的曲目行保持同一套字段：曲绘、难度名/色、等级、曲风
    cover: desc.cover || '',
    genre: desc.genre || '', genreLabel: desc.genreLabel || '', cn: desc.cn ?? null,
    difficulty: desc.difficulty, difficultyName: desc.difficultyName || '',
    difficultyColor: desc.difficultyColor || '',
    level: desc.level, levelText: desc.levelText,
    levelLimit: range || null, judge: slot.judge || false,
  };
  if (m.kind === 'relay') {
    // 换曲后所有队伍这一首的分数作废
    for (let t = 0; t < (m.scores?.length || 0); t++) {
      if (m.scores[t]) m.scores[t][i] = null;
    }
  } else {
    m.series[si].scores.a[i] = null;
    m.series[si].scores.b[i] = null;
  }
  m.done = false; m.winner = null;
  log.audit('offline', 'song', { matchId, seriesIndex: si, songIndex: i, musicId, actor });
  changed();
  return ok();
}

export function setScore(matchId, side, seriesIndex, songIndex, value, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.done) return nack('done', '这场比赛已经结算，请先撤销');
  const v = clampScore(value);
  if (value !== null && value !== '' && v === null) return nack('bad_score', '分数必须是 0–10100000 的整数');
  if (m.kind === 'relay') {
    // side 用 a / b / c / d 表示第 1–4 支队伍
    const idx = ['a', 'b', 'c', 'd'].indexOf(String(side || 'a'));
    if (idx < 0 || idx >= (m.teamIds?.length || 0)) return nack('bad_side', '队伍序号不正确');
    const i = Math.round(Number(songIndex));
    if (!Number.isInteger(i) || i < 0 || i >= m.songs.length) return nack('bad_index', '曲目序号不正确');
    m.scores[idx] = m.scores[idx] || Array(m.songs.length).fill(null);
    m.scores[idx][i] = v;
  } else {
    const s = side === 'b' ? 'b' : 'a';
    const si = Math.round(Number(seriesIndex));
    const i = Math.round(Number(songIndex));
    const ser = m.series?.[si];
    if (!ser || !Number.isInteger(i) || i < 0 || i >= ser.songs.length) return nack('bad_index', '序号不正确');
    ser.scores[s][i] = v;
  }
  log.audit('offline', 'score', { matchId, side, seriesIndex, songIndex, value: v, actor });
  changed();
  return ok();
}

/**
 * 结算**单个小局**（两名选手打完这一局就录一次，联动比分条显示小局比分）。
 * 全部小局结算完，才会自动整场结算出胜负。
 */
export function settleSeries(matchId, seriesIndex, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.kind === 'relay') return nack('bad_match', '接力赛没有小局，请整场结算');
  if (m.done) return nack('done', '这场比赛已经结算');
  const si = Math.round(Number(seriesIndex));
  const ser = m.series?.[si];
  if (!ser) return nack('bad_index', '小局序号不正确');
  const n = ser.songs.length;
  if (ser.songs.some((x) => !x.musicId)) return nack('no_song', `${ser.name} 还有曲目没录入`);
  if (!filled(ser.scores.a, n) || !filled(ser.scores.b, n)) return nack('incomplete', `${ser.name} 分数还没录完`);

  const r = m.kind === 'final'
    ? judgeBySongs(ser.scores.a, ser.scores.b, { perSong: ser.maxPoints === 3 ? 2 : 1, bonus: 1 })
    : judgeSeries(ser.scores.a, ser.scores.b, ser.maxPoints);
  ser.result = { ...r, at: Date.now() };
  ser.done = true;

  recomputeSeriesTotals(m);
  log.audit('offline', 'settle-series', { matchId, series: ser.key, aPoints: r.aPoints, bPoints: r.bPoints, actor });

  /*
   * 四个小局都打完 → 进入「待整场结算」。
   * 不自动结束：先把四局总分留在屏幕上（比分条 / 总比分画面都还能看到），
   * 由导播点「整场结算」确认后才判定胜负并切到下一场。
   */
  m.pendingFinal = m.series.every((x) => x.done);

  /*
   * 这一局结算完就丢掉它的选曲数据：
   * 否则下一轮选曲页/展示页可能又读到上一局残留的 pick，看起来像「串了」。
   * 曲目已经写进 ser.songs，成绩展示不受影响。
   */
  ser.pick = null;

  // 自动开放下一小局的选曲（曲库没配时静默跳过，导播也可手动开）
  if (!m.pendingFinal && m.currentSeries) {
    const nextIdx = m.series.findIndex((x) => x.key === m.currentSeries.key);
    if (nextIdx >= 0) openPick(m.id, nextIdx, actor);
  }
  changed();
  return ok({ series: { key: ser.key, aPoints: r.aPoints, bPoints: r.bPoints }, aPoints: m.aPoints, bPoints: m.bPoints, done: m.done, winner: m.winner });
}

export function unsettleSeries(matchId, seriesIndex, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const si = Math.round(Number(seriesIndex));
  const ser = m.series?.[si];
  if (!ser || !ser.done) return nack('not_done', '这个小局还没结算');
  ser.done = false;
  ser.result = null;
  m.done = false;
  m.winner = null;
  m.tie = false;
  m.pendingFinal = false;
  m.settledAt = null;
  m.detail = null;
  recomputeSeriesTotals(m);
  log.audit('offline', 'unsettle-series', { matchId, series: ser.key, actor });
  changed();
  return ok();
}

/** 把已结算小局的得分累加回整场（比分条显示的「小局比分」就是它） */
function recomputeSeriesTotals(m) {
  let a = 0;
  let b = 0;
  let aWins = 0;
  let bWins = 0;
  for (const ser of m.series || []) {
    if (!ser.done || !ser.result) continue;
    a += ser.result.aPoints || 0;
    b += ser.result.bPoints || 0;
    if ((ser.result.aPoints || 0) > (ser.result.bPoints || 0)) aWins++;
    else if ((ser.result.bPoints || 0) > (ser.result.aPoints || 0)) bWins++;
  }
  m.aPoints = a;
  m.bPoints = b;
  m.seriesWins = { a: aWins, b: bWins };
  m.settledSeries = (m.series || []).filter((x) => x.done).length;
  const next = (m.series || []).find((x) => !x.done);
  m.currentSeries = next ? { key: next.key, name: next.name, pos: next.pos } : null;
  /*
   * 显示用的那一局：**最后结算完的那一局**；一局都没结算时用第一局。
   * 这样点完先锋战结算后，屏幕会停在先锋战的成绩上，
   * 直到下一局（中坚战）结算才换过去 —— 观众不会刚看到比分就跳走。
   */
  const settled = (m.series || []).filter((x) => x.done);
  const shown = settled.length ? settled[settled.length - 1] : (m.series || [])[0];
  m.displaySeries = shown
    ? {
      key: shown.key, name: shown.name, pos: shown.pos, done: !!shown.done,
      songs: shown.songs, scores: shown.scores, result: shown.result || null,
      maxPoints: shown.maxPoints,
    }
    : null;
}

// ── 选曲（4 首候选 → 双方各 ban 1 → 剩 2 首） ──────────────
/**
 * 各轮次定数范围（规则书）：
 *   DAY1：4 号位 14.7~15.1；3/2 号位 14.9~15.3；1 号位 15.1~15.5
 *   DAY2：4 号位 14.8~15.2；3/2 号位 15.0~15.4；1 号位 15.2~15.6
 */
export const PICK_RANGES = {
  day1: { 4: [14.7, 15.1], 3: [14.9, 15.3], 2: [14.9, 15.3], 1: [15.1, 15.5] },
  day2: { 4: [14.8, 15.2], 3: [15.0, 15.4], 2: [15.0, 15.4], 1: [15.2, 15.6] },
};

function stageDayOf(m) {
  return String(m?.label || '').startsWith('DAY2') || m?.day === 2 ? 'day2' : 'day1';
}

/**
 * 开放某一小局的选曲：**不预选**，只把曲库候选池开给选手。
 * 规则：每队各选 2 首 → 合计 4 首候选 → 双方各 ban 1 首 → 剩 2 首开打。
 */
export function openPick(matchId, seriesIndex, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.kind === 'relay') return nack('bad_match', '接力赛不走选曲流程');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser) return nack('bad_index', '小局序号不正确');
  if (ser.pick?.pool?.length) return ok({ pick: ser.pick });

  const day = stageDayOf(m);
  const dayLabel = day === 'day2' ? 'DAY2' : 'DAY1';
  const [lo, hi] = PICK_RANGES[day][ser.pos] || PICK_RANGES[day][4];
  const libId = String(getConfig().offline?.[day === 'day2' ? 'libDay2' : 'libDay1'] || '').trim();
  if (!libId) {
    return nack('no_library', `请先在设置或自定义曲库页给 ${dayLabel} 绑定一个自定义曲库（/libraries）`);
  }
  const lib = libs.get(libId);
  if (!lib) {
    return nack('no_library', `${dayLabel} 绑定的自定义曲库（${libId}）不存在，请在 /libraries 重新绑定`);
  }
  if (!lib.items?.length) {
    return nack('no_library', `${dayLabel} 曲库「${lib.name}」里还没有曲目，请先到 /libraries 添加曲目`);
  }
  const pool = libs.draw(libId, { min: lo, max: hi });
  if (!pool || pool.length < 4) {
    return nack('no_library', `${dayLabel} 曲库「${lib.name}」在 ${lo}–${hi} 定数范围内只有 ${pool?.length || 0} 首（至少需要 4 首），请到 /libraries 补充曲目`);
  }
  // 同一场只保留「正在选的那一局」的选曲数据，其它一律清空，杜绝串用
  for (const other of m.series || []) {
    if (other.key !== ser.key) other.pick = null;
  }

  ser.pick = {
    library: { id: lib.id, name: lib.name, source: lib.source || 'jp' },
    pool: pool.map((x) => ({
      musicId: x.musicId, title: x.title, artist: x.artist, cover: x.cover,
      difficulty: x.difficulty, difficultyName: x.difficultyName,
      difficultyColor: x.difficultyColor, level: x.level, levelText: x.levelText,
    })),
    selected: { a: [], b: [] },
    confirmed: { a: false, b: false },
    candidates: [],
    bans: { a: null, b: null },
    final: null,
    range: [lo, hi],
    day,
    at: Date.now(),
  };
  log.audit('offline', 'pick-open', { matchId, series: ser.key, day, range: [lo, hi], libId, actor, pool: pool.length });
  changed();
  return ok({ pick: ser.pick });
}

/** 某一方从候选池里选一首（每队 2 首） */
export function selectPick(matchId, seriesIndex, side, musicId, difficulty, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser?.pick) return nack('no_pick', '这一局还没开选曲');
  const s = side === 'b' ? 'b' : 'a';
  if ((ser.pick.selected[s] || []).length >= 2) return nack('full', '这队已经选满 2 首');
  const song = ser.pick.pool.find((x) => x.musicId === Number(musicId) && x.difficulty === String(difficulty));
  if (!song) return nack('bad_song', '这首不在候选池里');
  const mineHas = ser.pick.selected[s].some((x) => x.musicId === song.musicId && x.difficulty === song.difficulty);
  if (mineHas) return ok({ pick: ser.pick });   // 重复提交当成功，手机端重试不会报错
  const taken = [...ser.pick.selected.a, ...ser.pick.selected.b].some((x) => x.musicId === song.musicId && x.difficulty === song.difficulty);
  if (taken) return nack('dup', '这首已经被对方选过了');
  ser.pick.selected[s].push({ ...song, by: s });

  // 双方合计选满 4 首 → 直接生成候选，进入 BAN
  if (ser.pick.selected.a.length + ser.pick.selected.b.length === 4) {
    ser.pick.candidates = [...ser.pick.selected.a, ...ser.pick.selected.b];
    ser.pick.bans = { a: null, b: null };
    ser.pick.final = null;
  }

  // 选完先不生效：等双方各自点「确认」后才合成 4 首候选，避免点错没得救
  log.audit('offline', 'pick-select', { matchId, series: ser.key, side: s, musicId, actor });
  changed();
  return ok({ pick: ser.pick });
}

/** 撤销某一方选的一首（选错时用） */
export function unselectPick(matchId, seriesIndex, side, musicId, difficulty, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser?.pick) return nack('no_pick', '这一局还没开选曲');
  const s = side === 'b' ? 'b' : 'a';
  ser.pick.selected[s] = (ser.pick.selected[s] || []).filter(
    (x) => !(x.musicId === Number(musicId) && x.difficulty === String(difficulty)),
  );
  ser.pick.candidates = [];
  ser.pick.confirmed[s] = false;
  ser.pick.bans = { a: null, b: null };
  ser.pick.final = null;
  log.audit('offline', 'pick-unselect', { matchId, series: ser.key, side: s, musicId, actor });
  changed();
  return ok({ pick: ser.pick });
}

/** 清空本局选曲（选错乱了 / 要重来） */
export function resetPick(matchId, seriesIndex, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser) return nack('bad_index', '小局序号不正确');
  ser.pick = null;
  log.audit('offline', 'pick-reset', { matchId, series: ser.key, actor });
  changed();
  // 立即把选曲大屏刷成「待选曲」，别等下一次赛程变动
  try { pickshow.refresh(); } catch { /* ignore */ }
  return ok();
}

/**
 * 结束本局选曲：把结果留在 ser.songs 里，清掉 pick，
 * 并直接开放下一小局的选曲（不用等结算分数）。
 */
export function endPick(matchId, seriesIndex, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const si = Math.round(Number(seriesIndex));
  const ser = m.series?.[si];
  if (!ser) return nack('bad_index', '小局序号不正确');
  if (!ser.pick) return nack('no_pick', '这一局没有进行中的选曲');
  if (!ser.pick.final || ser.pick.final.length !== 2) return nack('not_ready', '双方还没 BAN 完');

  ser.pick = null;
  // 按 4→3→2→1 的顺序找下一局
  const nextIdx = (m.series || []).findIndex((x, i) => i > si && !x.done);
  let opened = null;
  if (nextIdx >= 0) {
    const r = openPick(m.id, nextIdx, actor);
    opened = r.ok ? nextIdx : null;
  }
  log.audit('offline', 'pick-end', { matchId, series: ser.key, next: opened, actor });
  changed();
  try { pickshow.refresh(); } catch { /* ignore */ }
  return ok({ nextSeriesIndex: opened });
}

/** 某一方确认自己选的 2 首（确认后才参与合成 4 首候选） */
export function confirmPick(matchId, seriesIndex, side, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser?.pick) return nack('no_pick', '这一局还没开选曲');
  const s = side === 'b' ? 'b' : 'a';
  if ((ser.pick.selected[s] || []).length !== 2) return nack('incomplete', '先选满 2 首再确认');
  ser.pick.confirmed[s] = true;

  if (ser.pick.confirmed.a && ser.pick.confirmed.b) {
    ser.pick.candidates = [...ser.pick.selected.a, ...ser.pick.selected.b];
    ser.pick.bans = { a: null, b: null };
    ser.pick.final = null;
  }
  log.audit('offline', 'pick-confirm', { matchId, series: ser.key, side: s, actor });
  changed();
  return ok({ pick: ser.pick });
}

/** 某一方 ban 掉一首（index 指向候选） */
export function banPick(matchId, seriesIndex, side, index, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser?.pick) return nack('no_pick', '这一局还没开选曲');
  if ((ser.pick.candidates || []).length !== 4) return nack('not_ready', '双方还没选满 4 首');
  const s = side === 'b' ? 'b' : 'a';
  const i = Math.round(Number(index));
  if (!(i >= 0 && i < ser.pick.candidates.length)) return nack('bad_index', '候选序号不正确');
  if (ser.pick.bans[s === 'a' ? 'b' : 'a'] === i) return nack('dup_ban', '这首已经被对方 ban 了');
  ser.pick.bans[s] = i;

  // 两边都 ban 完 → 剩下的两首就是这一局要打的
  if (ser.pick.bans.a !== null && ser.pick.bans.b !== null) {
    const banned = new Set([ser.pick.bans.a, ser.pick.bans.b]);
    ser.pick.final = ser.pick.candidates.map((_, k) => k).filter((k) => !banned.has(k));
    applyPick(ser);
  }
  log.audit('offline', 'pick-ban', { matchId, series: ser.key, side: s, index: i, actor });
  changed();
  return ok({ pick: ser.pick });
}

/** 手动指定最终两首（防止自动填入出错） */
export function setPickFinal(matchId, seriesIndex, indexes, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const ser = m.series?.[Math.round(Number(seriesIndex))];
  if (!ser?.pick) return nack('no_pick', '这一局还没开选曲');
  const list = (Array.isArray(indexes) ? indexes : []).map((x) => Math.round(Number(x)))
    .filter((i) => i >= 0 && i < ser.pick.candidates.length);
  if (list.length !== 2) return nack('bad_final', '最终必须正好两首');
  ser.pick.final = list;
  applyPick(ser);
  log.audit('offline', 'pick-final', { matchId, series: ser.key, final: list, actor });
  changed();
  return ok({ pick: ser.pick });
}

/** 把选定的两首写进小局（可再手动改） */
function applyPick(ser) {
  const rows = (ser.pick.final || []).map((i) => ser.pick.candidates[i]).filter(Boolean);
  if (rows.length !== 2) return;
  ser.songs = ser.songs.map((song, i) => {
    const c = rows[i];
    if (!c) return song;
    return {
      ...song,
      musicId: c.musicId, name: c.title, artist: c.artist, cover: c.cover,
      genre: c.genre || '', genreLabel: c.genreLabel || '', cn: c.cn ?? null,
      difficulty: c.difficulty, difficultyName: c.difficultyName,
      difficultyColor: c.difficultyColor, level: c.level, levelText: c.levelText,
    };
  });
  ser.scores = {
    a: Array(ser.songs.length).fill(null),
    b: Array(ser.songs.length).fill(null),
  };
}

/** 导播确认「整场结算」：判定胜负并进入下一场 */
export function finalizeMatch(matchId, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.done) return nack('done', '这场比赛已经结算过了');
  if (m.kind === 'relay') return nack('bad_match', '接力赛请用「整场结算」按钮（settle）');
  if (!m.series?.every((x) => x.done)) {
    return nack('incomplete', '还有小局没结算');
  }
  finalizeSeriesMatch(m, actor);
  recomputeSeriesTotals(m);
  m.pendingFinal = false;
  changed();
  return ok({ aPoints: m.aPoints, bPoints: m.bPoints, winner: m.winner, tie: m.tie });
}

/** 四个小局都结算完后的整场判定 */
function finalizeSeriesMatch(m, actor = 'operator') {
  m.done = true;
  m.tie = m.aPoints === m.bPoints;
  m.winner = m.tie ? null : (m.aPoints > m.bPoints ? 'a' : 'b');
  m.settledAt = Date.now();
  m.detail = {
    mode: m.kind,
    aPoints: m.aPoints,
    bPoints: m.bPoints,
    perSeries: (m.series || []).map((x) => ({ key: x.key, name: x.name, ...(x.result || {}) })),
  };
  if (m.stage === 'final' && m.winner) {
    st.champion = { teamId: m.winner === 'a' ? m.teamAId : m.teamBId, at: Date.now() };
  }
  if (st.current === m.id) {
    const next = Object.values(st.matches).find((x) => !x.done && x.id !== m.id && x.teamAId && x.teamBId);
    st.current = next?.id || null;
  }
  log.audit('offline', 'settle-match', { matchId: m.id, stage: m.stage, aPoints: m.aPoints, bPoints: m.bPoints, winner: m.winner, actor });
}

/** 结算一场：算出各小局得分与总分 */
export function settle(matchId, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (!m.teamAId || !m.teamBId) return nack('no_teams', '对阵双方还没确定');

  let aPoints = 0;
  let bPoints = 0;
  const perSeries = [];

  if (m.kind === 'relay') {
    const n = m.songs.length;
    if (m.songs.some((s) => !s.musicId)) return nack('no_song', '还有曲目没录入');
    const teams = m.teamIds || [];
    if (teams.length < 2) return nack('no_teams', '参赛队伍不足');
    for (let i = 0; i < teams.length; i++) {
      if (!filled(m.scores[i], n)) return nack('incomplete', `${teamById(teams[i])?.name || '队伍'} 的分数还没录完`);
    }
    const totals = teams.map((id, i) => ({ teamId: id, total: m.scores[i].slice(0, n).reduce((x, y) => x + num(y, 0), 0) }));
    const sorted = [...totals].sort((x, y) => y.total - x.total);
    const aTotal = totals[0].total;
    const bTotal = totals[1].total;
    m.detail = { mode: 'relay', totals: sorted };
    m.aPoints = aTotal;
    m.bPoints = bTotal;
    m.done = true;
    m.settledAt = Date.now();

    if (m.stage === 'revival') {
      // 4 队取总分前二晋级
      m.tie = sorted[1].total === sorted[2].total;
      m.winner = m.tie ? null : 'ok';
      st.phase.revival = {
        done: !m.tie,
        ranking: sorted,
        advanced: m.tie ? [] : sorted.slice(0, 2).map((x) => x.teamId),
        tie: m.tie,
        at: Date.now(),
      };
      log.audit('offline', 'settle-revival', { totals: sorted, tie: m.tie, actor });
      changed();
      return ok({ totals: sorted, tie: m.tie });
    }

    // 淘汰赛：总分高者胜；平分需要加赛
    m.tie = aTotal === bTotal;
    m.winner = m.tie ? null : (aTotal > bTotal ? 'a' : 'b');
    log.audit('offline', 'settle', { matchId, stage: m.stage, aTotal, bTotal, winner: m.winner, tie: m.tie, actor });
    if (st.current === m.id) st.current = null;
    changed();
    return ok({ aPoints: aTotal, bPoints: bTotal, winner: m.winner, tie: m.tie });
  }

  for (let i = 0; i < m.series.length; i++) {
    const ser = m.series[i];
    const n = ser.songs.length;
    if (ser.songs.some((s) => !s.musicId)) return nack('no_song', `${ser.name} 还有曲目没录入`);
    if (!filled(ser.scores.a, n) || !filled(ser.scores.b, n)) return nack('incomplete', `${ser.name} 分数还没录完`);
    const r = m.kind === 'final'
      ? judgeBySongs(ser.scores.a, ser.scores.b, { perSong: ser.maxPoints === 3 ? 2 : 1, bonus: 1 })
      : judgeSeries(ser.scores.a, ser.scores.b, ser.maxPoints);
    // 整场结算时把还没结算的小局一起补上（等价于逐个点「结算本局」）
    if (!ser.done) {
      ser.result = { ...r, at: Date.now() };
      ser.done = true;
    }
    perSeries.push({ key: ser.key, name: ser.name, ...r });
    aPoints += r.aPoints;
    bPoints += r.bPoints;
  }
  recomputeSeriesTotals(m);
  finalizeSeriesMatch(m, actor);
  changed();
  return ok({ aPoints: m.aPoints, bPoints: m.bPoints, winner: m.winner, tie: m.tie });
}

/** 撤销结算 */
export function unsettle(matchId, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (!m.done) return nack('not_done', '这场比赛还没结算');
  m.done = false; m.winner = null; m.tie = false; m.detail = null;
  m.aPoints = 0; m.bPoints = 0;
  // 整场撤销 = 所有小局也回到未结算（要重打就重新逐个结算）
  for (const ser of m.series || []) { ser.done = false; ser.result = null; }
  if (m.series?.length) recomputeSeriesTotals(m);
  if (m.stage === 'final') st.champion = null;
  log.audit('offline', 'unsettle', { matchId, actor });
  changed();
  return ok();
}

/** 平局：裁判加赛后指定胜方（或直接改判） */
export function resolveTie(matchId, winnerSide, actor = 'operator') {
  const m = matchById(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (!m.done) return nack('not_done', '先结算再处理平局');
  if (!m.tie) return nack('not_tie', '这场比赛不是平局');
  const side = winnerSide === 'b' ? 'b' : 'a';
  m.winner = side;
  m.tie = false;
  m.tieResolvedBy = actor;
  if (m.stage === 'final') {
    st.champion = { teamId: side === 'a' ? m.teamAId : m.teamBId, at: Date.now() };
  }
  log.audit('offline', 'resolve-tie', { matchId, side, actor });
  changed();
  return ok();
}

/** 设置当前进行中的对局（画面高亮用） */
export function setCurrent(matchId) {
  st.current = matchId ? String(matchId) : null;
  changed();
  return ok();
}

export function reset({ actor = 'operator' } = {}) {
  st.matches = {};
  st.phase = { swiss: { round: 0, done: false }, revival: { done: false }, groupDraw: { done: false }, playoffs: { done: false }, final: { done: false } };
  st.current = null;
  st.champion = null;
  log.audit('offline', 'reset', { actor });
  changed();
  return ok();
}

export function shutdown() { /* 无定时器 */ }
