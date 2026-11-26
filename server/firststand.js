/**
 * 模块 G —— 线下直邀赛「苏锡常镇 First Stand」赛制。
 *
 * 赛制（详见 README「First Stand」一节）：
 *   1. 海选 n 进 8：每人 2 首随机（14.6 / 14.7），按总分排名取前 8，生成顺位 1–8
 *   2. 8 强起每人 80 血。血量 ≤0 立即淘汰，最后剩 1 人即冠军
 *   3. 每轮只打若干首（随机 / 自选 / 裁判随机），分低方扣血：
 *       扣血 = 最低扣血 + ⌊分差 ÷ 500⌋，结果锁定在 [最低, 最高]
 *   4. 第二轮按顺位固定配对 1v8 / 2v7 / 3v6 / 4v5
 *   5. 第三轮起抽签，避开最近若干轮的对手（逐轮放宽到「最近 3 轮」）
 *   6. 人数为奇数时轮空：抽一位在场选手镜像对局，镜像局不计入对手黑名单
 *
 * 设计取舍：
 *   · 所有「扣血 / 配对」都是**纯函数**（computeDamage / drawPairing），
 *     可以脱离 IO 单测；模块本身只负责状态与广播。
 *   · 编辑分数不直接改血量：必须显式「结算」这一步才写血，
 *     避免操作员输错一位数就把人打残。
 *   · 对手黑名单按轮号存（player.opponents[roundNo]），
 *     所以「避开最近 3 轮」只是一个查询，不需要额外的状态机。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { ROOT, getConfig } from './config.js';
import { set } from './state.js';
import * as entities from './entities.js';
import * as music from './music.js';
import * as hub from './ws-hub.js';
import * as log from './logger.js';

export const FIRST_STAND_EVENT = '苏锡常镇 First Stand';

const FILE = () => process.env.LP_FIRSTSTAND_FILE || path.join(ROOT, 'data', 'firststand.json');

/** 海选：每人 2 首，定数固定 14.6 / 14.7 */
const QUALIFIER_LEVELS = [14.6, 14.7];

/**
 * 轮次配置。`no` 从 2 开始（第一轮是海选）。
 *
 *   songs        本轮的曲目数量
 *   mode         'random' 全部系统随机 / 'select' 全部自选 / 'select+judge' 自选 + 裁判随机
 *   judgeIndex   select+judge 时，第几首由裁判随机（0 基）
 *   levelRange   允许的定数范围（系统随机会在范围内取整到实际存在的谱面）
 *   damage       { min, max } 扣血区间
 *   pairing      'seed' 按海选顺位固定 / 'draw' 抽签
 *   avoidRounds  抽签时避开哪些轮的对手；null = 「最近 3 轮」动态计算
 */
export const ROUND_SPECS = [
  {
    no: 2, name: '第二轮 · 8 强', songs: 1, mode: 'random', levelRange: [14.8, 14.8],
    damage: { min: 5, max: 10 }, pairing: 'seed', avoidRounds: [],
    note: '按海选顺位 1v8 / 2v7 / 3v6 / 4v5，本轮对手第三轮避开',
  },
  {
    no: 3, name: '第三轮', songs: 1, mode: 'random', levelRange: [14.9, 14.9],
    damage: { min: 10, max: 15 }, pairing: 'draw', avoidRounds: [2],
    note: '抽签，避开第二轮对手',
  },
  {
    no: 4, name: '第四轮', songs: 2, mode: 'select', levelRange: [14.9, 15.1],
    damage: { min: 10, max: 20 }, pairing: 'draw', avoidRounds: [2, 3],
    note: '两首自选，避开第二、三轮对手',
  },
  {
    no: 5, name: '第五轮', songs: 2, mode: 'select', levelRange: [15.0, 15.3],
    damage: { min: 15, max: 25 }, pairing: 'draw', avoidRounds: [2, 3, 4],
    note: '两首自选，避开第二、三、四轮对手',
  },
  {
    no: 6, name: '第六轮', songs: 3, mode: 'select+judge', judgeIndex: 2, levelRange: [15.2, 15.5],
    damage: { min: 15, max: 25 }, pairing: 'draw', avoidRounds: [3, 4, 5],
    note: '两首自选 + 一首裁判随机，避开第三、四、五轮对手',
  },
];

const DEFAULT_META = {
  eventName: FIRST_STAND_EVENT,
  startHp: 80,
  topN: 8,
  /** 抽签卡死时自动放宽最早的对手限制（关闭则报错让裁判手工处理） */
  autoRelax: true,
  /** 视觉：血量条颜色阈值（百分比） */
  warnPct: 35,
};

const st = {
  meta: { ...DEFAULT_META },
  players: [],
  roundNo: 0,        // 0 = 未开始；1 = 海选进行中/结束；2.. = 8 强轮次
  current: null,     // 当前轮次快照（含 matches）
  qualifier: null,   // { done, at, ranking: [] }
  champion: null,    // { playerId, name, at }
  revision: 0,
};

// ─────────────────────────────────────────────────────────────
// 持久化
// ─────────────────────────────────────────────────────────────

function num(v, def = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function cleanMeta(raw) {
  const m = { ...DEFAULT_META, ...(raw || {}) };
  return {
    eventName: String(m.eventName || DEFAULT_META.eventName).slice(0, 60),
    startHp: Math.max(1, Math.min(999, Math.round(num(m.startHp, DEFAULT_META.startHp)))),
    topN: Math.max(2, Math.min(32, Math.round(num(m.topN, DEFAULT_META.topN)))),
    autoRelax: m.autoRelax !== false,
    warnPct: Math.max(1, Math.min(99, Math.round(num(m.warnPct, DEFAULT_META.warnPct)))),
  };
}

function cleanPlayer(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 40);
  if (!name) return null;
  // ⚠️ 血量**不夹到 0**：并列淘汰要靠「出局时血量」排名次（-1 血的排在 -5 血前面）
  const hp = num(raw.hp, st.meta.startHp);
  return {
    id: String(raw.id || `p-${randomUUID().slice(0, 8)}`),
    entityId: raw.entityId ? String(raw.entityId) : '',
    name,
    teamName: String(raw.teamName || '').slice(0, 40),
    image: String(raw.image || '').slice(0, 500),
    /** 海选两首分数；null = 还没录 */
    qualifierScores: Array.isArray(raw.qualifierScores)
      ? raw.qualifierScores.slice(0, QUALIFIER_LEVELS.length).map((v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.round(Number(v)) : null))
      : [null, null],
    qualifierTotal: Number.isFinite(Number(raw.qualifierTotal)) ? Number(raw.qualifierTotal) : null,
    seed: Number.isFinite(Number(raw.seed)) ? Number(raw.seed) : null,
    hp,
    /** 首轮血量，用来画血条比例（避免被扣血后百分比失真） */
    maxHp: Math.max(1, num(raw.maxHp, st.meta.startHp)),
    eliminated: raw.eliminated === true || hp <= 0,
    /** 出局瞬间的血量（可能是负数）与出局阶段：battle = 8 强后，qualifier = 海选 */
    deathHp: Number.isFinite(Number(raw.deathHp)) ? Number(raw.deathHp) : null,
    outStage: raw.outStage === 'qualifier' || raw.outStage === 'battle' ? raw.outStage : null,
    outRound: Number.isFinite(Number(raw.outRound)) ? Number(raw.outRound) : null,
    /** 加赛战绩：只影响同血量出局者的名次 */
    tiebreakWins: Math.max(0, num(raw.tiebreakWins, 0)),
    tiebreakMargin: num(raw.tiebreakMargin, 0),
    /** { [roundNo]: [opponentId, ...] } */
    opponents: raw.opponents && typeof raw.opponents === 'object' ? raw.opponents : {},
    /** 记录每轮结果，供控制页展示 */
    log: Array.isArray(raw.log) ? raw.log.slice(-80) : [],
  };
}

export function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    st.meta = cleanMeta(raw.meta);
    st.players = (Array.isArray(raw.players) ? raw.players : []).map(cleanPlayer).filter(Boolean);
    st.roundNo = Math.max(0, Math.round(num(raw.roundNo, 0)));
    st.current = raw.current && typeof raw.current === 'object' ? raw.current : null;
    /*
     * 规则变更（旧版「轮空镜像」→ 现在「奇数时一人打两场」）：
     * 老存档里如果还有镜像对局，直接作废当前轮（保留轮号），让导播重新抽签。
     * 不这样做的话，控制页会继续显示已经不符合规则的镜像场次。
     */
    if (st.current?.matches?.some((m) => m.mirror)) {
      log.warn('firststand', '检测到旧版「轮空镜像」对局，已作废当前轮，请重新抽签');
      st.current = null;
    }
    st.qualifier = raw.qualifier && typeof raw.qualifier === 'object' ? raw.qualifier : null;
    st.champion = raw.champion && typeof raw.champion === 'object' ? raw.champion : null;
    st.tiebreak = raw.tiebreak && typeof raw.tiebreak === 'object' ? raw.tiebreak : null;
  } catch { /* 首次启动没有文件 */ }
  broadcast();
  return snapshot();
}

function save() {
  try {
    fs.mkdirSync(path.dirname(FILE()), { recursive: true });
    fs.writeFileSync(FILE(), `${JSON.stringify({
      meta: st.meta,
      players: st.players,
      roundNo: st.roundNo,
      current: st.current,
      qualifier: st.qualifier,
      champion: st.champion,
      tiebreak: st.tiebreak,
      savedAt: Date.now(),
    }, null, 2)}\n`, 'utf8');
  } catch (e) {
    log.warn('firststand', '赛事数据写盘失败（不影响本次比赛）', { err: e.message });
  }
}

// ─────────────────────────────────────────────────────────────
// 纯函数：扣血 / 配对（可单测）
// ─────────────────────────────────────────────────────────────

/**
 * 扣血公式：最低扣血 + ⌊分差 ÷ 500⌋，锁定在 [min, max]。
 * @param {number} diff 分差（赢家总分 − 输家总分，非负）
 * @param {{min:number,max:number}} range
 */
export function computeDamage(diff, range) {
  const min = Math.max(0, Math.round(num(range?.min, 0)));
  const max = Math.max(min, Math.round(num(range?.max, min)));
  const d = Math.max(0, Math.floor(num(diff, 0)));
  return Math.max(min, Math.min(max, min + Math.floor(d / 500)));
}

/** 该轮实际要避开的轮号：配置写死，或「最近 N 轮」动态算 */
export function avoidRoundsFor(spec, roundNo, windowSize = 3) {
  if (!spec) return [];
  if (Array.isArray(spec.avoidRounds) && spec.avoidRounds.length) return [...spec.avoidRounds];
  const out = [];
  for (let i = 1; i <= windowSize; i++) {
    const r = roundNo - i;
    if (r >= 2) out.push(r);
  }
  return out;
}

/** 玩家在指定轮次集合里遇到过的对手 id 集合 */
export function facedBefore(player, roundNos) {
  const out = new Set();
  for (const r of roundNos || []) {
    for (const id of player?.opponents?.[r] || []) out.add(String(id));
  }
  return out;
}

/**
 * 抽签配对。
 *
 * 人数为偶数 → 两两配成完美配对。
 * 人数为奇数 → **不轮空**，随机抽一个人打两场 1v1（对阵两个不同的对手），
 *   其余人正常两两配对。这个人的两场里随机一场是「特殊局」：
 *   他输了不掉血，对手输了照常掉血（见 settleMatch 里的 noDamageFor）。
 *
 * @param {Array<{id:string, opponents?:object}>} players 存活选手（顺序无关）
 * @param {number[]} avoidRounds 要避开的轮号
 * @param {() => number} rand 取 [0,1) 的随机源（测试可注入）
 * @returns {{
 *   pairs: Array<[string,string]>,
 *   doubleId: string|null,       人数奇数时打两场的人
 *   specialIndex: number|null,   pairs 里哪一场是他的「特殊局」
 *   avoided:number[], relaxed:number[]
 * }}
 */
export function drawPairing(players, avoidRounds, rand = Math.random) {
  const ids = (players || []).filter((p) => p && p.id).map((p) => String(p.id));
  const empty = { pairs: [], doubleId: null, specialIndex: null, avoided: [...(avoidRounds || [])], relaxed: [] };
  if (ids.length < 2) return empty;

  const byId = new Map((players || []).filter((p) => p && p.id).map((p) => [String(p.id), p]));
  const relaxed = [];
  let avoid = [...(avoidRounds || [])].sort((a, b) => a - b);

  /** 按当前避让集合算出每人的禁配名单 */
  const buildBans = () => {
    const bans = new Map();
    for (const id of ids) {
      const faced = new Set();
      for (const r of avoid) {
        for (const opp of byId.get(id)?.opponents?.[r] || []) faced.add(String(opp));
      }
      bans.set(id, faced);
    }
    return bans;
  };

  /**
   * 给一份禁配表，把偶数个 id 两两配完（随机顺序 + 回溯）。
   * 8 人规模下几乎不会回溯，快且足够随机。
   */
  const matchAll = (pool, bans) => {
    const pairs = [];
    const solve = (remaining) => {
      if (remaining.length === 0) return true;
      const [a, ...rest] = remaining;
      for (const b of shuffle(rest, rand)) {
        if (bans.get(a)?.has(b)) continue;      // 这两人在要避开的轮次里打过
        pairs.push([a, b]);
        // 注意：要把 a 和 b **都**从剩余里去掉；只去掉 b 会让 a 被反复配对
        if (solve(remaining.filter((x) => x !== a && x !== b))) return true;
        pairs.pop();
      }
      return false;
    };
    return solve(shuffle(pool, rand)) ? pairs : null;
  };

  /** 偶数人：直接两两配 */
  const attemptEven = (bans) => {
    const pairs = matchAll(ids, bans);
    return pairs ? { pairs, doubleId: null, specialIndex: null } : null;
  };

  /**
   * 奇数人：抽一个人打两场。
   * 做法是「挑双打者 + 挑两个对手 → 剩下偶数人再两两配」，失败就换一组重试。
   */
  const attemptOdd = (bans) => {
    const doubles = shuffle(ids, rand);
    for (const d of doubles) {
      const others = ids.filter((x) => x !== d);
      const candidates = shuffle(others, rand).filter((x) => !bans.get(d)?.has(x));
      if (candidates.length < 2) continue;
      // 从候选里挑两两组合，剩下的人再配
      for (let i = 0; i < candidates.length; i++) {
        for (let j = i + 1; j < candidates.length; j++) {
          const rest = others.filter((x) => x !== candidates[i] && x !== candidates[j]);
          const restPairs = matchAll(rest, bans);
          if (!restPairs) continue;
          const pairs = [[d, candidates[i]], [d, candidates[j]], ...restPairs];
          // 特殊局：这个人两场里随机一场
          const specialIndex = pairs[0][0] === d && pairs[1][0] === d
            ? Math.floor(rand() * 2)          // 0 或 1
            : pairs.findIndex(([a, b]) => a === d || b === d);
          return { pairs, doubleId: d, specialIndex };
        }
      }
    }
    return null;
  };

  const attempt = (bans) => (ids.length % 2 === 0 ? attemptEven(bans) : attemptOdd(bans));

  let result = attempt(buildBans());
  // 抽签卡死：优先放开**最早一轮**的对手限制，逐轮放宽直到能抽出
  while (!result && avoid.length) {
    relaxed.push(avoid.shift());
    result = attempt(buildBans());
  }
  if (!result) {
    // 极端情况（例如只剩 2 人且刚好互相避开）：不再限制，硬配
    relaxed.push(...avoid);
    avoid = [];
    result = attempt(new Map());
  }

  return {
    pairs: result?.pairs || [],
    doubleId: result?.doubleId || null,
    specialIndex: result?.specialIndex ?? null,
    avoided: avoid,
    relaxed,
  };
}

function shuffle(arr, rand = Math.random) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─────────────────────────────────────────────────────────────
// 曲目
// ─────────────────────────────────────────────────────────────

/**
 * 在定数范围内随机一首。规则写的是精确定数（如 14.8），
 * 但曲库不一定正好有那个值，所以按 精确 → ±0.1 → ±0.3 逐级放宽。
 */
export function randomSongInRange(min, max, excludeIds = []) {
  const exclude = new Set(excludeIds.map(Number));
  const tries = [
    [min, max],
    [Math.round((min - 0.1) * 100) / 100, Math.round((max + 0.1) * 100) / 100],
    [Math.round((min - 0.3) * 100) / 100, Math.round((max + 0.3) * 100) / 100],
  ];
  for (const [lo, hi] of tries) {
    for (let guard = 0; guard < 40; guard++) {
      const pick = music.random({ minLevel: lo, maxLevel: hi });
      if (!pick) break;
      if (!exclude.has(Number(pick.song.id))) return pick;
    }
  }
  return null;
}

function songView(pick, mode) {
  if (!pick) return null;
  return {
    musicId: pick.song.id,
    name: pick.song.name,
    artist: pick.song.artist || '',
    cover: pick.song.cover || '',
    difficulty: pick.difficulty,
    difficultyName: pick.difficultyName || String(pick.difficulty || '').toUpperCase(),
    level: pick.level,
    levelText: pick.levelText || String(pick.level ?? ''),
    mode,     // random | select | judge（只用于标注，曲目一律由导播录入）
  };
}

/** 空曲目位：等导播把「随机抽到的曲目」录进来 */
function emptySongSlot(mode, levelLimit = null) {
  return {
    musicId: null,
    name: '',
    artist: '',
    cover: '',
    difficulty: null,
    difficultyName: '',
    level: null,
    levelText: '',
    mode,
    levelLimit,
  };
}

/** 选曲校验：必须在定数范围内 */
function validatePick(musicId, difficulty, range) {
  const desc = music.describe(Number(musicId), difficulty);
  if (!desc) return { ok: false, nack: { code: 'unknown_song', msg: '曲目或难度不存在' } };
  const lv = Number(desc.level);
  const [lo, hi] = range || [0, 99];
  if (!Number.isFinite(lv) || lv < lo || lv > hi) {
    return {
      ok: false,
      nack: { code: 'level_out_of_range', msg: `本轮只允许 ${lo}–${hi} 的谱面，选中了 ${desc.levelText}` },
    };
  }
  return {
    ok: true,
    song: songView({ song: music.get(Number(musicId)), difficulty: desc.difficulty, level: desc.level, levelText: desc.levelText, difficultyName: desc.difficultyName }, 'select'),
  };
}

// ─────────────────────────────────────────────────────────────
// 视图
// ─────────────────────────────────────────────────────────────

function specOf(no) {
  if (no <= 1) return null;
  return ROUND_SPECS.find((s) => s.no === no)
    || { ...ROUND_SPECS[ROUND_SPECS.length - 1], no, avoidRounds: null, name: `第 ${no} 轮` };
}

function playerById(id) {
  return st.players.find((p) => p.id === String(id)) || null;
}

function alivePlayers() {
  return st.players.filter((p) => !p.eliminated && p.hp > 0);
}

/**
 * 最终排序（决定名次）。
 *
 *   1. 存活选手：血量降序（同血量按海选顺位）
 *   2. 8 强阶段出局的：按**出局时血量**降序（-1 血出局排在 -5 血前面）
 *      同血量再按加赛战绩（胜场 → 净胜分）
 *   3. 海选就被淘汰的：按海选总分降序（他们从未进过 8 强，一定排在最后）
 */
export function finalOrder(players = st.players) {
  const alive = players.filter((p) => !p.eliminated && p.hp > 0);
  const battleOut = players.filter((p) => (p.eliminated || p.hp <= 0) && p.outStage !== 'qualifier');
  const qualOut = players.filter((p) => (p.eliminated || p.hp <= 0) && p.outStage === 'qualifier');

  const deadHp = (p) => (Number.isFinite(p.deathHp) ? p.deathHp : p.hp);

  alive.sort((a, b) => (b.hp - a.hp) || (Number(a.seed ?? 99) - Number(b.seed ?? 99)));
  battleOut.sort((a, b) => (deadHp(b) - deadHp(a))
    || ((b.tiebreakWins || 0) - (a.tiebreakWins || 0))
    || ((b.tiebreakMargin || 0) - (a.tiebreakMargin || 0))
    || String(a.name).localeCompare(String(b.name), 'zh-Hans'));
  qualOut.sort((a, b) => (Number(b.qualifierTotal) || 0) - (Number(a.qualifierTotal) || 0)
    || String(a.name).localeCompare(String(b.name), 'zh-Hans'));

  return [...alive, ...battleOut, ...qualOut];
}

/** 把出局的人按出局血量分组（用于检测并列） */
function groupByDeathHp(list) {
  const map = new Map();
  for (const p of list) {
    const key = String(Number.isFinite(p.deathHp) ? p.deathHp : p.hp);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(p);
  }
  return map;
}

function playerView(p) {
  const place = p.__place;
  return {
    id: p.id,
    entityId: p.entityId,
    name: p.name,
    teamName: p.teamName,
    image: p.image,
    seed: p.seed,
    hp: p.hp,                                   // 可能是负数：并列淘汰要靠它排名次
    maxHp: p.maxHp || st.meta.startHp,
    hpPct: Math.max(0, Math.min(100, Math.round((Math.max(0, p.hp) / (p.maxHp || st.meta.startHp)) * 100))),
    eliminated: p.eliminated === true || p.hp <= 0,
    deathHp: Number.isFinite(p.deathHp) ? p.deathHp : null,
    outStage: p.outStage || null,
    outRound: p.outRound ?? null,
    place: Number.isFinite(place) ? place : null,
    needsTiebreak: !!p.needsTiebreak,
    tiebreakWins: p.tiebreakWins || 0,
    qualifierScores: [...(p.qualifierScores || [])],
    qualifierTotal: p.qualifierTotal,
    opponents: { ...p.opponents },
    log: (p.log || []).slice(-6),
  };
}

export function snapshot() {
  const order = finalOrder();
  order.forEach((p, i) => { p.__place = i + 1; });

  // 并列标记：本轮同血量出局、还没打加赛的人
  const tieGroups = st.tiebreak && !st.tiebreak.done ? st.tiebreak.groups : [];
  for (const p of st.players) p.needsTiebreak = tieGroups.some((g) => g.includes(p.id));

  const alive = order.filter((p) => !p.eliminated && p.hp > 0);
  const eliminated = order.filter((p) => p.eliminated || p.hp <= 0);
  const spec = specOf(st.roundNo);
  return {
    meta: { ...st.meta },
    roundNo: st.roundNo,
    phase: st.champion ? 'finished' : (st.roundNo === 0 ? 'setup' : (st.roundNo === 1 ? 'qualifier' : 'battle')),
    roundSpec: spec ? { ...spec, avoidRounds: avoidRoundsFor(spec, st.roundNo || spec.no) } : null,
    qualifier: st.qualifier ? { ...st.qualifier } : null,
    current: st.current,
    champion: st.champion,
    /** 存活选手按血量降序 —— 画面直接按这个顺序渲染就是动态排名 */
    alive: alive.map(playerView),
    eliminated: eliminated.map(playerView),
    players: order.map(playerView),
    /** 并列淘汰待加赛（null = 没有） */
    tiebreak: st.tiebreak ? {
      roundNo: st.tiebreak.roundNo,
      done: st.tiebreak.done,
      groups: st.tiebreak.groups.map((g) => g.map((id) => {
        const p = playerById(id);
        return { id, name: p?.name || '—', deathHp: p?.deathHp ?? 0 };
      })),
      matches: st.tiebreak.matches || [],
    } : null,
    revision: st.revision,
  };
}

export function publicState() { return snapshot(); }

export function broadcast() {
  st.revision++;
  const s = snapshot();
  s.revision = st.revision;
  set('firststand.state', s);
  hub.toRenderers({ t: 'firststand:state', fs: s }, 'firststand');
  return s;
}

function changed() { save(); broadcast(); }

function ok(extra = {}) { return { ok: true, state: snapshot(), ...extra }; }
function nack(code, msg) { return { ok: false, nack: { code, msg } }; }

// ─────────────────────────────────────────────────────────────
// 选手管理
// ─────────────────────────────────────────────────────────────

export function setMeta(patch = {}, actor = 'operator') {
  const next = cleanMeta({ ...st.meta, ...(patch || {}) });
  if (next.startHp !== st.meta.startHp && st.roundNo > 0) {
    return nack('locked', '比赛已经开始，不能改初始血量');
  }
  st.meta = next;
  log.audit('firststand', 'meta', { meta: next, actor });
  changed();
  return ok();
}

/** 从选手库加人；也允许只传 name（临时选手） */
export function addPlayer(input = {}, actor = 'operator') {
  if (st.roundNo > 0) return nack('locked', '海选已开始，不能再改参赛名单');
  const entityId = String(input.entityId || '').trim();
  let name = String(input.name || '').trim();
  let teamName = String(input.teamName || '').trim();
  let image = String(input.image || '').trim();

  if (entityId) {
    const e = entities.get(entityId);
    if (!e) return nack('unknown_entity', '选手库里没有这个人');
    name = name || e.name;
    image = image || e.image || '';
    const team = entities.resolveTeam(e);
    teamName = teamName || team?.name || '';
  }
  name = name.slice(0, 40);
  if (!name) return nack('empty_name', '选手名不能为空');
  if (st.players.some((p) => (entityId && p.entityId === entityId) || p.name === name)) {
    return nack('duplicate', `「${name}」已经在名单里了`);
  }
  if (st.players.length >= 64) return nack('too_many', '参赛名单最多 64 人');

  const p = cleanPlayer({
    id: `p-${randomUUID().slice(0, 8)}`,
    entityId, name, teamName, image,
    hp: st.meta.startHp, maxHp: st.meta.startHp,
  });
  st.players.push(p);
  log.audit('firststand', 'player-add', { name, entityId, actor });
  changed();
  return ok({ player: playerView(p) });
}

export function removePlayer(id, actor = 'operator') {
  if (st.roundNo > 0) return nack('locked', '海选已开始，不能再改参赛名单');
  const i = st.players.findIndex((p) => p.id === String(id));
  if (i < 0) return nack('not_found', '名单里没有这个人');
  const [p] = st.players.splice(i, 1);
  log.audit('firststand', 'player-remove', { name: p.name, actor });
  changed();
  return ok({ removed: p.name });
}

export function clearPlayers(actor = 'operator') {
  if (st.roundNo > 0 && !st.champion) return nack('locked', '比赛进行中，不能清空名单（请先重置赛事）');
  st.players = [];
  st.roundNo = 0;
  st.current = null;
  st.qualifier = null;
  st.champion = null;
  log.audit('firststand', 'clear', { actor });
  changed();
  return ok();
}

// ─────────────────────────────────────────────────────────────
// 第一轮：海选 n 进 8
// ─────────────────────────────────────────────────────────────

export function startQualifier(actor = 'operator') {
  if (st.roundNo > 0) return nack('locked', '海选已经开始了');
  if (st.players.length < st.meta.topN) {
    return nack('not_enough', `参赛人数不足：至少要 ${st.meta.topN} 人才能取前 ${st.meta.topN}`);
  }
  st.roundNo = 1;
  /*
   * 曲目不在这里随机 —— 现场用「随机选曲大屏」抽，抽到什么由导播手动录进来。
   * 这里只按规则留出两个空位，并标明每个位置要求的定数（14.6 / 14.7）。
   */
  st.qualifier = {
    done: false,
    at: Date.now(),
    ranking: [],
    levels: [...QUALIFIER_LEVELS],
    songs: QUALIFIER_LEVELS.map((lv) => emptySongSlot('random', lv)),
  };
  for (const p of st.players) {
    p.qualifierScores = new Array(QUALIFIER_LEVELS.length).fill(null);
    p.qualifierTotal = null;
    p.seed = null;
  }
  log.audit('firststand', 'qualifier-start', { players: st.players.length, actor });
  changed();
  return ok();
}

/**
 * 海选曲目：由导播录入（现场随机抽到大屏上，再抄进来）。
 * 每个位置的定数是固定的（14.6 / 14.7），越界会被拒绝。
 */
export function setQualifierSong(index, musicId, difficulty, actor = 'operator') {
  if (st.roundNo !== 1 || !st.qualifier) return nack('bad_phase', '当前不是海选阶段');
  const i = Math.round(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= QUALIFIER_LEVELS.length) return nack('bad_index', '曲目序号不正确');
  const want = QUALIFIER_LEVELS[i];
  const r = validatePick(musicId, difficulty, [want, want]);
  if (!r.ok) return r;

  const dup = st.qualifier.songs.some((s, si) => si !== i && s && s.musicId === r.song.musicId);
  if (dup) return nack('duplicate_song', `「${r.song.name}」已经是另一首海选曲了`);

  st.qualifier.songs[i] = { ...r.song, mode: 'random', levelLimit: want };
  // 换曲后这一列分数作废（分数只对具体谱面有意义）
  for (const p of st.players) {
    if (p.qualifierScores?.[i] != null) {
      p.qualifierScores[i] = null;
      const filled = p.qualifierScores.filter((x) => Number.isFinite(x));
      p.qualifierTotal = filled.length === QUALIFIER_LEVELS.length
        ? p.qualifierScores.reduce((a, b) => a + b, 0) : null;
    }
  }
  log.audit('firststand', 'qualifier-song', { index: i, musicId: r.song.musicId, actor });
  changed();
  return ok();
}

export function setQualifierScore(playerId, index, value, actor = 'operator') {
  if (st.roundNo !== 1) return nack('bad_phase', '当前不是海选阶段');
  const p = playerById(playerId);
  if (!p) return nack('not_found', '名单里没有这个人');
  const i = Math.round(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= QUALIFIER_LEVELS.length) return nack('bad_index', '曲目序号不正确');
  if (!st.qualifier?.songs?.[i]?.musicId) return nack('no_song', `第 ${i + 1} 首还没录入曲目`);
  const v = value === null || value === '' ? null : Math.round(Number(value));
  if (v !== null && (!Number.isFinite(v) || v < 0 || v > 10_100_000)) {
    return nack('bad_score', '分数必须是 0–10100000 的整数');
  }
  p.qualifierScores[i] = v;
  const filled = p.qualifierScores.filter((x) => Number.isFinite(x));
  p.qualifierTotal = filled.length === QUALIFIER_LEVELS.length ? p.qualifierScores.reduce((a, b) => a + b, 0) : null;
  log.audit('firststand', 'qualifier-score', { name: p.name, index: i, value: v, actor });
  changed();
  return ok();
}

/** 结算海选：按总分排名，取前 topN 进 8 强，生成顺位并初始化血量 */
export function finishQualifier(actor = 'operator') {
  if (st.roundNo !== 1) return nack('bad_phase', '当前不是海选阶段');
  const missingSongs = (st.qualifier?.songs || []).filter((s) => !s?.musicId);
  if (missingSongs.length) {
    return nack('no_song', `还有 ${missingSongs.length} 首海选曲没录入（先在「随机选曲大屏」抽曲，再录进来）`);
  }
  const missing = st.players.filter((p) => !Number.isFinite(p.qualifierTotal));
  if (missing.length) {
    return nack('incomplete', `还有 ${missing.length} 位选手的分数没录完（${missing.slice(0, 3).map((p) => p.name).join('、')}…）`);
  }
  const ranked = [...st.players].sort((a, b) => {
    if (b.qualifierTotal !== a.qualifierTotal) return b.qualifierTotal - a.qualifierTotal;
    return a.name.localeCompare(b.name, 'zh-Hans');
  });
  const topN = Math.min(st.meta.topN, ranked.length);
  const advanced = ranked.slice(0, topN);
  const out = ranked.slice(topN);

  for (const p of out) {
    p.eliminated = true;
    p.hp = 0;
    p.seed = null;
    // 海选淘汰：名次永远排在 8 强之后（finalOrder 按 outStage 分层）
    p.outStage = 'qualifier';
    p.deathHp = 0;
    p.outRound = 1;
  }
  advanced.forEach((p, i) => {
    p.seed = i + 1;
    p.hp = st.meta.startHp;
    p.maxHp = st.meta.startHp;
    p.eliminated = false;
    p.outStage = null;
    p.deathHp = null;
  });

  st.qualifier = {
    ...(st.qualifier || {}),
    done: true,
    at: Date.now(),
    ranking: ranked.map((p, i) => ({
      rank: i + 1,
      id: p.id,
      name: p.name,
      total: p.qualifierTotal,
      advanced: i < topN,
    })),
  };
  log.audit('firststand', 'qualifier-finish', {
    advanced: advanced.map((p) => p.name), out: out.map((p) => p.name), actor,
  });
  changed();
  return ok({ advanced: advanced.map(playerView), out: out.map(playerView) });
}

// ─────────────────────────────────────────────────────────────
// 8 强轮次
// ─────────────────────────────────────────────────────────────

function newMatch(roundNo, aId, bId, mirror, songs) {
  return {
    id: `m-${randomUUID().slice(0, 8)}`,
    roundNo,
    aId: String(aId),
    bId: bId ? String(bId) : null,
    /** 镜像对手（轮空时抽的在场选手）：不参与血量，也不进黑名单 */
    mirror: mirror || null,
    songs: songs.map((s) => ({ ...s })),
    scores: { a: songs.map(() => null), b: songs.map(() => null) },
    winner: null,
    loserId: null,
    damage: 0,
    done: false,
    at: Date.now(),
  };
}

/** 镜像池：参赛名单之外的在场选手（老版本「轮空镜像」用，规则改为双赛后仅保留接口） */
export function mirrorCandidates() {
  const taken = new Set(st.players.map((p) => p.entityId).filter(Boolean));
  const takenNames = new Set(st.players.map((p) => p.name));
  return entities.list({ kind: 'player' })
    .filter((e) => !taken.has(e.id) && !takenNames.has(e.name))
    .map((e) => ({ entityId: e.id, name: e.name, image: e.image || '' }));
}

export function startRound(actor = 'operator') {
  if (st.champion) return nack('finished', '比赛已经决出冠军，请先重置');
  if (st.roundNo === 0 || st.roundNo === 1) {
    if (!st.qualifier?.done) return nack('bad_phase', '请先完成海选并结算 8 强');
  }
  if (st.tiebreak && !st.tiebreak.done) {
    return nack('tiebreak_pending', '本轮有并列出局，请先打完加赛再开始下一轮');
  }
  if (st.current && !st.current.done) return nack('busy', '当前轮次还没结束');
  const alive = alivePlayers();
  if (alive.length < 2) return nack('not_enough', '存活选手不足 2 人');

  // 轮号：海选（1）之后从 2 开始；上一轮已结束时 +1
  const roundNo = st.current?.done ? st.current.roundNo + 1 : Math.max(2, st.roundNo);
  const spec = specOf(roundNo);

  // ── 配对 ──
  let pairs = [];
  let doubleId = null;
  let specialIndex = null;
  let relaxed = [];
  let avoided = avoidRoundsFor(spec, roundNo);

  if (spec.pairing === 'seed') {
    /*
     * 第二轮：按海选顺位固定配对 1v8 / 2v7 / 3v6 / 4v5。
     * 8 强必然是偶数，不会出现「打两场」的情况；万一中途有人缺席导致奇数，
     * 退回通用抽签（同样遵守「一个人打两场」的规则）。
     */
    const seeded = alive.slice().sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99));
    if (seeded.length % 2 === 0) {
      for (let i = 0; i < seeded.length / 2; i++) {
        pairs.push([seeded[i].id, seeded[seeded.length - 1 - i].id]);
      }
    } else {
      const r = drawPairing(alive, avoided);
      pairs = r.pairs;
      doubleId = r.doubleId;
      specialIndex = r.specialIndex;
      relaxed = r.relaxed;
      avoided = r.avoided;
    }
  } else {
    const r = drawPairing(alive, avoided);
    pairs = r.pairs;
    doubleId = r.doubleId;
    specialIndex = r.specialIndex;
    relaxed = r.relaxed;
    avoided = r.avoided;
  }

  /*
   * ── 曲目 ──
   * 一律**不在这里随机**：现场用「随机选曲大屏」抽曲，抽到什么由导播逐格录入。
   * 这里只按规则建好空位，并给每个位置打上标签（随机 / 自选 / 裁判随机），
   * 方便控制页提示「这一格是抽的还是选手自选」。
   */
  const slotMode = (i) => {
    if (spec.mode === 'random') return 'random';
    if (spec.mode === 'select+judge' && i === (spec.judgeIndex ?? spec.songs - 1)) return 'judge';
    return 'select';
  };
  const buildSongs = () => Array.from({ length: spec.songs }, (_, i) => {
    const slot = emptySongSlot(slotMode(i));
    slot.levelLimit = spec.levelRange ? { min: spec.levelRange[0], max: spec.levelRange[1] } : null;
    return slot;
  });

  const matches = pairs.map(([a, b], idx) => {
    const m = newMatch(roundNo, a, b, null, buildSongs());
    // 打两场的人：其中一场是他输了不掉血的「特殊局」
    if (doubleId && idx === specialIndex) {
      m.noDamageFor = String(doubleId);
      m.special = true;
    }
    return m;
  });

  st.tiebreak = null;
  st.current = {
    roundNo,
    name: spec.name,
    spec: { ...spec, avoidRounds: avoided },
    relaxed,
    doubleId,
    specialIndex,
    matches,
    done: false,
    startedAt: Date.now(),
  };
  st.roundNo = roundNo;
  log.audit('firststand', 'round-start', {
    round: roundNo, pairs: matches.length, doubleId, specialIndex, relaxed, actor,
  });
  changed();
  return ok();
}

function findMatch(matchId) {
  const id = String(matchId);
  return st.current?.matches?.find((m) => m.id === id)
    || st.tiebreak?.matches?.find((m) => m.id === id)
    || null;
}

/** 本轮所有对局（含加赛）—— 曲目去重要在整轮范围内判断 */
function roundMatches() {
  return [
    ...(st.current?.matches || []),
    ...(st.tiebreak?.matches || []),
  ];
}

/**
 * 录入某一格的曲目（**所有位置都由导播录入**）。
 *
 * 现场流程是：先在「随机选曲大屏」把谱面抽出来 → 再到这里把抽到的曲子录进对应位置。
 * 所以这里不再区分「系统随机 / 自选」，只做两件事：校验定数范围、防止同轮重复。
 * 每格原本的标签（随机 / 自选 / 裁判随机）保留下来，用于控制页与画面上的说明。
 */
export function setMatchSong(matchId, index, musicId, difficulty, actor = 'operator') {
  const m = findMatch(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.done) return nack('done', '这场比赛已经结算，不能改曲目');
  const i = Math.round(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= m.songs.length) return nack('bad_index', '曲目序号不正确');
  const slot = m.songs[i];
  const r = validatePick(musicId, difficulty, st.current.spec.levelRange);
  if (!r.ok) return r;

  // 同轮及同场均不可重复（含加赛）
  const dup = roundMatches().some((x) => x.songs.some((s, si) => (x !== m || si !== i) && s.musicId === r.song.musicId));
  if (dup) return nack('duplicate_song', `「${r.song.name}」本轮已经用过了`);

  m.songs[i] = { ...r.song, mode: slot?.mode || 'select', levelLimit: slot?.levelLimit ?? null };
  m.scores.a[i] = null;
  m.scores.b[i] = null;
  m.winner = null;
  m.done = false;
  log.audit('firststand', 'song', { match: m.id, index: i, musicId: r.song.musicId, actor });
  changed();
  return ok();
}

/**
 * 可选：让系统在本轮定数范围内随机一首填进这一格。
 * 现场通常不用（改用随机选曲大屏），保留给无人值守 / 彩排场景。
 */
export function randomizeSlot(matchId, index, actor = 'operator') {
  const m = findMatch(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.done) return nack('done', '这场比赛已经结算');
  const i = Math.round(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= m.songs.length) return nack('bad_index', '曲目序号不正确');
  const used = roundMatches().flatMap((x) => x.songs.map((s) => s.musicId)).filter(Boolean);
  const pick = randomSongInRange(st.current.spec.levelRange[0], st.current.spec.levelRange[1], used);
  if (!pick) return nack('no_song', '曲库里找不到范围内的谱面');
  m.songs[i] = { ...songView(pick, m.songs[i]?.mode || 'judge'), levelLimit: m.songs[i]?.levelLimit ?? null };
  m.scores.a[i] = null;
  m.scores.b[i] = null;
  m.winner = null;
  m.done = false;
  log.audit('firststand', 'song-random', { match: m.id, index: i, actor });
  changed();
  return ok();
}

/** 改镜像对手（轮空场次的对手名） */
/** 改镜像对手（仅用于兼容旧存档里的镜像局；新规则已不再产生镜像场次） */
export function setMirror(matchId, name, actor = 'operator') {
  const m = findMatch(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (!m.mirror) return nack('bad_match', '这场比赛不是镜像局');
  const n = String(name || '').trim().slice(0, 40);
  if (!n) return nack('empty_name', '镜像选手名不能为空');
  m.mirror = { ...m.mirror, name: n };
  log.audit('firststand', 'mirror', { match: m.id, name: n, actor });
  changed();
  return ok();
}

export function setMatchScore(matchId, side, index, value, actor = 'operator') {
  const m = findMatch(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (m.done) return nack('done', '这场比赛已经结算，要改分请先撤销结算');
  const s = side === 'b' ? 'b' : 'a';
  const i = Math.round(Number(index));
  if (!Number.isInteger(i) || i < 0 || i >= m.songs.length) return nack('bad_index', '曲目序号不正确');
  if (!m.songs[i]?.musicId) return nack('no_song', '第 ' + (i + 1) + ' 首还没选曲');
  if (s === 'b' && !m.bId && !m.mirror) return nack('bad_side', '这场比赛没有对手');

  const v = value === null || value === '' ? null : Math.round(Number(value));
  if (v !== null && (!Number.isFinite(v) || v < 0 || v > 10_100_000)) {
    return nack('bad_score', '分数必须是 0–10100000 的整数');
  }
  m.scores[s][i] = v;
  if (m.done) m.done = false;
  log.audit('firststand', 'score', { match: m.id, side: s, index: i, value: v, actor });
  changed();
  return ok();
}

/** 结算一场：算总分 → 算扣血 → 写入败者血量 */
export function settleMatch(matchId, actor = 'operator') {
  const m = findMatch(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  const n = m.songs.length;
  if (m.songs.some((s) => !s.musicId)) return nack('no_song', '还有曲目没选');
  const aMissing = m.scores.a.filter((v) => !Number.isFinite(v)).length;
  const bMissing = m.scores.b.filter((v) => !Number.isFinite(v)).length;
  if (aMissing || bMissing) return nack('incomplete', '双方分数还没录完');

  const totalA = m.scores.a.reduce((x, y) => x + y, 0);
  const totalB = m.scores.b.reduce((x, y) => x + y, 0);
  if (totalA === totalB) return nack('tie', '双方总分相同，请由裁判判定后再录（可加赛或手工调整一分）');

  const winnerSide = totalA > totalB ? 'a' : 'b';
  const loserSide = winnerSide === 'a' ? 'b' : 'a';
  const diff = Math.abs(totalA - totalB);
  const loserId = loserSide === 'a' ? m.aId : m.bId;
  const loser = loserId ? playerById(loserId) : null;

  // 撤销上一次结算（如果重复结算）
  if (m.done) revertSettlement(m);

  /*
   * 加赛：只决定名次，不扣血。
   */
  if (m.tiebreak) {
    m.winner = winnerSide;
    m.loserId = loserId || null;
    m.damage = 0;
    m.margin = diff;
    m.done = true;
    m.totalA = totalA;
    m.totalB = totalB;
    const win = playerById(winnerSide === 'a' ? m.aId : m.bId);
    if (win) {
      win.tiebreakWins = (win.tiebreakWins || 0) + 1;
      win.tiebreakMargin = (win.tiebreakMargin || 0) + diff;
    }
    if (loser) {
      loser.tiebreakLosses = (loser.tiebreakLosses || 0) + 1;
      loser.tiebreakMargin = (loser.tiebreakMargin || 0) - diff;
    }
    log.audit('firststand', 'tiebreak-settle', {
      match: m.id, totalA, totalB, winner: win?.name, loser: loser?.name, actor,
    });
    changed();
    return ok({ totalA, totalB, damage: 0, tiebreak: true, loser: loser ? playerView(loser) : null });
  }

  /*
   * 血量：**不夹到 0**。
   * 并列淘汰时要按「出局时的血量」排名（例如 -1 血的排在 -5 血前面），
   * 夹到 0 就分不出来了。
   */
  const range = st.current.spec.damage;
  let damage = computeDamage(diff, range);
  // 特殊局：打两场的那个人输了 → 本场双方都不掉血
  const specialNoDamage = !!(m.noDamageFor && loserId && String(loserId) === String(m.noDamageFor));
  if (specialNoDamage) damage = 0;

  m.winner = winnerSide;
  m.loserId = loserId || null;
  m.damage = damage;
  m.margin = diff;
  m.specialNoDamage = specialNoDamage;
  m.done = true;
  m.totalA = totalA;
  m.totalB = totalB;

  if (loser && damage > 0) {
    loser.hp -= damage;
    if (loser.hp <= 0) {
      loser.eliminated = true;
      loser.deathHp = loser.hp;          // 出局瞬间的血量（可能是负数）
      loser.outStage = 'battle';
      loser.outRound = m.roundNo;
      loser.eliminatedAt = Date.now();
    }
    loser.log = [...(loser.log || []), {
      at: Date.now(), roundNo: m.roundNo, damage, hp: loser.hp, winner: false,
    }].slice(-40);
  } else if (loser) {
    // 特殊局失利：记一笔，但不掉血
    loser.log = [...(loser.log || []), {
      at: Date.now(), roundNo: m.roundNo, damage: 0, hp: loser.hp, winner: false, special: true,
    }].slice(-40);
  }

  // 黑名单：只记真实对局（加赛与特殊局都算交手过，但特殊局对手也要避开，故照常记录）
  {
    const a = playerById(m.aId);
    const b = playerById(m.bId);
    if (a && b) {
      (a.opponents[m.roundNo] ||= []).push(b.id);
      (b.opponents[m.roundNo] ||= []).push(a.id);
    }
  }

  const winnerP = playerById(winnerSide === 'a' ? m.aId : m.bId);
  if (winnerP) {
    winnerP.log = [...(winnerP.log || []), {
      at: Date.now(), roundNo: m.roundNo, damage: 0, hp: winnerP.hp, winner: true,
    }].slice(-40);
  }

  log.audit('firststand', 'settle', {
    match: m.id, totalA, totalB, damage, specialNoDamage,
    loser: loser?.name || '(镜像)', actor,
  });
  changed();
  return ok({ totalA, totalB, damage, specialNoDamage, loser: loser ? playerView(loser) : null });
}

function revertSettlement(m) {
  if (!m || !m.done) return;
  const loserId = m.loserId;
  const loser = loserId ? playerById(loserId) : null;

  if (m.tiebreak) {
    const win = playerById(m.winner === 'a' ? m.aId : m.bId);
    if (win) {
      win.tiebreakWins = Math.max(0, (win.tiebreakWins || 0) - 1);
      win.tiebreakMargin = (win.tiebreakMargin || 0) - (m.margin || 0);
    }
    if (loser) {
      loser.tiebreakLosses = Math.max(0, (loser.tiebreakLosses || 0) - 1);
      loser.tiebreakMargin = (loser.tiebreakMargin || 0) + (m.margin || 0);
    }
    m.done = false;
    m.winner = null;
    m.loserId = null;
    m.damage = 0;
    return;
  }

  if (loser && m.damage) {
    loser.hp = Math.min(loser.maxHp, loser.hp + (m.damage || 0));
    if (loser.hp > 0) {
      loser.eliminated = false;
      delete loser.deathHp;
      delete loser.outStage;
      delete loser.outRound;
      delete loser.eliminatedAt;
    }
    loser.log = (loser.log || []).slice(0, -1);
  } else if (loser) {
    loser.log = (loser.log || []).slice(0, -1);
  }
  {
    const a = playerById(m.aId);
    const b = playerById(m.bId);
    if (a) a.opponents[m.roundNo] = (a.opponents[m.roundNo] || []).filter((x) => x !== m.bId);
    if (b) b.opponents[m.roundNo] = (b.opponents[m.roundNo] || []).filter((x) => x !== m.aId);
  }
  const winId = m.winner === 'a' ? m.aId : m.bId;
  const winnerP = winId ? playerById(winId) : null;
  if (winnerP && Array.isArray(winnerP.log) && winnerP.log.length) {
    const last = winnerP.log[winnerP.log.length - 1];
    if (last && last.roundNo === m.roundNo && last.winner === true) {
      winnerP.log = winnerP.log.slice(0, -1);
    }
  }
  m.done = false;
  m.winner = null;
  m.loserId = null;
  m.damage = 0;
  m.specialNoDamage = false;
}

export function undoMatch(matchId, actor = 'operator') {
  const m = findMatch(matchId);
  if (!m) return nack('not_found', '没有这场比赛');
  if (!m.done) return nack('not_done', '这场比赛还没结算');
  if (m.tiebreak && st.tiebreak?.done) return nack('tiebreak_finished', '加赛已结束，不能撤销');
  if (!m.tiebreak && st.current?.done) return nack('round_finished', '本轮已结束，不能撤销单场结算');
  revertSettlement(m);
  log.audit('firststand', 'undo', { match: m.id, actor });
  changed();
  return ok();
}

/** 结束本轮：所有场次必须结算完；血量归零的人被淘汰；活到 1 人即冠军 */
export function finishRound(actor = 'operator') {
  if (!st.current || st.current.done) return nack('bad_phase', '当前没有进行中的轮次');
  const pending = st.current.matches.filter((m) => !m.done);
  if (pending.length) return nack('incomplete', `还有 ${pending.length} 场没有结算`);

  st.current.done = true;
  st.current.finishedAt = Date.now();

  // 本轮出局的人：已经由 settleMatch 记好 deathHp
  const outThisRound = st.players.filter((p) => p.eliminated && p.outRound === st.current.roundNo && !p.outStageLocked);
  for (const p of outThisRound) {
    p.outStage = 'battle';
    if (!Number.isFinite(p.deathHp)) p.deathHp = p.hp;
  }

  // 并排出局：血量相同的人要加赛定名次
  const groups = groupByDeathHp(outThisRound);
  const tied = [...groups.values()].filter((g) => g.length > 1);
  if (tied.length) {
    st.tiebreak = {
      roundNo: st.current.roundNo,
      groups: tied.map((g) => g.map((p) => p.id)),
      matches: [],
      done: false,
      at: Date.now(),
    };
  } else {
    st.tiebreak = null;
  }

  const alive = alivePlayers();
  if (alive.length === 0) {
    const best = finalOrder().filter((p) => !p.eliminated)[0] || finalOrder()[0];
    st.champion = { playerId: best?.id || null, name: best?.name || '—', at: Date.now(), by: 'all-eliminated' };
  } else if (alive.length === 1) {
    st.champion = { playerId: alive[0].id, name: alive[0].name, at: Date.now() };
  }

  log.audit('firststand', 'round-finish', {
    round: st.current.roundNo,
    alive: alive.map((p) => `${p.name}(${p.hp})`),
    ties: tied.map((g) => g.map((p) => `${p.name}@${p.deathHp}`)),
    champion: st.champion?.name,
    actor,
  });
  changed();
  return ok();
}

// ─────────────────────────────────────────────────────────────
// 重置
// ─────────────────────────────────────────────────────────────

export function reset({ keepPlayers = true, actor = 'operator' } = {}) {
  st.roundNo = 0;
  st.current = null;
  st.qualifier = null;
  st.champion = null;
  if (!keepPlayers) st.players = [];
  for (const p of st.players) {
    p.hp = st.meta.startHp;
    p.maxHp = st.meta.startHp;
    p.eliminated = false;
    p.opponents = {};
    p.log = [];
    p.seed = null;
    p.qualifierScores = new Array(QUALIFIER_LEVELS.length).fill(null);
    p.qualifierTotal = null;
    p.deathHp = null;
    p.outStage = null;
    p.outRound = null;
    p.tiebreakWins = 0;
    p.tiebreakMargin = 0;
  }
  st.tiebreak = null;
  log.audit('firststand', 'reset', { keepPlayers, actor });
  changed();
  return ok();
}

// ─────────────────────────────────────────────────────────────
// 加赛（并排出局时定名次）
// ─────────────────────────────────────────────────────────────

/** 还没分出胜负的并列组：组内的人 (tiebreakWins, deathHp) 完全相同 */
function unresolvedTieGroups() {
  if (!st.tiebreak || st.tiebreak.done) return [];
  return st.tiebreak.groups
    .map((g) => g.map(playerById).filter(Boolean))
    .filter((g) => g.length > 1)
    .map((g) => {
      const sorted = [...g].sort((a, b) => (b.tiebreakWins || 0) - (a.tiebreakWins || 0));
      // 只有「胜场相同」的人才还需要继续分先后
      return sorted.filter((p, i, arr) => arr.filter((x) => (x.tiebreakWins || 0) === (p.tiebreakWins || 0)).length > 1);
    })
    .filter((g) => g.length > 1);
}

/**
 * 开一场加赛：从并列组里随机挑两人打一场，曲目与定数范围沿用本轮规则。
 * 加赛只决定名次，**不扣血**。
 */
export function startTiebreak(actor = 'operator') {
  if (!st.tiebreak || st.tiebreak.done) return nack('no_tiebreak', '当前没有需要加赛的并列');
  const groups = unresolvedTieGroups();
  if (!groups.length) return nack('no_tiebreak', '并列已经分出先后，可以结束加赛');

  const pendingTb = st.tiebreak.matches.filter((m) => !m.done);
  if (pendingTb.length) return nack('busy', '还有加赛没结算');

  const spec = specOf(st.tiebreak.roundNo);
  const group = groups[0];
  const shuffled = shuffle(group, Math.random);
  const [a, b] = shuffled;

  const slotMode = (i) => {
    if (spec.mode === 'random') return 'random';
    if (spec.mode === 'select+judge' && i === (spec.judgeIndex ?? spec.songs - 1)) return 'judge';
    return 'select';
  };
  const songs = Array.from({ length: spec.songs }, (_, i) => {
    const slot = emptySongSlot(slotMode(i));
    slot.levelLimit = spec.levelRange ? { min: spec.levelRange[0], max: spec.levelRange[1] } : null;
    return slot;
  });

  const m = newMatch(st.tiebreak.roundNo, a.id, b.id, null, songs);
  m.tiebreak = true;
  st.tiebreak.matches.push(m);

  log.audit('firststand', 'tiebreak-start', { round: st.tiebreak.roundNo, a: a.name, b: b.name, actor });
  changed();
  return ok({ matchId: m.id });
}

/** 结束加赛：并排列全部打完才允许进入下一轮 */
export function finishTiebreak(actor = 'operator') {
  if (!st.tiebreak || st.tiebreak.done) return nack('no_tiebreak', '当前没有需要加赛的并列');
  const pending = st.tiebreak.matches.filter((m) => !m.done);
  if (pending.length) return nack('incomplete', `还有 ${pending.length} 场加赛没结算`);

  const left = unresolvedTieGroups();
  if (left.length) {
    const names = left[0].map((p) => p.name).join(' / ');
    return nack('still_tied', `还有并列没分出先后（${names}），请继续加赛`);
  }
  st.tiebreak.done = true;
  st.tiebreak.finishedAt = Date.now();
  log.audit('firststand', 'tiebreak-finish', { round: st.tiebreak.roundNo, actor });
  changed();
  return ok();
}

export function shutdown() { /* 无定时器 */ }
